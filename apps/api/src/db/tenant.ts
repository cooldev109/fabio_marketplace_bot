import type { PoolClient } from 'pg';
import { pool } from './pool.js';

/**
 * The only supported path to data-plane tables.
 *
 * Opens a transaction, pins the organization context to it, runs `fn`, commits.
 * Every data-plane query inside sees only that organization's rows — enforced by
 * PostgreSQL row-level security, not by this code remembering to add a WHERE clause.
 *
 * Why the transaction is not optional: the context is set with SET LOCAL, which reverts
 * on COMMIT/ROLLBACK. That is what stops a pooled connection from carrying one tenant's
 * context into the next request — the classic way RLS-with-pooling leaks. Plain SET
 * would survive the checkin and do exactly that.
 *
 * See docs/adr/001-tenant-isolation.md
 */
export async function withTenant<T>(
  organizationId: string,
  fn: (tx: PoolClient) => Promise<T>,
): Promise<T> {
  assertUuid(organizationId);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Parameterised: set_config is a function call, so the id can never be interpolated
    // into SQL text. `true` = local to this transaction.
    await client.query('SELECT set_config($1, $2, true)', ['app.organization_id', organizationId]);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {
      // A rollback failure means the connection is already broken; surface the original
      // error, which is the one that explains what happened.
    });
    throw err;
  } finally {
    client.release();
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A non-uuid organization id must never reach set_config. If it did, current_org_id()
 * would raise on the cast and every query in the transaction would fail — noisy, but
 * more importantly it would mean an unvalidated value reached the isolation boundary.
 */
function assertUuid(value: string): void {
  if (!UUID_RE.test(value)) {
    throw new Error('withTenant: organizationId must be a uuid');
  }
}
