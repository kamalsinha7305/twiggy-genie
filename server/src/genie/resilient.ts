import type { LanguageModel } from 'ai';

type Model = Extract<LanguageModel, { specificationVersion: 'v4' }>;
type CallOptions = Parameters<Model['doStream']>[0];
type StreamResult = Awaited<ReturnType<Model['doStream']>>;
type Part = StreamResult['stream'] extends ReadableStream<infer P> ? P : never;

/** Why a model did not answer: over its quota, overloaded or silent, or it rejected the request (wrong key, unknown model). */
export type FailureKind = 'limit' | 'busy' | 'refused';

const REST_MS = 60_000;
const LONGEST_REST_MS = 15 * 60_000;
const DAILY_LIMIT_MS = 60 * 60_000;
/** If every model is over its limit but one frees up within this time, wait for it instead of failing. */
const WORTH_WAITING_MS = 12_000;

/** Reads "Please retry in 57.9s", "try again in 1m2.5s" or "retry in 234.2ms" from a rate-limit message. */
export function retryAfterMs(message: string): number | undefined {
  const m = /(?:retry|try again) in (?:(\d+)m(?!s))?(?:([\d.]+)(ms|s))?/i.exec(message);
  if (!m || (!m[1] && !m[2])) return undefined;
  return Math.ceil(Number(m[1] ?? 0) * 60_000 + Number(m[2] ?? 0) * (m[3] === 'ms' ? 1 : 1000));
}

export function failureKind(err: unknown): FailureKind {
  const status = (err as { statusCode?: number })?.statusCode;
  if (status === 429) return 'limit';
  return status !== undefined && status >= 400 && status < 500 && status !== 408 ? 'refused' : 'busy';
}

interface Options {
  /** Silence longer than this, before or during a reply, is a failure. */
  timeoutMs: number;
  /** After this much silence the next model is started as well, and the first to answer wins. */
  hedgeMs?: number;
  retryDelayMs?: number;
}

/**
 * One model made of several. Each step of a turn goes to the first model that answers, so a busy or
 * rate-limited model costs a few seconds instead of the whole turn, and tool calls already made are kept.
 * A model that failed or was overtaken rests for a while, longer each time in a row.
 * Once a reply has started, it stays with the model that began it.
 */
export function withBackups(models: Model[], { timeoutMs, hedgeMs = 4000, retryDelayMs = 1500 }: Options): Model {
  const health = new Map<Model, { failures: number; restUntil: number }>();
  /** Rests a model for the time its provider named, or else for longer with each failure in a row. */
  const rest = (model: Model, namedMs?: number) => {
    const failures = (health.get(model)?.failures ?? 0) + 1;
    health.set(model, { failures, restUntil: Date.now() + (namedMs ?? Math.min(REST_MS * 2 ** (failures - 1), LONGEST_REST_MS)) });
  };
  const restUntil = (m: Model) => health.get(m)?.restUntil ?? 0;

  function doStream(options: CallOptions): Promise<StreamResult> {
    const rested = models.filter((m) => restUntil(m) <= Date.now());
    const order = rested.length ? rested : [...models].sort((a, b) => restUntil(a) - restUntil(b));
    const attempts = order.length > 1 ? [...order] : [order[0]!, order[0]!];
    let waited = false;

    return new Promise((resolve, reject) => {
      const running = new Map<number, AbortController>();
      let next = 0;
      let settled = false;
      let hedge: NodeJS.Timeout | undefined;

      const start = () => {
        clearTimeout(hedge);
        if (settled || next >= attempts.length) return;
        const i = next++;
        const model = attempts[i]!;
        const stop = new AbortController();
        running.set(i, stop);
        if (order.length > 1 && next < attempts.length) hedge = setTimeout(start, hedgeMs);
        const abortSignal = options.abortSignal ? AbortSignal.any([options.abortSignal, stop.signal]) : stop.signal;
        open(model, { ...options, abortSignal }, timeoutMs).then((reply) => won(i, model, reply), (err) => lost(i, model, err));
      };

      const won = (i: number, model: Model, reply: StreamResult) => {
        if (settled) return void reply.stream.cancel().catch(() => {});
        settled = true;
        clearTimeout(hedge);
        health.delete(model);
        for (const [j, other] of running) {
          if (j === i) continue;
          other.abort(new Error('another model answered first'));
          if (j < i) rest(attempts[j]!); // it had a head start and was still overtaken
        }
        resolve(reply);
      };

      const lost = (i: number, model: Model, err: unknown) => {
        running.delete(i);
        if (settled) return;
        if (options.abortSignal?.aborted) {
          settled = true;
          clearTimeout(hedge);
          return reject(err);
        }
        const kind = failureKind(err);
        const { message, statusCode, responseBody } = (err ?? {}) as { message?: string; statusCode?: number; responseBody?: string };
        const detail = `${message ?? err} ${responseBody ?? ''}`.replace(/\s+/g, ' ');
        console.error(`[genie] ${model.modelId} did not answer (${kind}, status ${statusCode ?? 'none'}): ${detail.slice(0, 300)}`);
        const daily = kind === 'limit' && /per\s?day/i.test(detail);
        const named = kind === 'limit' ? retryAfterMs(detail) : undefined;
        if (kind !== 'refused') rest(model, daily ? Math.max(named ?? 0, DAILY_LIMIT_MS) : named);
        const soonest = models.reduce((a, b) => (restUntil(b) < restUntil(a) ? b : a));
        const wait = restUntil(soonest) - Date.now();
        if (next < attempts.length) {
          if (order.length > 1) start();
          else setTimeout(start, retryDelayMs);
        } else if (!running.size && kind !== 'refused' && !waited && wait <= WORTH_WAITING_MS) {
          waited = true;
          attempts.push(soonest);
          setTimeout(start, Math.max(wait, 0) + 100);
        } else if (!running.size) {
          settled = true;
          reject(err);
        }
      };

      start();
    });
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
    let leave = () => {};
    const late = new Promise<never>((_, reject) => {
      leave = () => reject(options.abortSignal!.reason);
      if (options.abortSignal?.aborted) leave();
      options.abortSignal?.addEventListener('abort', leave);
      timer = setTimeout(() => {
        const err = new Error(`no answer within ${timeoutMs / 1000} s`);
        stop.abort(err);
        reject(err);
      }, timeoutMs);
    });
    work.catch(() => {}); // it may still fail after losing the race
    try { return await Promise.race([work, late]); } finally {
      clearTimeout(timer);
      options.abortSignal?.removeEventListener('abort', leave);
    }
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
