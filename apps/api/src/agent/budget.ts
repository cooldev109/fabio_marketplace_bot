import { pool } from '../db/pool.js';
import { withTenant } from '../db/tenant.js';

/**
 * Per-organization cost control.
 *
 * The widget is public and unauthenticated, and every message spends ~$0.017. Until now
 * the only ceiling was a message counter — which caps volume, not cost, and would not
 * notice a single conversation that burned a dollar in tool loops.
 *
 * This caps the thing that actually matters: money, per merchant, per month, against the
 * limit on their plan.
 */

export class BudgetExceededError extends Error {
  constructor(
    readonly organizationId: string,
    readonly spentUsd: number,
    readonly limitUsd: number,
  ) {
    super(`Monthly AI budget exhausted: $${spentUsd.toFixed(2)} of $${limitUsd.toFixed(2)}`);
    this.name = 'BudgetExceededError';
  }
}

export interface BudgetState {
  period: string;
  spentUsd: number;
  limitUsd: number;
  remainingUsd: number;
  messageCount: number;
}

/** Month bucket. Plans bill monthly, so the limit resets monthly. */
export function currentPeriod(now = new Date()): string {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
}

/**
 * The plan's limit. Read from plans.limits, which W1 seeded with real numbers.
 *
 * A plan with no limit configured gets a conservative default rather than infinity: an
 * unlimited budget arrived at by accident is how a merchant on a R$99 plan runs up a
 * R$900 bill.
 */
const FALLBACK_LIMIT_USD = 50;

export async function planLimitUsd(organizationId: string): Promise<number> {
  // Control plane — organizations and plans are not RLS-scoped (ADR-001).
  const { rows } = await pool.query<{ limit: number | null }>(
    `SELECT (p.limits->>'monthly_ai_cost_limit_usd')::numeric AS limit
     FROM organizations o JOIN plans p ON p.id = o.plan_id
     WHERE o.id = $1`,
    [organizationId],
  );

  const limit = rows[0]?.limit;
  return limit === null || limit === undefined ? FALLBACK_LIMIT_USD : Number(limit);
}

export async function getBudget(organizationId: string): Promise<BudgetState> {
  const period = currentPeriod();
  const limitUsd = await planLimitUsd(organizationId);

  const counter = await withTenant(organizationId, async (tx) => {
    const { rows } = await tx.query<{ cost_usd: number; message_count: number }>(
      'SELECT cost_usd, message_count FROM cost_counters WHERE period = $1',
      [period],
    );
    return rows[0];
  });

  const spentUsd = Number(counter?.cost_usd ?? 0);
  return {
    period,
    spentUsd,
    limitUsd,
    remainingUsd: Math.max(0, limitUsd - spentUsd),
    messageCount: counter?.message_count ?? 0,
  };
}

/**
 * Called BEFORE the agent runs. Throws rather than returning a boolean: a budget check
 * whose result can be ignored is not a budget check.
 */
export async function assertWithinBudget(organizationId: string): Promise<BudgetState> {
  const budget = await getBudget(organizationId);
  if (budget.spentUsd >= budget.limitUsd) {
    throw new BudgetExceededError(organizationId, budget.spentUsd, budget.limitUsd);
  }
  return budget;
}

/**
 * Called AFTER the agent runs, with what it actually cost.
 *
 * Recording after the fact means a single turn can overshoot the limit — the cost is not
 * known until the work is done. That is deliberate: the alternative is estimating cost
 * up front and refusing turns that would have been cheap. One turn of overshoot is
 * ~$0.02; the next message is refused.
 */
export async function recordSpend(organizationId: string, costUsd: number): Promise<void> {
  const period = currentPeriod();
  await withTenant(organizationId, async (tx) => {
    await tx.query(
      `INSERT INTO cost_counters (organization_id, period, cost_usd, message_count)
       VALUES ($1, $2, $3, 1)
       ON CONFLICT (organization_id, period) DO UPDATE SET
         cost_usd = cost_counters.cost_usd + EXCLUDED.cost_usd,
         message_count = cost_counters.message_count + 1,
         updated_at = now()`,
      [organizationId, period, costUsd],
    );
  });
}
