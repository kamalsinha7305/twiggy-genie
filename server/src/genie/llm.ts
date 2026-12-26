import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogle } from '@ai-sdk/google';
import { createGroq } from '@ai-sdk/groq';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { LanguageModel } from 'ai';
import type { Config } from '../config.ts';
import { withBackups } from './resilient.ts';

interface Provider {
  keys: string[];
  defaultModel: string;
  /** Each Gemini model has its own rate limit, so a second one helps when the first runs out. */
  backups?: string[];
  create: (apiKey: string, model: string) => Exclude<LanguageModel, string>;
}
const PROVIDERS: Record<string, Provider> = {
  google: { keys: ['GEMINI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'], defaultModel: 'gemini-3.8-flash', backups: ['gemini-3.6-flash', 'gemini-3.5-flash-lite'], create: (apiKey, m) => createGoogle({ apiKey })(m) },
  groq: { keys: ['GROQ_API_KEY'], defaultModel: 'openai/gpt-oss-120b', create: (apiKey, m) => createGroq({ apiKey })(m) },
  openrouter: { keys: ['OPENROUTER_API_KEY'], defaultModel: 'openai/gpt-oss-120b', create: (apiKey, m) => createOpenAICompatible({ name: 'openrouter', baseURL: 'https://openrouter.ai/api/v1', apiKey, includeUsage: true })(m) },
  openai: { keys: ['OPENAI_API_KEY'], defaultModel: 'gpt-5.4-mini', create: (apiKey, m) => createOpenAI({ apiKey })(m) },
  anthropic: { keys: ['ANTHROPIC_API_KEY'], defaultModel: 'claude-haiku-5-5', create: (apiKey, m) => createAnthropic({ apiKey })(m) },
};

/** USD per million tokens [input, output], read from provider pages on 2026-12-26. LLM_PRICE_IN and LLM_PRICE_OUT override them. */
const PRICES: Record<string, [number, number]> = {
  'gemini-3.8-flash': [0.75, 3.75], // introductory; Google lists 1.50 / 7.50 from 2027-01-01
  'gemini-3.6-flash': [0.75, 3.75], // the same change applies
  'gemini-3.5-flash-lite': [0.3, 2.5],
  'openai/gpt-oss-120b': [0.33, 0.71], // Groq; its pages disagree, so this is the higher figure
  'gpt-5.4-mini': [0.75, 4.5],
  'claude-haiku-5-5': [0.1, 0.5],
  'claude-sonnet-5-6': [2, 10],
};

type LlmStatus =
  | { ready: true; provider: string; model: string }
  | { ready: false; provider: string; model: string; problem: string };

/**
 * Providers are always an explicit choice: a stray API key in the environment is never spent.
 * LLM_PROVIDER can list several ("google,groq"). The first leads and the others stand in for it.
 */
function chosen(config: Config) {
  const names = [...new Set(config.llm.provider.split(',').map((n) => n.trim()).filter(Boolean))];
  const known = names.filter((n) => PROVIDERS[n]);
  const usable = known.flatMap((name) => {
    const provider = PROVIDERS[name]!;
    const key = provider.keys.map((k) => process.env[k]).find(Boolean);
    return key ? [{ name, provider, key }] : [];
  });
  return { names, known, usable };
}

export function describeLlm(config: Config): LlmStatus {
  const { names, known, usable } = chosen(config);
  const lead = usable[0];
  if (lead) return { ready: true, provider: lead.name, model: (lead.name === names[0] && config.llm.model) || lead.provider.defaultModel };
  const [name] = known;
  if (!name) return { ready: false, provider: config.llm.provider, model: config.llm.model, problem: `Set LLM_PROVIDER to one of ${Object.keys(PROVIDERS).join(', ')}, and add its API key.` };
  return { ready: false, provider: name, model: config.llm.model || PROVIDERS[name]!.defaultModel, problem: `LLM_PROVIDER is ${config.llm.provider}, but ${PROVIDERS[name]!.keys[0]} is not set.` };
}

/** Models in the order to try them. Another provider comes before a second model of the same one, because an outage often covers a whole provider. */
export function modelOrder(config: Config): { provider: string; model: string }[] {
  const { usable } = chosen(config);
  const status = describeLlm(config);
  const { backups } = config.llm;
  const leads = usable.map(({ name, provider }) => ({ provider: name, model: name === status.provider ? status.model : provider.defaultModel }));
  const seconds = usable.flatMap(({ name, provider }, i) => {
    const own = i === 0 && backups !== undefined ? (backups === 'none' ? [] : backups.split(',').map((m) => m.trim()).filter(Boolean)) : provider.backups ?? [];
    return own.map((model) => ({ provider: name, model }));
  });
  return [...leads, ...seconds].filter((m, i, all) => all.findIndex((o) => o.provider === m.provider && o.model === m.model) === i);
}

const built = new WeakMap<Config, LanguageModel>();
/** Built once per server, because it remembers which models are resting. */
export function createModel(config: Config): LanguageModel | null {
  if (!describeLlm(config).ready) return null;
  let model = built.get(config);
  if (!model) {
    const { usable } = chosen(config);
    const models = modelOrder(config).map(({ provider, model: id }) => {
      const p = usable.find((u) => u.name === provider)!;
      return p.provider.create(p.key, id) as Parameters<typeof withBackups>[0][number];
    });
    model = withBackups(models, { timeoutMs: config.llm.timeoutMs });
    built.set(config, model);
  }
  return model;
}

export interface Usage { input_tokens: number; output_tokens: number; cost_usd: number | null; models: string[] }
export const noUsage = (): Usage => ({ input_tokens: 0, output_tokens: 0, cost_usd: 0, models: [] });

/** Adds one model call to a turn's usage, at the price of the model that answered it. */
export function addUsage(config: Config, total: Usage, model: string, input: number, output: number): Usage {
  const own = model === describeLlm(config).model;
  const priceIn = (own ? config.llm.priceIn : undefined) ?? PRICES[model]?.[0];
  const priceOut = (own ? config.llm.priceOut : undefined) ?? PRICES[model]?.[1];
  const cost = priceIn === undefined || priceOut === undefined || total.cost_usd === null ? null : total.cost_usd + (input * priceIn + output * priceOut) / 1e6;
  return { input_tokens: total.input_tokens + input, output_tokens: total.output_tokens + output, cost_usd: cost, models: [...new Set([...total.models, model])] };
}
