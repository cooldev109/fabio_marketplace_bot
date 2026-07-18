import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { runAgentTurn } from '../agent/loop.js';
import { recordTurn, startConversation } from '../agent/recorder.js';
import { addKnowledge, addRule, listGaps, listRules } from '../agent/rules.js';
import { createSource, getActiveSource } from '../catalog/adapters/registry.js';
import type { CatalogSourceRecord } from '../catalog/types.js';
import { storeUpload } from '../catalog/adapters/spreadsheet.js';
import { enrichPending } from '../catalog/enrichment.js';
import { indexPending } from '../catalog/indexer.js';
import { approveCategory, editEnrichment, reviewByCategory, setCategoryNote } from '../catalog/review.js';
import { syncSource } from '../catalog/sync.js';
import { withTenant } from '../db/tenant.js';
import { createWidgetConfig } from '../widget/service.js';
import { computeReadiness, organizationName } from './readiness.js';

/**
 * The merchant-facing API.
 *
 * Everything a shop owner needs to get an agent live, without a terminal, a support call,
 * or anyone guiding them (CLAUDE.md invariant 9). Until this existed, seeding a merchant
 * meant running a script inside the production container — which is not self-service by
 * any definition.
 */
export function registerOnboardingRoutes(
  app: FastifyInstance,
  requireMembership: (req: FastifyRequest, reply: FastifyReply) => Promise<void>,
  requireAuth: (req: FastifyRequest, reply: FastifyReply) => Promise<void>,
): void {
  const guarded = { preHandler: [requireAuth, requireMembership] };
  const orgId = (req: FastifyRequest): string => (req.params as { id: string }).id;

  // ---- Catalog ---------------------------------------------------------------

  app.post('/organizations/:id/catalog/feed', guarded, async (req, reply) => {
    const body = z.object({ url: z.string().url() }).parse(req.body);
    const id = orgId(req);

    let source: CatalogSourceRecord;
    try {
      // createSource constructs the adapter first, so a broken URL is rejected HERE —
      // while the merchant is looking at the screen — rather than failing silently
      // overnight on the first sync.
      source = await createSource(id, 'feed', { url: body.url });
    } catch (err) {
      return reply.status(400).send({ error: 'invalid_feed', message: (err as Error).message });
    }

    await retireOtherSources(id, source.id);

    try {
      const result = await syncSource(id, source.id);
      // Indexing is deliberately awaited: a merchant who clicks "next" and immediately
      // tests an agent that cannot find anything will conclude the product is broken.
      const indexed = await indexPending(id);
      return reply.send({
        products: result.created + result.updated + result.unchanged,
        created: result.created,
        indexed: indexed.embedded,
      });
    } catch (err) {
      // The merchant's own file is wrong. Tell them WHAT is wrong — "row 4172: missing
      // sku" is actionable, "sync failed" is not.
      return reply.status(400).send({ error: 'sync_failed', message: (err as Error).message });
    }
  });

  app.post('/organizations/:id/catalog/upload', guarded, async (req, reply) => {
    const body = z
      .object({ filename: z.string().min(1), contentBase64: z.string().min(1) })
      .parse(req.body);
    const id = orgId(req);

    const content = Buffer.from(body.contentBase64, 'base64');
    if (content.byteLength > 20 * 1024 * 1024) {
      return reply.status(413).send({ error: 'file_too_large' });
    }

    const uploadId = await storeUpload(id, body.filename, content, 'text/csv');
    const source = await createSource(id, 'spreadsheet', { uploadId });
    await retireOtherSources(id, source.id);

    try {
      const result = await syncSource(id, source.id);
      const indexed = await indexPending(id);
      return reply.send({
        products: result.created + result.updated + result.unchanged,
        created: result.created,
        indexed: indexed.embedded,
      });
    } catch (err) {
      return reply.status(400).send({ error: 'sync_failed', message: (err as Error).message });
    }
  });

  app.get('/organizations/:id/catalog', guarded, async (req) => {
    const id = orgId(req);
    const source = await getActiveSource(id);

    const stats = await withTenant(id, async (tx) => {
      const { rows } = await tx.query(`
        SELECT (SELECT count(*)::int FROM products) AS products,
               (SELECT count(*)::int FROM product_embeddings) AS embedded,
               (SELECT max(updated_at) FROM products) AS last_updated
      `);
      return rows[0]!;
    });

    return {
      source: source ? { kind: source.kind, config: redactConfig(source.config) } : null,
      products: stats.products,
      embedded: stats.embedded,
      lastUpdated: stats.last_updated,
    };
  });

  // ---- Rules & knowledge -------------------------------------------------------

  app.get('/organizations/:id/rules', guarded, async (req) => ({ rules: await listRules(orgId(req)) }));

  app.post('/organizations/:id/rules', guarded, async (req, reply) => {
    const body = z
      .object({
        kind: z.enum(['handoff', 'privacy', 'permitted_action', 'knowledge']),
        rule: z.string().min(3).max(500),
      })
      .parse(req.body);
    return reply.status(201).send({ rule: await addRule(orgId(req), body.kind, body.rule) });
  });

  app.delete('/organizations/:id/rules/:ruleId', guarded, async (req, reply) => {
    const { ruleId } = req.params as { ruleId: string };
    await withTenant(orgId(req), async (tx) => {
      await tx.query('UPDATE agent_rules SET is_active = false WHERE id = $1', [ruleId]);
    });
    return reply.status(204).send();
  });

  app.get('/organizations/:id/knowledge', guarded, async (req) => {
    const entries = await withTenant(orgId(req), async (tx) => {
      const { rows } = await tx.query(
        `SELECT id, question, answer, topic FROM knowledge_entries WHERE is_active ORDER BY created_at`,
      );
      return rows;
    });
    return { entries };
  });

  app.post('/organizations/:id/knowledge', guarded, async (req, reply) => {
    const body = z
      .object({
        question: z.string().min(3).max(300),
        answer: z.string().min(1).max(2000),
        topic: z.string().max(60).optional(),
      })
      .parse(req.body);
    return reply
      .status(201)
      .send({ entry: await addKnowledge(orgId(req), body.question, body.answer, body.topic) });
  });

  app.get('/organizations/:id/gaps', guarded, async (req) => ({ gaps: await listGaps(orgId(req)) }));

  // ---- Widget ------------------------------------------------------------------

  app.get('/organizations/:id/widget', guarded, async (req) => {
    const config = await withTenant(orgId(req), async (tx) => {
      const { rows } = await tx.query(
        `SELECT public_key AS "publicKey", is_enabled AS "isEnabled", allowed_origins AS "allowedOrigins",
                greeting
         FROM widget_configs WHERE organization_id = $1`,
        [orgId(req)],
      );
      return rows[0] ?? null;
    });
    return { widget: config };
  });

  app.post('/organizations/:id/widget', guarded, async (req, reply) => {
    const body = z
      .object({
        greeting: z.string().max(300).optional(),
        allowedOrigins: z.array(z.string()).optional(),
      })
      .parse(req.body);

    const publicKey = await createWidgetConfig(orgId(req), {
      greeting: body.greeting,
      allowedOrigins: body.allowedOrigins,
    });
    return reply.status(201).send({ publicKey });
  });

  // ---- Test scenario -----------------------------------------------------------

  app.post('/organizations/:id/test', guarded, async (req, reply) => {
    const body = z.object({ message: z.string().min(1).max(500) }).parse(req.body);
    const id = orgId(req);

    // Marked as a test conversation so it is distinguishable from real customer traffic
    // in every later analysis — a merchant's own probing must not pollute Phase 3's data.
    const conversationId = await startConversation(id, 'widget', `onboarding-test-${Date.now()}`);

    try {
      const turn = await runAgentTurn({
        organizationId: id,
        agentConfig: { merchantName: await organizationName(id) },
        messages: [{ role: 'user', content: body.message }],
        conversationId,
      });
      await recordTurn(id, conversationId, body.message, turn);

      // The merchant sees what the agent said AND how it got there. Showing the tools and
      // sources is the point: it is how they learn the agent is grounded rather than
      // making things up — and it is what makes a bad answer diagnosable.
      return reply.send({
        message: turn.message,
        action: turn.actionType,
        confidence: turn.confidence,
        isApproximate: turn.isApproximate,
        sources: turn.sourceSkus,
        tools: turn.toolsInvoked,
        costUsd: turn.costUsd,
      });
    } catch (err) {
      return reply.status(400).send({ error: 'test_failed', message: (err as Error).message });
    }
  });

  // ---- Enrichment --------------------------------------------------------------

  app.post('/organizations/:id/enrich', guarded, async (req, reply) => {
    // The platform does the heavy lifting; the merchant just triggers it. Bounded so a
    // single click cannot start a 10k-product run that blocks the request — the UI polls
    // the review screen as fichas land.
    const result = await enrichPending(orgId(req), { limit: 500 });
    return reply.send(result);
  });

  app.get('/organizations/:id/review', guarded, async (req) => ({
    categories: await reviewByCategory(orgId(req)),
  }));

  app.post('/organizations/:id/review/:category/approve', guarded, async (req, reply) => {
    const { category } = req.params as { category: string };
    const approved = await approveCategory(orgId(req), decodeURIComponent(category));
    // Approved fichas now shape search — re-embed the affected products so the improvement
    // is live immediately, not on the next nightly sync.
    await indexPending(orgId(req));
    return reply.send({ approved });
  });

  app.post('/organizations/:id/review/:category/note', guarded, async (req, reply) => {
    const { category } = req.params as { category: string };
    const body = z.object({ note: z.string().min(3).max(500) }).parse(req.body);
    await setCategoryNote(orgId(req), decodeURIComponent(category), body.note);
    // The note reset this category's fichas to pending; regenerate them WITH the note.
    await enrichPending(orgId(req), { limit: 500 });
    return reply.status(201).send({ ok: true });
  });

  app.patch('/organizations/:id/enrichment/:productId', guarded, async (req, reply) => {
    const { productId } = req.params as { productId: string };
    const body = z
      .object({
        useCase: z.string().max(500),
        goodFor: z.string().max(500),
        notFor: z.string().max(500),
        searchTerms: z.string().max(500),
      })
      .parse(req.body);
    await editEnrichment(orgId(req), productId, body);
    await indexPending(orgId(req));
    return reply.status(204).send();
  });

  // ---- Readiness ---------------------------------------------------------------

  app.get('/organizations/:id/readiness', guarded, async (req) => computeReadiness(orgId(req)));
}

/**
 * A merchant has ONE catalog. Connecting a new source replaces whatever came before.
 *
 * Without this, a first attempt that failed (a typo'd URL, a wrong file) stays active
 * forever and every later check reports the merchant's catalog as broken — while their
 * products are sitting right there, synced. That is a trust-destroying bug on day one.
 */
async function retireOtherSources(organizationId: string, keepId: string): Promise<void> {
  await withTenant(organizationId, async (tx) => {
    await tx.query('UPDATE catalog_sources SET is_active = false WHERE id <> $1', [keepId]);
  });
}

/** A feed URL can carry a token. It goes back to the merchant who set it, and nobody else. */
function redactConfig(config: Record<string, unknown>): Record<string, unknown> {
  const { url, ...rest } = config;
  if (typeof url !== 'string') return rest;
  try {
    const parsed = new URL(url);
    if (parsed.search) parsed.search = '?…';
    return { ...rest, url: parsed.toString() };
  } catch {
    return rest;
  }
}
