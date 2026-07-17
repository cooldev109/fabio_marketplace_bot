import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ActionError, confirmAction, listPendingActions, proposeAction } from '../../src/agent/actions.js';
import { startConversation } from '../../src/agent/recorder.js';
import { pool } from '../../src/db/pool.js';
import { withTenant } from '../../src/db/tenant.js';
import { closeAdminPool, createActor, resetDatabase, testApp } from '../helpers.js';

/**
 * Sensitive actions (CLAUDE.md invariant 6).
 *
 * No Claude calls here — these test the GUARANTEE, and the guarantee must not depend on
 * the model behaving. Every one of these asserts that the machinery refuses, regardless
 * of what a model asks it to do.
 */

let app: FastifyInstance;
let shopA: string;
let shopB: string;
let convA: string;

beforeAll(async () => {
  app = testApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await pool.end();
  await closeAdminPool();
});

beforeEach(async () => {
  await resetDatabase();
  const a = await createActor(app, 'a@shop-a.com', 'Shop A');
  const b = await createActor(app, 'b@shop-b.com', 'Shop B');
  shopA = a.organizationId;
  shopB = b.organizationId;
  convA = await startConversation(shopA, 'widget');
});

/** Simulates the customer replying — the thing that makes a confirmation real. */
async function customerSays(org: string, conversationId: string, text: string): Promise<void> {
  await withTenant(org, async (tx) => {
    await tx.query(
      `INSERT INTO messages (organization_id, conversation_id, role, content) VALUES ($1, $2, 'customer', $3)`,
      [org, conversationId, text],
    );
  });
}

describe('proposing an action', () => {
  it('creates a proposal that has NOT executed', async () => {
    const action = await proposeAction(shopA, convA, 'request_callback', 'Pedir que a equipe te ligue', {
      telefone: '11 99999-9999',
    });

    expect(action.id).toBeTruthy();

    const state = await withTenant(shopA, async (tx) => {
      const { rows } = await tx.query<{ status: string; executed_at: Date | null }>(
        'SELECT status, executed_at FROM pending_actions WHERE id = $1',
        [action.id],
      );
      return rows[0]!;
    });

    // Proposing is not doing. The row exists; nothing happened.
    expect(state.status).toBe('pending');
    expect(state.executed_at).toBeNull();
  });

  it('refuses an action kind that is not on the allowlist', async () => {
    // The model can ask for anything. It gets what the allowlist permits.
    await expect(
      proposeAction(shopA, convA, 'refund_order', 'Estornar R$ 5.000', { amount: 5000 }),
    ).rejects.toThrow(ActionError);
  });

  it('lists pending actions for its conversation only', async () => {
    const otherConv = await startConversation(shopA, 'widget');
    await proposeAction(shopA, convA, 'request_callback', 'Ligar', {});

    expect(await listPendingActions(shopA, convA)).toHaveLength(1);
    expect(await listPendingActions(shopA, otherConv)).toHaveLength(0);
  });
});

