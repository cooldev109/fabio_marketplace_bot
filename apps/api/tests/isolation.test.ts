import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pool } from '../src/db/pool.js';
import { withTenant } from '../src/db/tenant.js';
import { closeAdminPool, createActor, resetDatabase, testApp, type Actor } from './helpers.js';

/**
 * The W1 exit criterion.
 *
 * This suite is designed to be EXTENDED, not replaced. Every future feature that touches
 * merchant data adds its case here. If this file ever gets deleted or weakened to make a
 * test pass, that is the single worst change anyone could make to this codebase — one
 * isolation failure exposes every merchant, not one.
 *
 * See docs/adr/001-tenant-isolation.md
 */
describe('tenant isolation', () => {
  let app: FastifyInstance;
  let alice: Actor;
  let bob: Actor;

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
    alice = await createActor(app, 'alice@shop-a.com', 'Shop A');
    bob = await createActor(app, 'bob@shop-b.com', 'Shop B');
  });

  describe('the database refuses to leak, regardless of what the code asks for', () => {
    it('a data-plane query inside one org context cannot see another org rows', async () => {
      await seedConversation(alice.organizationId, 'alice-conversation');
      await seedConversation(bob.organizationId, 'bob-conversation');

      const seenByAlice = await withTenant(alice.organizationId, async (tx) => {
        // Deliberately NO where clause on organization_id. This is the forgotten-WHERE
        // scenario: the whole point is that the database still refuses.
        const { rows } = await tx.query('SELECT external_ref FROM conversations');
        return rows.map((r) => r.external_ref);
      });

      expect(seenByAlice).toEqual(['alice-conversation']);
      expect(seenByAlice).not.toContain('bob-conversation');
    });

    it('fails closed: a data-plane query with no tenant context returns zero rows', async () => {
      await seedConversation(alice.organizationId, 'alice-conversation');

      // Straight off the pool, bypassing withTenant — the mistake a future contributor
      // will eventually make. It must return nothing, not everything.
      const { rows } = await pool.query('SELECT * FROM conversations');

      expect(rows).toHaveLength(0);
    });

    it('cannot write a row tagged with another org id (WITH CHECK)', async () => {
      await expect(
        withTenant(alice.organizationId, async (tx) => {
          await tx.query(
            `INSERT INTO conversations (organization_id, channel) VALUES ($1, 'widget')`,
            [bob.organizationId],
          );
        }),
      ).rejects.toThrow(/row-level security/i);
    });

    it('cannot update another org rows into its own context', async () => {
      const bobConversation = await seedConversation(bob.organizationId, 'bob-conversation');

      const updated = await withTenant(alice.organizationId, async (tx) => {
        const { rowCount } = await tx.query(
          `UPDATE conversations SET status = 'closed' WHERE id = $1`,
          [bobConversation],
        );
        return rowCount;
      });

      // The row is invisible, so the UPDATE matches nothing rather than succeeding.
      expect(updated).toBe(0);
    });

    it('cannot delete another org rows', async () => {
      const bobConversation = await seedConversation(bob.organizationId, 'bob-conversation');

      await withTenant(alice.organizationId, async (tx) => {
        await tx.query('DELETE FROM conversations WHERE id = $1', [bobConversation]);
      });

      const stillThere = await withTenant(bob.organizationId, async (tx) => {
        const { rows } = await tx.query('SELECT 1 FROM conversations WHERE id = $1', [bobConversation]);
        return rows.length;
      });

      expect(stillThere).toBe(1);
    });
  });

  describe('the tenant context cannot leak across pooled connections', () => {
    it('does not survive the transaction that set it', async () => {
      await withTenant(alice.organizationId, async (tx) => {
        const { rows } = await tx.query(`SELECT current_setting('app.organization_id', true) AS org`);
        expect(rows[0].org).toBe(alice.organizationId);
      });

      // SET LOCAL reverts at COMMIT. If this ever returns Alice's id, connections are
      // carrying context between requests and the isolation model is broken.
      const { rows } = await pool.query(`SELECT current_setting('app.organization_id', true) AS org`);
      expect(rows[0].org === null || rows[0].org === '').toBe(true);
    });

    it('holds under concurrent interleaved access', async () => {
      await seedConversation(alice.organizationId, 'alice-conversation');
      await seedConversation(bob.organizationId, 'bob-conversation');

      // Hammer both contexts through the same pool at once. Races are where multi-tenant
      // leaks actually live; sequential tests never find them.
      const work = Array.from({ length: 40 }, (_, i) => {
        const actor = i % 2 === 0 ? alice : bob;
        const expected = i % 2 === 0 ? 'alice-conversation' : 'bob-conversation';
        return withTenant(actor.organizationId, async (tx) => {
          const { rows } = await tx.query('SELECT external_ref FROM conversations');
          return { got: rows.map((r) => r.external_ref), expected };
        });
      });

      for (const { got, expected } of await Promise.all(work)) {
        expect(got).toEqual([expected]);
      }
    });

    it('rolls back cleanly and still clears context when the callback throws', async () => {
      await expect(
        withTenant(alice.organizationId, async () => {
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');

      const { rows } = await pool.query(`SELECT current_setting('app.organization_id', true) AS org`);
      expect(rows[0].org === null || rows[0].org === '').toBe(true);
    });

    it('rejects a non-uuid organization id before it reaches the database', async () => {
      await expect(
        withTenant("'; DROP TABLE conversations; --", async () => undefined),
      ).rejects.toThrow(/must be a uuid/);
    });
  });

  describe('no endpoint exposes another org', () => {
    it('GET /organizations lists only your own', async () => {
      const res = await app.inject({ method: 'GET', url: '/organizations', headers: { cookie: alice.cookie } });

      const ids = res.json().organizations.map((o: { id: string }) => o.id);
      expect(ids).toEqual([alice.organizationId]);
      expect(ids).not.toContain(bob.organizationId);
    });

    it("GET /organizations/:id returns 404 for someone else's org", async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/organizations/${bob.organizationId}`,
        headers: { cookie: alice.cookie },
      });

      // 404 and not 403: a 403 would confirm the organization exists.
      expect(res.statusCode).toBe(404);
      expect(res.body).not.toContain('Shop B');
    });

    it("PATCH /organizations/:id/plan cannot change someone else's plan", async () => {
      const res = await app.inject({
        method: 'PATCH',
        url: `/organizations/${bob.organizationId}/plan`,
        headers: { cookie: alice.cookie },
        payload: { planCode: 'scale' },
      });

      expect(res.statusCode).toBe(404);

      const bobOrg = await app.inject({
        method: 'GET',
        url: `/organizations/${bob.organizationId}`,
        headers: { cookie: bob.cookie },
      });
      expect(bobOrg.json().organization.planCode).toBe('starter');
    });

    it('rejects unauthenticated access to org endpoints', async () => {
      for (const url of ['/organizations', `/organizations/${alice.organizationId}`, '/auth/me']) {
        const res = await app.inject({ method: 'GET', url });
        expect(res.statusCode, `${url} must require auth`).toBe(401);
      }
    });
  });

  /**
   * Enforces ADR-001 mechanically. Any future table with an organization_id column that
   * ships without RLS fails here — nobody has to remember, and nobody has to catch it
   * in review.
   */
  describe('the invariant is enforced structurally, not by memory', () => {
    /**
     * Control-plane tables carry an organization_id but are deliberately NOT RLS-scoped,
     * because their queries are inherently cross-organization (docs/adr/001-tenant-isolation.md).
     *
     * This list is an escape hatch, and escape hatches get abused. Adding a table here
     * silently removes the database's guarantee for it and leaves application code as the
     * only thing standing between two merchants' data. Do not add a table to this list to
     * make a failing test pass. If a new table holds merchant business data, the correct
     * fix is a policy in its migration — not an entry here.
     */
    const CONTROL_PLANE_TABLES = new Set(['memberships']);

    it('every data-plane table has RLS enabled and forced', async () => {
      const { rows } = await pool.query<{ tablename: string; rowsecurity: boolean; relforcerowsecurity: boolean }>(`
        SELECT c.relname AS tablename, c.relrowsecurity AS rowsecurity, c.relforcerowsecurity
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relkind = 'r'
          AND EXISTS (
            SELECT 1 FROM information_schema.columns col
            WHERE col.table_schema = 'public'
              AND col.table_name = c.relname
              AND col.column_name = 'organization_id'
          )
      `);

      const dataPlane = rows.filter((t) => !CONTROL_PLANE_TABLES.has(t.tablename));

      expect(dataPlane.length, 'no data-plane tables found — is the query still right?').toBeGreaterThan(0);
      for (const table of dataPlane) {
        expect(table.rowsecurity, `${table.tablename} must ENABLE ROW LEVEL SECURITY`).toBe(true);
        expect(table.relforcerowsecurity, `${table.tablename} must FORCE ROW LEVEL SECURITY`).toBe(true);
      }
    });

    it('the control-plane allowlist has not quietly grown', async () => {
      // A second lock on the escape hatch. Enlarging the allowlist has to be a deliberate
      // edit to this assertion, which a reviewer will see, rather than a one-word addition
      // buried in a set literal.
      expect([...CONTROL_PLANE_TABLES].sort()).toEqual(['memberships']);
    });

    it('every RLS table has a policy covering both read and write', async () => {
      const { rows } = await pool.query<{ tablename: string; cmd: string; qual: string | null; with_check: string | null }>(
        `SELECT tablename, cmd, qual, with_check FROM pg_policies WHERE schemaname = 'public'`,
      );

      expect(rows.length).toBeGreaterThan(0);
      for (const policy of rows) {
        expect(policy.qual, `${policy.tablename} policy needs a USING clause`).toBeTruthy();
        // Without WITH CHECK a tenant can INSERT rows tagged for another tenant.
        expect(policy.with_check, `${policy.tablename} policy needs a WITH CHECK clause`).toBeTruthy();
      }
    });

    it('the application role cannot bypass RLS', async () => {
      const { rows } = await pool.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
        'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user',
      );

      // If either were true, every policy above would be decorative and every test in
      // this file would pass while leaking.
      expect(rows[0]!.rolsuper, 'app role must not be superuser').toBe(false);
      expect(rows[0]!.rolbypassrls, 'app role must not have BYPASSRLS').toBe(false);
    });
  });
});

async function seedConversation(organizationId: string, externalRef: string): Promise<string> {
  return withTenant(organizationId, async (tx) => {
    const { rows } = await tx.query(
      `INSERT INTO conversations (organization_id, channel, external_ref)
       VALUES ($1, 'widget', $2) RETURNING id`,
      [organizationId, externalRef],
    );
    return rows[0].id as string;
  });
}
