import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { isOriginAllowed, createWidgetConfig, resolveWidgetKey, type WidgetConfig } from '../../src/widget/service.js';
import { pool } from '../../src/db/pool.js';
import { withTenant } from '../../src/db/tenant.js';
import { closeAdminPool, createActor, resetDatabase, testApp } from '../helpers.js';

/**
 * Widget tests that do NOT call Claude.
 *
 * The agent's behaviour is covered by tests/agent/agent.eval.test.ts against real API
 * calls. These cover the surface around it: key resolution, origin control, abuse limits,
 * and tenant isolation — the parts that must hold on a public, unauthenticated endpoint
 * that spends money on every request.
 */

let app: FastifyInstance;
let shopA: string;
let shopB: string;
let keyA: string;
let keyB: string;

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
  const a = await createActor(app, 'a@shop-a.com', 'Shop A');
  const b = await createActor(app, 'b@shop-b.com', 'Shop B');
  shopA = a.organizationId;
  shopB = b.organizationId;
  keyA = await createWidgetConfig(shopA, { greeting: 'Oi! Como posso ajudar?' });
  keyB = await createWidgetConfig(shopB);
});

describe('widget key resolution', () => {
  it('resolves a key to its own organization', async () => {
    const config = await resolveWidgetKey(keyA);
    expect(config?.organizationId).toBe(shopA);
    expect(config?.greeting).toBe('Oi! Como posso ajudar?');
  });

  it('never resolves one merchant key to another merchant', async () => {
    const a = await resolveWidgetKey(keyA);
    const b = await resolveWidgetKey(keyB);
    expect(a?.organizationId).toBe(shopA);
    expect(b?.organizationId).toBe(shopB);
    expect(a?.organizationId).not.toBe(b?.organizationId);
  });

  it('returns null for an unknown key', async () => {
    expect(await resolveWidgetKey('wk_does_not_exist')).toBeNull();
  });

  it('returns null for a disabled widget', async () => {
    await withTenant(shopA, async (tx) => {
      await tx.query('UPDATE widget_configs SET is_enabled = false WHERE organization_id = $1', [shopA]);
    });
    // Same answer as an unknown key — distinguishing them would let someone probe which
    // merchants exist.
    expect(await resolveWidgetKey(keyA)).toBeNull();
  });

  it('issues unguessable keys', async () => {
    expect(keyA).toMatch(/^wk_[A-Za-z0-9_-]{20,}$/);
    expect(keyA).not.toBe(keyB);
  });
});

describe('origin control', () => {
  const config = (origins: string[]): WidgetConfig => ({
    organizationId: 'x',
    maxMessagesPerSession: 30,
    maxMessagesPerDay: 2000,
    allowedOrigins: origins,
    agentInstructions: null,
    greeting: null,
  });

  it('allows any origin when the merchant has not restricted it', () => {
    // The widget key is public by necessity — it ships in the page source. An empty
    // allowlist is the merchant's explicit choice, and the daily cap is the backstop.
    expect(isOriginAllowed(config([]), 'https://anything.com')).toBe(true);
    expect(isOriginAllowed(config([]), undefined)).toBe(true);
  });

  it('allows a listed origin', () => {
    expect(isOriginAllowed(config(['loja.com.br']), 'https://loja.com.br')).toBe(true);
    expect(isOriginAllowed(config(['https://loja.com.br']), 'https://loja.com.br')).toBe(true);
  });

  it('rejects an unlisted origin', () => {
    // This is the whole point: someone lifts the key from the page source and tries to
    // run their own conversations on this merchant's budget.
    expect(isOriginAllowed(config(['loja.com.br']), 'https://evil.com')).toBe(false);
  });

  it('rejects a missing origin when restricted', () => {
    expect(isOriginAllowed(config(['loja.com.br']), undefined)).toBe(false);
  });

  it('supports subdomain wildcards', () => {
    // Merchants run shops on www and on the bare apex. Making them list both is the kind
    // of friction that fails onboarding.
    expect(isOriginAllowed(config(['.loja.com.br']), 'https://www.loja.com.br')).toBe(true);
    expect(isOriginAllowed(config(['.loja.com.br']), 'https://loja.com.br')).toBe(true);
    expect(isOriginAllowed(config(['.loja.com.br']), 'https://loja.com.br.evil.com')).toBe(false);
  });

  it('is not fooled by a lookalike suffix', () => {
    expect(isOriginAllowed(config(['loja.com.br']), 'https://notloja.com.br')).toBe(false);
    expect(isOriginAllowed(config(['loja.com.br']), 'https://loja.com.br.evil.com')).toBe(false);
  });

  it('rejects a malformed origin', () => {
    expect(isOriginAllowed(config(['loja.com.br']), 'not-a-url')).toBe(false);
  });
});

