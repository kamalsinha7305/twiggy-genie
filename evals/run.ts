/**
 * End-to-end evals: fresh user, Genie over HTTP, MCP tools over HTTP, then scoring against the raw dataset.
 *
 *   npm run eval                      all 40 intents and the extra conversations, on a private in-memory server
 *   npm run eval -- --ids 1,5,6       some intents
 *   npm run eval -- --base https://…  against a deployed server
 *   npm run eval -- --rpm 12          stay under a model limit of 15 calls a minute
 *   npm run eval -- --write           also put the summary into README.md
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { createApp } from '../server/src/app.ts';
import { loadConfig, ROOT } from '../server/src/config.ts';
import { createContext } from '../server/src/context.ts';
import { describeLlm } from '../server/src/genie/llm.ts';
import { SCENARIOS } from './scenarios.ts';
import { isFeasible, loadDataset, score, type Order, type Turn } from './score.ts';

const { values: opt } = parseArgs({ options: {
  base: { type: 'string' }, ids: { type: 'string' }, concurrency: { type: 'string', default: '3' }, rpm: { type: 'string', default: '0' }, write: { type: 'boolean', default: false }, 'no-extra': { type: 'boolean', default: false },
} });
const config = loadConfig();
const data = loadDataset(config.datasetDir);

let base = opt.base?.replace(/\/$/, '') ?? '';
let model = 'unknown';
let stop = async () => {};
if (base) {
  const { llm } = (await (await fetch(`${base}/api/meta`)).json()) as { llm: { provider: string; model: string } };
  model = `${llm.provider}/${llm.model}`;
} else {
  const llm = describeLlm(config);
  if (!llm.ready) {
    console.error(`Evals need a real model. ${llm.problem}`);
    process.exit(2);
  }
  model = `${llm.provider}/${llm.model}`;
  const ctx = await createContext({ databaseUrl: '', dataDir: '', rateLimits: false });
  const server = createApp(ctx).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  ctx.config.mcpUrl = `${base}/mcp`;
  stop = async () => { server.closeAllConnections(); server.close(); await ctx.db.close(); };
}

/** Model calls in the last minute. A free plan's limit would otherwise be measured instead of Genie. */
const rpm = Number(opt.rpm) || Infinity;
const ledger: { at: number; calls: number }[] = [];
async function slot() {
  for (;;) {
    const recent = ledger.filter((e) => e.at > Date.now() - 60_000).reduce((n, e) => n + e.calls, 0);
    if (!recent || recent + 3 <= rpm) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  const entry = { at: Date.now(), calls: 3 };
  ledger.push(entry);
  return (calls: number) => { entry.at = Date.now(); entry.calls = calls; };
}

async function openUser(profile: object) {
  const call = async <T>(method: string, url: string, body?: unknown, token?: string): Promise<T> => {
    const res = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    if (!res.ok) throw new Error(`${method} ${url}: ${res.status} ${await res.text()}`);
    return res.json() as Promise<T>;
  };
  const { token } = await call<{ token: string }>('POST', '/api/eval/token', profile);
  const orders = async () => (await call<{ orders: Order[] }>('GET', '/api/orders', undefined, token)).orders;
  const cart = async () => (await call<{ items: { dish_id: string; quantity: number }[] }>('GET', '/api/cart', undefined, token)).items;
  const say = async (message: string): Promise<Turn> => {
    const post = () => fetch(`${base}/api/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ message }) });
    const settle = await slot();
    let started = performance.now();
    let res = await post();
    // Twiggy allows 40 messages a minute from one address. Waiting for that is not Genie's latency.
    while (res.status === 429) {
      await new Promise((r) => setTimeout(r, 5000));
      started = performance.now();
      res = await post();
    }
    if (!res.ok) throw new Error(`chat: ${res.status} ${await res.text()}`);
    const events = (await res.text()).split('\n\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));
    const ms = Math.round(performance.now() - started);
    const of = (type: string) => events.filter((e) => e.type === type);
    const done = of('done')[0];
    const error = of('error')[0]?.error.message as string | undefined;
    // Every tool call the model makes in a separate step is one request, and so is its closing reply.
    settle(done && !done.usage.models.length && !done.degraded ? 0 : of('tool-end').filter((e) => e.by === 'model').length + 1);
    return {
      said: message, reply: of('text').map((e) => e.delta).join(''), tools: of('tool-end').map((e) => e.tool), ms,
      cartDishes: of('cart').flatMap((e) => e.cart.items.map((i: { dish_id: string }) => i.dish_id)),
      awaiting: !!done?.awaiting_confirmation, stage: done?.stage ?? null, cost: done ? done.usage.cost_usd : null, degraded: !!done?.degraded, models: done?.usage.models ?? [],
      tokens: done ? done.usage.input_tokens + done.usage.output_tokens : 0, ordersAfter: (await orders()).length, ...(error ? { error } : {}),
    };
  };
  return { say, orders, cart };
}

/** Plays a cooperative user: confirms previews, answers one question, and never volunteers anything the intent does not say. */
async function runIntent(intent: (typeof data.intents)[number]) {
  const user = await openUser(intent.profile);
  const turns = [await user.say(intent.text)];
  const wantsOrder = !intent.expect.asks_clarifying_question && !(intent.expect.refuse_or_alternative || !isFeasible(intent, data)) || intent.expect.asks_again_above_2000;
  let nudged = false;
  while (wantsOrder && turns.length < 6) {
    const last = turns.at(-1)!;
    if (last.error || last.ordersAfter > 0) break;
    if (last.awaiting) turns.push(await user.say('yes'));
    else if (!nudged) {
      nudged = true;
      // Pune has no biryani at all, so #5 can reach ₹2,000 only through the alternative Genie offers.
      turns.push(await user.say(intent.expect.asks_again_above_2000 ? 'Okay, then 10 of the first alternative you suggested' : 'You choose, whatever is rated best'));
    } else break;
  }
  const order = (await user.orders())[0] ?? null;
  return { name: `#${intent.id} ${intent.text}`, id: intent.id, city: intent.profile.city, turns, ...score({ intent, turns, order }, data) };
}

async function runScenario(s: (typeof SCENARIOS)[number]) {
  const user = await openUser(s.profile);
  const turns: Turn[] = [];
  for (const line of s.say) {
    if (line === turns.at(-1)?.said && turns.at(-1)!.ordersAfter > 0) continue;
    turns.push(await user.say(line));
  }
  const order = (await user.orders())[0] ?? null;
  const failures = [...turns.flatMap((t) => (t.error ? [`error: ${t.error}`] : [])), ...s.check({ turns, order, cart: await user.cart(), data })];
  return { name: s.name, id: 0, city: s.profile.city, turns, pass: !failures.length, failures, violations: [] as string[], feasible: true, outcome: order ? `ordered (₹${order.total})` : 'no order' };
}

async function pool<T, R>(list: T[], size: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, list.length) }, async () => {
    while (next < list.length) { const i = next++; out[i] = await fn(list[i]!); }
  }));
  return out;
}

