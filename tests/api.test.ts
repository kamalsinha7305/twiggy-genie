import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startSimulator } from '../server/src/services/orders.ts';
import { startApp, type App } from './helpers.ts';

let app: App;
beforeAll(async () => { app = await startApp({ simSpeed: 200, simTickMs: 25 }); });
afterAll(() => app.stop());

const person = (email: string) => ({ email, password: 'correct horse', name: 'Asha', diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', locality: 'Indiranagar', address: '12, 100 Feet Road', budget: 400 });
const signUp = async (email: string) => {
  const res = await app.http('POST', '/api/auth/signup', person(email));
  return { res, cookie: { Cookie: res.headers.get('set-cookie')!.split(';')[0]! } };
};

describe('accounts', () => {
  it('signs up, logs in and logs out', async () => {
    const { res, cookie } = await signUp('Asha@Example.com');
    expect(res.headers.get('set-cookie')).toMatch(/HttpOnly.*SameSite=Lax/i);
    expect(res.body.profile).toMatchObject({ diet: 'veg', allergens: ['peanut'], address: '12, 100 Feet Road, Indiranagar, Bengaluru', default_budget: 400 });
    expect((await app.http('POST', '/api/auth/signup', person('asha@example.com'))).status).toBe(409);
    expect((await app.http('POST', '/api/auth/login', { email: 'asha@example.com', password: 'wrong password' })).status).toBe(401);
    expect((await app.http('POST', '/api/auth/login', { email: 'nobody@example.com', password: 'wrong password' })).body.error.code).toBe('BAD_CREDENTIALS');
    expect((await app.http('POST', '/api/auth/login', { email: 'ASHA@example.com', password: 'correct horse' })).status).toBe(200);
    expect((await app.http('GET', '/api/me', undefined, cookie)).status).toBe(200);
    await app.http('POST', '/api/auth/logout', {}, cookie);
    expect((await app.http('GET', '/api/me', undefined, cookie)).status).toBe(401);
  });
  it('stores neither passwords nor tokens in the clear', async () => {
    const { cookie } = await signUp('secret@example.com');
    const dump = JSON.stringify([await app.ctx.db.query('SELECT * FROM users'), await app.ctx.db.query('SELECT * FROM auth_tokens')]);
    expect(dump).not.toContain('correct horse');
    expect(dump).not.toContain(cookie.Cookie.split('=')[1]);
  });
  it('validates input', async () => {
    expect((await app.http('POST', '/api/auth/signup', { ...person('x@example.com'), password: 'short' })).body.error.field).toBe('password');
    expect((await app.http('POST', '/api/auth/signup', { ...person('x@example.com'), city: 'Paris' })).body.error.code).toBe('UNKNOWN_CITY');
    expect((await app.http('POST', '/api/eval/token', { diet: 'carnivore' })).body.error.code).toBe('INVALID_DIET');
  });
  it('gives an assistant token the shop but not the settings', async () => {
    const { cookie } = await signUp('mcp@example.com');
    const { token, id } = (await app.http('POST', '/api/me/mcp-tokens', { label: 'Cursor' }, cookie)).body;
    const bearer = { Authorization: `Bearer ${token}` };
    expect((await app.http('GET', '/api/cart', undefined, bearer)).status).toBe(200);
    expect((await app.http('PUT', '/api/me/profile', { diet: 'nonveg', allergens: [], city: 'Pune' }, bearer)).status).toBe(403);
    expect((await app.http('POST', '/api/me/mcp-tokens', {}, bearer)).status).toBe(403);
    await (await app.connect(token)).ok('view_cart');
    await app.http('DELETE', `/api/me/mcp-tokens/${id}`, undefined, cookie);
    expect((await app.http('GET', '/api/cart', undefined, bearer)).status).toBe(401);
  });
});

describe('commerce over REST', () => {
  it('searches, orders and applies the same guardrails', async () => {
    const auth = { Authorization: `Bearer ${await app.evalToken({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' })}` };
    const found = await app.http('GET', '/api/restaurants?cuisine=South%20Indian&max_price=350&min_rating=4&veg_only=true', undefined, auth);
    expect(found.body.matching_dishes).toBeGreaterThan(0);
    expect((await app.http('POST', '/api/cart/items', { dish_id: 'D0002' }, auth)).body.error.code).toBe('DIET_BLOCKED');
    await app.http('POST', '/api/cart/items', { dish_id: 'D0001' }, auth);
    const { confirmation_id } = (await app.http('POST', '/api/orders/preview', {}, auth)).body;
    expect((await app.http('POST', '/api/orders', { confirmation_id }, auth)).status).toBe(201);
    expect((await app.http('GET', '/api/orders', undefined, auth)).body.orders).toHaveLength(1);
  });
  it('runs the simulator and pushes each status over SSE', async () => {
    const auth = { Authorization: `Bearer ${await app.evalToken({ diet: 'nonveg', city: 'Bengaluru' })}` };
    const abort = new AbortController();
    const stream = await fetch(`${app.url}/api/events`, { headers: auth, signal: abort.signal });
    const stop = startSimulator(app.ctx);
    await app.http('POST', '/api/cart/items', { dish_id: 'D0001' }, auth);
    const { confirmation_id } = (await app.http('POST', '/api/orders/preview', {}, auth)).body;
    await app.http('POST', '/api/orders', { confirmation_id }, auth);
    const seen: string[] = [];
    let buffer = '';
    for await (const chunk of stream.body!.pipeThrough(new TextDecoderStream())) {
      buffer += chunk;
      const lines = buffer.split('\n\n');
      buffer = lines.pop()!;
      for (const line of lines.filter((l) => l.startsWith('data: '))) {
        const e = JSON.parse(line.slice(6));
        if (e.type === 'order') seen.push(e.order.status);
      }
      if (seen.includes('DELIVERED')) break;
    }
    stop();
    abort.abort();
    expect(seen).toEqual(['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED']);
  });
});
