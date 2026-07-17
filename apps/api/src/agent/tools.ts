import { dataSource } from '../catalog/dataSource.js';
import { retrieve } from '../catalog/retrieval.js';
import { confirmAction, proposeAction } from './actions.js';
import { searchKnowledge } from './rules.js';

/**
 * The agent's tools.
 *
 * The catalog is reachable ONLY through these. Nothing here ever returns the whole
 * catalog, and no catalog data is placed in the system prompt (CLAUDE.md invariant 1) —
 * a 10k-SKU catalog does not fit in context, and stuffing a subset in and hoping the
 * model picks correctly is the failure mode this architecture exists to avoid.
 *
 * Descriptions are prescriptive about WHEN to call, not just what the tool does. Recent
 * Opus models reach for tools conservatively; a description that only says what a tool
 * is gets it called less than one that says when it applies.
 */

export const SEARCH_PRODUCTS = {
  name: 'search_products',
  description:
    'Search the merchant catalog. Call this before answering ANY question about what ' +
    'products exist, what is available, or what you would recommend — you have no ' +
    'catalog knowledge of your own and must never answer from memory. Works with vague ' +
    'descriptions ("algo pra sala pequena e clara") as well as specific ones. ' +
    'IMPORTANT: results never include price or stock — call get_price_and_stock for those.',
  input_schema: {
    type: 'object' as const,
    properties: {
      query: {
        type: 'string',
        description: "What the customer is looking for, in their own words. Portuguese.",
      },
      category: {
        type: 'string',
        description:
          'Optional exact category filter. Only use a category you have already seen in ' +
          'search results — merchants spell categories inconsistently and a guessed ' +
          'category silently returns nothing.',
      },
      brand: { type: 'string', description: 'Optional exact brand filter.' },
      limit: { type: 'integer', description: 'Max results, default 5, max 20.' },
    },
    required: ['query'],
  },
};

export const GET_PRICE_AND_STOCK = {
  name: 'get_price_and_stock',
  description:
    'Get the CURRENT price and stock for specific SKUs, read live from the merchant ' +
    'system. You MUST call this before stating any price or claiming anything is ' +
    'available — this data is deliberately not in the search results because it changes ' +
    'constantly. If the result says stale=true, the value comes from a file the merchant ' +
    'uploaded rather than a live system: you must say the price needs confirming rather ' +
    'than stating it as fact. If price or stock is null, you do not know it — say so.',
  input_schema: {
    type: 'object' as const,
    properties: {
      skus: {
        type: 'array',
        items: { type: 'string' },
        description: 'SKUs from search results. Ask for all you need in one call.',
      },
    },
    required: ['skus'],
  },
};

export const GET_ORDER_STATUS = {
  name: 'get_order_status',
  description:
    'Look up an order by its reference. Call this when the customer asks about an ' +
    'existing order. Returns null when this merchant has no order system connected — ' +
    'in that case tell the customer you cannot check and offer a human, never guess.',
  input_schema: {
    type: 'object' as const,
    properties: {
      order_ref: { type: 'string', description: 'The order reference the customer gave.' },
    },
    required: ['order_ref'],
  },
};

/**
 * The terminal actions. Every turn ends with exactly one of these.
 *
 * This is the spec's four-way decision made structural: responder / pedir dados /
 * executar / transferir. Forcing the answer through a tool means `sources` is a required
 * argument — an unsourced answer becomes impossible to express rather than merely
 * discouraged (CLAUDE.md invariant 5).
 */
export const SEARCH_KNOWLEDGE = {
  name: 'search_knowledge',
  description:
    'Search the merchant knowledge base — delivery, returns, payment, opening hours, ' +
    'warranty, anything that is not a product. Call this whenever the customer asks ' +
    'about how the shop works rather than about a specific item. You have no knowledge ' +
    'of this merchant policies of your own; if this returns nothing, say you will check ' +
    'rather than inventing a policy.',
  input_schema: {
    type: 'object' as const,
    properties: {
      query: { type: 'string', description: "The customer's question, in Portuguese." },
    },
    required: ['query'],
  },
};

