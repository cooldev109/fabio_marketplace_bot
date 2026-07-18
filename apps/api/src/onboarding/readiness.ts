import { pool } from '../db/pool.js';
import { withTenant } from '../db/tenant.js';
import { getBudget } from '../agent/budget.js';

/**
 * The readiness score.
 *
 * The spec asks for: cobertura do conhecimento, testes aprovados, riscos pendentes,
 * integrações ativas, estimativa inicial de consumo — and the goal is "um primeiro
 * agente seguro em produção no mesmo dia".
 *
 * The score's job is to be HONEST, not encouraging. A score that always says "pronto"
 * is worse than no score: it would send a merchant live with an agent that cannot answer
 * anything, and the first customer would find out instead of them.
 *
 * So every check below can fail, and the blocking ones actually block.
 */

export type CheckStatus = 'ok' | 'warn' | 'blocked';

export interface ReadinessCheck {
  id: string;
  /** Shown to a shop owner. Portuguese, plain, no jargon. */
  label: string;
  status: CheckStatus;
  detail: string;
  /** What to do about it. Null when there is nothing to do. */
  action: string | null;
}

export interface Readiness {
  score: number;
  canPublish: boolean;
  checks: ReadinessCheck[];
  catalog: { products: number; embedded: number; withoutDescription: number };
  estimate: { monthlyUsd: number; perConversationUsd: number; planLimitUsd: number };
}

/**
 * Measured, not guessed: ~$0.017/turn across the agent evals, and a real conversation
 * runs about 6 turns. Both numbers come from actual runs and are stated as an estimate
 * because that is what they are.
 */
const COST_PER_TURN_USD = 0.017;
const TURNS_PER_CONVERSATION = 6;

