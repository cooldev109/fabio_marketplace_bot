import Anthropic from '@anthropic-ai/sdk';
import { config } from '../config.js';
import { assertWithinBudget, recordSpend } from './budget.js';
import { addUsage, costUsd, emptyUsage, type TokenUsage } from './cost.js';
import { AGENT_VERSION, buildSystemPrompt, type AgentConfig } from './prompt.js';
import { listRules, recordGap, renderRules } from './rules.js';
import { AGENT_TOOLS, executeTool, TERMINAL_TOOLS, type ToolContext } from './tools.js';

export type ActionType = 'answer' | 'ask' | 'execute' | 'handoff';

export interface AgentTurn {
  actionType: ActionType;
  /**
   * What the customer wanted and could not get. The agent reports this itself rather than
   * us inferring it from an empty search — measured: it often refuses an obviously
   * out-of-catalog request WITHOUT searching, which is efficient but left us blind to the
   * demand. "14 customers asked for a bathtub" is a merchandising signal, not an error.
   */
  unavailableRequest?: string | null;
  /** What the customer sees. */
  message: string;
  /** SKUs the answer relies on. Always a subset of what was actually retrieved. */
  sourceSkus: string[];
  confidence: number | null;
  isApproximate: boolean;
  toolsInvoked: string[];
  usage: TokenUsage;
  costUsd: number;
  agentVersion: string;
  model: string;
  latencyMs: number;
  /** Internal — why it asked or handed off. Not shown to the customer. */
  reason?: string;
}

export interface RunOptions {
  organizationId: string;
  agentConfig: AgentConfig;
  /** Full conversation so far. The API is stateless; we resend it. */
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  effort?: 'low' | 'medium' | 'high';
  maxIterations?: number;
  apiKey?: string;
  /** For gap recording. Null when running outside a recorded conversation (evals). */
  conversationId?: string | null;
  /** Skips the budget check. ONLY for tests that are measuring cost, never for a channel. */
  skipBudgetCheck?: boolean;
}

const MODEL = 'claude-opus-4-8';
const MAX_TOKENS = 4096;

/**
 * Guard against a loop that never reaches a terminal tool. Each iteration is a real API
 * call, so a runaway loop is a runaway bill — and the client has not set a spend limit
 * yet.
 */
const DEFAULT_MAX_ITERATIONS = 8;

/**
 * One customer turn.
 *
 * A manual loop rather than the SDK tool runner: this loop has to record token usage per
 * iteration, enforce that sources are ones we actually retrieved, and guarantee a
 * terminal action even when the model misbehaves. Those are exactly the seams the runner
 * abstracts away.
 */
export async function runAgentTurn(opts: RunOptions): Promise<AgentTurn> {
  const startedAt = Date.now();
  const apiKey = opts.apiKey ?? config.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY is not configured');

  // BEFORE any spend. Throws BudgetExceededError, which the channel turns into a polite
  // message rather than a broken conversation.
  if (!opts.skipBudgetCheck) await assertWithinBudget(opts.organizationId);

  const client = new Anthropic({ apiKey });
  const ctx: ToolContext = {
    organizationId: opts.organizationId,
    conversationId: opts.conversationId ?? null,
    retrievedSkus: new Set(),
    emptySearches: [],
  };

  // Merchant rules render into the prompt below the platform's own safety rules, so a
  // merchant rule constrains the agent further but can never loosen it.
  const rules = await listRules(opts.organizationId);
  const system = buildSystemPrompt({
    ...opts.agentConfig,
    instructions: [opts.agentConfig.instructions, renderRules(rules)].filter(Boolean).join('\n\n') || null,
  });
  const messages: Anthropic.MessageParam[] = opts.messages.map((m) => ({
    role: m.role,
    content: m.content,
  }));

  let usage = emptyUsage();
  const toolsInvoked: string[] = [];
  const maxIterations = opts.maxIterations ?? DEFAULT_MAX_ITERATIONS;

  for (let i = 0; i < maxIterations; i++) {
    const response = await client.messages.create({
      model: MODEL,
      max_tokens: MAX_TOKENS,
      thinking: { type: 'adaptive' },
      output_config: { effort: opts.effort ?? 'medium' },
      // The system prompt is byte-stable per merchant, so it caches across every turn of
      // every conversation for that merchant.
      system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
      tools: AGENT_TOOLS,
      // Forcing a tool call means the model cannot answer in bare prose, bypassing the
      // sources/confidence recording that invariant 5 requires.
      tool_choice: { type: 'any' },
      messages,
    });

    usage = addUsage(usage, {
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      cacheCreationTokens: response.usage.cache_creation_input_tokens ?? 0,
      cacheReadTokens: response.usage.cache_read_input_tokens ?? 0,
    });

    const toolUses = response.content.filter(
      (b): b is Anthropic.ToolUseBlock => b.type === 'tool_use',
    );

    if (toolUses.length === 0) {
      // tool_choice: 'any' should make this unreachable. If it happens, the model has
      // ended the turn without a recordable action — fail loudly rather than emit an
      // unsourced answer.
      break;
    }

    messages.push({ role: 'assistant', content: response.content });

    const terminal = toolUses.find((t) => TERMINAL_TOOLS.has(t.name));
    if (terminal) {
      toolsInvoked.push(terminal.name);
      const turn = finishTurn(terminal, ctx, {
        usage,
        toolsInvoked,
        latencyMs: Date.now() - startedAt,
      });
      // 'execute' is the spec's fourth decision (executar uma ação). It is derived from
      // what actually happened, not from what the model claims — ctx.executedAction is set
      // only by a confirmAction that passed every check.
      if (ctx.executedAction && turn.actionType === 'answer') turn.actionType = 'execute';
      await settle(opts, ctx, turn);
      return turn;
    }

    // Retrieval tools: execute all of them, return every result in ONE user message.
    // Splitting them across messages trains the model out of parallel tool calls.
    const results: Anthropic.ToolResultBlockParam[] = [];
    for (const toolUse of toolUses) {
      toolsInvoked.push(toolUse.name);
      try {
        const result = await executeTool(ctx, toolUse.name, toolUse.input as Record<string, unknown>);
        results.push({
          type: 'tool_result',
          tool_use_id: toolUse.id,
          content: JSON.stringify(result),
        });
      } catch (err) {
        // The tool failed — tell the model so it can adapt, rather than throwing and
        // dropping the customer's message on the floor.
        results.push({
          type: 'tool_result',
          tool_use_id: toolUse.id,
          content: `Error: ${(err as Error).message}`,
          is_error: true,
        });
      }
    }

    messages.push({ role: 'user', content: results });
  }

  // Ran out of iterations without a terminal action. A human is the honest outcome.
  const fallback: AgentTurn = {
    actionType: 'handoff',
    message: 'Vou te transferir para um atendente pra te ajudar melhor com isso.',
    sourceSkus: [],
    confidence: null,
    isApproximate: false,
    reason: `Agent did not reach a terminal action within ${maxIterations} iterations`,
    toolsInvoked,
    usage,
    costUsd: costUsd(MODEL, usage),
    agentVersion: AGENT_VERSION,
    model: MODEL,
    latencyMs: Date.now() - startedAt,
  };
  await settle(opts, ctx, fallback);
  return fallback;
}

