import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { buildApp } from '../src/app.js';
import { adminDatabaseUrl } from '../src/config.js';

/**
 * Cleanup runs as the superuser, not through the app pool.
 *
 * The app role deliberately has no TRUNCATE privilege — it can read and write rows, but
 * it cannot wipe tables. That is the intended production posture, so the tests work
 * around it rather than weakening the grant to make the suite convenient.
 */
const adminPool = new pg.Pool({ connectionString: adminDatabaseUrl(), max: 2 });

export async function resetDatabase(): Promise<void> {
  await adminPool.query(`
    TRUNCATE outcomes, recommendations, agent_actions, messages, conversations,
             memberships, organizations, sessions, users
    RESTART IDENTITY CASCADE
  `);
}

export async function closeAdminPool(): Promise<void> {
  await adminPool.end();
}

export function testApp(): FastifyInstance {
  return buildApp();
}

export interface Actor {
  user: { id: string; email: string; name: string };
  cookie: string;
  organizationId: string;
}

/**
 * Creates a signed-up user with their own organization. The isolation tests need two
 * of these that know nothing about each other.
 */
export async function createActor(
  app: FastifyInstance,
  email: string,
  orgName: string,
): Promise<Actor> {
  const signup = await app.inject({
    method: 'POST',
    url: '/auth/signup',
    payload: { email, password: 'correct-horse-battery', name: email.split('@')[0] },
  });
  if (signup.statusCode !== 201) {
    throw new Error(`signup failed for ${email}: ${signup.statusCode} ${signup.body}`);
  }

  const cookie = extractCookie(signup.headers['set-cookie']);

  const org = await app.inject({
    method: 'POST',
    url: '/organizations',
    headers: { cookie },
    payload: { name: orgName, planCode: 'starter' },
  });
  if (org.statusCode !== 201) {
    throw new Error(`org creation failed for ${orgName}: ${org.statusCode} ${org.body}`);
  }

  return {
    user: signup.json().user,
    cookie,
    organizationId: org.json().organization.id,
  };
}

function extractCookie(raw: string | string[] | undefined): string {
  const header = Array.isArray(raw) ? raw[0] : raw;
  if (!header) throw new Error('no session cookie issued');
  return header.split(';')[0]!;
}
