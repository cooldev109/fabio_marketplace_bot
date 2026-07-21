import { useEffect, useState } from 'react';
import { api, type CategoryReview, type Gap, type KnowledgeEntry, type Organization, type Readiness, type Rule } from './api';
import { ReadinessCard } from './Onboarding';
import { BrandMark, Icon, icons } from './ui';

type Tab = 'status' | 'fichas' | 'knowledge' | 'rules' | 'gaps' | 'widget';

const NAV: Array<[Tab, string, keyof typeof icons]> = [
  ['status', 'Situação', 'status'],
  ['fichas', 'Fichas', 'fichas'],
  ['knowledge', 'Informações', 'knowledge'],
  ['rules', 'Regras', 'rules'],
  ['gaps', 'Perguntas', 'gaps'],
  ['widget', 'Instalação', 'install'],
];

export function Dashboard({ org, onLogout }: { org: Organization; onLogout: () => void }) {
  const [tab, setTab] = useState<Tab>('status');

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="brand">
          <BrandMark />
          <div className="name">{org.name}<small>painel do atendente</small></div>
        </div>

        {NAV.map(([id, label, ico]) => (
          <button key={id} className={`nav-item ${tab === id ? 'active' : ''}`} onClick={() => setTab(id)}>
            <Icon className="ico" path={icons[ico]} />
            <span className="label-text">{label}</span>
          </button>
        ))}

        <div className="spacer" />
        <button className="nav-item" onClick={onLogout}>
          <Icon className="ico" path={icons.logout} />
          <span className="label-text">Sair</span>
        </button>
      </aside>

      <main className="main">
        {tab === 'status' && <StatusTab orgId={org.id} />}
        {tab === 'fichas' && <FichasTab orgId={org.id} />}
        {tab === 'knowledge' && <KnowledgeTab orgId={org.id} />}
        {tab === 'rules' && <RulesTab orgId={org.id} />}
        {tab === 'gaps' && <GapsTab orgId={org.id} />}
        {tab === 'widget' && <WidgetTab orgId={org.id} />}
      </main>
    </div>
  );
}

function Head({ title, sub }: { title: string; sub: string }) {
  return (
    <div className="main-head">
      <h1>{title}</h1>
      <p className="sub mb-0">{sub}</p>
    </div>
  );
}

function StatusTab({ orgId }: { orgId: string }) {
  const [readiness, setReadiness] = useState<Readiness | null>(null);

  useEffect(() => {
    void api.readiness(orgId).then(setReadiness).catch(() => setReadiness(null));
  }, [orgId]);

  if (!readiness) return <div className="card"><p className="hint mt-0">Carregando...</p></div>;

  return (
    <>
      <Head title="Situação" sub="O que está pronto e o que ainda falta para publicar." />
      <ReadinessCard readiness={readiness} />
      <div className="card">
        <h2>Consumo</h2>
        <p className="sub" style={{ marginBottom: 16 }}>
          Cada conversa custa cerca de US$ {readiness.estimate.perConversationUsd.toFixed(2)}.
        </p>
        <div className="between item" style={{ borderBottom: 'none', paddingBottom: 0 }}>
          <span className="text-muted">Gasto este mês</span>
          <span><strong>US$ {readiness.estimate.monthlyUsd.toFixed(2)}</strong> <span className="text-muted">de US$ {readiness.estimate.planLimitUsd.toFixed(2)}</span></span>
        </div>
      </div>
    </>
  );
}

/**
 * The enrichment review, by category. "Corrige uma vez e vale pros 300 itens." One
 * approve button per category, with sample fichas shown so the merchant sees what they
 * are accepting before they accept it.
 */
