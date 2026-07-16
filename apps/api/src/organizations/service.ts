import { pool } from '../db/pool.js';

export interface Organization {
  id: string;
  name: string;
  slug: string;
  planId: string;
  planCode: string;
  createdAt: Date;
}

export type Role = 'owner' | 'admin' | 'agent';

export async function listPlans() {
  const { rows } = await pool.query(
    `SELECT id, code, name, limits FROM plans WHERE is_active = true ORDER BY created_at`,
  );
  return rows;
}

/**
 * Creates the organization and makes the creator its owner, atomically. A half-created
 * organization with no owner would be unreachable — nobody could administer it.
 */
export async function createOrganization(
  userId: string,
  name: string,
  planCode: string,
): Promise<Organization> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const { rows: planRows } = await client.query('SELECT id FROM plans WHERE code = $1 AND is_active = true', [planCode]);
    const plan = planRows[0];
    if (!plan) {
      throw Object.assign(new Error(`Unknown plan: ${planCode}`), { statusCode: 400 });
    }

    const slug = await uniqueSlug(client, name);

    const { rows } = await client.query(
      `INSERT INTO organizations (name, slug, plan_id)
       VALUES ($1, $2, $3)
       RETURNING id, name, slug, plan_id AS "planId", created_at AS "createdAt"`,
      [name.trim(), slug, plan.id],
    );
    const org = rows[0]!;

    await client.query(
      `INSERT INTO memberships (organization_id, user_id, role) VALUES ($1, $2, 'owner')`,
      [org.id, userId],
    );

    await client.query('COMMIT');
    return { ...org, planCode };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function listOrganizationsForUser(userId: string): Promise<Organization[]> {
  const { rows } = await pool.query<Organization>(
    `SELECT o.id, o.name, o.slug, o.plan_id AS "planId", p.code AS "planCode", o.created_at AS "createdAt"
     FROM organizations o
     JOIN memberships m ON m.organization_id = o.id
     JOIN plans p ON p.id = o.plan_id
     WHERE m.user_id = $1
     ORDER BY o.created_at`,
    [userId],
  );
  return rows;
}

/**
 * The control-plane authorization check. Returns the user's role in the organization,
 * or null if they are not a member.
 *
 * This is the single gate protecting control-plane reads. The data plane does not rely
 * on it — row-level security covers that independently (docs/adr/001-tenant-isolation.md).
 */
export async function getMembership(userId: string, organizationId: string): Promise<Role | null> {
  const { rows } = await pool.query<{ role: Role }>(
    'SELECT role FROM memberships WHERE user_id = $1 AND organization_id = $2',
    [userId, organizationId],
  );
  return rows[0]?.role ?? null;
}

export async function getOrganization(organizationId: string): Promise<Organization | null> {
  const { rows } = await pool.query<Organization>(
    `SELECT o.id, o.name, o.slug, o.plan_id AS "planId", p.code AS "planCode", o.created_at AS "createdAt"
     FROM organizations o
     JOIN plans p ON p.id = o.plan_id
     WHERE o.id = $1`,
    [organizationId],
  );
  return rows[0] ?? null;
}

export async function setPlan(organizationId: string, planCode: string): Promise<Organization> {
  const { rows } = await pool.query(
    `UPDATE organizations o
     SET plan_id = p.id
     FROM plans p
     WHERE o.id = $1 AND p.code = $2 AND p.is_active = true
     RETURNING o.id, o.name, o.slug, o.plan_id AS "planId", o.created_at AS "createdAt"`,
    [organizationId, planCode],
  );
  const org = rows[0];
  if (!org) {
    throw Object.assign(new Error(`Unknown plan: ${planCode}`), { statusCode: 400 });
  }
  return { ...org, planCode };
}

async function uniqueSlug(client: { query: typeof pool.query }, name: string): Promise<string> {
  const base =
    name
      .normalize('NFD')
      .replace(/\p{Diacritic}/gu, '') // Brazilian names will carry accents
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'org';

  for (let attempt = 0; attempt < 50; attempt++) {
    const candidate = attempt === 0 ? base : `${base}-${attempt + 1}`;
    const { rows } = await client.query('SELECT 1 FROM organizations WHERE slug = $1', [candidate]);
    if (rows.length === 0) return candidate;
  }
  return `${base}-${Date.now()}`;
}