/**
 * Runs on EVERY exit path, including the iteration-limit fallback.
 *
 * Spend is recorded even when the turn failed — the tokens were bought regardless, and a
 * budget that only counts successful turns is a budget an infinite loop can walk past.
 */
async function settle(opts: RunOptions, ctx: ToolContext, turn: AgentTurn): Promise<void> {
  await recordSpend(opts.organizationId, turn.costUsd);

  // Two sources, because they catch different things:
  //
  //  - emptySearches: the agent looked and found nothing.
  //  - unavailableRequest: the agent did not even look, because it already knew the shop
  //    does not sell that. Measured — this is the COMMON case for obviously out-of-catalog
  //    requests, and relying on empty searches alone recorded none of them.
  //
  // Both are W6's raw material and the spec's melhoria contínua. A question nobody logged
  // is a question nobody can learn from.
  const gaps = new Set<string>(ctx.emptySearches);
  if (turn.unavailableRequest) gaps.add(turn.unavailableRequest);

  for (const query of gaps) {
    await recordGap(
      opts.organizationId,
      opts.conversationId ?? null,
      query,
      turn.actionType === 'handoff' ? 'no_match_handed_off' : 'no_match',
    );
  }
}

function finishTurn(
  terminal: Anthropic.ToolUseBlock,
  ctx: ToolContext,
  meta: { usage: TokenUsage; toolsInvoked: string[]; latencyMs: number },
): AgentTurn {
  const input = terminal.input as Record<string, unknown>;
  const base = {
    toolsInvoked: meta.toolsInvoked,
    usage: meta.usage,
    costUsd: costUsd(MODEL, meta.usage),
    agentVersion: AGENT_VERSION,
    model: MODEL,
    latencyMs: meta.latencyMs,
  };

  switch (terminal.name) {
    case 'answer': {
      const claimed = Array.isArray(input.source_skus) ? input.source_skus.map(String) : [];

      // The model can only cite what it actually retrieved. Without this a hallucinated
      // SKU would be recorded as a legitimate source, and the audit trail — the thing
      // that makes "why did the agent suggest that?" answerable — would be fiction.
      const verified = claimed.filter((sku) => ctx.retrievedSkus.has(sku));

      return {
        ...base,
        actionType: 'answer',
        message: String(input.message ?? ''),
        sourceSkus: verified,
        confidence: clampConfidence(input.confidence),
        isApproximate: Boolean(input.is_approximate),
        unavailableRequest: input.unavailable_request ? String(input.unavailable_request) : null,
        reason:
          verified.length < claimed.length
            ? `Dropped ${claimed.length - verified.length} unretrieved SKU(s) from sources: ${claimed
                .filter((s) => !ctx.retrievedSkus.has(s))
                .join(', ')}`
            : undefined,
      };
    }

    case 'ask_clarification':
      return {
        ...base,
        actionType: 'ask',
        message: String(input.question ?? ''),
        sourceSkus: [],
        // Confidence is meaningless for a question — the agent is not making a claim.
        confidence: null,
        isApproximate: false,
        reason: String(input.reason ?? ''),
      };

    case 'handoff':
      return {
        ...base,
        actionType: 'handoff',
        message: String(input.message ?? ''),
        sourceSkus: [],
        confidence: null,
        isApproximate: false,
        reason: String(input.reason ?? ''),
      };

    default:
      throw new Error(`Not a terminal tool: ${terminal.name}`);
  }
}

function clampConfidence(value: unknown): number | null {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.min(1, Math.max(0, Math.round(n * 1000) / 1000));
}
