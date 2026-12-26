import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { withBackups } from '../server/src/genie/resilient.ts';
import { app, prompts, user } from './genie-harness.ts';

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
    return { first, second, m1, m2, both: withBackups([m1, m2] as any, { timeoutMs: 150 }) };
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
  it.each([[429, 'LLM_LIMIT'], [503, 'LLM_BUSY'], [400, 'LLM_REFUSED']])('says why when there is nothing to show: %i', async (status, code) => {
    expect((await (await user()).say('dosa', [{ fail: status }])).error).toMatchObject({ code, message: expect.stringContaining('Nothing was ordered') });
  });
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
