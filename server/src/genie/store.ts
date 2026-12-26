import type { ModelMessage } from 'ai';
import type { Ctx } from '../context.ts';
import type { Queryable } from '../db/client.ts';
import type { Limits } from './intent.ts';

export interface GenieState {
  turn: number;
  /** The confirmation id lives here, in the database, and never in a prompt. */
  pending: { confirmationId: string; turn: number; stage: 1 | 2; total: number } | null;
  limits: Limits;
  /** The last reply was a question about what to order. */
  justAsked: boolean;
  /** A preview was refused for going over the stated cap. A "yes" next turn lifts it. */
  capAskedAt: number | null;
  /** A tapped dish is from another restaurant. A "yes" next turn starts a new cart with it. */
  swap: { dishId: string; turn: number } | null;
}
export const freshState = (): GenieState => ({ turn: 0, pending: null, limits: { allergens: [] }, justAsked: false, capAskedAt: null, swap: null });

export interface TraceStep {
  id: string;
  tool: string;
  args: Record<string, unknown>;
  ok: boolean;
  summary: string;
  ms: number;
  /** Who made the call: the model, or Genie's own code. */
  by: 'model' | 'code';
}
export interface TurnRow { user_text: string; assistant_text: string; model_messages: ModelMessage[]; trace: TraceStep[] }

export async function loadConversation(ctx: Ctx, userId: string) {
  await ctx.db.query('INSERT INTO conversations (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [userId]);
  const [row] = await ctx.db.query<{ state: Partial<GenieState> }>('SELECT state FROM conversations WHERE user_id=$1', [userId]);
  const turns = await ctx.db.query<TurnRow>(
    'SELECT user_text, assistant_text, model_messages, trace FROM chat_turns WHERE user_id=$1 ORDER BY id DESC LIMIT 8', [userId]);
  return { state: { ...freshState(), ...row?.state }, turns: turns.reverse() };
}

export const saveState = (ctx: Queryable | Ctx, userId: string, state: GenieState) =>
  ('db' in ctx ? ctx.db : ctx).query('UPDATE conversations SET state=$2::jsonb, updated_at=now() WHERE user_id=$1', [userId, JSON.stringify(state)]);

export async function saveTurn(ctx: Ctx, userId: string, state: GenieState, turn: TurnRow) {
  await ctx.db.tx(async (q) => {
    await saveState(q, userId, state);
    await q.query(
      'INSERT INTO chat_turns (user_id,user_text,assistant_text,model_messages,trace) VALUES ($1,$2,$3,$4::jsonb,$5::jsonb)',
      [userId, turn.user_text, turn.assistant_text, JSON.stringify(turn.model_messages), JSON.stringify(turn.trace)]);
  });
}

export const history = (ctx: Ctx, userId: string) =>
  ctx.db.query('SELECT id::int AS id, user_text, assistant_text, trace FROM (SELECT * FROM chat_turns WHERE user_id=$1 ORDER BY id DESC LIMIT 30) t ORDER BY id', [userId]);

export const resetConversation = (ctx: Ctx, userId: string) => ctx.db.query('DELETE FROM conversations WHERE user_id=$1', [userId]);

const FULL_TURNS = 3;
/** Recent turns keep their tool calls, so "the second one" still works. Older turns are text only, to save tokens. */
export function toModelMessages(turns: TurnRow[]): ModelMessage[] {
  return turns.flatMap((t, i): ModelMessage[] => {
    const user: ModelMessage = { role: 'user', content: t.user_text };
    if (i >= turns.length - FULL_TURNS && t.model_messages.length) return [user, ...t.model_messages];
    return [user, { role: 'assistant', content: t.assistant_text || '(no reply)' }];
  });
}
