import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { adminDatabaseUrl, config } from '../config.js';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '../../migrations');

/**
 * Migrations run as the superuser. Request handling never does — that separation is the
 * whole point of the isolation model (docs/adr/001-tenant-isolation.md).
 */
export async function migrate(): Promise<string[]> {
  const client = new pg.Client({ connectionString: adminDatabaseUrl() });
  await client.connect();
  const applied: string[] = [];

  try {
    await ensureAppRole(client);

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name       text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort();

    for (const file of files) {
      const { rows } = await client.query('SELECT 1 FROM schema_migrations WHERE name = $1', [file]);
      if (rows.length > 0) continue;

      const sql = await readFile(join(MIGRATIONS_DIR, file), 'utf8');
      // Each migration is one transaction: it applies completely or not at all. A
      // half-applied migration that added a table but not its RLS policy would be an
      // open tenant boundary.
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
        await client.query('COMMIT');
        applied.push(file);
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${file} failed: ${(err as Error).message}`, { cause: err });
      }
    }

    // Re-applied every run so tables created by a new migration are always reachable by
    // the app role, without each migration having to remember its own grants.
    await grantAppPrivileges(client);
  } finally {
    await client.end();
  }

  return applied;
}

async function ensureAppRole(client: pg.Client): Promise<void> {
  const { rows } = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [
    config.APP_DB_USER,
  ]);

  if (rows.length === 0) {
    await client.query(
      `CREATE ROLE ${quoteIdent(config.APP_DB_USER)} LOGIN PASSWORD ${quoteLiteral(config.APP_DB_PASSWORD)}`,
    );
  } else {
    await client.query(
      `ALTER ROLE ${quoteIdent(config.APP_DB_USER)} WITH LOGIN PASSWORD ${quoteLiteral(config.APP_DB_PASSWORD)}`,
    );
  }

  // Belt and braces. A role with either attribute would silently ignore every RLS
  // policy in the database, and the tests would still pass.
  await client.query(
    `ALTER ROLE ${quoteIdent(config.APP_DB_USER)} NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`,
  );
}

async function grantAppPrivileges(client: pg.Client): Promise<void> {
  const role = quoteIdent(config.APP_DB_USER);
  await client.query(`GRANT CONNECT ON DATABASE ${quoteIdent(config.POSTGRES_DB)} TO ${role}`);
  await client.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
  await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role}`);
  await client.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${role}`);
  // Migrations REVOKE their SECURITY DEFINER functions from PUBLIC and rely on this to
  // hand execute rights to the app role alone. Keep SECURITY DEFINER functions narrow —
  // each one is a deliberate hole in RLS, and this grant is what opens it. Today there is
  // exactly one (resolve_widget_key: public key -> organization id, nothing else).
  await client.query(`GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO ${role}`);
  // No DDL, no schema ownership. The app can read and write rows; it cannot drop a
  // policy or a table.
  await client.query(`REVOKE ALL ON schema_migrations FROM ${role}`);
}

/** Identifiers cannot be parameterised. These come from config, never from a request. */
function quoteIdent(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(`Unsafe SQL identifier: ${name}`);
  }
  return `"${name}"`;
}

function quoteLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

// Allow `npm run migrate` as well as import from tests.
if (import.meta.url === `file://${process.argv[1]}`) {
  const applied = await migrate();
  console.log(applied.length ? `Applied: ${applied.join(', ')}` : 'Already up to date.');
  process.exit(0);
}
