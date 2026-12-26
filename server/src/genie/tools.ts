import { dynamicTool, jsonSchema, type ToolSet } from 'ai';
import { stricterDiet } from '../domain/allergens.ts';
import type { Diet } from '../domain/types.ts';
import type { Limits } from './intent.ts';
import type { McpConnection, ToolResult } from './mcp-client.ts';
import type { TraceStep } from './store.ts';

type Json = Record<string, unknown>;
export interface DishCard { dish_id: string; name: string; price: number; restaurant: string; rating: number; eta_minutes: number; spice_level: number; veg_type: string }
export type Emit = (event: Json & { type: string }) => void;

/** Only code can order. The model is not given this tool at all. */
const HIDDEN_FROM_MODEL = new Set(['place_order']);
const TAKES_LIMITS = new Set(['search_restaurants', 'get_menu', 'add_to_cart', 'preview_order']);

/** Everything Genie calls goes through here, whether the model or the code asked for it. */
export class ToolRunner {
  readonly trace: TraceStep[] = [];
  preview: { confirmationId: string; view: Json } | null = null;
  cartChanged = false;
  overCap = false;
  /** Dishes from the last search, and whether they match or are only alternatives. */
  found: { dishes: DishCard[]; exact: boolean } | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly mcp: McpConnection, private readonly limits: Limits, private readonly emit: Emit) {}

  /** One at a time, in order: a model may ask for add_to_cart and preview_order in the same breath. */
  run(name: string, args: Json, by: TraceStep['by']): Promise<ToolResult> {
    const next = this.queue.then(() => this.execute(name, args, by));
    this.queue = next.catch(() => {});
    return next;
  }

  private async execute(name: string, rawArgs: Json, by: TraceStep['by']): Promise<ToolResult> {
    const args = this.applyLimits(name, rawArgs);
    const id = `t${this.trace.length + 1}`;
    const shown = name === 'place_order' ? { confirmation_id: '(held by Genie)' } : args;
    this.emit({ type: 'tool-start', id, tool: name, args: shown, by });
    const started = performance.now();
    let result: ToolResult;
    try {
      result = await this.mcp.call(name, args);
    } catch (err) {
      result = { ok: false, error: { code: 'UNREACHABLE', message: (err as Error).message.slice(0, 200) } };
    }
    if (result.ok) this.observe(name, result.data);
    else if (result.error.code === 'OVER_REQUESTED_BUDGET') this.overCap = true;
    const step: TraceStep = { id, tool: name, args: shown, ok: result.ok, summary: summarise(name, result), ms: Math.round(performance.now() - started), by };
    this.trace.push(step);
    this.emit({ type: 'tool-end', ...step, dishes: result.ok ? dishCards(name, result.data) : [] });
    return result;
  }

  /** Adds what the user said in chat to each call. Limits can only get tighter, whatever the model passes. */
  private applyLimits(name: string, args: Json): Json {
    if (!TAKES_LIMITS.has(name)) return args;
    const { limits } = this;
    const out: Json = { ...args };
    if (limits.allergens.length) {
      const passed = Array.isArray(args.exclude_allergens) ? (args.exclude_allergens as string[]) : [];
      out.exclude_allergens = [...new Set([...passed, ...limits.allergens])];
    }
    if (limits.diet) out.diet = args.diet ? stricterDiet(args.diet as Diet, limits.diet) : limits.diet;
    const atMost = (key: string, cap: number) => {
      out[key] = typeof args[key] === 'number' ? Math.min(args[key] as number, cap) : cap;
    };
    if (name === 'search_restaurants') {
      if (limits.cap) atMost('max_price', limits.cap.amount);
      if (limits.maxEta) atMost('max_eta_minutes', limits.maxEta);
    }
    if (name === 'preview_order' && limits.cap?.scope === 'total') atMost('max_total', limits.cap.amount);
    return out;
  }

  private observe(name: string, data: Json) {
    if (name === 'search_restaurants') this.found = { dishes: dishCards(name, data), exact: (data.restaurants as unknown[]).length > 0 };
    if (name === 'add_to_cart' || name === 'update_cart_item') {
      this.cartChanged = true;
      this.preview = null; // the server has just invalidated it too
      this.emit({ type: 'cart', cart: data });
    }
    if (name === 'preview_order') {
      const { confirmation_id: confirmationId, ...view } = data;
      this.preview = { confirmationId: confirmationId as string, view };
    }
  }

  async modelTools(): Promise<ToolSet> {
    const tools: ToolSet = {};
    for (const t of await this.mcp.listTools()) {
      if (HIDDEN_FROM_MODEL.has(t.name)) continue;
      tools[t.name] = dynamicTool({
        description: t.description ?? '',
        inputSchema: jsonSchema(t.inputSchema as never),
        execute: async (input) => forModel(t.name, await this.run(t.name, (input ?? {}) as Json, 'model')),
      });
    }
    return tools;
  }
}

