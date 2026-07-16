import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import argon2 from 'argon2';
import { pool } from '../db/pool.js';

const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 30;

export interface User {
  id: string;
  email: string;
  name: string;
}

export async function hashPassword(plain: string): Promise<string> {
  return argon2.hash(plain, { type: argon2.argon2id });
}

export async function verifyPassword(hash: string, plain: string): Promise<boolean> {
  try {
    return await argon2.verify(hash, plain);
  } catch {
    // A malformed hash in the database must read as "wrong password", never as a crash
    // that reveals the account exists.
    return false;
  }
}

export async function createUser(email: string, password: string, name: string): Promise<User> {
  const passwordHash = await hashPassword(password);
  const { rows } = await pool.query<User>(
    `INSERT INTO users (email, password_hash, name)
     VALUES ($1, $2, $3)
     RETURNING id, email, name`,
    [email.trim(), passwordHash, name.trim()],
  );
  return rows[0]!;
}

export async function findUserByEmail(
  email: string,
): Promise<(User & { passwordHash: string }) | null> {
  const { rows } = await pool.query(
    `SELECT id, email, name, password_hash AS "passwordHash"
     FROM users WHERE lower(email) = lower($1)`,
    [email.trim()],
  );
  return rows[0] ?? null;
}

/**
 * Returns the raw token — the only time it exists in plaintext. The database stores
 * a SHA-256 of it, so a database read cannot be replayed as a live session.
 *
 * SHA-256 rather than argon2 here on purpose: the token is 256 bits of CSPRNG output,
 * so there is nothing to brute-force, and login/session-lookup happens on every request.
 * Passwords get argon2 because humans choose them.
 */
export async function createSession(userId: string): Promise<{ token: string; expiresAt: Date }> {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
  await pool.query(
    `INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1, $2, $3)`,
    [userId, hashToken(token), expiresAt],
  );
  return { token, expiresAt };
}

export async function resolveSession(token: string): Promise<User | null> {
  const { rows } = await pool.query<User>(
    `SELECT u.id, u.email, u.name
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.expires_at > now()`,
    [hashToken(token)],
  );
  return rows[0] ?? null;
}

export async function destroySession(token: string): Promise<void> {
  await pool.query('DELETE FROM sessions WHERE token_hash = $1', [hashToken(token)]);
}

export async function deleteExpiredSessions(): Promise<number> {
  const { rowCount } = await pool.query('DELETE FROM sessions WHERE expires_at <= now()');
  return rowCount ?? 0;
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Constant-time compare, exported for tests that assert we do not leak timing.
 */
export function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}
