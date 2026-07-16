import pg from 'pg';
import { migrate } from '../src/db/migrate.js';

/**
 * Provisions the test database from scratch, then migrates it. Dropping and recreating
 * means the suite always runs against the schema the migrations actually produce — a
 * database that drifted from the migration files would let a broken migration pass CI.
 */
export async function setup(): Promise<void> {
  // Host and port come from DATABASE_URL, which vitest.config.ts already built from
  // TEST_PG_*. Re-deriving them from the environment here would be a second source of
  // truth, and the two would drift — they already did once, silently pointing the suite
  // at the wrong port.
  const target = new URL(process.env.DATABASE_URL!);
  const user = process.env.POSTGRES_USER!;
  const password = process.env.POSTGRES_PASSWORD!;
  const testDb = process.env.POSTGRES_DB!;

  const admin = new pg.Client({
    host: target.hostname,
    port: Number(target.port),
    user,
    password,
    database: 'postgres',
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
