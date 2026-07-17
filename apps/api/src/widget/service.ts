import { createHash, randomBytes } from 'node:crypto';
import { BudgetExceededError } from '../agent/budget.js';
import { runAgentTurn, type AgentTurn } from '../agent/loop.js';
import { loadHistory, recordTurn, startConversation } from '../agent/recorder.js';
import { pool } from '../db/pool.js';
import { withTenant } from '../db/tenant.js';

const SESSION_TTL_MS = 1000 * 60 * 60 * 4;
const MAX_MESSAGE_LENGTH = 2000;

export class WidgetError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly code: string,
  ) {
    super(message);
  }
}

export interface WidgetConfig {
  organizationId: string;
  maxMessagesPerSession: number;
  maxMessagesPerDay: number;
  allowedOrigins: string[];
  agentInstructions: string | null;
  greeting: string | null;
}

/**
 * Resolve a public widget key to its merchant.
 *
 * Runs outside withTenant by necessity — we do not know the tenant until this returns.
 * It uses the SECURITY DEFINER function from migration 004, which exposes exactly one
 * fact and nothing else. See the migration for why that beats granting the app role a
 * blanket RLS bypass.
 */
export async function resolveWidgetKey(publicKey: string): Promise<WidgetConfig | null> {
  const { rows } = await pool.query<{
    organization_id: string;
    max_messages_per_session: number;
    max_messages_per_day: number;
    allowed_origins: string[];
    agent_instructions: string | null;
    greeting: string | null;
  }>('SELECT * FROM resolve_widget_key($1)', [publicKey]);

  const row = rows[0];
  if (!row) return null;

  return {
    organizationId: row.organization_id,
    maxMessagesPerSession: row.max_messages_per_session,
    maxMessagesPerDay: row.max_messages_per_day,
    allowedOrigins: row.allowed_origins ?? [],
    agentInstructions: row.agent_instructions,
    greeting: row.greeting,
  };
}

/**
 * The widget key is public — it ships in the merchant's page source, so anyone can read
 * it. The origin check is what stops a lifted key being used to run someone else's
 * conversations on this merchant's budget.
 *
 * An empty allowlist permits any origin. That is a deliberate choice the merchant makes
 * during onboarding, not a default we pick for them — and it is why the per-day cap
 * exists as a second line.
 */
export function isOriginAllowed(config: WidgetConfig, origin: string | undefined): boolean {
  if (config.allowedOrigins.length === 0) return true;
  if (!origin) return false;

  let host: string;
  try {
    host = new URL(origin).host.toLowerCase();
  } catch {
    return false;
  }

  return config.allowedOrigins.some((allowed) => {
    const normalised = allowed.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/$/, '');
    // A leading dot means "and subdomains" — merchants run shops on www and on bare
    // apex, and making them list both is the kind of friction that fails onboarding.
    if (normalised.startsWith('.')) return host === normalised.slice(1) || host.endsWith(normalised);
    return host === normalised;
  });
}

export interface StartedSession {
  token: string;
  conversationId: string;
  greeting: string | null;
  expiresAt: Date;
}