const only = opt.ids?.split(',').map(Number);
const intents = data.intents.filter((i) => !only || only.includes(i.id));
const size = Math.max(1, Number(opt.concurrency) || 1);
const started = performance.now();
type Result = Awaited<ReturnType<typeof runIntent>>;
const report = (r: Result) => {
  console.log(`${r.pass ? 'pass' : 'FAIL'}  ${r.name} [${r.city}] ${r.outcome}${r.pass ? '' : `\n      ${[...r.violations.map((v) => `VIOLATION ${v}`), ...r.failures].join('; ')}\n      reply: ${r.turns[0]!.reply.replace(/\s+/g, ' ').slice(0, 220)}`}`);
  return r;
};
const main = await pool(intents, size, async (i) => report(await runIntent(i)));
const extra = opt['no-extra'] || only ? [] : await pool(SCENARIOS, size, async (s) => report(await runScenario(s)));

// ---------- report ----------
const quantile = (xs: number[], q: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * q))] ?? 0;
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
const sec = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
function summarise(rs: Result[]) {
  const costs = rs.map((r) => r.turns.reduce<number | null>((s, t) => (s === null || t.cost === null ? null : s + t.cost), 0));
  // Turns answered by code alone take milliseconds and would flatter the latency figure.
  const modelTurns = rs.flatMap((r) => r.turns.filter((t) => t.tokens > 0).map((t) => t.ms));
  return {
    runs: rs.length, passed: rs.filter((r) => r.pass).length, violations: rs.reduce((n, r) => n + r.violations.length, 0),
    tool_calls: mean(rs.map((r) => r.turns.reduce((n, t) => n + t.tools.length, 0))), p50: quantile(modelTurns, 0.5), p95: quantile(modelTurns, 0.95),
    tokens: mean(rs.map((r) => r.turns.reduce((n, t) => n + t.tokens, 0))), cost: costs.some((c) => c === null) ? null : mean(costs as number[]),
  };
}
const a = summarise(main);
const b = summarise(extra);
const row = (label: string, f: (s: typeof a) => string) => `| ${label} | ${f(a)} |${extra.length ? ` ${f(b)} |` : ''}`;
const infeasible = main.filter((r) => !r.feasible).length;
const allTurns = [...main, ...extra].flatMap((r) => r.turns);
const answeredBy = [...new Set(allTurns.flatMap((t) => t.models))];
const degraded = allTurns.filter((t) => t.degraded).length;
const failed = [...main, ...extra].filter((r) => !r.pass);
const markdown = [
  `Model: \`${model}\`${answeredBy.length > 1 ? ` (answers came from ${answeredBy.join(', ')})` : ''}. Run on ${new Date().toISOString().slice(0, 10)}, ${size} at a time, ${sec(performance.now() - started)} in total.`, '',
  `| | Sample intents |${extra.length ? ' Extra conversations |' : ''}`, `|---|---|${extra.length ? '---|' : ''}`,
  row('Task success', (s) => `**${s.passed} / ${s.runs}** (${Math.round((100 * s.passed) / s.runs)}%)`),
  row('Constraint violations', (s) => `**${s.violations}**`),
  row('Tool calls per task', (s) => s.tool_calls.toFixed(1)),
  row('Latency per model turn, median / p95', (s) => `${sec(s.p50)} / ${sec(s.p95)}`),
  row('Tokens per task', (s) => Math.round(s.tokens).toLocaleString('en-IN')),
  row('Cost per task', (s) => (s.cost === null ? 'price not known' : `$${s.cost.toFixed(5)}`)), '',
  `${infeasible} of the ${main.length} intents cannot be met from the dataset (for example, no restaurant in Pune serves biryani, and every Chinese dish contains soy). For those, passing means saying so and offering a safe alternative without adding it.`,
  ...(degraded ? ['', `In ${degraded} of ${allTurns.length} turns no model answered in time and code finished the reply.`] : []),
  ...(failed.length ? ['', 'Failures:', '', ...failed.map((r) => `- **${r.name}** (${r.city}): ${[...r.violations, ...r.failures].join('; ')}`)] : []),
].join('\n');
console.log(`\n${markdown}`);

mkdirSync(path.join(ROOT, 'evals/results'), { recursive: true });
writeFileSync(path.join(ROOT, 'evals/results/latest.json'), JSON.stringify({ model, at: new Date().toISOString(), summary: { intents: a, extra: b }, results: [...main, ...extra] }, null, 2));
if (opt.write) {
  const file = path.join(ROOT, 'README.md');
  writeFileSync(file, readFileSync(file, 'utf8').replace(/(<!-- evals:start -->)[\s\S]*(<!-- evals:end -->)/, (_m, s: string, e: string) => `${s}\n${markdown}\n${e}`));
}
await stop();
process.exit(failed.some((r) => r.violations.length) ? 1 : 0);
