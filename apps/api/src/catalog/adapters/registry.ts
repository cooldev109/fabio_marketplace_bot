import { withTenant } from '../../db/tenant.js';
import { FeedError, type CatalogAdapter, type CatalogSourceRecord } from '../types.js';
import { FakeAdapter, type FakeAdapterConfig } from './fake.js';
import { FeedAdapter, type FeedAdapterConfig } from './feed.js';
import { SpreadsheetAdapter, type SpreadsheetAdapterConfig } from './spreadsheet.js';

/**
 * Resolves an organization's configured source into a live adapter.
 *
 * This function is the entire cost of supporting a new platform. Adding Shopify means:
 * write ShopifyAdapter implementing the three-method CatalogAdapter interface, add
 * 'shopify' to the kind CHECK in a migration, add one case below. Nothing else in the
 * codebase learns that Shopify exists — not the agent, not the sync engine, not the
 * search layer.
 *
 * If a future adapter cannot be added without touching anything else, the abstraction
 * has leaked and the "days of work per adapter" claim underpinning the subscription
 * model is no longer true. Say so out loud rather than widening this quietly.
 */
export function buildAdapter(source: CatalogSourceRecord): CatalogAdapter {
  switch (source.kind) {
    case 'feed':
      return new FeedAdapter(source.config as unknown as FeedAdapterConfig);

    case 'spreadsheet':
      return new SpreadsheetAdapter({
        ...(source.config as unknown as SpreadsheetAdapterConfig),
        organizationId: source.organizationId,
      });

    case 'fake':
      return new FakeAdapter(source.config as unknown as FakeAdapterConfig);

    default:
      throw new FeedError(`No adapter registered for source kind '${source.kind}'`);
  }
}

export async function getActiveSource(organizationId: string): Promise<CatalogSourceRecord | null> {
  return withTenant(organizationId, async (tx) => {
    const { rows } = await tx.query<CatalogSourceRecord>(
      `SELECT id, organization_id AS "organizationId", kind, config, is_active AS "isActive"
       FROM catalog_sources
       WHERE is_active = true
       ORDER BY created_at
       LIMIT 1`,
    );
    return rows[0] ?? null;
  });
}

export async function getSource(organizationId: string, sourceId: string): Promise<CatalogSourceRecord | null> {
  return withTenant(organizationId, async (tx) => {
    const { rows } = await tx.query<CatalogSourceRecord>(
      `SELECT id, organization_id AS "organizationId", kind, config, is_active AS "isActive"
       FROM catalog_sources
       WHERE id = $1`,
      [sourceId],
    );
    return rows[0] ?? null;
  });
}

export async function createSource(
  organizationId: string,
  kind: string,
  config: Record<string, unknown>,
): Promise<CatalogSourceRecord> {
  // Construct the adapter before storing the source. A merchant who pastes a broken feed
  // URL should be told during onboarding, not discover it when the first sync fails
  // silently overnight.
  buildAdapter({ id: 'validation', organizationId, kind, config, isActive: true });

  return withTenant(organizationId, async (tx) => {
    const { rows } = await tx.query<CatalogSourceRecord>(
      `INSERT INTO catalog_sources (organization_id, kind, config)
       VALUES ($1, $2, $3)
       RETURNING id, organization_id AS "organizationId", kind, config, is_active AS "isActive"`,
      [organizationId, kind, JSON.stringify(config)],
    );
    return rows[0]!;
  });
}