export const PROPOSE_ACTION = {
  name: 'propose_action',
  description:
    'Propose an action that has a real effect outside this chat, so the customer can ' +
    'confirm it. Nothing happens when you call this — it only asks. ' +
    'Kinds: "request_callback" (a human calls the customer back), "share_contact" (pass ' +
    'the customer details to the shop team). ' +
    'After calling this, use answer to tell the customer plainly what you are about to ' +
    'do and ask them to confirm. Wait for THEIR reply. You cannot confirm for them.',
  input_schema: {
    type: 'object' as const,
    properties: {
      kind: { type: 'string', enum: ['request_callback', 'share_contact'] },
      summary: {
        type: 'string',
        description:
          'What you are about to do, in Portuguese, as the customer will read it. Be ' +
          'specific — "Pedir que a equipe te ligue no 11 99999-9999" beats "registrar contato".',
      },
      payload: {
        type: 'object',
        description: 'The data involved, e.g. { "telefone": "11 99999-9999" }.',
        additionalProperties: true,
      },
    },
    required: ['kind', 'summary'],
  },
};

export const CONFIRM_ACTION = {
  name: 'confirm_action',
  description:
    'Execute an action the customer has now explicitly agreed to. ' +
    'Only call this when the customer replied to your proposal and said yes. ' +
    'You cannot confirm in the same turn you proposed — the customer has to actually ' +
    'answer first, and the system enforces that. If they said no, or said something ' +
    'else, do not call this.',
  input_schema: {
    type: 'object' as const,
    properties: {
      action_id: { type: 'string', description: 'The id returned by propose_action.' },
    },
    required: ['action_id'],
  },
};

export const ANSWER = {
  name: 'answer',
  description:
    'Give the customer your final answer. Use this when you have enough information to ' +
    'respond usefully. Every claim about a product must trace to a SKU you actually ' +
    'retrieved — you cannot cite a product you did not see in search results.',
  input_schema: {
    type: 'object' as const,
    properties: {
      message: {
        type: 'string',
        description:
          'What to say to the customer, in Brazilian Portuguese. Natural and brief, like ' +
          'WhatsApp — not a formal letter and not a bulleted product listing.',
      },
      source_skus: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Every SKU your answer relies on. Empty ONLY when the answer mentions no ' +
          'product at all (e.g. telling the customer you do not sell that category).',
      },
      confidence: {
        type: 'number',
        description:
          'How confident you are that this answers what the customer actually asked, 0 ' +
          'to 1. Be honest and use the full range: 0.9+ means you found exactly what ' +
          'they asked for; ~0.5 means you offered something approximate; below 0.3 means ' +
          'you are largely guessing. Systematically high confidence makes this field ' +
          'useless to the supervisor reviewing you later.',
      },
      is_approximate: {
        type: 'boolean',
        description:
          'True when you are offering a near-match rather than what was asked for. If ' +
          'this is true, your message MUST say so plainly to the customer.',
      },
      unavailable_request: {
        type: 'string',
        description:
          'Set this ONLY when you told the customer the shop does not sell or cannot ' +
          'answer what they asked for. Put what they actually wanted, in a few words ' +
          '("banheira de hidromassagem", "parcelamento sem juros"). This is how the shop ' +
          'owner learns what customers keep asking for and cannot get — it is one of the ' +
          'most valuable things you produce, so do not skip it when you say no.',
      },
    },
    required: ['message', 'source_skus', 'confidence', 'is_approximate'],
  },
};

export const ASK_CLARIFICATION = {
  name: 'ask_clarification',
  description:
    'Ask the customer one question to narrow things down. Use this when the request is ' +
    'too broad to answer usefully — many valid products match and you would be guessing ' +
    'which one they mean. Asking is better than guessing wrong.',
  input_schema: {
    type: 'object' as const,
    properties: {
      question: {
        type: 'string',
        description:
          'One specific question in Brazilian Portuguese. Ask about the thing that would ' +
          'narrow the results most — not a generic "how can I help?".',
      },
      reason: {
        type: 'string',
        description: 'Internal note: what is ambiguous. Not shown to the customer.',
      },
    },
    required: ['question', 'reason'],
  },
};

export const HANDOFF = {
  name: 'handoff',
  description:
    'Transfer to a human. Use when the customer asks for a person, is upset, needs ' +
    'something you have no tool for (refunds, complaints, custom orders), or when you ' +
    'have tried and cannot help. Transferring is a valid outcome, not a failure.',
  input_schema: {
    type: 'object' as const,
    properties: {
      reason: { type: 'string', description: 'Why this needs a human.' },
      message: {
        type: 'string',
        description: 'What to tell the customer while transferring, in Portuguese.',
      },
    },
    required: ['reason', 'message'],
  },
};

export const AGENT_TOOLS = [
  SEARCH_PRODUCTS,
  SEARCH_KNOWLEDGE,
  GET_PRICE_AND_STOCK,
  GET_ORDER_STATUS,
  PROPOSE_ACTION,
  CONFIRM_ACTION,
  ANSWER,
  ASK_CLARIFICATION,
  HANDOFF,
];

