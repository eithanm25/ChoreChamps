import type Anthropic from '@anthropic-ai/sdk';
import { AppDataSource } from '../data-source';
import { AiUsage } from '../entities/AiUsage';

/**
 * Per-call cost logging for every Anthropic API call (table ai_usage), so we
 * know AI cost per family per month — see scripts/aiCostReport.ts.
 *
 * Prices are USD per million tokens, Anthropic's list prices. Haiku 5.5 costs
 * more per token when the prompt is over 100K tokens (a long PDF can be).
 * Prompt caching isn't used; cache tokens, if any appear, are priced as input
 * (an over-estimate, never an under-estimate).
 */
interface ModelPrice {
  input: number;
  output: number;
  /** Above this many prompt tokens, the long-context prices apply. */
  longContextThreshold?: number;
  longInput?: number;
  longOutput?: number;
}

const PRICES: Record<string, ModelPrice> = {
  'claude-haiku-5-5': { input: 0.1, output: 0.5, longContextThreshold: 100_000, longInput: 0.5, longOutput: 2.5 },
};

export function costUsd(model: string, usage: Anthropic.Usage): number | null {
  const price = PRICES[model];
  if (!price) return null;
  const cacheRead = usage.cache_read_input_tokens ?? 0;
  const cacheWrite = usage.cache_creation_input_tokens ?? 0;
  const promptTokens = usage.input_tokens + cacheRead + cacheWrite;
  const long = price.longContextThreshold !== undefined && promptTokens > price.longContextThreshold;
  const inputPrice = long ? (price.longInput ?? price.input) : price.input;
  const outputPrice = long ? (price.longOutput ?? price.output) : price.output;
  return (promptTokens * inputPrice + usage.output_tokens * outputPrice) / 1_000_000;
}

interface LogInput {
  familyId: string | null;
  purpose: 'task_review' | 'search_translation';
  model: string;
  plan: string | null;
  usage: Anthropic.Usage;
  succeeded: boolean;
  taskId?: string | null;
}

/** Records one billed call in the background. Never throws. */
export function logAiUsage(input: LogInput): void {
  const cost = costUsd(input.model, input.usage);
  if (cost === null) {
    console.warn(`[aiCost] no price for model ${input.model}; logging the call with cost 0`);
  }
  AppDataSource.getRepository(AiUsage)
    .insert({
      familyId: input.familyId,
      purpose: input.purpose,
      model: input.model,
      plan: input.plan,
      inputTokens: input.usage.input_tokens,
      outputTokens: input.usage.output_tokens,
      cacheReadTokens: input.usage.cache_read_input_tokens ?? 0,
      cacheWriteTokens: input.usage.cache_creation_input_tokens ?? 0,
      costUsd: (cost ?? 0).toFixed(6),
      succeeded: input.succeeded,
      taskId: input.taskId ?? null,
    })
    .catch((err: unknown) => {
      console.error('[aiCost] failed to log usage:', err instanceof Error ? err.message : err);
    });
}
