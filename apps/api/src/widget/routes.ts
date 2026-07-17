import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  isOriginAllowed,
  resolveWidgetKey,
  sendMessage,
  startSession,
  WidgetError,
  type WidgetConfig,
} from './service.js';

/**
 * The public widget API.
 *
 * No authentication — a visitor to a merchant's site has no account and never will. The
 * defences are: a merchant-scoped public key, an origin allowlist, a per-session message
 * cap, and a per-merchant daily cap. Every one of them exists because this endpoint
 * spends money on each call.
 */
export function registerWidgetRoutes(app: FastifyInstance): void {

  const withConfig = async (
    req: FastifyRequest,
    reply: FastifyReply,
  ): Promise<WidgetConfig | null> => {
    const key = (req.headers['x-widget-key'] as string | undefined)?.trim();
    if (!key) {
      reply.status(401).send({ error: 'missing_widget_key' });
      return null;
    }

    const config = await resolveWidgetKey(key);
    if (!config) {
      // Same answer for an unknown key and a disabled one. Distinguishing them would let
      // someone probe which merchants exist.
      reply.status(401).send({ error: 'invalid_widget_key' });
      return null;
    }

    const origin = req.headers.origin as string | undefined;
    if (!isOriginAllowed(config, origin)) {
      reply.status(403).send({ error: 'origin_not_allowed' });
      return null;
    }

    applyCors(reply, origin);
    return config;
  };

  // The widget is embedded cross-origin by definition — the merchant's site is not our
  // domain. CORS is the mechanism, and the origin allowlist above is the actual control.
  app.options('/widget/*', async (req, reply) => {
    applyCors(reply, req.headers.origin as string | undefined);
    reply.header('access-control-allow-headers', 'content-type, x-widget-key, x-widget-session');
    reply.header('access-control-allow-methods', 'POST, OPTIONS');
    reply.header('access-control-max-age', '86400');
    return reply.status(204).send();
  });

  app.post('/widget/session', async (req, reply) => {
    const config = await withConfig(req, reply);
    if (!config) return reply;

    try {
      const session = await startSession(config, req.headers.origin as string | undefined);
      return reply.status(201).send({
        session_token: session.token,
        greeting: session.greeting,
        expires_at: session.expiresAt.toISOString(),
      });
    } catch (err) {
      return sendWidgetError(reply, err);
    }
  });

  app.post('/widget/message', async (req, reply) => {
    const config = await withConfig(req, reply);
    if (!config) return reply;

    const token = (req.headers['x-widget-session'] as string | undefined)?.trim();
    if (!token) return reply.status(401).send({ error: 'missing_session' });

    const body = z.object({ message: z.string().min(1).max(2000) }).safeParse(req.body);
    if (!body.success) return reply.status(400).send({ error: 'invalid_message' });

    try {
      const result = await sendMessage(config, token, body.data.message);
      return reply.send({
        message: result.message,
        action: result.actionType,
        is_approximate: result.isApproximate,
      });
    } catch (err) {
      return sendWidgetError(reply, err);
    }
  });
}

function applyCors(reply: FastifyReply, origin: string | undefined): void {
  // Echo the specific origin rather than '*': the allowlist has already vetted it, and a
  // wildcard would let any page on the internet spend this merchant's budget.
  if (origin) {
    reply.header('access-control-allow-origin', origin);
    reply.header('vary', 'origin');
  }
}

function sendWidgetError(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof WidgetError) {
    return reply.status(err.statusCode).send({ error: err.code, message: err.message });
  }

  reply.log.error(err);
  // A customer on a merchant's site must never see our stack trace.
  return reply.status(500).send({ error: 'internal_error' });
}
