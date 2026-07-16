import pg from 'pg';
import { migrate } from '../src/db/migrate.js';

/**
 * Provisions the test database from scratch, then migrates it. Dropping and recreating
 * means the suite always runs against the schema the migrations actually produce — a
 * database that drifted from the migration files would let a broken migration pass CI.
 */
export async function setup(): Promise<void> {
  const host = process.env.TEST_PG_HOST ?? 'localhost';
  const port = process.env.TEST_PG_PORT ?? '5432';
  const user = process.env.POSTGRES_USER!;
  const password = process.env.POSTGRES_PASSWORD!;
  const testDb = process.env.POSTGRES_DB!;

  const admin = new pg.Client({
    connectionString: `postgres://${user}:${password}@${host}:${port}/postgres`,
  });

  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${ident(testDb)} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${ident(testDb)}`);
  } finally {
    await admin.end();
  }

  const applied = await migrate();
  if (applied.length === 0) {
    throw new Error('globalSetup: no migrations applied to a freshly created database');
  }
}

function ident(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`Unsafe identifier: ${name}`);
  return `"${name}"`;
}
