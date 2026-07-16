import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pool } from '../src/db/pool.js';
import { closeAdminPool, createActor, resetDatabase, testApp } from './helpers.js';

describe('organizations and plans', () => {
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

  it('lists the seeded plans', async () => {
    const res = await app.inject({ method: 'GET', url: '/plans' });

    expect(res.statusCode).toBe(200);
    expect(res.json().plans.map((p: { code: string }) => p.code)).toEqual([
      'starter',
      'professional',
      'scale',
    ]);
  });

  it('creates an organization and makes the creator its owner', async () => {
    const actor = await createActor(app, 'fabio@youshops.cloud', 'Loja do Fabio');

    const res = await app.inject({
      method: 'GET',
      url: `/organizations/${actor.organizationId}`,
      headers: { cookie: actor.cookie },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().organization.name).toBe('Loja do Fabio');
    expect(res.json().role).toBe('owner');
  });

  it('slugifies accented names', async () => {
    const actor = await createActor(app, 'a@b.com', 'Açaí & Cia Refrigeração');

    const res = await app.inject({
      method: 'GET',
      url: `/organizations/${actor.organizationId}`,
      headers: { cookie: actor.cookie },
    });
    expect(res.json().organization.slug).toBe('acai-cia-refrigeracao');
  });

  it('gives colliding names distinct slugs', async () => {
    const a = await createActor(app, 'a@b.com', 'Loja');
    const b = await createActor(app, 'c@d.com', 'Loja');

    const slugOf = async (actor: { organizationId: string; cookie: string }) => {
      const res = await app.inject({
        method: 'GET',
        url: `/organizations/${actor.organizationId}`,
        headers: { cookie: actor.cookie },
      });
      return res.json().organization.slug;
    };

    expect(await slugOf(a)).toBe('loja');
    expect(await slugOf(b)).toBe('loja-2');
  });

  it('rejects an unknown plan', async () => {
    const actor = await createActor(app, 'a@b.com', 'Shop');

    const res = await app.inject({
      method: 'POST',
      url: '/organizations',
      headers: { cookie: actor.cookie },
      payload: { name: 'Another', planCode: 'enterprise-unlimited' },
    });

    expect(res.statusCode).toBe(400);
  });

  it('does not create a half-built organization when the plan is invalid', async () => {
    const actor = await createActor(app, 'a@b.com', 'Shop');

    await app.inject({
      method: 'POST',
      url: '/organizations',
      headers: { cookie: actor.cookie },
      payload: { name: 'Ghost Org', planCode: 'nope' },
    });

    const { rows } = await pool.query(`SELECT 1 FROM organizations WHERE name = 'Ghost Org'`);
    expect(rows).toHaveLength(0);
  });

  it('changes plan', async () => {
    const actor = await createActor(app, 'a@b.com', 'Shop');

    const res = await app.inject({
      method: 'PATCH',
      url: `/organizations/${actor.organizationId}/plan`,
      headers: { cookie: actor.cookie },
      payload: { planCode: 'professional' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().organization.planCode).toBe('professional');
  });

  it('requires auth to create an organization', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/organizations',
      payload: { name: 'Shop', planCode: 'starter' },
    });
    expect(res.statusCode).toBe(401);
  });
});