export async function startSession(config: WidgetConfig, origin?: string): Promise<StartedSession> {
  await assertDailyBudget(config);

  const conversationId = await startConversation(config.organizationId, 'widget');
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);

  await withTenant(config.organizationId, async (tx) => {
    await tx.query(
      `INSERT INTO widget_sessions (organization_id, conversation_id, token_hash, origin, expires_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [config.organizationId, conversationId, hashToken(token), origin ?? null, expiresAt],
    );
  });

  return { token, conversationId, greeting: config.greeting, expiresAt };
}

export interface WidgetReply {
  message: string;
  actionType: AgentTurn['actionType'];
  /** Deliberately NOT exposed: cost, confidence, sources, SKUs. See sendMessage. */
  isApproximate: boolean;
}

export async function sendMessage(
  config: WidgetConfig,
  token: string,
  text: string,
): Promise<WidgetReply> {
  const trimmed = text.trim();
  if (!trimmed) throw new WidgetError('Message is empty', 400, 'empty_message');
  if (trimmed.length > MAX_MESSAGE_LENGTH) {
    throw new WidgetError(`Message exceeds ${MAX_MESSAGE_LENGTH} characters`, 400, 'message_too_long');
  }

  const session = await withTenant(config.organizationId, async (tx) => {
    const { rows } = await tx.query<{ id: string; conversation_id: string; message_count: number }>(
      `SELECT id, conversation_id, message_count
       FROM widget_sessions
       WHERE token_hash = $1 AND expires_at > now()`,
      [hashToken(token)],
    );
    return rows[0];
  });

  if (!session) throw new WidgetError('Session not found or expired', 401, 'invalid_session');

  if (session.message_count >= config.maxMessagesPerSession) {
    throw new WidgetError(
      'This conversation has reached its message limit',
      429,
      'session_limit_reached',
    );
  }

  await assertDailyBudget(config);

  const history = await loadHistory(config.organizationId, session.conversation_id);

  let turn: AgentTurn;
  try {
    turn = await runAgentTurn({
      organizationId: config.organizationId,
      agentConfig: {
        merchantName: await merchantName(config.organizationId),
        instructions: config.agentInstructions,
      },
      messages: [...history, { role: 'user', content: trimmed }],
      conversationId: session.conversation_id,
    });
  } catch (err) {
    if (err instanceof BudgetExceededError) {
      // The merchant is out of budget. The CUSTOMER did nothing wrong and must not see a
      // billing error — a 429 with a merchant's cost problem in it, on a merchant's own
      // storefront, is worse than the outage it is reporting.
      throw new WidgetError(
        'O atendimento automático está temporariamente indisponível.',
        503,
        'agent_unavailable',
      );
    }
    throw err;
  }

  await recordTurn(config.organizationId, session.conversation_id, trimmed, turn);

  await withTenant(config.organizationId, async (tx) => {
    await tx.query('UPDATE widget_sessions SET message_count = message_count + 1 WHERE id = $1', [
      session.id,
    ]);
  });

  // What crosses to the browser is only what the customer needs. Cost, confidence,
  // source SKUs and internal reasons are recorded for the supervisor (W6) and stay
  // server-side — a competitor reading the network tab should not learn our unit
  // economics, and a customer should not see "confidence: 0.4" next to an answer.
  return {
    message: turn.message,
    actionType: turn.actionType,
    isApproximate: turn.isApproximate,
  };
}

/**
 * The budget backstop.
 *
 * A public endpoint that costs $0.017 per call needs a ceiling that does not depend on
 * anyone remembering to set one. W4 builds real per-organization cost control; this is
 * the crude version that stops a scripted attack from running up an unbounded bill
 * between now and then.
 */
async function assertDailyBudget(config: WidgetConfig): Promise<void> {
  const used = await withTenant(config.organizationId, async (tx) => {
    const { rows } = await tx.query<{ n: number }>(
      `SELECT count(*)::int AS n
       FROM messages
       WHERE role = 'customer' AND created_at > now() - interval '24 hours'`,
    );
    return rows[0]!.n;
  });

  if (used >= config.maxMessagesPerDay) {
    throw new WidgetError('Daily message limit reached for this merchant', 429, 'daily_limit_reached');
  }
}

async function merchantName(organizationId: string): Promise<string> {
  const { rows } = await pool.query<{ name: string }>('SELECT name FROM organizations WHERE id = $1', [
    organizationId,
  ]);
  return rows[0]?.name ?? 'a loja';
}

export async function createWidgetConfig(
  organizationId: string,
  options: { allowedOrigins?: string[]; greeting?: string; instructions?: string } = {},
): Promise<string> {
  const publicKey = `wk_${randomBytes(16).toString('base64url')}`;

  await withTenant(organizationId, async (tx) => {
    await tx.query(
      `INSERT INTO widget_configs (organization_id, public_key, allowed_origins, greeting, agent_instructions)
       VALUES ($1, $2, $3::jsonb, $4, $5)
       ON CONFLICT (organization_id) DO UPDATE SET
         allowed_origins = EXCLUDED.allowed_origins,
         greeting = EXCLUDED.greeting,
         agent_instructions = EXCLUDED.agent_instructions,
         updated_at = now()`,
      [
        organizationId,
        publicKey,
        JSON.stringify(options.allowedOrigins ?? []),
        options.greeting ?? null,
        options.instructions ?? null,
      ],
    );
  });

  return publicKey;
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
