import { Router } from 'express';
import type { LanguageModel } from 'ai';
import { z } from 'zod';
import type { Ctx } from '../context.ts';
import { AppError } from '../domain/errors.ts';
import { openSse } from '../http/sse.ts';
import { runTurn } from './agent.ts';
import { freshState, history, loadConversation, resetConversation } from './store.ts';

const ChatRequest = z.object({
  message: z.string().trim().min(1).max(1000),
  /** Set by buttons in the app, which know exactly what they want. The message is then only what the chat shows. */
  action: z.discriminatedUnion('type', [z.object({ type: z.literal('preview') }), z.object({ type: z.literal('add'), dish_id: z.string().min(1).max(20) })]).optional(),
});

export function chatRouter(ctx: Ctx & { model?: LanguageModel }) {
  const r = Router();
  const busy = new Set<string>();

  r.get('/history', async (_req, res) => {
    const id = res.locals.userId as string;
    const { state } = await loadConversation(ctx, id);
    const waiting = state.pending?.turn === state.turn;
    res.json({ turns: await history(ctx, id), awaiting_confirmation: waiting, stage: waiting ? state.pending!.stage : null });
  });

  r.post('/reset', async (_req, res) => {
    await resetConversation(ctx, res.locals.userId as string);
    res.json({ state: freshState() });
  });

  /** Server-Sent Events: decision, tool-start, tool-end, cart, preview, order, text, done or error. */
  r.post('/', async (req, res) => {
    const { message, action } = ChatRequest.parse(req.body);
    const id = res.locals.userId as string;
    if (busy.has(id)) throw new AppError('BUSY', 'Genie is still answering your last message.', 409);
    busy.add(id);
    const send = openSse(req, res);
    const abort = new AbortController();
    res.on('close', () => abort.abort());
    try {
      await runTurn(ctx, id, message, send, { signal: abort.signal, action, ...(ctx.model ? { model: ctx.model } : {}) });
    } catch (err) {
      const known = err instanceof AppError;
      if (!known && !abort.signal.aborted) console.error('[genie]', err);
      send({ type: 'error', error: known ? err.toJSON() : { code: 'INTERNAL', message: 'Something went wrong on our side. Check your orders before trying again.' } });
    } finally {
      busy.delete(id);
      res.end();
    }
  });
  return r;
}