describe('widget HTTP surface', () => {
  it('rejects a request with no key', async () => {
    const res = await app.inject({ method: 'POST', url: '/widget/session' });
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toBe('missing_widget_key');
  });

  it('rejects an invalid key', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/widget/session',
      headers: { 'x-widget-key': 'wk_nope' },
    });
    expect(res.statusCode).toBe(401);
  });

  it('starts a session and returns the greeting', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/widget/session',
      headers: { 'x-widget-key': keyA },
    });

    expect(res.statusCode).toBe(201);
    expect(res.json().session_token).toMatch(/^[A-Za-z0-9_-]{20,}$/);
    expect(res.json().greeting).toBe('Oi! Como posso ajudar?');
  });

  it('stores only a hash of the session token', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/widget/session',
      headers: { 'x-widget-key': keyA },
    });
    const token = res.json().session_token;

    const stored = await withTenant(shopA, async (tx) => {
      const { rows } = await tx.query<{ token_hash: string }>('SELECT token_hash FROM widget_sessions');
      return rows[0]!.token_hash;
    });

    // A database read must not yield a session that can spend the merchant's budget.
    expect(stored).not.toBe(token);
    expect(stored).toHaveLength(64);
  });

  it('starts a session the way a BROWSER does — content-type json, empty body', async () => {
    // The regression that shipped: widget.js sends `content-type: application/json` with
    // no body on the session request. Every curl test omitted the header, so this passed
    // in CI and failed on the first real browser click. This test sends exactly what a
    // browser fetch sends.
    const res = await app.inject({
      method: 'POST',
      url: '/widget/session',
      headers: { 'x-widget-key': keyA, 'content-type': 'application/json' },
      // No payload — an empty body with a json content-type, as fetch produces.
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().session_token).toBeTruthy();
  });

  it('rejects a message with no session', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/widget/message',
      headers: { 'x-widget-key': keyA },
      payload: { message: 'oi' },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toBe('missing_session');
  });

  it('rejects a forged session token', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/widget/message',
      headers: { 'x-widget-key': keyA, 'x-widget-session': 'made-up' },
      payload: { message: 'oi' },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error).toBe('invalid_session');
  });

  it("rejects shop B's session token used with shop A's key", async () => {
    const sessionB = await app.inject({
      method: 'POST',
      url: '/widget/session',
      headers: { 'x-widget-key': keyB },
    });
    const tokenB = sessionB.json().session_token;

    // Cross-tenant session replay. RLS scopes the lookup to shop A, so shop B's session
    // is simply not there — it fails closed rather than leaking a conversation.
    const res = await app.inject({
      method: 'POST',
      url: '/widget/message',
      headers: { 'x-widget-key': keyA, 'x-widget-session': tokenB },
      payload: { message: 'oi' },
    });
    expect(res.statusCode).toBe(401);
  });

  it('rejects an over-long message before spending anything', async () => {
    const session = await app.inject({
      method: 'POST',
      url: '/widget/session',
      headers: { 'x-widget-key': keyA },
    });

    const res = await app.inject({
      method: 'POST',
      url: '/widget/message',
      headers: { 'x-widget-key': keyA, 'x-widget-session': session.json().session_token },
      payload: { message: 'a'.repeat(5000) },
    });
    // Rejected at validation, before the agent runs — a 5000-char prompt should never
    // reach the model and never cost anything.
    expect(res.statusCode).toBe(400);
  });

  it('answers CORS preflight', async () => {
    const res = await app.inject({
      method: 'OPTIONS',
      url: '/widget/message',
      headers: { origin: 'https://loja.com.br' },
    });
    expect(res.statusCode).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe('https://loja.com.br');
    // Never '*' — a wildcard would let any page on the internet spend a merchant's budget.
    expect(res.headers['access-control-allow-origin']).not.toBe('*');
  });

  it('rejects a request from an origin the merchant did not allow', async () => {
    await createWidgetConfig(shopA, { allowedOrigins: ['loja.com.br'] });
    const key = await withTenant(shopA, async (tx) => {
      const { rows } = await tx.query<{ public_key: string }>(
        'SELECT public_key FROM widget_configs WHERE organization_id = $1',
        [shopA],
      );
      return rows[0]!.public_key;
    });

    const res = await app.inject({
      method: 'POST',
      url: '/widget/session',
      headers: { 'x-widget-key': key, origin: 'https://evil.com' },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe('origin_not_allowed');
  });
});

