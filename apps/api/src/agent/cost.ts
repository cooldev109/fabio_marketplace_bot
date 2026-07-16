/**
 * Per-organization cost accounting.
 *
 * Rates are per million tokens, from the Anthropic pricing table. They are hardcoded
 * because a wrong number here is worse than a missing one: it silently misreports the
 * margin on every conversation, and the subscription price is derived from it.
 *
 * If a model is added, add its rates. An unknown model throws rather than defaulting to
 * zero — a conversation that appears free is the one failure mode this module must never
 * have.
 */
interface Rates {
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
}

const PRICING: Record<string, Rates> = {
  // $5 / $25 per MTok. Cache write is 1.25x input, cache read is 0.1x input.
  'claude-opus-4-8': { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 },
  'claude-opus-4-7': { input: 5, output: 25, cacheWrite: 6.25, cacheRead: 0.5 },
  'claude-sonnet-5': { input: 3, output: 15, cacheWrite: 3.75, cacheRead: 0.3 },
  'claude-haiku-4-5': { input: 1, output: 5, cacheWrite: 1.25, cacheRead: 0.1 },
};

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
}

export function emptyUsage(): TokenUsage {
  return { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 };
}

export function addUsage(total: TokenUsage, next: Partial<TokenUsage>): TokenUsage {
  return {
    inputTokens: total.inputTokens + (next.inputTokens ?? 0),
    outputTokens: total.outputTokens + (next.outputTokens ?? 0),
    cacheCreationTokens: total.cacheCreationTokens + (next.cacheCreationTokens ?? 0),
    cacheReadTokens: total.cacheReadTokens + (next.cacheReadTokens ?? 0),
  };
}

/** Cost in USD. Six decimal places, matching agent_actions.cost_usd numeric(10,6). */
export function costUsd(model: string, usage: TokenUsage): number {
  const rates = PRICING[model];
  if (!rates) {
    throw new Error(
      `No pricing for model '${model}'. Add it to cost.ts — a conversation reported as ` +
        `free would corrupt the per-organization cost tracking the subscription depends on.`,
    );
  }

  const usd =
    (usage.inputTokens * rates.input +
      usage.outputTokens * rates.output +
      usage.cacheCreationTokens * rates.cacheWrite +
      usage.cacheReadTokens * rates.cacheRead) /
    1_000_000;

  return Math.round(usd * 1_000_000) / 1_000_000;
}
