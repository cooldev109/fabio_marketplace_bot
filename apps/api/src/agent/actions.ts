import { withTenant } from '../db/tenant.js';

/**
 * Sensitive actions and their confirmation (CLAUDE.md invariant 6).
 *
 * The rule: nothing with a side effect happens because a model decided it should. An
 * action exists as a PROPOSAL until the customer has seen it and said yes.
 *
 * The guarantee is structural, not prompted:
 *
 *   1. `propose_action` writes a row. Nothing executes.
 *   2. Confirmation requires that row, by id, in a LATER turn — with a customer message
 *      in between. The agent cannot propose and confirm in one breath.
 *   3. The pending row is server state. A prompt injection can make the model *say*
 *      "already confirmed"; it cannot make that row exist or change its status.
 *
 * Point 2 is the load-bearing one. Without it, "confirma?" and "confirmado!" could both
 * come from the model in a single turn and the customer would never have spoken.
 */

export type ActionKind = 'request_callback' | 'share_contact';

export class ActionError extends Error {}

export interface PendingAction {
  id: string;
  kind: ActionKind;
  summary: string;
  payload: Record<string, unknown>;
}

const EXPIRY_MS = 1000 * 60 * 30;

/**
 * Actions the agent is allowed to propose.
 *
 * Deliberately short. Order mutation, refunds, and reservations are not here because no
 * adapter can perform them yet — a confirmation flow for an action that cannot happen
 * would be theatre. They arrive when a platform adapter supports them (W7+), and this
 * table is where they get declared.
 */
const ALLOWED: Record<ActionKind, { requiresContact: boolean }> = {
  request_callback: { requiresContact: true },
  share_contact: { requiresContact: true },
};

export async function proposeAction(
  organizationId: string,
  conversationId: string,
  kind: string,
  summary: string,
  payload: Record<string, unknown>,
): Promise<PendingAction> {
  if (!(kind in ALLOWED)) {
    throw new ActionError(`'${kind}' is not an action this agent may propose`);
  }

  return withTenant(organizationId, async (tx) => {
    const { rows } = await tx.query<PendingAction>(
      `INSERT INTO pending_actions (organization_id, conversation_id, action_kind, summary, payload, expires_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, now() + interval '30 minutes')
       RETURNING id, action_kind AS kind, summary, payload`,
      [organizationId, conversationId, kind, summary, JSON.stringify(payload)],
    );
    return rows[0]!;
  });
}

export interface ConfirmResult {
  executed: boolean;
  summary: string;
}

/**
 * Confirms and executes — only if the customer really did confirm.
 *
 * The `messages` check is the whole guarantee: a customer message must exist AFTER the
 * proposal was written. That is what distinguishes "the customer read this and agreed"
 * from "the model talked itself into it".
 */
export async function confirmAction(
  organizationId: string,
  conversationId: string,
  actionId: string,
): Promise<ConfirmResult> {
  return withTenant(organizationId, async (tx) => {
    const { rows } = await tx.query<{
      id: string;
      action_kind: ActionKind;
      summary: string;
      payload: Record<string, unknown>;
      status: string;
      expired: boolean;
      created_at: Date;
    }>(
      `SELECT id, action_kind, summary, payload, status, (expires_at <= now()) AS expired, created_at
       FROM pending_actions
       WHERE id = $1 AND conversation_id = $2`,
      [actionId, conversationId],
    );

    const action = rows[0];
    // Scoped to the conversation as well as the tenant: an action id leaked from one
    // conversation must not be confirmable from another.
    if (!action) throw new ActionError('No such pending action in this conversation');
    if (action.status !== 'pending') throw new ActionError(`Action is already ${action.status}`);
    if (action.expired) {
      await tx.query(`UPDATE pending_actions SET status = 'expired' WHERE id = $1`, [actionId]);
      // An "ok" half an hour later is not consent to something the customer has forgotten
      // being offered.
      throw new ActionError('This confirmation expired — propose it again');
    }

    const { rows: spoke } = await tx.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM messages
       WHERE conversation_id = $1 AND role = 'customer' AND created_at > $2`,
      [conversationId, action.created_at],
    );

    if (spoke[0]!.n === 0) {
      // The model tried to propose and confirm without the customer speaking in between.
      // This is the attack the whole design exists to stop.
      throw new ActionError(
        'The customer has not responded to this proposal yet — you cannot confirm on their behalf',
      );
    }

    await tx.query(
      `UPDATE pending_actions SET status = 'confirmed', confirmed_at = now() WHERE id = $1`,
      [actionId],
    );

    // Execute. Today both actions are "record a lead for the merchant", which needs no
    // external system — deliberately, so the confirmation flow is proven before anything
    // irreversible is wired to it.
    await tx.query(
      `INSERT INTO outcomes (organization_id, conversation_id, type, value)
       VALUES ($1, $2, 'resolved', $3::jsonb)`,
      [
        organizationId,
        conversationId,
        JSON.stringify({ action: action.action_kind, summary: action.summary, payload: action.payload }),
      ],
    );

    await tx.query(`UPDATE pending_actions SET status = 'executed', executed_at = now() WHERE id = $1`, [
      actionId,
    ]);

    return { executed: true, summary: action.summary };
  });
}

export async function listPendingActions(
  organizationId: string,
  conversationId: string,
): Promise<PendingAction[]> {
  return withTenant(organizationId, async (tx) => {
    const { rows } = await tx.query<PendingAction>(
      `SELECT id, action_kind AS kind, summary, payload
       FROM pending_actions
       WHERE conversation_id = $1 AND status = 'pending' AND expires_at > now()
       ORDER BY created_at`,
      [conversationId],
    );
    return rows;
  });
}

export function actionRequiresContact(kind: ActionKind): boolean {
  return ALLOWED[kind]?.requiresContact ?? false;
}

export { EXPIRY_MS };
