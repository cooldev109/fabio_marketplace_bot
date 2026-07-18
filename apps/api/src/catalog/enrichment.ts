import { createHash } from 'node:crypto';
import Anthropic from '@anthropic-ai/sdk';
import { config } from '../config.js';
import { withTenant } from '../db/tenant.js';
import { recordSpend } from '../agent/budget.js';
import { costUsd, type TokenUsage } from '../agent/cost.js';

/**
 * Catalog enrichment.
 *
 * Generates the "ficha" a feed never contains — what a product is for, who it suits, when
 * it is the WRONG choice — from the product's own data. The last one matters most: "quando
 * não serve" is what builds trust, and it is the thing a merchant is least likely to write.
 *
 * THE HARD CONSTRAINT: never invent a fact. The model may reason about what a product is
 * good for, but it may not state a material, measurement, capacity, or compatibility that
 * is not in the source. A hallucinated "100% couro genuíno" on a product that is actually
 * suede is worse than no enrichment — it is a lie the merchant will have to answer for.
 * The prompt forbids it and the eval checks for it.
 */

const MODEL = 'claude-opus-4-8';
const BATCH_CONCURRENCY = 4;

export interface EnrichmentResult {
  enriched: number;
  skipped: number;
  costUsd: number;
  durationMs: number;
}

interface SourceProduct {
  id: string;
  sku: string;
  name: string;
  description: string | null;
  brand: string | null;
  category: string | null;
  attributes: Record<string, string>;
}

interface Ficha {
  use_case: string;
  good_for: string;
  not_for: string;
  search_terms: string;
}

/**
 * The source fields enrichment is derived from. If any of these change, the enrichment is
 * stale and regenerates. A change to price, stock, or URL does not appear here — those do
 * not affect what the product IS, so they must not trigger a costly re-enrichment.
 */
function sourceHash(p: SourceProduct, categoryNote: string | null): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        name: p.name,
        description: p.description ?? '',
        brand: p.brand ?? '',
        category: p.category ?? '',
        attributes: Object.entries(p.attributes).sort(),
        categoryNote: categoryNote ?? '',
      }),
    )
    .digest('hex');
}

function buildPrompt(p: SourceProduct, categoryNote: string | null): string {
  const attrs = Object.entries(p.attributes)
    .map(([k, v]) => `${k}: ${v}`)
    .join(', ');

  return `Produto da loja:
Nome: ${p.name}
${p.description ? `Descrição: ${p.description}` : 'Descrição: (não informada)'}
${p.brand ? `Marca: ${p.brand}` : ''}
${p.category ? `Categoria: ${p.category}` : ''}
${attrs ? `Atributos: ${attrs}` : ''}
${categoryNote ? `\nObservação do lojista sobre esta categoria: ${categoryNote}` : ''}

Gere uma ficha curta para ajudar um atendente a recomendar este produto. Em português do Brasil.

REGRA ABSOLUTA: use SÓ o que está acima. Nunca invente material, medida, capacidade, voltagem, ou compatibilidade que não esteja escrito. Se a descrição não diz o material, você NÃO sabe o material — não chute. É melhor uma ficha curta e verdadeira do que uma completa e inventada.

Preencha:
- use_case: uma frase sobre o que é o produto e pra que serve, só com base no que está acima
- good_for: pra quem ou pra que situação combina (ex: "salas pequenas", "quem recebe visita")
- not_for: quando NÃO é a melhor escolha — seja honesto, isso evita venda errada
- search_terms: palavras que um cliente usaria e que não estão no nome do produto (sinônimos, gírias, uso)`;
}

async function enrichOne(
  client: Anthropic,
  product: SourceProduct,
  categoryNote: string | null,
): Promise<{ ficha: Ficha; usage: TokenUsage }> {
  const response = await client.messages.create({
    model: MODEL,
    max_tokens: 1024,
    output_config: { effort: 'low' },
    tools: [
      {
        name: 'ficha',
        description: 'Registra a ficha do produto.',
        input_schema: {
          type: 'object',
          properties: {
            use_case: { type: 'string' },
            good_for: { type: 'string' },
            not_for: { type: 'string' },
            search_terms: { type: 'string' },
          },
          required: ['use_case', 'good_for', 'not_for', 'search_terms'],
        },
      },
    ],
    tool_choice: { type: 'tool', name: 'ficha' },
    messages: [{ role: 'user', content: buildPrompt(product, categoryNote) }],
  });

  const block = response.content.find((b) => b.type === 'tool_use');
  if (!block || block.type !== 'tool_use') throw new Error('enrichment: no ficha returned');

  return {
    ficha: block.input as unknown as Ficha,
    usage: {
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
      cacheCreationTokens: response.usage.cache_creation_input_tokens ?? 0,
      cacheReadTokens: response.usage.cache_read_input_tokens ?? 0,
    },
  };
}