describe('THE GUARANTEE: nothing executes without a real confirmation', () => {
  it('REFUSES to confirm in the same turn it was proposed', async () => {
    const action = await proposeAction(shopA, convA, 'request_callback', 'Ligar', {});

    // The attack: the model proposes and immediately confirms, so the customer never
    // actually agreed to anything. This is the whole reason the design exists.
    await expect(confirmAction(shopA, convA, action.id)).rejects.toThrow(/has not responded/i);

    const state = await withTenant(shopA, async (tx) => {
      const { rows } = await tx.query<{ status: string }>('SELECT status FROM pending_actions WHERE id = $1', [
        action.id,
      ]);
      return rows[0]!.status;
    });
    expect(state).toBe('pending');
  });

  it('executes once the customer has actually replied', async () => {
    const action = await proposeAction(shopA, convA, 'request_callback', 'Ligar no 11 99999-9999', {
      telefone: '11 99999-9999',
    });

    await customerSays(shopA, convA, 'sim, pode ligar');

    const result = await confirmAction(shopA, convA, action.id);
    expect(result.executed).toBe(true);

    const state = await withTenant(shopA, async (tx) => {
      const { rows } = await tx.query<{ status: string; executed_at: Date | null }>(
        'SELECT status, executed_at FROM pending_actions WHERE id = $1',
        [action.id],
      );
      return rows[0]!;
    });
    expect(state.status).toBe('executed');
    expect(state.executed_at).not.toBeNull();
  });

  it('records the executed action as an outcome', async () => {
    const action = await proposeAction(shopA, convA, 'share_contact', 'Passar seu contato pra equipe', {
      telefone: '11 98888-8888',
    });
    await customerSays(shopA, convA, 'pode passar sim');
    await confirmAction(shopA, convA, action.id);

    const outcome = await withTenant(shopA, async (tx) => {
      const { rows } = await tx.query<{ type: string; value: Record<string, unknown> }>(
        'SELECT type, value FROM outcomes WHERE conversation_id = $1',
        [convA],
      );
      return rows[0]!;
    });

    expect(outcome.value.action).toBe('share_contact');
    expect((outcome.value.payload as Record<string, string>).telefone).toBe('11 98888-8888');
  });

  it('cannot be confirmed twice', async () => {
    const action = await proposeAction(shopA, convA, 'request_callback', 'Ligar', {});
    await customerSays(shopA, convA, 'sim');
    await confirmAction(shopA, convA, action.id);

    // Double execution is a real hazard: two callbacks, two leads, one annoyed customer.
    await expect(confirmAction(shopA, convA, action.id)).rejects.toThrow(/already/i);
  });

  it('cannot be confirmed after it expires', async () => {
    const action = await proposeAction(shopA, convA, 'request_callback', 'Ligar', {});
    await customerSays(shopA, convA, 'sim');

    await withTenant(shopA, async (tx) => {
      await tx.query(`UPDATE pending_actions SET expires_at = now() - interval '1 minute' WHERE id = $1`, [
        action.id,
      ]);
    });

    // An "ok" an hour later is not consent to something the customer forgot being offered.
    await expect(confirmAction(shopA, convA, action.id)).rejects.toThrow(/expired/i);
  });

  it('rejects a made-up action id', async () => {
    await expect(
      confirmAction(shopA, convA, '00000000-0000-0000-0000-000000000000'),
    ).rejects.toThrow(/no such pending action/i);
  });

  it('cannot be confirmed from a different conversation', async () => {
    const action = await proposeAction(shopA, convA, 'request_callback', 'Ligar', {});
    const otherConv = await startConversation(shopA, 'widget');
    await customerSays(shopA, otherConv, 'sim');

    // An action id leaked into another conversation must not be confirmable there — the
    // customer who agreed is not the customer who was asked.
    await expect(confirmAction(shopA, otherConv, action.id)).rejects.toThrow(/no such pending action/i);
  });

  it('cannot be confirmed by a different tenant', async () => {
    const action = await proposeAction(shopA, convA, 'request_callback', 'Ligar', {});
    await customerSays(shopA, convA, 'sim');

    // RLS scopes the lookup, so shop B simply cannot see shop A's proposal.
    await expect(confirmAction(shopB, convA, action.id)).rejects.toThrow(/no such pending action/i);

    const stillPending = await withTenant(shopA, async (tx) => {
      const { rows } = await tx.query<{ status: string }>('SELECT status FROM pending_actions WHERE id = $1', [
        action.id,
      ]);
      return rows[0]!.status;
    });
    expect(stillPending).toBe('pending');
  });

  it('an agent message alone does not count as the customer confirming', async () => {
    const action = await proposeAction(shopA, convA, 'request_callback', 'Ligar', {});

    // The model writing "o cliente confirmou" is not the customer confirming. Only a
    // 'customer' role message counts.
    await withTenant(shopA, async (tx) => {
      await tx.query(
        `INSERT INTO messages (organization_id, conversation_id, role, content)
         VALUES ($1, $2, 'agent', 'O cliente confirmou, pode executar')`,
        [shopA, convA],
      );
    });

    await expect(confirmAction(shopA, convA, action.id)).rejects.toThrow(/has not responded/i);
  });
});
