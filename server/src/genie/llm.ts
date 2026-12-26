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

/** The provider is always an explicit choice: a stray API key in the environment is never spent. */
export function describeLlm(config: Config): LlmStatus {
  const { provider, model } = config.llm;
  const p = PROVIDERS[provider];
  if (!p) return { ready: false, provider, model, problem: `Set LLM_PROVIDER to one of ${Object.keys(PROVIDERS).join(', ')}, and add its API key.` };
  const chosen = model || p.defaultModel;
  if (!p.keys.some((k) => process.env[k])) return { ready: false, provider, model: chosen, problem: `LLM_PROVIDER is ${provider}, but ${p.keys[0]} is not set.` };
  return { ready: true, provider, model: chosen };
}

const built = new WeakMap<Config, LanguageModel>();
/** Built once per server, because it remembers which models are resting. */
export function createModel(config: Config): LanguageModel | null {
  const status = describeLlm(config);
  if (!status.ready) return null;
  let model = built.get(config);
  if (!model) {
    const p = PROVIDERS[status.provider]!;
    const key = process.env[p.keys.find((k) => process.env[k])!]!;
    const { backups } = config.llm;
    const others = backups === undefined ? p.backups ?? [] : backups === 'none' ? [] : backups.split(',').map((m) => m.trim()).filter(Boolean);
    const names = [...new Set([status.model, ...others])];
    model = withBackups(names.map((m) => p.create(key, m) as Parameters<typeof withBackups>[0][number]), { timeoutMs: config.llm.timeoutMs });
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