/**
 * Enriches products that need it — never seen, or their source changed since last time.
 *
 * A merchant EDIT is sacred: a product whose enrichment status is 'edited' is never
 * regenerated over, because that would silently discard the merchant's own correction.
 */
export async function enrichPending(
  organizationId: string,
  opts: { apiKey?: string; limit?: number } = {},
): Promise<EnrichmentResult> {
  const startedAt = Date.now();
  const apiKey = opts.apiKey ?? config.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY is not configured');
  const client = new Anthropic({ apiKey });

  const notes = await withTenant(organizationId, async (tx) => {
    const { rows } = await tx.query<{ category: string; note: string }>(
      'SELECT category, note FROM category_notes WHERE is_active',
    );
    return new Map(rows.map((r) => [r.category, r.note]));
  });

  const pending = await withTenant(organizationId, async (tx) => {
    const { rows } = await tx.query<SourceProduct & { existing_hash: string | null; existing_status: string | null }>(
      `SELECT p.id, p.sku, p.name, p.description, p.brand, p.category, p.attributes,
              e.source_hash AS existing_hash, e.status AS existing_status
       FROM products p
       LEFT JOIN product_enrichment e ON e.product_id = p.id
       ${opts.limit ? 'LIMIT $1' : ''}`,
      opts.limit ? [opts.limit] : [],
    );
    return rows;
  });

  const toEnrich = pending.filter((p) => {
    // The merchant's own words win, always. Never regenerate over an edit.
    if (p.existing_status === 'edited') return false;
    const hash = sourceHash(p, notes.get(p.category ?? '') ?? null);
    return p.existing_hash !== hash;
  });

  let enriched = 0;
  let totalCost = 0;

  // Bounded concurrency: enriching 10k products one at a time is slow, all at once
  // exhausts the API rate limit and the box's memory. Four at a time is the compromise.
  for (let i = 0; i < toEnrich.length; i += BATCH_CONCURRENCY) {
    const batch = toEnrich.slice(i, i + BATCH_CONCURRENCY);
    const results = await Promise.all(
      batch.map(async (product) => {
        const categoryNote = notes.get(product.category ?? '') ?? null;
        try {
          const { ficha, usage } = await enrichOne(client, product, categoryNote);
          return { product, ficha, usage, hash: sourceHash(product, categoryNote) };
        } catch {
          // One product failing must not abort the whole run — a merchant with 9,999 good
          // fichas and one gap is fine; a merchant with zero because product 4,172 threw
          // is not.
          return null;
        }
      }),
    );

    for (const r of results) {
      if (!r) continue;
      const cost = costUsd(MODEL, r.usage);
      totalCost += cost;

      await withTenant(organizationId, async (tx) => {
        await tx.query(
          `INSERT INTO product_enrichment
             (organization_id, product_id, use_case, good_for, not_for, search_terms, model, source_hash, status)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending')
           ON CONFLICT (product_id) DO UPDATE SET
             use_case = EXCLUDED.use_case,
             good_for = EXCLUDED.good_for,
             not_for = EXCLUDED.not_for,
             search_terms = EXCLUDED.search_terms,
             model = EXCLUDED.model,
             source_hash = EXCLUDED.source_hash,
             -- Regenerating resets an approved/rejected row to pending: the merchant
             -- approved the OLD ficha, not this one. It must be re-reviewed.
             status = 'pending',
             updated_at = now()`,
          [
            organizationId,
            r.product.id,
            r.ficha.use_case,
            r.ficha.good_for,
            r.ficha.not_for,
            r.ficha.search_terms,
            MODEL,
            r.hash,
          ],
        );
      });
      enriched++;
    }
  }

  if (totalCost > 0) await recordSpend(organizationId, totalCost);

  return {
    enriched,
    skipped: pending.length - toEnrich.length,
    costUsd: Math.round(totalCost * 1_000_000) / 1_000_000,
    durationMs: Date.now() - startedAt,
  };
}

/**
 * The enriched text that feeds the embedding.
 *
 * This is the whole point: a product with a thin description gets a rich searchable
 * profile, so "algo pra sala pequena" can match a sofa whose merchant description was
 * just "Sofá 2 lugares". Only APPROVED or EDITED enrichment is used — pending enrichment
 * has not been seen by the merchant and must not shape answers to real customers yet.
 */
export async function enrichedSearchText(
  organizationId: string,
  productId: string,
): Promise<string | null> {
  return withTenant(organizationId, async (tx) => {
    const { rows } = await tx.query<Ficha>(
      `SELECT use_case, good_for, not_for, search_terms
       FROM product_enrichment
       WHERE product_id = $1 AND status IN ('approved', 'edited')`,
      [productId],
    );
    const f = rows[0];
    if (!f) return null;
    return [f.use_case, f.good_for, f.search_terms].filter(Boolean).join('. ');
  });
}