/** What the model may read: no confirmation id, and no text written by restaurants beyond names. */
function forModel(name: string, result: ToolResult): Json {
  if (!result.ok) return { error: result.error };
  if (name === 'preview_order') return { ok: true, note: 'The app is showing the preview and asking the user to confirm. Stop here.' };
  return withoutKeys(result.data, new Set(['description', 'open_hours', 'price_band', 'confirmation_id'])) as Json;
}
function withoutKeys(value: unknown, drop: Set<string>): unknown {
  if (Array.isArray(value)) return value.map((v) => withoutKeys(v, drop));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).filter(([k]) => !drop.has(k)).map(([k, v]) => [k, withoutKeys(v, drop)]));
  }
  return value;
}

type Hit = { name: string; dishes: DishCard[] };
function dishCards(name: string, data: Json): DishCard[] {
  if (name !== 'search_restaurants') return [];
  const main = data.restaurants as Hit[];
  const hits = main.length ? main : (data.alternatives as { restaurants: Hit[] } | null)?.restaurants ?? [];
  return hits.flatMap((r) => r.dishes.slice(0, 2).map((d) => ({
    dish_id: d.dish_id, name: d.name, price: d.price, restaurant: r.name, rating: d.rating, eta_minutes: d.eta_minutes, spice_level: d.spice_level, veg_type: d.veg_type,
  }))).slice(0, 6);
}

/** One readable line per tool call, for the trace. */
function summarise(name: string, r: ToolResult): string {
  if (!r.ok) return r.error.message;
  const d = r.data as any;
  switch (name) {
    case 'search_restaurants': {
      const why: Record<string, string> = { allergen: 'with your allergens', diet: 'outside your diet', closed: 'from closed restaurants' };
      const hidden = Object.entries(d.filtered_out as Record<string, number>).filter(([k, n]) => n > 0 && why[k]).map(([k, n]) => `${n} ${why[k]}`);
      const tail = hidden.length ? `; hid ${hidden.join(', ')}` : '';
      return d.matching_dishes ? `${d.matching_dishes} dishes fit${tail}` : `Nothing fits${tail}${d.alternatives ? '; found alternatives' : ''}`;
    }
    case 'get_menu': return `${d.restaurant.name}: ${d.dishes.filter((x: { can_order: boolean }) => x.can_order).length} of ${d.dishes.length} dishes suit you`;
    case 'add_to_cart': case 'update_cart_item': case 'view_cart':
      return d.items.length ? `${d.item_count} item${d.item_count === 1 ? '' : 's'}, ₹${d.total}` : 'Cart is empty';
    case 'preview_order': return `₹${d.cart.total}, about ${d.cart.eta_minutes} min. Waiting for your yes`;
    case 'place_order': return `${d.order_id} placed, ₹${d.total}`;
    case 'track_order': case 'cancel_order': return `${d.order_id}: ${d.status.toLowerCase().replaceAll('_', ' ')}`;
    case 'get_my_profile': return `${d.diet}, ${d.allergens.length ? `avoids ${d.allergens.join(', ')}` : 'no allergens'}`;
    default: return 'Done';
  }
}