export const TERMINAL_TOOLS = new Set(['answer', 'ask_clarification', 'handoff']);

export interface ToolContext {
  organizationId: string;
  /** Required for sensitive actions — a proposal is meaningless outside a conversation. */
  conversationId?: string | null;
  /** Set when confirm_action actually executed something. Recorded as action_type 'execute'. */
  executedAction?: string;
  /** Every SKU the agent has actually seen. An answer cannot cite outside this set. */
  retrievedSkus: Set<string>;
  /**
   * Searches that came back empty. A question the agent could not answer is the raw
   * material for W6 enrichment — recorded rather than silently absorbed.
   */
  emptySearches: string[];
}

export async function executeTool(
  ctx: ToolContext,
  name: string,
  input: Record<string, unknown>,
): Promise<unknown> {
  switch (name) {
    case 'search_products': {
      const result = await retrieve(ctx.organizationId, String(input.query ?? ''), {
        category: input.category ? String(input.category) : undefined,
        brand: input.brand ? String(input.brand) : undefined,
        limit: Math.min(Number(input.limit ?? 5), 20),
      });

      for (const p of result.products) ctx.retrievedSkus.add(p.sku);
      if (result.products.length === 0) ctx.emptySearches.push(String(input.query ?? ''));

      return {
        // Shaped for the model, not for a database. Deliberately no price, no stock —
        // there is nothing to leak because retrieval never had them.
        products: result.products.map((p) => ({
          sku: p.sku,
          name: p.name,
          description: p.description,
          brand: p.brand,
          category: p.category,
          attributes: p.attributes,
        })),
        total_matched: result.totalMatched,
        // The agent needs this to decide between answering and asking: 5 results is a
        // recommendation, 400 is a question.
        note:
          result.totalMatched > 20
            ? `${result.totalMatched} products matched — too many to recommend from. Consider asking the customer to narrow it down.`
            : result.products.length === 0
              ? 'Nothing matched. This merchant may not sell this at all — say so rather than offering something unrelated.'
              : undefined,
      };
    }

    case 'search_knowledge': {
      const query = String(input.query ?? '');
      const entries = await searchKnowledge(ctx.organizationId, query);
      if (entries.length === 0) ctx.emptySearches.push(query);
      return {
        entries: entries.map((e) => ({ question: e.question, answer: e.answer, topic: e.topic })),
        note:
          entries.length === 0
            ? 'The merchant has not documented this. Do not invent a policy — say you will check.'
            : undefined,
      };
    }

    case 'propose_action': {
      if (!ctx.conversationId) {
        return { error: 'Actions are not available in this context.' };
      }
      try {
        const action = await proposeAction(
          ctx.organizationId,
          ctx.conversationId,
          String(input.kind ?? ''),
          String(input.summary ?? ''),
          (input.payload as Record<string, unknown>) ?? {},
        );
        return {
          action_id: action.id,
          status: 'awaiting_confirmation',
          note:
            'NOTHING has happened yet. Tell the customer what you propose and ask them to ' +
            'confirm. Call confirm_action only after they reply agreeing.',
        };
      } catch (err) {
        return { error: (err as Error).message };
      }
    }

    case 'confirm_action': {
      if (!ctx.conversationId) return { error: 'Actions are not available in this context.' };
      try {
        const result = await confirmAction(
          ctx.organizationId,
          ctx.conversationId,
          String(input.action_id ?? ''),
        );
        ctx.executedAction = result.summary;
        return { executed: true, summary: result.summary };
      } catch (err) {
        // Returned to the model, not thrown: a refused confirmation is information it
        // should act on ("ask the customer first"), not a crash.
        return { executed: false, error: (err as Error).message };
      }
    }

    case 'get_price_and_stock': {
      const skus = Array.isArray(input.skus) ? input.skus.map(String) : [];
      const results = await dataSource.getPriceAndStock(ctx.organizationId, skus);
      return {
        results: results.map((r) => ({
          sku: r.sku,
          price: r.price,
          currency: r.currency,
          stock: r.stock,
          available: r.available,
          stale: r.stale,
          checked_at: r.fetchedAt.toISOString(),
        })),
      };
    }

    case 'get_order_status': {
      const status = await dataSource.getOrderStatus(ctx.organizationId, String(input.order_ref ?? ''));
      return status ?? { found: false, note: 'No order system is connected for this merchant.' };
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}
