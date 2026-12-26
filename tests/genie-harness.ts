import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { afterAll, beforeAll, beforeEach } from 'vitest';
import { startApp, type App } from './helpers.ts';

/**
 * Genie with a scripted model, so these tests cover the code around the model: what it is allowed to do,
 * what it can see, and what happens when it misbehaves. How well a real model chooses is measured in evals/.
 */
export type Step = { text?: string; calls?: [string, object][]; /** The model call fails with this HTTP status. */ fail?: number };
let script: Step[] = [];
/** Every request the model received, newest last. */
export const prompts: any[] = [];
export const model = new MockLanguageModelV4({
  doStream: async (options: any) => {
    prompts.push(options);
    const step = script.shift() ?? { text: '(script ended)' };
    if (step.fail) throw Object.assign(new Error('scripted failure'), { statusCode: step.fail });
    let n = 0;
    return {
      stream: simulateReadableStream({
        chunks: [
          { type: 'stream-start', warnings: [] },
          ...(step.text ? [{ type: 'text-start', id: 'x' }, { type: 'text-delta', id: 'x', delta: step.text }, { type: 'text-end', id: 'x' }] : []),
          ...(step.calls ?? []).map(([toolName, input]) => ({ type: 'tool-call', toolCallId: `c${prompts.length}-${n++}`, toolName, input: JSON.stringify(input) })),
          { type: 'finish', finishReason: { unified: step.calls ? 'tool-calls' : 'stop', raw: undefined }, usage: { inputTokens: { total: 100, noCache: 100, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 10, text: 10, reasoning: undefined } } },
        ] as any,
      }),
    };
  },
});

export let app: App;
beforeAll(async () => { app = await startApp({}, model); });
afterAll(() => app.stop());
beforeEach(() => { script = []; prompts.length = 0; });

export const VEG = { diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 };
export async function user(profile: object = VEG) {
  const token = await app.evalToken(profile);
  const mcp = await app.connect(token);
  const say = async (message: string, steps: Step[] = []) => {
    script = steps;
    const res = await fetch(`${app.url}/api/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ message }) });
    const events = (await res.text()).split('\n\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));
    return {
      events,
      text: events.filter((e) => e.type === 'text').map((e) => e.delta).join(''),
      tools: events.filter((e) => e.type === 'tool-end').map((e) => `${e.by}:${e.tool}${e.ok ? '' : '!'}`),
      done: events.find((e) => e.type === 'done'),
      error: events.find((e) => e.type === 'error')?.error,
    };
  };
  const orders = async () => (await app.http('GET', '/api/orders', undefined, { Authorization: `Bearer ${token}` })).body.orders as any[];
  return { say, mcp, orders };
}
export const addAndPreview = (dish_id: string, quantity = 1): Step[] => [{ calls: [['add_to_cart', { dish_id, quantity }], ['preview_order', {}]] }];