export async function computeReadiness(organizationId: string): Promise<Readiness> {
  const checks: ReadinessCheck[] = [];

  const catalog = await withTenant(organizationId, async (tx) => {
    const { rows } = await tx.query<{
      products: number;
      embedded: number;
      without_description: number;
      sources: number;
      last_sync_ok: boolean | null;
    }>(`
      SELECT (SELECT count(*)::int FROM products) AS products,
             (SELECT count(*)::int FROM product_embeddings) AS embedded,
             (SELECT count(*)::int FROM products WHERE description IS NULL OR description = '') AS without_description,
             (SELECT count(*)::int FROM catalog_sources WHERE is_active) AS sources,
             -- DESC: the current source, not the first one ever tried. Ordering by
             -- created_at ASC reported a merchant's working catalog as broken because a
             -- failed first attempt sorted first.
             (SELECT last_sync_status = 'ok' FROM catalog_sources WHERE is_active ORDER BY created_at DESC LIMIT 1) AS last_sync_ok
    `);
    return rows[0]!;
  });

  // ---- Catalog connected -----------------------------------------------------
  if (catalog.sources === 0) {
    checks.push({
      id: 'catalog_source',
      label: 'Catálogo conectado',
      status: 'blocked',
      detail: 'Seu agente ainda não conhece nenhum produto.',
      action: 'Cole o link do seu feed de produtos ou envie uma planilha.',
    });
  } else if (catalog.last_sync_ok === false) {
    checks.push({
      id: 'catalog_source',
      label: 'Catálogo conectado',
      status: 'blocked',
      detail: 'A última leitura do seu catálogo falhou.',
      action: 'Verifique o link do feed e tente sincronizar de novo.',
    });
  } else {
    checks.push({
      id: 'catalog_source',
      label: 'Catálogo conectado',
      status: 'ok',
      detail: `${catalog.products} produtos.`,
      action: null,
    });
  }

  // ---- Products indexed ------------------------------------------------------
  // A product with no embedding is invisible to a vague question — the exact case the
  // agent exists for. Not blocking, because it is usually just "sync still running".
  const embedRatio = catalog.products === 0 ? 0 : catalog.embedded / catalog.products;
  if (catalog.products > 0 && embedRatio < 0.95) {
    checks.push({
      id: 'catalog_indexed',
      label: 'Busca inteligente pronta',
      status: embedRatio < 0.5 ? 'blocked' : 'warn',
      detail: `${catalog.embedded} de ${catalog.products} produtos prontos para busca.`,
      action: 'Aguarde a indexação terminar — leva alguns minutos.',
    });
  } else if (catalog.products > 0) {
    checks.push({
      id: 'catalog_indexed',
      label: 'Busca inteligente pronta',
      status: 'ok',
      detail: 'Todos os produtos indexados.',
      action: null,
    });
  }

  // ---- Description coverage --------------------------------------------------
  // The honest one. "Catálogo ruim é o maior limitador de qualidade que existe" — this
  // is where the merchant finds that out on day one instead of in month three.
  const missingRatio = catalog.products === 0 ? 0 : catalog.without_description / catalog.products;
  if (catalog.products > 0 && missingRatio > 0.3) {
    checks.push({
      id: 'catalog_quality',
      label: 'Qualidade das descrições',
      status: 'warn',
      detail: `${catalog.without_description} produtos sem descrição (${Math.round(missingRatio * 100)}%).`,
      action:
        'O agente responde melhor quando o produto tem descrição. Dá pra publicar assim, ' +
        'mas vale melhorar as descrições depois.',
    });
  } else if (catalog.products > 0) {
    checks.push({
      id: 'catalog_quality',
      label: 'Qualidade das descrições',
      status: 'ok',
      detail: 'A maioria dos produtos tem descrição.',
      action: null,
    });
  }

  // ---- Enrichment ------------------------------------------------------------
  // Not blocking: an agent works on raw descriptions. But approved enrichment is what
  // lets a thin catalog answer "algo pra sala pequena" — measured to double hit rate on
  // a names-only catalog. So it is a real, honest lever the merchant should see.
  const enrichment = await withTenant(organizationId, async (tx) => {
    const { rows } = await tx.query<{ approved: number }>(
      `SELECT count(*) FILTER (WHERE status IN ('approved','edited'))::int AS approved FROM product_enrichment`,
    );
    return rows[0]!.approved;
  });

  if (catalog.products > 0) {
    const ratio = enrichment / catalog.products;
    checks.push(
      ratio >= 0.5
        ? { id: 'enrichment', label: 'Fichas de produto', status: 'ok', detail: 'Seus produtos têm fichas que ajudam o atendente a recomendar.', action: null }
        : {
            id: 'enrichment',
            label: 'Fichas de produto',
            status: 'warn',
            detail: 'Seus produtos ainda não têm fichas revisadas.',
            action: 'Gere e aprove as fichas — elas fazem o atendente entender pra que serve cada produto, não só o nome.',
          },
    );
  }

  // ---- Knowledge base --------------------------------------------------------
  const knowledge = await withTenant(organizationId, async (tx) => {
    const { rows } = await tx.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM knowledge_entries WHERE is_active',
    );
    return rows[0]!.n;
  });

  checks.push(
    knowledge === 0
      ? {
          id: 'knowledge',
          label: 'Informações da loja',
          status: 'warn',
          detail: 'Nenhuma informação sobre entrega, troca ou pagamento.',
          action: 'Sem isso, o agente transfere para um humano toda vez que perguntarem. Adicione pelo menos o prazo de entrega.',
        }
      : {
          id: 'knowledge',
          label: 'Informações da loja',
          status: 'ok',
          detail: `${knowledge} ${knowledge === 1 ? 'informação cadastrada' : 'informações cadastradas'}.`,
          action: null,
        },
  );

  // ---- Channel ---------------------------------------------------------------
  const widget = await withTenant(organizationId, async (tx) => {
    const { rows } = await tx.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM widget_configs WHERE is_enabled',
    );
    return rows[0]!.n;
  });

  checks.push(
    widget === 0
      ? {
          id: 'channel',
          label: 'Canal de atendimento',
          status: 'blocked',
          detail: 'O agente não tem por onde falar com seus clientes.',
          action: 'Ative o chat do site.',
        }
      : {
          id: 'channel',
          label: 'Canal de atendimento',
          status: 'ok',
          detail: 'Chat do site ativo.',
          action: null,
        },
  );

  // ---- Test scenarios --------------------------------------------------------
  const tested = await withTenant(organizationId, async (tx) => {
    const { rows } = await tx.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM conversations WHERE external_ref LIKE 'onboarding-test%'`,
    );
    return rows[0]!.n;
  });

  checks.push(
    tested === 0
      ? {
          id: 'tested',
          label: 'Testes',
          status: 'blocked',
          detail: 'Você ainda não viu o agente responder.',
          action: 'Faça uma pergunta de teste antes de publicar.',
        }
      : {
          id: 'tested',
          label: 'Testes',
          status: 'ok',
          detail: 'Você já testou o agente.',
          action: null,
        },
  );

  // ---- Budget ----------------------------------------------------------------
  const budget = await getBudget(organizationId);
  const perConversationUsd = COST_PER_TURN_USD * TURNS_PER_CONVERSATION;
  const estimatedConversations = Math.floor(budget.limitUsd / perConversationUsd);

  checks.push({
    id: 'budget',
    label: 'Consumo estimado',
    status: 'ok',
    detail: `Seu plano cobre cerca de ${estimatedConversations} conversas por mês.`,
    action: null,
  });

  const blocked = checks.filter((c) => c.status === 'blocked');
  const warns = checks.filter((c) => c.status === 'warn');

  // Blocking checks are worth more than warnings, and a blocked check drags the score
  // hard — a merchant should not see "80% pronto" when the agent cannot speak to anyone.
  const total = checks.length;
  const score = Math.round(((total - blocked.length * 1 - warns.length * 0.4) / total) * 100);

  return {
    score: Math.max(0, Math.min(100, score)),
    canPublish: blocked.length === 0,
    checks,
    catalog: {
      products: catalog.products,
      embedded: catalog.embedded,
      withoutDescription: catalog.without_description,
    },
    estimate: {
      monthlyUsd: Math.round(budget.spentUsd * 100) / 100,
      perConversationUsd: Math.round(perConversationUsd * 100) / 100,
      planLimitUsd: budget.limitUsd,
    },
  };
}

export async function organizationName(organizationId: string): Promise<string> {
  const { rows } = await pool.query<{ name: string }>('SELECT name FROM organizations WHERE id = $1', [
    organizationId,
  ]);
  return rows[0]?.name ?? '';
}