function FichasTab({ orgId }: { orgId: string }) {
  const [categories, setCategories] = useState<CategoryReview[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = () => void api.review(orgId).then((r) => setCategories(r.categories)).catch(() => setCategories([]));
  useEffect(load, [orgId]);

  async function generate() {
    setBusy('__generate__');
    try { await api.enrich(orgId); load(); } finally { setBusy(null); }
  }
  async function approve(category: string) {
    setBusy(category);
    try { await api.approveCategory(orgId, category); load(); } finally { setBusy(null); }
  }

  if (!categories) return <div className="card"><p className="hint mt-0">Carregando...</p></div>;

  const anyPending = categories.some((c) => c.pending > 0);
  const nothingYet = categories.length === 0;

  return (
    <>
      <Head title="Fichas de produto" sub="Descrições que ajudam o atendente a recomendar — geradas e revisadas por você." />

      <div className="card">
        <p className="sub mt-0" style={{ marginBottom: anyPending || nothingYet ? 16 : 0 }}>
          A gente lê seus produtos e escreve, pra cada um, pra que serve, pra quem combina e
          quando não é a melhor escolha. Você revê por categoria — corrige uma vez, vale pra
          todos os produtos daquela categoria.
        </p>
        {(nothingYet || !anyPending) && (
          <button className="primary" onClick={generate} disabled={busy !== null}>
            <Icon className="ico" path={icons.spark} style={{ marginRight: 6, verticalAlign: '-4px' }} />
            {busy === '__generate__' ? 'Gerando fichas...' : nothingYet ? 'Gerar fichas' : 'Gerar fichas dos produtos novos'}
          </button>
        )}
      </div>

      {categories.map((c) => (
        <div key={c.category} className="card">
          <div className="between" style={{ marginBottom: c.samples.length ? 14 : 0 }}>
            <div>
              <h2 style={{ marginBottom: 3 }}>{c.category}</h2>
              <span className="hint mt-0">
                {c.approved} de {c.total} aprovadas{c.pending > 0 && ` · ${c.pending} para revisar`}
              </span>
            </div>
            {c.pending > 0 && (
              <button className="primary sm" onClick={() => approve(c.category)} disabled={busy !== null}>
                {busy === c.category ? 'Aprovando...' : `Aprovar ${c.pending}`}
              </button>
            )}
          </div>

          {c.samples.map((s) => (
            <div key={s.sku} className="item">
              <strong>{s.name}</strong>
              <div className="ficha-line"><span className="badge">serve pra</span><span>{s.useCase}</span></div>
              <div className="ficha-line"><span className="badge">combina</span><span>{s.goodFor}</span></div>
              <div className="ficha-line"><span className="badge">evite</span><span>{s.notFor}</span></div>
            </div>
          ))}
          {c.pending === 0 && c.samples.length === 0 && <div className="empty">Tudo revisado nesta categoria.</div>}
        </div>
      ))}
    </>
  );
}

function KnowledgeTab({ orgId }: { orgId: string }) {
  const [entries, setEntries] = useState<KnowledgeEntry[]>([]);
  const [question, setQuestion] = useState('');
  const [answer, setAnswer] = useState('');
  const [busy, setBusy] = useState(false);

  const load = () => void api.knowledge(orgId).then((r) => setEntries(r.entries)).catch(() => setEntries([]));
  useEffect(load, [orgId]);

  async function add() {
    setBusy(true);
    try { await api.addKnowledge(orgId, question.trim(), answer.trim()); setQuestion(''); setAnswer(''); load(); }
    finally { setBusy(false); }
  }

  return (
    <>
      <Head title="Informações da loja" sub="Tudo que seus clientes perguntam e não está no catálogo." />

      <div className="card stack">
        <div>
          <label htmlFor="q">Pergunta</label>
          <input id="q" type="text" value={question} onChange={(e) => setQuestion(e.target.value)} placeholder="Vocês entregam no interior?" />
        </div>
        <div>
          <label htmlFor="a">Resposta</label>
          <textarea id="a" value={answer} onChange={(e) => setAnswer(e.target.value)} placeholder="Entregamos em todo o estado, prazo de 5 a 12 dias úteis." />
        </div>
        <div><button className="primary" onClick={add} disabled={busy || question.trim().length < 3 || !answer.trim()}>Adicionar</button></div>
      </div>

      <div className="card">
        <h2 style={{ marginBottom: 4 }}>Cadastradas</h2>
        {entries.length === 0 ? (
          <div className="empty" style={{ marginTop: 12 }}>Nada ainda. Sem isso, o atendente transfere para um humano quando perguntarem.</div>
        ) : (
          entries.map((e) => (
            <div key={e.id} className="item">
              <strong>{e.question}</strong>
              <div className="check-detail">{e.answer}</div>
            </div>
          ))
        )}
      </div>
    </>
  );
}

/**
 * Rules as the client and I agreed: the merchant writes a sentence. No canvas, no nodes,
 * no arrows — "ele trava na segunda bifurcação e nunca mais volta".
 */
function RulesTab({ orgId }: { orgId: string }) {
  const [rules, setRules] = useState<Rule[]>([]);
  const [kind, setKind] = useState('handoff');
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);

  const load = () => void api.rules(orgId).then((r) => setRules(r.rules)).catch(() => setRules([]));
  useEffect(load, [orgId]);

  const KINDS: Array<[string, string, string]> = [
    ['handoff', 'Quando chamar um humano', 'Se o cliente falar em devolução, transfira para um atendente.'],
    ['privacy', 'Privacidade', 'Nunca peça CPF ou dados de cartão pelo chat.'],
    ['permitted_action', 'O que o atendente pode fazer', 'Não prometa desconto — isso é só com a equipe.'],
  ];

  async function add() {
    setBusy(true);
    try { await api.addRule(orgId, kind, text.trim()); setText(''); load(); } finally { setBusy(false); }
  }

  const example = KINDS.find(([k]) => k === kind)?.[2] ?? '';

  return (
    <>
      <Head title="Regras" sub="Escreva com suas palavras, como explicaria para um funcionário novo." />

      <div className="card stack">
        <div>
          <label htmlFor="kind">Tipo</label>
          <select id="kind" value={kind} onChange={(e) => setKind(e.target.value)}>
            {KINDS.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
          </select>
        </div>
        <div>
          <label htmlFor="rule">Regra</label>
          <textarea id="rule" value={text} onChange={(e) => setText(e.target.value)} placeholder={example} />
        </div>
        <div><button className="primary" onClick={add} disabled={busy || text.trim().length < 5}>Adicionar regra</button></div>
      </div>

      <div className="card">
        <h2 style={{ marginBottom: 4 }}>Ativas</h2>
        {rules.length === 0 ? (
          <div className="empty" style={{ marginTop: 12 }}>Nenhuma regra além das padrões.</div>
        ) : (
          rules.map((r) => (
            <div key={r.id} className="item between">
              <div>
                <span className="badge accent">{KINDS.find(([k]) => k === r.kind)?.[1] ?? r.kind}</span>
                <div style={{ marginTop: 5 }}>{r.rule}</div>
              </div>
              <button className="link" onClick={() => void api.deleteRule(orgId, r.id).then(load)}>Remover</button>
            </div>
          ))
        )}
      </div>
    </>
  );
}

/**
 * The gaps tab — the merchandising signal, surfaced. "14 pessoas perguntaram por
 * banheira" is the owner learning what to stock, and the seed of the melhoria contínua.
 */
function GapsTab({ orgId }: { orgId: string }) {
  const [gaps, setGaps] = useState<Gap[]>([]);
  useEffect(() => { void api.gaps(orgId).then((r) => setGaps(r.gaps)).catch(() => setGaps([])); }, [orgId]);

  return (
    <>
      <Head title="O que perguntaram" sub="Pedidos que o atendente não conseguiu atender — pode ser produto pra estocar ou informação pra cadastrar." />
      <div className="card">
        {gaps.length === 0 ? (
          <div className="empty">Nada ainda. Aparece aqui conforme os clientes conversam.</div>
        ) : (
          gaps.map((g, i) => (
            <div key={i} className="item between">
              <span>{g.question}</span>
              <span className="count-pill">{g.occurrences}×</span>
            </div>
          ))
        )}
      </div>
    </>
  );
}

function WidgetTab({ orgId }: { orgId: string }) {
  const [publicKey, setPublicKey] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    void api.widget(orgId).then((r) => setPublicKey(r.widget?.publicKey ?? null)).catch(() => setPublicKey(null));
  }, [orgId]);

  if (!publicKey) {
    return (
      <>
        <Head title="Instalação" sub="Coloque o chat no seu site." />
        <div className="card">
          <p className="hint mt-0" style={{ marginBottom: 14 }}>O chat ainda não foi ativado.</p>
          <button className="primary" onClick={() => void api.createWidget(orgId, 'Oi! Como posso ajudar?').then((r) => setPublicKey(r.publicKey))}>
            Ativar chat do site
          </button>
        </div>
      </>
    );
  }

  const snippet = `<script src="https://widget.youshops.cloud/widget.js" data-key="${publicKey}"></script>`;

  return (
    <>
      <Head title="Instalação" sub="Uma linha no seu site e o atendente está no ar." />
      <div className="card">
        <p className="sub mt-0" style={{ marginBottom: 14 }}>Cole esta linha antes do <code>&lt;/body&gt;</code>, em todas as páginas.</p>
        <pre className="snippet">{snippet}</pre>
        <div className="row" style={{ marginTop: 14 }}>
          <button className="primary sm" onClick={() => { void navigator.clipboard.writeText(snippet); setCopied(true); setTimeout(() => setCopied(false), 2000); }}>
            {copied ? 'Copiado!' : 'Copiar'}
          </button>
          <span className="hint mt-0">Não sabe onde colar? Mande para quem cuida do seu site.</span>
        </div>
      </div>
    </>
  );
}
