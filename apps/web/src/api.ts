/**
 * The API client.
 *
 * Same origin as the app (Caddy proxies /api on app.youshops.cloud to the API), so the
 * session cookie travels without CORS or SameSite=None. That is why this is a relative
 * base URL and not a configured host.
 */
const BASE = '/api';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(BASE + path, {
    ...init,
    headers: { 'content-type': 'application/json', ...init.headers },
    credentials: 'same-origin',
  });

  if (res.status === 204) return undefined as T;

  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    // `message` carries the useful detail — "Row 4172: SKU is empty" is what the merchant
    // needs to fix their file. `error` is the machine code.
    throw new ApiError(res.status, body.error ?? 'error', body.message ?? body.error ?? 'Erro inesperado');
  }
  return body as T;
}

export interface User {
  id: string;
  email: string;
  name: string;
}
export interface Organization {
  id: string;
  name: string;
  slug: string;
  planCode: string;
}
export interface Plan {
  id: string;
  code: string;
  name: string;
  limits: { monthly_ai_cost_limit_usd?: number; max_skus?: number };
}
export interface ReadinessCheck {
  id: string;
  label: string;
  status: 'ok' | 'warn' | 'blocked';
  detail: string;
  action: string | null;
}
export interface Readiness {
  score: number;
  canPublish: boolean;
  checks: ReadinessCheck[];
  catalog: { products: number; embedded: number; withoutDescription: number };
  estimate: { monthlyUsd: number; perConversationUsd: number; planLimitUsd: number };
}
export interface TestResult {
  message: string;
  action: string;
  confidence: number | null;
  isApproximate: boolean;
  sources: string[];
  tools: string[];
  costUsd: number;
}
export interface Rule {
  id: string;
  kind: string;
  rule: string;
}
export interface KnowledgeEntry {
  id: string;
  question: string;
  answer: string;
  topic: string | null;
}
export interface Gap {
  question: string;
  reason: string;
  occurrences: number;
}
export interface CategoryReview {
  category: string;
  total: number;
  pending: number;
  approved: number;
  samples: Array<{ sku: string; name: string; useCase: string; goodFor: string; notFor: string }>;
}

export const api = {
  signup: (email: string, password: string, name: string) =>
    request<{ user: User }>('/auth/signup', { method: 'POST', body: JSON.stringify({ email, password, name }) }),
  login: (email: string, password: string) =>
    request<{ user: User }>('/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) }),
  logout: () => request<void>('/auth/logout', { method: 'POST' }),
  me: () => request<{ user: User }>('/auth/me'),

  plans: () => request<{ plans: Plan[] }>('/plans'),
  organizations: () => request<{ organizations: Organization[] }>('/organizations'),
  createOrganization: (name: string, planCode: string) =>
    request<{ organization: Organization }>('/organizations', {
      method: 'POST',
      body: JSON.stringify({ name, planCode }),
    }),

  catalog: (org: string) =>
    request<{ source: { kind: string } | null; products: number; embedded: number; lastUpdated: string | null }>(
      `/organizations/${org}/catalog`,
    ),
  connectFeed: (org: string, url: string) =>
    request<{ products: number; created: number; indexed: number }>(`/organizations/${org}/catalog/feed`, {
      method: 'POST',
      body: JSON.stringify({ url }),
    }),
  uploadCatalog: (org: string, filename: string, contentBase64: string) =>
    request<{ products: number; created: number; indexed: number }>(`/organizations/${org}/catalog/upload`, {
      method: 'POST',
      body: JSON.stringify({ filename, contentBase64 }),
    }),

  rules: (org: string) => request<{ rules: Rule[] }>(`/organizations/${org}/rules`),
  addRule: (org: string, kind: string, rule: string) =>
    request<{ rule: Rule }>(`/organizations/${org}/rules`, { method: 'POST', body: JSON.stringify({ kind, rule }) }),
  deleteRule: (org: string, id: string) =>
    request<void>(`/organizations/${org}/rules/${id}`, { method: 'DELETE' }),

  knowledge: (org: string) => request<{ entries: KnowledgeEntry[] }>(`/organizations/${org}/knowledge`),
  addKnowledge: (org: string, question: string, answer: string, topic?: string) =>
    request<{ entry: KnowledgeEntry }>(`/organizations/${org}/knowledge`, {
      method: 'POST',
      body: JSON.stringify({ question, answer, topic }),
    }),

  gaps: (org: string) => request<{ gaps: Gap[] }>(`/organizations/${org}/gaps`),

  widget: (org: string) =>
    request<{ widget: { publicKey: string; greeting: string | null } | null }>(`/organizations/${org}/widget`),
  createWidget: (org: string, greeting?: string) =>
    request<{ publicKey: string }>(`/organizations/${org}/widget`, {
      method: 'POST',
      body: JSON.stringify({ greeting }),
    }),

  test: (org: string, message: string) =>
    request<TestResult>(`/organizations/${org}/test`, { method: 'POST', body: JSON.stringify({ message }) }),

  enrich: (org: string) => request<{ enriched: number; costUsd: number }>(`/organizations/${org}/enrich`, { method: 'POST' }),
  review: (org: string) => request<{ categories: CategoryReview[] }>(`/organizations/${org}/review`),
  approveCategory: (org: string, category: string) =>
    request<{ approved: number }>(`/organizations/${org}/review/${encodeURIComponent(category)}/approve`, { method: 'POST' }),
  categoryNote: (org: string, category: string, note: string) =>
    request<{ ok: boolean }>(`/organizations/${org}/review/${encodeURIComponent(category)}/note`, {
      method: 'POST',
      body: JSON.stringify({ note }),
    }),

  readiness: (org: string) => request<Readiness>(`/organizations/${org}/readiness`),
};
