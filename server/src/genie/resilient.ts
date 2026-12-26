import type { LanguageModel } from 'ai';

type Model = Extract<LanguageModel, { specificationVersion: 'v4' }>;
type CallOptions = Parameters<Model['doStream']>[0];
type StreamResult = Awaited<ReturnType<Model['doStream']>>;
type Part = StreamResult['stream'] extends ReadableStream<infer P> ? P : never;

/** Why a model did not answer: over its quota, overloaded or silent, or it rejected the request (wrong key, unknown model). */
export type FailureKind = 'limit' | 'busy' | 'refused';

const BUSY_MS = 60_000;
const DAILY_LIMIT_MS = 60 * 60_000;

export function failureKind(err: unknown): FailureKind {
  const status = (err as { statusCode?: number })?.statusCode;
  if (status === 429) return 'limit';
  return status !== undefined && status >= 400 && status < 500 && status !== 408 ? 'refused' : 'busy';
}

/**
 * One model made of several. Each step of a turn goes to the first model that answers, so a busy or
 * rate-limited model costs a few seconds instead of the whole turn, and tool calls already made are kept.
 * A model that failed is skipped for a while. Once a reply has started, it stays with the model that began it.
 */
export function withBackups(models: Model[], opts: { timeoutMs: number; retryDelayMs?: number }): Model {
  const restingUntil = new Map<string, number>();

  async function doStream(options: CallOptions): Promise<StreamResult> {
    const rested = models.filter((m) => (restingUntil.get(m.modelId) ?? 0) <= Date.now());
    const order = rested.length ? rested : models;
    const attempts = order.length > 1 ? order : [order[0]!, order[0]!];
    let failure: unknown;
    for (const [i, model] of attempts.entries()) {
      if (i > 0 && model === attempts[i - 1]) await new Promise((r) => setTimeout(r, opts.retryDelayMs ?? 1500));
      try {
        const started = await open(model, options, opts.timeoutMs);
        restingUntil.delete(model.modelId);
        return started;
      } catch (err) {
        if (options.abortSignal?.aborted) throw err;
        failure = err;
        const kind = failureKind(err);
        const detail = `${(err as Error)?.message ?? err} ${(err as { responseBody?: string })?.responseBody ?? ''}`;
        console.error(`[genie] ${model.modelId} did not answer (${kind}, status ${(err as { statusCode?: number })?.statusCode ?? 'none'}): ${detail.replace(/\s+/g, ' ').slice(0, 300)}`);
        if (kind === 'refused') continue;
        restingUntil.set(model.modelId, Date.now() + (kind === 'limit' && /per\s?day/i.test(detail) ? DAILY_LIMIT_MS : BUSY_MS));
      }
    }
    throw failure;
  }

  const first = models[0]!;
  return { specificationVersion: 'v4', provider: first.provider, modelId: first.modelId, supportedUrls: first.supportedUrls, doGenerate: (o) => first.doGenerate(o), doStream };
}

const isContent = (p: Part) => !['stream-start', 'response-metadata', 'raw'].includes(p.type);

/** Starts a reply and waits for its first real content. Silence longer than `timeoutMs`, then or later, is a failure. */
async function open(model: Model, options: CallOptions, timeoutMs: number): Promise<StreamResult> {
  const stop = new AbortController();
  const abortSignal = options.abortSignal ? AbortSignal.any([options.abortSignal, stop.signal]) : stop.signal;
  const inTime = async <T>(started: PromiseLike<T>): Promise<T> => {
    const work = Promise.resolve(started);
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error(`no answer within ${timeoutMs / 1000} s`);
        stop.abort(err);
        reject(err);
      }, timeoutMs);
    });
    work.catch(() => {}); // it may still fail after losing the race
    try { return await Promise.race([work, late]); } finally { clearTimeout(timer); }
  };

  const result = await inTime(model.doStream({ ...options, abortSignal }));
  const reader = result.stream.getReader();
  const head: Part[] = [];
  for (;;) {
    const { done, value } = await inTime(reader.read());
    if (done) throw new Error('the reply was empty');
    if (value.type === 'error') throw value.error;
    head.push(value);
    if (isContent(value)) break;
  }
  // Names the model that really answered, so usage is priced correctly.
  head.splice(head.length - 1, 0, { type: 'response-metadata', modelId: model.modelId });

  const stream = new ReadableStream<Part>({
    start(c) { for (const p of head) c.enqueue(p); },
    async pull(c) {
      try {
        const { done, value } = await inTime(reader.read());
        if (done) c.close();
        else if (value.type !== 'response-metadata') c.enqueue(value);
        else c.enqueue({ ...value, modelId: model.modelId });
      } catch (error) {
        c.enqueue({ type: 'error', error });
        c.close();
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
  return { ...result, stream };
}
