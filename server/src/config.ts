import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const num = (value: string | undefined, fallback: number) => {
  const n = Number(value);
  return value !== undefined && value !== '' && Number.isFinite(n) ? n : fallback;
};
const bool = (value: string | undefined, fallback: boolean) =>
  value === undefined || value === '' ? fallback : /^(1|true|yes|on)$/i.test(value);

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const port = num(env.PORT, 8787);
  return {
    port,
    production: env.NODE_ENV === 'production',
    /** Empty: embedded Postgres (PGlite) in `dataDir`. Set: any Postgres (Neon, Supabase, ...). */
    databaseUrl: env.DATABASE_URL ?? '',
    dataDir: env.PGLITE_DIR ?? path.join(ROOT, '.data', 'pg'),
    datasetDir: env.DATASET_DIR ?? path.join(ROOT, 'twiggy_genie_v1'),
    /** Genie is an ordinary MCP client: this is the endpoint it dials. */
    mcpUrl: env.MCP_URL ?? `http://127.0.0.1:${port}/mcp`,

    /** Orders strictly above this need two separate confirmations. */
    highValueThreshold: num(env.HIGH_VALUE_THRESHOLD, 2000),
    confirmationTtlSec: num(env.CONFIRMATION_TTL_SEC, 600),
    maxQuantityPerDish: 20,
    /** `is_open` decides whether a restaurant takes orders. Turn this on to also enforce `open_hours` (IST). */
    enforceOpenHours: bool(env.ENFORCE_OPEN_HOURS, false),

    /** Seconds an order spends in each stage. SIM_SPEED=2 runs twice as fast. */
    simSpeed: Math.max(0.01, num(env.SIM_SPEED, 1)),
    simTickMs: num(env.SIM_TICK_MS, 1000),

    /** The brief requires POST /api/eval/token. Switch it off when the evaluation is over. */
    evalTokenEnabled: bool(env.EVAL_TOKEN_ENABLED, true),
    rateLimits: bool(env.RATE_LIMITS, true),

    llm: {
      provider: (env.LLM_PROVIDER ?? '').toLowerCase(),
      model: env.LLM_MODEL ?? '',
      /** Models to try when the first is busy or over its quota. Unset: the provider's own list. "none": no backup. */
      backups: env.LLM_BACKUP_MODELS || undefined,
      /** How long a model may stay silent before the next one is tried. */
      timeoutMs: num(env.LLM_TIMEOUT_SEC, 15) * 1000,
      priceIn: env.LLM_PRICE_IN ? num(env.LLM_PRICE_IN, 0) : undefined,
      priceOut: env.LLM_PRICE_OUT ? num(env.LLM_PRICE_OUT, 0) : undefined,
      maxSteps: num(env.LLM_MAX_STEPS, 10),
    },
  };
}
export type Config = ReturnType<typeof loadConfig>;
