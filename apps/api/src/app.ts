import cookie from '@fastify/cookie';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import { config } from './config.js';
import {
  createSession,
  createUser,
  destroySession,
  findUserByEmail,
  resolveSession,
  verifyPassword,
  type User,
} from './auth/service.js';
import { registerOnboardingRoutes } from './onboarding/routes.js';
import { registerWidgetRoutes } from './widget/routes.js';
import {
  createOrganization,
  getMembership,
  getOrganization,
  listOrganizationsForUser,
  listPlans,
  setPlan,
  type Role,
} from './organizations/service.js';

const SESSION_COOKIE = 'sid';

declare module 'fastify' {
  interface FastifyRequest {
    user?: User;
    membershipRole?: Role;
  }
}

export function buildApp(): FastifyInstance {
  const app = Fastify({
    logger: config.NODE_ENV === 'test' ? false : { level: 'info' },
  });

  // A POST that declares application/json but sends an empty body is valid for our
  // bodyless endpoints (widget session start, category approve). Fastify rejects it by
  // default; treat an empty JSON body as {} rather than a 400. This is the exact bug that
  // made the widget fail from a real browser while passing every curl test — a browser
  // fetch always sends content-type, curl did not.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    if (body === '' || body == null) return done(null, {});
    try {
      done(null, JSON.parse(body as string));
    } catch (err) {
      (err as { statusCode?: number }).statusCode = 400;
      done(err as Error, undefined);
    }
  });

  app.register(cookie, { secret: config.SESSION_SECRET });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof z.ZodError) {
      return reply.status(400).send({
        error: 'validation_failed',
        details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }

    const error = err as { statusCode?: number; message?: string };
    const status = error.statusCode ?? 500;
    if (status >= 500) {
      app.log.error(err);
      // Never surface internals — an error message is an information leak.
      return reply.status(500).send({ error: 'internal_error' });
    }
    return reply.status(status).send({ error: error.message ?? 'request_failed' });
  });

  // Public, unauthenticated, cross-origin. Registered before the authenticated routes so
  // its own key/origin checks are unmistakably its own — nothing here shares the session
  // cookie path.
  registerWidgetRoutes(app);

  app.get('/health', async () => ({ status: 'ok' }));

  // Hitting the API root should say what this is and what it exposes, rather than a bare
  // "route not found" that reads as a broken deployment.
  app.get('/', async () => ({
    service: 'youshops-api',
    status: 'ok',
    endpoints: {
      'GET /health': 'liveness',
      'GET /plans': 'available service plans',
      'POST /auth/signup': 'create an account',
      'POST /auth/login': 'start a session',
      'POST /auth/logout': 'end the session',
      'GET /auth/me': 'current user',
      'POST /organizations': 'create an organization',
      'GET /organizations': 'organizations you belong to',
      'GET /organizations/:id': 'organization detail',
      'PATCH /organizations/:id/plan': 'change plan',
    },
  }));

  // -------------------------------------------------------------------------
  // Auth
  // -------------------------------------------------------------------------
  const credentials = z.object({
    email: z.string().email(),
    password: z.string().min(8, 'password must be at least 8 characters'),
    name: z.string().min(1),
  });

  app.post('/auth/signup', async (req, reply) => {
    const body = credentials.parse(req.body);

    const existing = await findUserByEmail(body.email);
    if (existing) {
      return reply.status(409).send({ error: 'email_taken' });
    }

    const user = await createUser(body.email, body.password, body.name);
    await issueSession(reply, user.id);
    return reply.status(201).send({ user });
  });

  app.post('/auth/login', async (req, reply) => {
    const body = credentials.omit({ name: true }).parse(req.body);
    const user = await findUserByEmail(body.email);

    // Same response whether the account is absent or the password is wrong. A distinct
    // "no such user" is an account-enumeration oracle.
    if (!user || !(await verifyPassword(user.passwordHash, body.password))) {
      return reply.status(401).send({ error: 'invalid_credentials' });
    }

    await issueSession(reply, user.id);
    return reply.send({ user: { id: user.id, email: user.email, name: user.name } });
  });

  app.post('/auth/logout', { preHandler: requireAuth }, async (req, reply) => {
    const token = req.cookies[SESSION_COOKIE];
    if (token) await destroySession(token);
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return reply.status(204).send();
  });

  app.get('/auth/me', { preHandler: requireAuth }, async (req) => ({ user: req.user }));

  // -------------------------------------------------------------------------
  // Plans & organizations
  // -------------------------------------------------------------------------
  app.get('/plans', async () => ({ plans: await listPlans() }));

  app.post('/organizations', { preHandler: requireAuth }, async (req, reply) => {
    const body = z
      .object({ name: z.string().min(1).max(120), planCode: z.string().min(1) })
      .parse(req.body);

    const org = await createOrganization(req.user!.id, body.name, body.planCode);
    return reply.status(201).send({ organization: org });
  });

  app.get('/organizations', { preHandler: requireAuth }, async (req) => ({
    organizations: await listOrganizationsForUser(req.user!.id),
  }));

  app.get('/organizations/:id', { preHandler: [requireAuth, requireMembership] }, async (req) => {
    const { id } = req.params as { id: string };
    return { organization: await getOrganization(id), role: req.membershipRole };
  });

  // Everything a merchant configures. Same auth + membership guard as the routes above.
  registerOnboardingRoutes(app, requireMembership, requireAuth);

  app.patch('/organizations/:id/plan', { preHandler: [requireAuth, requireMembership] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = z.object({ planCode: z.string().min(1) }).parse(req.body);

    if (req.membershipRole !== 'owner' && req.membershipRole !== 'admin') {
      return reply.status(403).send({ error: 'forbidden' });
    }

    return reply.send({ organization: await setPlan(id, body.planCode) });
  });

  return app;
}

async function requireAuth(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const token = req.cookies[SESSION_COOKIE];
  if (!token) {
    return reply.status(401).send({ error: 'unauthenticated' });
  }
  const user = await resolveSession(token);
  if (!user) {
    return reply.status(401).send({ error: 'unauthenticated' });
  }
  req.user = user;
}

/**
 * Control-plane authorization. Returns 404, not 403, when the user is not a member:
 * a 403 would confirm the organization exists, which tells a stranger something about
 * another merchant. Absence and no-access look identical from outside.
 */
async function requireMembership(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const { id } = req.params as { id?: string };
  // A non-uuid would reach Postgres and blow up the uuid cast as a 500. It is simply
  // not a real organization, so it gets the same answer as one you cannot see.
  if (!id || !z.string().uuid().safeParse(id).success) {
    return reply.status(404).send({ error: 'not_found' });
  }

  const role = await getMembership(req.user!.id, id);
  if (!role) {
    return reply.status(404).send({ error: 'not_found' });
  }
  req.membershipRole = role;
}

async function issueSession(reply: FastifyReply, userId: string): Promise<void> {
  const { token, expiresAt } = await createSession(userId);
  reply.setCookie(SESSION_COOKIE, token, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: config.NODE_ENV === 'production',
    expires: expiresAt,
  });
}
