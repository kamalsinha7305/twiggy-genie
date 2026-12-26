export interface Profile { name: string; diet: string; allergens: string[]; untracked_allergens: string[]; city: string; address: string; default_budget: number }
export interface Usual { dish_id: string; name: string; restaurant: string; price: number; times_ordered: number; can_order: boolean }
export interface Me { profile: Profile; usuals: Usual[]; suggestions: { slot: string; ideas: string[] } }
export interface CartItem { dish_id: string; name: string; quantity: number; unit_price: number; line_total: number; veg_type: string }
export interface Cart { restaurant: { name: string } | null; items: CartItem[]; item_count: number; total: number; eta_minutes: number | null; warnings: string[] }
export type Status = 'PLACED' | 'ACCEPTED' | 'PREPARING' | 'OUT_FOR_DELIVERY' | 'DELIVERED' | 'CANCELLED';
export interface Order {
  order_id: string; status: Status; status_text: string; restaurant: { name: string }; items: { name: string; quantity: number; unit_price: number }[];
  total: number; deliver_to: string; eta_minutes: number; placed_at: string; can_cancel: boolean; timeline: { status: Status; at: string }[];
}
export interface Step { id: string; tool: string; args: Record<string, unknown>; by: 'model' | 'code'; ok?: boolean; summary?: string; ms?: number }
export interface DishCard { dish_id: string; name: string; price: number; restaurant: string; rating: number; eta_minutes: number; spice_level: number; veg_type: string }
export interface Meta { cities: Record<string, string[]>; allergens: string[]; diets: string[]; llm: { ready: boolean; problem?: string } }
export interface McpToken { id: string; label: string; created_at: string }

export class ApiError extends Error {
  constructor(readonly code: string, message: string, readonly status: number) { super(message); }
}

export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, { method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
  } catch {
    throw new ApiError('OFFLINE', 'Twiggy is not reachable. Check your connection.', 0);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(data.error?.code ?? 'ERROR', data.error?.message ?? 'Something went wrong.', res.status);
  return data as T;
}

export type ChatEvent =
  | { type: 'decision'; mode: 'ask' | 'act'; reason: string }
  | ({ type: 'tool-start' } & Step)
  | ({ type: 'tool-end'; dishes: DishCard[] } & Step)
  | { type: 'cart'; cart: Cart }
  | { type: 'preview'; stage: 1 | 2 }
  | { type: 'order'; order: Order }
  | { type: 'text'; delta: string }
  | { type: 'done'; awaiting_confirmation: boolean; stage: number | null }
  | { type: 'error'; error: { code: string; message: string } };

/** What a button means, so the server can do it without asking the language model. */
export type ChatAction = { type: 'preview' } | { type: 'add'; dish_id: string };

/** POST that answers with Server-Sent Events. */
export async function streamChat(message: string, onEvent: (e: ChatEvent) => void, action?: ChatAction) {
  const res = await fetch('/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message, action }) });
  if (!res.ok || !res.body) {
    const data = await res.json().catch(() => ({}));
    throw new ApiError(data.error?.code ?? 'ERROR', data.error?.message ?? 'Genie could not answer.', res.status);
  }
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    buffer += value;
    const parts = buffer.split('\n\n');
    buffer = parts.pop()!;
    for (const p of parts) if (p.startsWith('data: ')) onEvent(JSON.parse(p.slice(6)));
  }
}
