import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createSession, deleteExpiredSessions } from '../src/auth/service.js';
import { pool } from '../src/db/pool.js';
import { closeAdminPool, resetDatabase, testApp } from './helpers.js';

describe('auth', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = testApp();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await pool.end();
    await closeAdminPool();
  });

  beforeEach(resetDatabase);

  const signup = (payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: '/auth/signup', payload });

  const login = (payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: '/auth/login', payload });

  it('signs up and issues an httpOnly session cookie', async () => {
    const res = await signup({ email: 'fabio@youshops.cloud', password: 'a-real-password', name: 'Fabio' });

    expect(res.statusCode).toBe(201);
    expect(res.json().user).toMatchObject({ email: 'fabio@youshops.cloud', name: 'Fabio' });
    expect(res.json().user).not.toHaveProperty('passwordHash');

    const cookie = String(res.headers['set-cookie']);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');
  });

  it('never stores the password in plaintext', async () => {
    await signup({ email: 'a@b.com', password: 'super-secret-value', name: 'A' });

    const { rows } = await pool.query('SELECT password_hash FROM users');
    expect(rows[0].password_hash).not.toContain('super-secret-value');
    expect(rows[0].password_hash).toMatch(/^\$argon2id\$/);
  });

  it('rejects a duplicate email case-insensitively', async () => {
    await signup({ email: 'fabio@youshops.cloud', password: 'a-real-password', name: 'Fabio' });
    const res = await signup({ email: 'FABIO@youshops.cloud', password: 'another-password', name: 'Impostor' });

    expect(res.statusCode).toBe(409);
  });

  it('logs in case-insensitively', async () => {
    await signup({ email: 'fabio@youshops.cloud', password: 'a-real-password', name: 'Fabio' });
    const res = await login({ email: 'Fabio@YouShops.Cloud', password: 'a-real-password' });

    expect(res.statusCode).toBe(200);
  });

  it('gives the same answer for a wrong password and a missing account', async () => {
    await signup({ email: 'real@x.com', password: 'a-real-password', name: 'Real' });

    const wrongPassword = await login({ email: 'real@x.com', password: 'wrong-password' });
    const noSuchUser = await login({ email: 'ghost@x.com', password: 'wrong-password' });

    // Distinguishable responses would confirm which emails have accounts.
    expect(wrongPassword.statusCode).toBe(401);
    expect(noSuchUser.statusCode).toBe(401);
    expect(wrongPassword.json()).toEqual(noSuchUser.json());
  });

  it('rejects a password shorter than 8 characters', async () => {
    const res = await signup({ email: 'a@b.com', password: 'short', name: 'A' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('validation_failed');
  });

  it('rejects a malformed email', async () => {
    const res = await signup({ email: 'not-an-email', password: 'a-real-password', name: 'A' });
    expect(res.statusCode).toBe(400);
  });

  it('stores only a hash of the session token', async () => {
    const res = await signup({ email: 'a@b.com', password: 'a-real-password', name: 'A' });
    const token = String(res.headers['set-cookie']).split(';')[0]!.split('=')[1]!;

    const { rows } = await pool.query('SELECT token_hash FROM sessions');
    // A database read must not yield a replayable session.
    expect(rows[0].token_hash).not.toBe(token);
    expect(rows[0].token_hash).toHaveLength(64);
  });

  it('resolves an authenticated request via the cookie', async () => {
    const res = await signup({ email: 'a@b.com', password: 'a-real-password', name: 'A' });
    const cookie = String(res.headers['set-cookie']).split(';')[0]!;

    const me = await app.inject({ method: 'GET', url: '/auth/me', headers: { cookie } });
    expect(me.statusCode).toBe(200);
    expect(me.json().user.email).toBe('a@b.com');
  });

  it('rejects a forged session token', async () => {
    const me = await app.inject({ method: 'GET', url: '/auth/me', headers: { cookie: 'sid=made-up-token' } });
    expect(me.statusCode).toBe(401);
  });

  it('logout invalidates the session immediately', async () => {
    const res = await signup({ email: 'a@b.com', password: 'a-real-password', name: 'A' });
    const cookie = String(res.headers['set-cookie']).split(';')[0]!;

    await app.inject({ method: 'POST', url: '/auth/logout', headers: { cookie } });

    const me = await app.inject({ method: 'GET', url: '/auth/me', headers: { cookie } });
    expect(me.statusCode).toBe(401);
  });

  it('rejects an expired session', async () => {
    const user = await signup({ email: 'a@b.com', password: 'a-real-password', name: 'A' });
    const userId = user.json().user.id;

    const { token } = await createSession(userId);
    await pool.query(`UPDATE sessions SET expires_at = now() - interval '1 hour'`);

    const me = await app.inject({ method: 'GET', url: '/auth/me', headers: { cookie: `sid=${token}` } });
    expect(me.statusCode).toBe(401);
  });

  it('prunes expired sessions', async () => {
    const user = await signup({ email: 'a@b.com', password: 'a-real-password', name: 'A' });
    await createSession(user.json().user.id);
    await pool.query(`UPDATE sessions SET expires_at = now() - interval '1 hour'`);

    expect(await deleteExpiredSessions()).toBeGreaterThan(0);
    const { rows } = await pool.query('SELECT 1 FROM sessions');
    expect(rows).toHaveLength(0);
  });
});
