import express, { Router, type NextFunction, type Request, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import type { Ctx } from '../context.ts';
import { AppError } from '../domain/errors.ts';
import { CITIES, istMinutes } from '../domain/geo.ts';
import { ALLERGENS, CUISINES, DIETS } from '../domain/types.ts';
import { chatRouter } from '../genie/route.ts';
import { describeLlm } from '../genie/llm.ts';
import { inputs } from '../mcp/schemas.ts';
import {
  authenticate, createEvalUser, deleteMcpToken, getProfile, issueToken, listMcpTokens, logIn, revokeToken, signUp, updateProfile, type TokenKind,
} from '../services/auth.ts';
import { addToCart, clearCart, updateCartItem, viewCart } from '../services/cart.ts';
import { getMenu, searchRestaurants, suggestions } from '../services/catalog.ts';
import { getUsuals } from '../services/memory.ts';
import { cancelOrder, getOrder, listOrders, placeOrder, previewOrder } from '../services/orders.ts';
import { openSse } from './sse.ts';

const COOKIE = 'tg_session';

export const userId = (res: Response) => res.locals.userId as string;

function readToken(req: Request): string | null {
  const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
  if (bearer) return bearer;
  const pair = (req.headers.cookie ?? '').split(';').map((c) => c.trim()).find((c) => c.startsWith(`${COOKIE}=`));
  return pair ? decodeURIComponent(pair.slice(COOKIE.length + 1)) : null;
}

/** Account settings are off limits to assistant tokens: an MCP client must not be able to edit an allergy away. */
const requireAuth = (ctx: Ctx, kinds: TokenKind[] = ['session', 'eval', 'mcp']) => async (req: Request, res: Response, next: NextFunction) => {
  const token = readToken(req);
  const auth = token ? await authenticate(ctx, token) : null;
  if (!auth) throw new AppError('UNAUTHENTICATED', 'Log in first.', 401);
  if (!kinds.includes(auth.kind)) throw new AppError('FORBIDDEN', 'This token cannot do that.', 403);
  res.locals.userId = auth.userId;
  next();
};

const profileShape = {
  diet: z.enum(DIETS),
  allergens: z.array(z.string().max(40)).max(20).default([]),
  city: z.string().max(40),
  locality: z.string().max(60).nullish(),
  address: z.string().max(160).nullish(),
  budget: z.number().int().min(1).max(100_000).default(500),
};
const Credentials = z.object({ email: z.email().max(200), password: z.string().min(8, 'Use at least 8 characters.').max(200) });
const SignUp = Credentials.extend({ name: z.string().trim().min(1).max(60), ...profileShape });

export function apiRouter(ctx: Ctx) {
  const r = Router();
  const limit = (perMinute: number) =>
    rateLimit({ windowMs: 60_000, limit: perMinute, standardHeaders: true, legacyHeaders: false, skip: () => !ctx.config.rateLimits,
      message: { error: { code: 'RATE_LIMITED', message: 'Too many requests. Wait a minute and try again.' } } });
  const signedIn = requireAuth(ctx);
  const ownerOnly = requireAuth(ctx, ['session', 'eval']);

  r.use(express.json({ limit: '64kb' }));

  // --- accounts ---
  const startSession = async (res: Response, id: string) => {
    const s = await issueToken(ctx, id, 'session');
    res.cookie(COOKIE, s.token, { httpOnly: true, sameSite: 'lax', secure: ctx.config.production, maxAge: s.max_age_ms, path: '/' });
    res.json({ profile: await getProfile(ctx, id) });
  };
  r.post('/auth/signup', limit(10), async (req, res) => startSession(res, await signUp(ctx, SignUp.parse(req.body))));
  r.post('/auth/login', limit(10), async (req, res) => {
    const { email, password } = Credentials.parse(req.body);
    await startSession(res, await logIn(ctx, email, password));
  });
  r.post('/auth/logout', async (req, res) => {
    const token = readToken(req);
    if (token) await revokeToken(ctx, token);
    res.clearCookie(COOKIE, { path: '/' }).json({ ok: true });
  });

  // Required contract: a fresh user with this profile, and a token for /mcp.
  r.post('/eval/token', limit(300), async (req, res) => {
    if (!ctx.config.evalTokenEnabled) throw new AppError('DISABLED', 'Eval tokens are switched off.', 404);
    const body = z.object({
      diet: z.string().max(20).optional(), allergens: z.array(z.string().max(40)).max(20).nullish(), city: z.string().max(40).optional(),
      budget: z.number().nullish(), locality: z.string().max(60).nullish(), address: z.string().max(160).nullish(),
    }).parse(req.body ?? {});
    res.json(await createEvalUser(ctx, body));
  });

  // --- profile and assistant tokens ---
  r.get('/me', signedIn, async (_req, res) => {
    const profile = await getProfile(ctx, userId(res));
    res.json({ profile, usuals: await getUsuals(ctx, profile), suggestions: await suggestions(ctx, profile, istMinutes()) });
  });
  r.put('/me/profile', ownerOnly, async (req, res) => res.json({ profile: await updateProfile(ctx, userId(res), z.object(profileShape).parse(req.body)) }));
  r.get('/me/mcp-tokens', ownerOnly, async (_req, res) => res.json({ tokens: await listMcpTokens(ctx, userId(res)) }));
  r.post('/me/mcp-tokens', ownerOnly, limit(20), async (req, res) => {
    const { label } = z.object({ label: z.string().max(60).default('My assistant') }).parse(req.body ?? {});
    res.json(await issueToken(ctx, userId(res), 'mcp', label));
  });
  r.delete('/me/mcp-tokens/:id', ownerOnly, async (req, res) => {
    await deleteMcpToken(ctx, userId(res), String(req.params.id));
    res.json({ ok: true });
  });

  // --- commerce, on the same services as the MCP tools ---
  r.get('/restaurants', signedIn, async (req, res) => {
    const coerced = Object.fromEntries(Object.entries(req.query).map(([k, v]) => {
      const s = String(v);
      if (k === 'exclude_allergens') return [k, s.split(',')];
      if (s === 'true' || s === 'false') return [k, s === 'true'];
      return [k, /^(max|min)_|^limit$/.test(k) ? Number(s) : s];
    }));
    res.json(await searchRestaurants(ctx, await getProfile(ctx, userId(res)), z.object(inputs.search_restaurants).parse(coerced)));
  });
  r.get('/restaurants/:id/menu', signedIn, async (req, res) =>
    res.json(await getMenu(ctx, await getProfile(ctx, userId(res)), { restaurant_id: String(req.params.id) })));
  r.get('/cart', signedIn, async (_req, res) => res.json(await viewCart(ctx, userId(res))));
  r.post('/cart/items', signedIn, async (req, res) => res.json(await addToCart(ctx, userId(res), z.object(inputs.add_to_cart).parse(req.body))));
  r.patch('/cart/items/:dishId', signedIn, async (req, res) =>
    res.json(await updateCartItem(ctx, userId(res), z.object(inputs.update_cart_item).parse({ ...req.body, dish_id: req.params.dishId }))));
  r.delete('/cart', signedIn, async (_req, res) => res.json(await clearCart(ctx, userId(res))));
  r.post('/orders/preview', signedIn, async (req, res) => res.json(await previewOrder(ctx, userId(res), z.object(inputs.preview_order).parse(req.body ?? {}))));
  r.post('/orders', signedIn, async (req, res) =>
    res.status(201).json(await placeOrder(ctx, userId(res), z.object(inputs.place_order).parse(req.body).confirmation_id)));
  r.get('/orders', signedIn, async (_req, res) => res.json({ orders: await listOrders(ctx, userId(res)) }));
  r.get('/orders/:id', signedIn, async (req, res) => res.json(await getOrder(ctx, userId(res), String(req.params.id))));
  r.post('/orders/:id/cancel', signedIn, async (req, res) => res.json(await cancelOrder(ctx, userId(res), String(req.params.id))));

  // --- live updates for the cart panel and order tracking ---
  r.get('/events', signedIn, (req, res) => {
    const send = openSse(req, res);
    const id = userId(res);
    const onCart = (cart: unknown) => send({ type: 'cart', cart });
    const onOrder = (order: unknown) => send({ type: 'order', order });
    ctx.bus.on(`cart:${id}`, onCart).on(`order:${id}`, onOrder);
    req.on('close', () => ctx.bus.off(`cart:${id}`, onCart).off(`order:${id}`, onOrder));
  });

  r.use('/chat', ownerOnly, limit(40), chatRouter(ctx));

  r.get('/meta', (_req, res) => {
    res.json({
      cities: Object.fromEntries(Object.entries(CITIES).map(([name, c]) => [name, c.localities.map((l) => l.name)])),
      allergens: ALLERGENS, diets: DIETS, cuisines: CUISINES, high_value_threshold: ctx.config.highValueThreshold, llm: describeLlm(ctx.config),
    });
  });
  r.use((_req, _res) => {
    throw new AppError('NOT_FOUND', 'No such endpoint.', 404);
  });
  return r;
}

export function errorHandler(err: unknown, _req: Request, res: Response, next: NextFunction) {
  if (res.headersSent) return next(err);
  if (err instanceof AppError) return void res.status(err.status).json({ error: err.toJSON() });
  if (err instanceof z.ZodError) {
    const issue = err.issues[0];
    const field = issue?.path.join('.');
    return void res.status(400).json({ error: { code: 'INVALID_INPUT', message: `${field ? `${field}: ` : ''}${issue?.message ?? 'Invalid input.'}`, field } });
  }
  const status = (err as { status?: number }).status;
  if (status && status < 500) return void res.status(status).json({ error: { code: 'BAD_REQUEST', message: 'The request could not be read.' } });
  console.error('[http]', err);
  res.status(500).json({ error: { code: 'INTERNAL', message: 'Something went wrong on our side. Try again.' } });
}
