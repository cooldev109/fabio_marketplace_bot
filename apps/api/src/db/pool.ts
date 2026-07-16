import pg from 'pg';
import { config } from '../config.js';

// Numerics arrive as strings by default because they can exceed JS number precision.
// cost_usd and confidence are small and bounded, and callers want numbers.
pg.types.setTypeParser(pg.types.builtins.NUMERIC, (v) => (v === null ? null : Number(v)));

/**
 * The application pool. Connects as APP_DB_USER — a role with no BYPASSRLS.
 * This is what makes the row-level security policies binding rather than advisory.
 */
export const pool = new pg.Pool({
  connectionString: config.DATABASE_URL,
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});

export async function closePool(): Promise<void> {
  await pool.end();
}
