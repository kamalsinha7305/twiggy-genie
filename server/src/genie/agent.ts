import { isStepCount, streamText, type LanguageModel, type ModelMessage } from 'ai';
import type { Ctx } from '../context.ts';
import { AppError } from '../domain/errors.ts';
import { istMinutes } from '../domain/geo.ts';
import { getProfile } from '../services/auth.ts';
import type { CartView } from '../services/cart.ts';
import { getUsuals } from '../services/memory.ts';
import { askOrAct, buildVocabulary, claimsOrderPlaced, isAffirmative, isNegative, mergeLimits, parseStated, plainSearch, quantityEdit } from './intent.ts';
import { addUsage, createModel, describeLlm, noUsage } from './llm.ts';
import { connectMcp } from './mcp-client.ts';
import { buildInstructions } from './prompt.ts';
import { failureKind } from './resilient.ts';
import { loadConversation, saveState, saveTurn, toModelMessages, type GenieState } from './store.ts';
import { ToolRunner, type Emit } from './tools.ts';

/** A button in the app. It says exactly what to do, so no model is needed. */
export type Action = { type: 'preview' } | { type: 'add'; dish_id: string };
type PreviewView = { deliver_to: string; cart: CartView };

/**
 * One chat turn.
 *
 * Placing an order is not up to the model. When the last thing the user saw was a preview and the
 * whole of their reply is a yes, this function spends the confirmation id it kept. Anything else
 * goes to the model, whose tools stop at preview_order.
 */
