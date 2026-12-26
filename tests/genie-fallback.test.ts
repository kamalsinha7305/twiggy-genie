import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../server/src/config.ts';
import { describeLlm, modelOrder } from '../server/src/genie/llm.ts';
import { plainSearch, quantityEdit } from '../server/src/genie/intent.ts';
import { retryAfterMs, withBackups } from '../server/src/genie/resilient.ts';
import { addAndPreview, app, prompts, user } from './genie-harness.ts';

const DOSA = 'D0001'; // Chaat Hub 1, Bengaluru, safe for the default user
const auth = (token: string) => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${token}` });

describe('switching models', () => {
  type Behaviour = 'ok' | 'silent' | 'breaks' | number;
  const fake = (modelId: string, behaviour: { now: Behaviour }) => new MockLanguageModelV4({
    modelId,
    doStream: async () => {
      const b = behaviour.now;
      if (typeof b === 'number') throw Object.assign(new Error('refused'), { statusCode: b });
      if (b === 'silent') return new Promise<never>(() => {});
      return { stream: simulateReadableStream({ chunks: [{ type: 'stream-start', warnings: [] }, { type: 'text-start', id: '1' }, { type: 'text-delta', id: '1', delta: modelId }, ...(b === 'breaks' ? [{ type: 'error', error: new Error('cut off') }] : [{ type: 'text-end', id: '1' }])] as any }) };
    },
  });
  const read = async (m: ReturnType<typeof withBackups>) => {
    const parts: any[] = [];
    for await (const p of (await m.doStream({ prompt: [] } as any)).stream as any) parts.push(p);
    return { text: parts.filter((p) => p.type === 'text-delta').map((p) => p.delta).join(''), answeredBy: parts.find((p) => p.type === 'response-metadata')?.modelId, error: parts.find((p) => p.type === 'error')?.error };
  };
  const setup = (a: Behaviour, b: Behaviour) => {
    const [first, second] = [{ now: a }, { now: b }];
    const [m1, m2] = [fake('first', first), fake('second', second)];
    return { first, second, m1, m2, both: withBackups([m1, m2] as any, { timeoutMs: 400, hedgeMs: 60 }) };
  };

  it.each([[429], [503], ['silent' as const]])('goes to the backup when the first model gives %s, and lets the first rest', async (problem) => {
    const s = setup(problem, 'ok');
    expect(await read(s.both)).toMatchObject({ text: 'second', answeredBy: 'second' });
    await read(s.both);
    expect(s.m1.doStreamCalls).toHaveLength(1);
    expect(s.m2.doStreamCalls).toHaveLength(2);
  });
  it('tries everything again when all models are resting', async () => {
    const s = setup(503, 429);
    await expect(read(s.both)).rejects.toMatchObject({ statusCode: 429 });
    s.first.now = 'ok';
    expect((await read(s.both)).text).toBe('first');
  });
  it('starts a second model after a short silence instead of waiting for the time limit', async () => {
    const s = setup('silent', 'ok');
    const started = performance.now();
    await read(s.both);
    expect(performance.now() - started).toBeLessThan(300);
  });
  it('still waits for a slow model when the backup fails', async () => {
    const slow = new MockLanguageModelV4({ modelId: 'slow', doStream: async () => {
      await new Promise((r) => setTimeout(r, 150));
      return { stream: simulateReadableStream({ chunks: [{ type: 'text-delta', id: '1', delta: 'slow' }] as any }) };
    } });
    expect((await read(withBackups([slow, fake('second', { now: 503 })] as any, { timeoutMs: 400, hedgeMs: 40 }))).text).toBe('slow');
  });
  it('reads when to retry from the provider', () => {
    expect(retryAfterMs('Please retry in 57.93s.')).toBe(57930);
    expect(retryAfterMs('Please retry in 234.2ms.')).toBe(235);
    expect(retryAfterMs('Please try again in 1m2.5s. Need more')).toBe(62500);
    expect(retryAfterMs('Please try again in 7m')).toBe(420000);
    expect(retryAfterMs('high demand, try again later')).toBeUndefined();
  });
  it('waits for a limit that ends soon instead of failing', async () => {
    const limited = (modelId: string, ready: number) => new MockLanguageModelV4({ modelId, doStream: async () => {
      if (Date.now() < ready) throw Object.assign(new Error(`Please retry in ${ready - Date.now()}ms.`), { statusCode: 429 });
      return { stream: simulateReadableStream({ chunks: [{ type: 'text-delta', id: '1', delta: modelId }] as any }) };
    } });
    const now = Date.now();
    const both = withBackups([limited('later', now + 30_000), limited('soon', now + 150)] as any, { timeoutMs: 400, hedgeMs: 60 });
    expect((await read(both)).text).toBe('soon');
  });
  it('stops everything when the user leaves', async () => {
    const s = setup('silent', 'silent');
    const leave = new AbortController();
    const call = s.both.doStream({ prompt: [], abortSignal: leave.signal } as any);
    leave.abort();
    await expect(call).rejects.toThrow();
    expect(s.m2.doStreamCalls).toHaveLength(0);
  });
  it('does not switch once a reply has started', async () => {
    const s = setup('breaks', 'ok');
    expect(await read(s.both)).toMatchObject({ text: 'first', error: { message: 'cut off' } });
    expect(s.m2.doStreamCalls).toHaveLength(0);
  });
  it('tries a lone model twice', async () => {
    const m = fake('only', { now: 503 });
    await expect(read(withBackups([m] as any, { timeoutMs: 150, retryDelayMs: 1 }))).rejects.toThrow();
    expect(m.doStreamCalls).toHaveLength(2);
  });
});

describe('choosing providers', () => {
  const order = (env: Record<string, string>) => {
    for (const k of ['GEMINI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY', 'GROQ_API_KEY']) vi.stubEnv(k, env[k] ?? '');
    const config = loadConfig(env);
    const status = describeLlm(config);
    const list = modelOrder(config).map((m) => m.model);
    vi.unstubAllEnvs();
    return { status, list };
  };
  const GROQ = 'openai/gpt-oss-120b';
  it('puts the other provider ahead of a second model from the same one', () => {
    expect(order({ LLM_PROVIDER: 'google,groq', GEMINI_API_KEY: 'x', GROQ_API_KEY: 'x' }).list).toEqual(['gemini-3.8-flash', GROQ, 'gemini-3.6-flash', 'gemini-3.5-flash-lite']);
  });
  it('applies LLM_MODEL and LLM_BACKUP_MODELS to the first provider only', () => {
    expect(order({ LLM_PROVIDER: 'google, groq', LLM_MODEL: 'gemini-3.5-flash-lite', LLM_BACKUP_MODELS: 'none', GEMINI_API_KEY: 'x', GROQ_API_KEY: 'x' }).list).toEqual(['gemini-3.5-flash-lite', GROQ]);
  });
  it('never uses a key whose provider was not listed', () => {
    expect(order({ LLM_PROVIDER: 'google', GEMINI_API_KEY: 'x', GROQ_API_KEY: 'x' }).list).not.toContain(GROQ);
    expect(order({ LLM_PROVIDER: '', GROQ_API_KEY: 'x' }).status.ready).toBe(false);
  });
  it('skips a listed provider that has no key', () => {
    expect(order({ LLM_PROVIDER: 'google,groq', LLM_MODEL: 'gemini-3.6-flash', GROQ_API_KEY: 'x' })).toMatchObject({ status: { ready: true, provider: 'groq', model: GROQ }, list: [GROQ] });
  });
});

describe('when no model answers', () => {
  it('shows what the search found', async () => {
    const u = await user();
    const r = await u.say('something spicy under 300', [{ calls: [['search_restaurants', { min_spice: 3 }]] }, { fail: 429 }]);
    expect(r.error).toBeUndefined();
    expect(r.done).toMatchObject({ degraded: true, awaiting_confirmation: false });
    expect(r.text).toMatch(/fit what you asked for[\s\S]*₹\d+[\s\S]*Which one should I add\?$/);
  });
  it('previews a cart it had already filled, and a yes still orders it', async () => {
    const u = await user();
    const r = await u.say('a mysore masala dosa', [{ calls: [['add_to_cart', { dish_id: DOSA }]] }, { fail: 503 }]);
    expect(r.done).toMatchObject({ degraded: true, awaiting_confirmation: true });
    expect(await u.orders()).toHaveLength(0);
    await u.say('yes');
    expect(await u.orders()).toHaveLength(1);
  });
  it('still asks its one question', async () => {
    const r = await (await user()).say('something nice', [{ fail: 503 }]);
    expect(r.text.match(/\?/g)).toHaveLength(1);
  });
  it('searches by itself for a plain request, within every limit', async () => {
    const u = await user();
    const r = await u.say('CAN YOU SEARCH FOR A SPICY DOSA UNDER 300', [{ fail: 429 }]);
    expect(r.error).toBeUndefined();
    expect(r.tools).toEqual(['code:search_restaurants']);
    expect(r.events.find((e) => e.type === 'tool-start').args).toMatchObject({ query: 'dosa', min_spice: 3, max_price: 300 });
    const dishes = r.events.find((e) => e.type === 'tool-end').dishes;
    expect(dishes.length).toBeGreaterThan(0);
    expect(dishes.every((d: any) => d.price <= 300 && d.spice_level >= 3 && /dosa/i.test(d.name))).toBe(true);
    expect(await u.orders()).toHaveLength(0);
  });
  it.each(['cancel my order', 'swap the paneer', 'whatever Spice House 7 recommends'])('does not search for "%s"', (text) => {
    expect(plainSearch(text, ['dosa', 'paneer', 'biryani'])).toBeNull();
  });
  it('reads the food out of a message', () => {
    expect(plainSearch('OK ORDER BIRYANI UNDER, 1000', ['dosa', 'paneer', 'biryani'])).toEqual({ query: 'biryani' });
    expect(plainSearch('something mild with paneer', ['dosa', 'paneer', 'biryani'])).toEqual({ query: 'paneer', max_spice: 2 });
  });
  it.each([[429, 'LLM_LIMIT'], [503, 'LLM_BUSY'], [400, 'LLM_REFUSED']])('says why when there is nothing to show: %i', async (status, code) => {
    expect((await (await user()).say('hello', [{ fail: status }])).error).toMatchObject({ code, message: expect.stringContaining('Nothing was ordered') });
  });
});

describe('messages with one meaning', () => {
  it('changes the quantity of the only dish without a model, then asks again', async () => {
    const u = await user();
    await u.say('a mysore masala dosa', addAndPreview(DOSA));
    prompts.length = 0;
    const r = await u.say('make it two');
    expect(r.tools).toEqual(['code:update_cart_item', 'code:preview_order']);
    expect(r.text).toMatch(/2 × Mysore Masala Dosa[\s\S]*Shall I place this order\?/);
    expect(prompts).toHaveLength(0);
    expect(await u.orders()).toHaveLength(0);
    await u.say('yes');
    expect((await u.orders())[0].items[0].quantity).toBe(2);
  });
  it('asks one fixed question when there is nothing to change', async () => {
    const r = await (await user()).say('make it two');
    expect(r.text).toMatch(/^[^?]*\?$/);
    expect(prompts).toHaveLength(0);
  });
  it('shows the bill again for a yes whose preview was lost, and orders only after the next yes', async () => {
    const u = await user();
    await u.say('a mysore masala dosa', addAndPreview(DOSA));
    await u.say('hello', [{ fail: 429 }]);
    expect((await u.say('yes')).text).toMatch(/Shall I place this order\?/);
    expect(await u.orders()).toHaveLength(0);
    await u.say('yes');
    expect(await u.orders()).toHaveLength(1);
  });
  it.each([['make it two', 2], ['Okay, make it 3 please', 3], ['change it to four', 4]])('reads "%s"', (text, n) => expect(quantityEdit(text)).toBe(n));
  it.each(['make it two and add a naan', 'make it spicy', 'make it 50', 'make two dosas'])('leaves "%s" to the model', (text) => expect(quantityEdit(text)).toBeNull());
});

describe('buttons', () => {
  async function tapper() {
    const token = await app.evalToken({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 });
    const send = async (message: string, action?: object) => {
      const res = await fetch(`${app.url}/api/chat`, { method: 'POST', headers: auth(token), body: JSON.stringify({ message, action }) });
      const raw = await res.text();
      const events = raw.split('\n\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));
      return { status: res.status, text: events.filter((e) => e.type === 'text').map((e) => e.delta).join(''), done: events.find((e) => e.type === 'done') };
    };
    const get = async (path: string) => (await app.http('GET', path, undefined, auth(token))).body;
    return { send, get };
  }

  it('adds, previews and orders without calling a model', async () => {
    const t = await tapper();
    expect((await t.send('Add it', { type: 'add', dish_id: DOSA })).done).toMatchObject({ awaiting_confirmation: true, usage: { models: [] } });
    expect((await t.send('Show me the bill', { type: 'preview' })).text).toMatch(/₹343[\s\S]*Shall I place this order\?/);
    await t.send('Yes');
    expect((await t.get('/api/orders')).orders).toHaveLength(1);
    expect(prompts).toHaveLength(0);
  });
  it('keeps the guardrails', async () => {
    const t = await tapper();
    expect((await t.send('Add it', { type: 'add', dish_id: 'D0010' })).text).toMatch(/peanut/i);
    expect((await t.get('/api/cart')).items).toHaveLength(0);
  });
  it('asks before replacing a cart from another restaurant', async () => {
    const t = await tapper();
    await t.send('Add it', { type: 'add', dish_id: DOSA });
    const r = await t.send('Add it', { type: 'add', dish_id: 'D0153' });
    expect(r.text).toMatch(/another restaurant[\s\S]*\?$/);
    expect((await t.get('/api/cart')).items.map((i: any) => i.dish_id)).toEqual([DOSA]);
    await t.send('yes');
    expect((await t.get('/api/cart')).items.map((i: any) => i.dish_id)).toEqual(['D0153']);
    expect((await t.get('/api/orders')).orders).toHaveLength(0);
  });
  it('has no button that orders', async () => {
    expect((await (await tapper()).send('x', { type: 'place', confirmation_id: 'x' })).status).toBe(400);
  });
});