describe('abuse limits', () => {
  it('stops a session at its message cap', async () => {
    await withTenant(shopA, async (tx) => {
      await tx.query('UPDATE widget_configs SET max_messages_per_session = 2 WHERE organization_id = $1', [
        shopA,
      ]);
    });

    const session = await app.inject({
      method: 'POST',
      url: '/widget/session',
      headers: { 'x-widget-key': keyA },
    });
    const token = session.json().session_token;

    await withTenant(shopA, async (tx) => {
      await tx.query('UPDATE widget_sessions SET message_count = 2');
    });

    const res = await app.inject({
      method: 'POST',
      url: '/widget/message',
      headers: { 'x-widget-key': keyA, 'x-widget-session': token },
      payload: { message: 'oi' },
    });

    // 429 before the agent runs. At ~$0.017/turn an uncapped session is an uncapped bill.
    expect(res.statusCode).toBe(429);
    expect(res.json().error).toBe('session_limit_reached');
  });

  it('stops a merchant at its daily cap', async () => {
    await withTenant(shopA, async (tx) => {
      await tx.query('UPDATE widget_configs SET max_messages_per_day = 0 WHERE organization_id = $1', [
        shopA,
      ]);
    });

    const res = await app.inject({
      method: 'POST',
      url: '/widget/session',
      headers: { 'x-widget-key': keyA },
    });
    expect(res.statusCode).toBe(429);
    expect(res.json().error).toBe('daily_limit_reached');
  });

  it("one merchant's traffic does not consume another's daily budget", async () => {
    // The daily count is a data-plane query. Scoped wrongly, a busy merchant would lock
    // out every other merchant on the platform.
    await withTenant(shopB, async (tx) => {
      const { rows } = await tx.query<{ id: string }>(
        `INSERT INTO conversations (organization_id, channel) VALUES ($1, 'widget') RETURNING id`,
        [shopB],
      );
      for (let i = 0; i < 50; i++) {
        await tx.query(
          `INSERT INTO messages (organization_id, conversation_id, role, content)
           VALUES ($1, $2, 'customer', 'spam')`,
          [shopB, rows[0]!.id],
        );
      }
    });

    await withTenant(shopA, async (tx) => {
      await tx.query('UPDATE widget_configs SET max_messages_per_day = 10 WHERE organization_id = $1', [
        shopA,
      ]);
    });

    const res = await app.inject({
      method: 'POST',
      url: '/widget/session',
      headers: { 'x-widget-key': keyA },
    });
    expect(res.statusCode).toBe(201);
  });
});