export async function runTurn(ctx: Ctx, userId: string, text: string, emit: Emit, opts: { model?: LanguageModel; signal?: AbortSignal; action?: Action | undefined } = {}) {
  const { state, turns } = await loadConversation(ctx, userId);
  const profile = await getProfile(ctx, userId);
  const turn = ++state.turn;
  const pending = state.pending?.turn === turn - 1 ? state.pending : null;
  const capLifted = state.capAskedAt === turn - 1 && isAffirmative(text);
  const justAsked = state.justAsked;
  const swap = state.swap?.turn === turn - 1 && isAffirmative(text) ? state.swap : null;
  state.pending = null;
  state.capAskedAt = null;
  state.justAsked = false;
  state.swap = null;
  if (!opts.action) state.limits = mergeLimits(state.limits, parseStated(text), text);
  if (capLifted) state.limits.cap = undefined;

  const mcp = await connectMcp(ctx, userId);
  const tools = new ToolRunner(mcp, state.limits, emit);
  let reply = '';
  let modelMessages: ModelMessage[] = [];
  let usage = noUsage();
  /** The model gave out and code finished the turn. */
  let degraded = false;
  const say = (s: string) => {
    if (!s) return;
    const chunk = reply && !reply.endsWith('\n') ? `\n\n${s}` : s;
    reply += chunk;
    emit({ type: 'text', delta: chunk });
  };
  /** Shows the preview in fixed words, so the total and the question can never be the model's invention. */
  const showPreview = () => {
    const { confirmationId, view } = tools.preview!;
    const p = view as unknown as PreviewView;
    state.pending = { confirmationId, turn, stage: 1, total: p.cart.total };
    emit({ type: 'preview', preview: view, stage: 1 });
    say(previewText(p, state));
  };

  try {
    if (opts.action?.type === 'preview') await preview();
    else if (opts.action?.type === 'add') await add(opts.action.dish_id);
    else if (swap) await add(swap.dishId, true);
    else if (pending && isAffirmative(text)) await confirm(pending);
    else if (pending && isNegative(text)) say('Okay, nothing was ordered. Your cart is still here if you want to change something.');
    else if (await handledWithoutModel()) { /* nothing left to decide */ }
    else await think();
  } catch (err) {
    // The turn still counts, so a preview from before the failure can no longer be confirmed by a later "yes".
    state.pending = null;
    await saveState(ctx, userId, state);
    throw err;
  } finally {
    await mcp.close();
  }
  const waiting = (state as GenieState).pending;

  const messages: ModelMessage[] = modelMessages.length ? [...modelMessages] : [];
  if (messages.length && waiting) messages.push({ role: 'assistant', content: 'Preview shown. Waiting for the user to confirm.' });
  await saveTurn(ctx, userId, state, { user_text: text, assistant_text: reply, model_messages: messages, trace: tools.trace });
  emit({ type: 'done', usage, degraded, awaiting_confirmation: !!waiting, stage: waiting?.stage ?? null });
  return { reply, usage, trace: tools.trace };

  async function confirm(p: NonNullable<GenieState['pending']>) {
    const res = await tools.run('place_order', { confirmation_id: p.confirmationId }, 'code');
    if (res.ok) {
      const o = res.data as { order_id: string; total: number; eta_minutes: number; restaurant: { name: string } };
      state.limits = { ...state.limits, cap: undefined, maxEta: undefined };
      emit({ type: 'order', order: res.data });
      return say(`Done! ${o.restaurant.name} has your order ${o.order_id} for ₹${o.total}. It should reach you in about ${o.eta_minutes} minutes, and I'll post updates here.`);
    }
    if (res.error.code === 'SECOND_CONFIRMATION_REQUIRED') {
      state.pending = { confirmationId: String(res.error.confirmation_id), turn, stage: 2, total: p.total };
      emit({ type: 'preview', preview: null, stage: 2, total: p.total });
      return say(`Just checking, because this one is above ₹${ctx.config.highValueThreshold}: the total is ₹${p.total}. Nothing is ordered yet. Say yes once more and I'll place it.`);
    }
    if (['CONFIRMATION_EXPIRED', 'CART_CHANGED', 'CONFIRMATION_SUPERSEDED', 'CONFIRMATION_INVALID'].includes(res.error.code)) {
      const again = await tools.run('preview_order', {}, 'code');
      if (again.ok) {
        say(res.error.code === 'CONFIRMATION_EXPIRED' ? 'That preview timed out, so nothing was ordered.' : 'Your cart changed since the preview, so nothing was ordered.');
        return showPreview();
      }
      return say(`Nothing was ordered. ${again.error.message}`);
    }
    if (res.error.code === 'UNREACHABLE' || res.error.code === 'INTERNAL') {
      return say("I lost the connection while placing that, so I can't be sure it went through. Check your orders before trying again.");
    }
    say(`Nothing was ordered. ${res.error.message}`);
  }

  /** Messages with only one possible meaning. Faster than a model, and they still work when none answers. */
  async function handledWithoutModel(): Promise<boolean> {
    const quantity = quantityEdit(text);
    // A "yes" with no preview to confirm, for example because the turn after it failed: show the bill again.
    const strayYes = isAffirmative(text) && !capLifted && !justAsked;
    if (!quantity && !strayYes) return false;
    const res = await mcp.call('view_cart', {});
    const items = res.ok ? (res.data as unknown as CartView).items : [];
    if (quantity) {
      if (items.length !== 1) return false;
      const changed = await tools.run('update_cart_item', { dish_id: items[0]!.dish_id, quantity }, 'code');
      if (!changed.ok) say(changed.error.message);
      else await preview();
      return true;
    }
    if (!items.length) return false;
    await preview();
    return true;
  }

  async function preview() {
    const res = await tools.run('preview_order', {}, 'code');
    if (res.ok) return showPreview();
    if (tools.overCap) state.capAskedAt = turn;
    say(res.error.message);
  }

  async function add(dishId: string, replace = false) {
    const res = await tools.run('add_to_cart', { dish_id: dishId, ...(replace ? { replace_cart: true } : {}) }, 'code');
    if (res.ok) return preview();
    if (res.error.code !== 'DIFFERENT_RESTAURANT') return say(res.error.message);
    state.swap = { dishId, turn };
    say('Your cart has dishes from another restaurant, and one order comes from one kitchen. Shall I empty it and start again with this dish?');
  }

  /** The model stopped answering. Finish with what the tools already did, if that is of use, instead of losing it. */
  async function finishWithoutModel(failure: unknown, question: string | undefined) {
    const kind = failureKind(failure);
    degraded = true;
    if (tools.preview) return showPreview();
    if (tools.cartChanged) {
      say('My language model stopped halfway, so please check this is everything you wanted.');
      return preview();
    }
    if (question) {
      state.justAsked = true;
      return say(question);
    }
    if (!tools.found) {
      const search = plainSearch(text, await vocabulary(ctx));
      if (search) await tools.run('search_restaurants', search, 'code');
    }
    const dishes = tools.found?.dishes.slice(0, 4) ?? [];
    if (dishes.length) {
      state.justAsked = true;
      return say([
        tools.found!.exact ? 'My language model is busy, but these fit what you asked for:' : 'My language model is busy. Nothing fits exactly, but these are close and safe for you:',
        dishes.map((d) => `- **${d.name}** from ${d.restaurant}, ₹${d.price}, about ${d.eta_minutes} min`).join('\n'),
        'Which one should I add?',
      ].join('\n\n'));
    }
    throw new AppError(kind === 'limit' ? 'LLM_LIMIT' : kind === 'busy' ? 'LLM_BUSY' : 'LLM_REFUSED', {
      limit: 'Genie has used up its language model allowance for now. Nothing was ordered. Try again in a minute.',
      busy: "Genie's language model is overloaded right now. Nothing was ordered. Try again in a minute.",
      refused: "Genie's language model rejected the request, so its key or model name may be wrong. Nothing was ordered.",
    }[kind], 502);
  }

  async function think() {
    const model = opts.model ?? createModel(ctx.config);
    if (!model) {
      const status = describeLlm(ctx.config);
      throw new AppError('LLM_NOT_CONFIGURED', `Genie has no language model yet. ${status.ready ? '' : status.problem}`, 503);
    }
    const cart = await mcp.call('view_cart', {});
    const cartView = cart.ok ? (cart.data as unknown as CartView) : null;
    const decision = askOrAct(text, {
      justAsked,
      hasFoodContext: !!cartView?.items.length || turns.some((t) => t.trace.some((s) => s.tool === 'search_restaurants' || s.tool === 'get_menu')),
      vocabulary: await vocabulary(ctx),
    });
    emit({ type: 'decision', mode: decision.mode, reason: decision.reason });
    if (decision.fixed) {
      state.justAsked = true;
      return say(decision.question!);
    }

    let previewed = false;
    const result = streamText({
      model,
      instructions: buildInstructions({
        profile, limits: state.limits, decision, capJustLifted: capLifted, usuals: await getUsuals(ctx, profile), now: clock(),
        cart: cartView?.items.length ? { restaurant: cartView.restaurant?.name, items: cartView.items.map((i) => ({ dish_id: i.dish_id, name: i.name, quantity: i.quantity, price: i.unit_price, spice_level: i.spice_level })), total: cartView.total } : 'empty',
      }),
      messages: [...toModelMessages(turns), { role: 'user', content: text }],
      // Asking is enforced, not requested: with no tools there is nothing to do but ask.
      tools: decision.mode === 'ask' ? {} : await tools.modelTools(),
      stopWhen: [isStepCount(ctx.config.llm.maxSteps), () => (previewed = tools.preview !== null)],
      maxOutputTokens: 1500,
      maxRetries: 0, // retries and backup models are handled in resilient.ts
      ...(opts.signal ? { abortSignal: opts.signal } : {}),
      onError: () => {}, // reported below, from the stream
    });

    let failure: unknown;
    for await (const part of result.stream) {
      if (part.type === 'text-delta') {
        reply += part.text;
        emit({ type: 'text', delta: part.text });
      } else if (part.type === 'finish-step') {
        usage = addUsage(ctx.config, usage, part.response.modelId, part.usage.inputTokens ?? 0, part.usage.outputTokens ?? 0);
      } else if (part.type === 'error') {
        failure = part.error ?? new Error('unknown');
      }
    }
    if (failure) {
      if (opts.signal?.aborted) throw failure;
      console.error('[genie] model error:', (failure as Error)?.message ?? failure);
      return finishWithoutModel(failure, decision.question);
    }
    modelMessages = (await result.responseMessages) as ModelMessage[];

    if (claimsOrderPlaced(reply)) say('To be clear, nothing has been ordered yet. I only order after you confirm a preview.');
    // The cart changed but the model stopped short: show the preview anyway, unless it is asking something.
    if (!previewed && tools.cartChanged && !reply.trim().endsWith('?')) {
      const res = await tools.run('preview_order', {}, 'code');
      if (!res.ok && res.error.code !== 'CART_EMPTY') say(res.error.message);
    }
    if (tools.preview) return showPreview();
    if (tools.overCap) state.capAskedAt = turn;
    if (!reply.trim()) say("Sorry, I got stuck on that one. Could you say it another way?");
    state.justAsked = decision.mode === 'ask' || reply.trim().endsWith('?');
  }
}

function previewText(p: PreviewView, state: GenieState): string {
  const { cart } = p;
  const late = state.limits.maxEta && cart.eta_minutes! > state.limits.maxEta ? `Heads up: it takes about ${cart.eta_minutes} minutes, longer than the ${state.limits.maxEta} you asked for.` : '';
  const over = cart.over_budget_by > 0 && !cart.needs_second_confirmation ? `That's ₹${cart.over_budget_by} over your usual ₹${cart.default_budget}.` : '';
  const big = cart.needs_second_confirmation ? `It's a big order, so I'll check with you twice.` : '';
  const unknown = cart.warnings.filter((w) => w.startsWith('Twiggy has no data')).join(' ');
  return [
    `${cart.items.map((i) => `${i.quantity} × ${i.name}`).join(', ')} from ${cart.restaurant!.name}. Total ₹${cart.total}, about ${cart.eta_minutes} minutes.`,
    [late, over, big, unknown].filter(Boolean).join(' '),
    'Shall I place this order?',
  ].filter(Boolean).join('\n\n');
}

const words = new WeakMap<Ctx, Promise<string[]>>();
function vocabulary(ctx: Ctx) {
  let v = words.get(ctx);
  if (!v) {
    v = ctx.db.query<{ w: string }>('SELECT DISTINCT name AS w FROM dishes UNION SELECT DISTINCT cuisine FROM restaurants').then((r) => buildVocabulary(r.map((x) => x.w)));
    words.set(ctx, v);
  }
  return v;
}

function clock() {
  const m = istMinutes();
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')} IST`;
}
