import { useEffect, useState } from 'react';
import { api, type CategoryReview, type Gap, type KnowledgeEntry, type Organization, type Readiness, type Rule } from './api';
import { ReadinessCard } from './Onboarding';

type Tab = 'status' | 'fichas' | 'knowledge' | 'rules' | 'gaps' | 'widget';

export function Dashboard({ org, onLogout }: { org: Organization; onLogout: () => void }) {
  const [tab, setTab] = useState<Tab>('status');

  return (
    <div className="shell wide">
      <div className="between" style={{ marginBottom: 24 }}>
        <div>
          <h1>{org.name}</h1>
          <p className="sub" style={{ marginBottom: 0 }}>Painel do atendente</p>
        </div>
        <button className="link" onClick={onLogout}>Sair</button>
      </div>

      <div className="tabs">
        {(
          [
            ['status', 'Situação'],
            ['fichas', 'Fichas'],
            ['knowledge', 'Informações'],
            ['rules', 'Regras'],
            ['gaps', 'O que perguntaram'],
            ['widget', 'Instalação'],
          ] as Array<[Tab, string]>
        ).map(([id, label]) => (
          <button key={id} className={`tab ${tab === id ? 'active' : ''}`} onClick={() => setTab(id)}>
            {label}
          </button>
        ))}
      </div>

      {tab === 'status' && <StatusTab orgId={org.id} />}
      {tab === 'fichas' && <FichasTab orgId={org.id} />}
      {tab === 'knowledge' && <KnowledgeTab orgId={org.id} />}
      {tab === 'rules' && <RulesTab orgId={org.id} />}
      {tab === 'gaps' && <GapsTab orgId={org.id} />}
      {tab === 'widget' && <WidgetTab orgId={org.id} />}
    </div>
  );
}

/**
 * The enrichment review, by category.
 *
 * "O lojista entra só pra revisar, e por categoria, não produto a produto. Corrige uma
 * vez e vale pros 300 itens." One approve button per category, with sample fichas shown
 * so the merchant sees exactly what they are accepting before they accept it.
 */
function FichasTab({ orgId }: { orgId: string }) {
  const [categories, setCategories] = useState<CategoryReview[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = () => void api.review(orgId).then((r) => setCategories(r.categories)).catch(() => setCategories([]));
  useEffect(load, [orgId]);

  async function generate() {
    setBusy('__generate__');
    try {
      await api.enrich(orgId);
      load();
    } finally {
      setBusy(null);
    }
  }

  async function approve(category: string) {
    setBusy(category);
    try {
      await api.approveCategory(orgId, category);
      load();
    } finally {
      setBusy(null);
    }
  }

  if (!categories) return <div className="card"><p className="hint">Carregando...</p></div>;

  const anyPending = categories.some((c) => c.pending > 0);
  const nothingYet = categories.length === 0;

  return (
    <>
      <div className="card">
        <h2>Fichas de produto</h2>
        <p className="sub" style={{ marginBottom: nothingYet ? 16 : 0 }}>
          A gente lê seus produtos e escreve, pra cada um, pra que serve, pra quem combina e
          quando não é a melhor escolha. Você revê por categoria e corrige uma vez só — vale
          pra todos os produtos daquela categoria.
        </p>
        {(nothingYet || !anyPending) && (
          <button onClick={generate} disabled={busy !== null}>
            {busy === '__generate__' ? 'Gerando fichas...' : nothingYet ? 'Gerar fichas' : 'Gerar fichas dos produtos novos'}
          </button>
        )}
      </div>

      {categories.map((c) => (
        <div key={c.category} className="card">
          <div className="between" style={{ marginBottom: 12 }}>
            <div>
              <h2 style={{ marginBottom: 2 }}>{c.category}</h2>
              <span className="hint" style={{ margin: 0 }}>
                {c.approved} de {c.total} aprovadas
                {c.pending > 0 && ` · ${c.pending} pra revisar`}
              </span>
            </div>
            {c.pending > 0 && (
              <button onClick={() => approve(c.category)} disabled={busy !== null}>
                {busy === c.category ? 'Aprovando...' : `Aprovar ${c.pending}`}
              </button>
            )}
          </div>

          {c.samples.map((s) => (
            <div key={s.sku} className="item">
              <strong>{s.name}</strong>
              <div className="check-detail" style={{ marginTop: 4 }}>
                <div><span className="badge">serve pra</span> {s.useCase}</div>
                <div style={{ marginTop: 2 }}><span className="badge">combina com</span> {s.goodFor}</div>
                <div style={{ marginTop: 2 }}><span className="badge">evite quando</span> {s.notFor}</div>
              </div>
            </div>
          ))}
          {c.pending === 0 && c.samples.length === 0 && (
            <div className="empty">Tudo revisado nesta categoria.</div>
          )}
        </div>
      ))}
    </>
  );
}

function StatusTab({ orgId }: { orgId: string }) {
  const [readiness, setReadiness] = useState<Readiness | null>(null);

  useEffect(() => {
    void api.readiness(orgId).then(setReadiness).catch(() => setReadiness(null));
  }, [orgId]);

  if (!readiness) return <div className="card"><p className="hint">Carregando...</p></div>;

  return (
    <>
      <ReadinessCard readiness={readiness} />
      <div className="card">
        <h2>Consumo</h2>
        <p className="sub" style={{ marginBottom: 12 }}>
          Cada conversa custa cerca de US$ {readiness.estimate.perConversationUsd.toFixed(2)}.
        </p>
        <div className="item">
          Gasto este mês: <strong>US$ {readiness.estimate.monthlyUsd.toFixed(2)}</strong> de US${' '}
          {readiness.estimate.planLimitUsd.toFixed(2)}
        </div>
      </div>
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
    try {
      await api.addKnowledge(orgId, question.trim(), answer.trim());
      setQuestion('');
      setAnswer('');
      load();
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="card stack">
        <div>
          <h2>Adicionar informação</h2>
          <p className="sub" style={{ marginBottom: 0 }}>
            Tudo que seus clientes perguntam e não está no catálogo.
          </p>
        </div>
        <div>
          <label htmlFor="q">Pergunta</label>
          <input id="q" type="text" value={question} onChange={(e) => setQuestion(e.target.value)} placeholder="Vocês entregam no interior?" />
        </div>
        <div>
          <label htmlFor="a">Resposta</label>
          <textarea id="a" value={answer} onChange={(e) => setAnswer(e.target.value)} placeholder="Entregamos em todo o estado, prazo de 5 a 12 dias úteis." />
        </div>
        <button onClick={add} disabled={busy || question.trim().length < 3 || !answer.trim()}>
          Adicionar
        </button>
      </div>

      <div className="card">
        <h2>Informações cadastradas</h2>
        {entries.length === 0 ? (
          <div className="empty">Nada ainda. Sem isso, o atendente transfere para um humano quando perguntarem.</div>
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
 * Rules, as the client and I agreed they should be: the merchant writes a sentence.
 *
 * No canvas, no nodes, no arrows. "Você abre uma tela em branco com nós e setas e pede pra
 * um dono de loja de autopeças montar uma árvore de decisão... ele trava na segunda
 * bifurcação e nunca mais volta."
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
    try {
      await api.addRule(orgId, kind, text.trim());
      setText('');
      load();
    } finally {
      setBusy(false);
    }
  }

  const example = KINDS.find(([k]) => k === kind)?.[2] ?? '';

  return (
    <>
      <div className="card stack">
        <div>
          <h2>Nova regra</h2>
          <p className="sub" style={{ marginBottom: 0 }}>
            Escreva com suas palavras, como você explicaria pra um funcionário novo.
          </p>
        </div>
        <div>
          <label htmlFor="kind">Tipo</label>
          <select id="kind" value={kind} onChange={(e) => setKind(e.target.value)}>
            {KINDS.map(([k, label]) => (
              <option key={k} value={k}>{label}</option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="rule">Regra</label>
          <textarea id="rule" value={text} onChange={(e) => setText(e.target.value)} placeholder={example} />
        </div>
        <button onClick={add} disabled={busy || text.trim().length < 5}>Adicionar regra</button>
      </div>

      <div className="card">
        <h2>Regras ativas</h2>
        {rules.length === 0 ? (
          <div className="empty">Nenhuma regra além das padrões.</div>
        ) : (
          rules.map((r) => (
            <div key={r.id} className="item between">
              <div>
                <span className="badge">{KINDS.find(([k]) => k === r.kind)?.[1] ?? r.kind}</span>
                <div style={{ marginTop: 4 }}>{r.rule}</div>
              </div>
              <button
                className="link"
                onClick={() => void api.deleteRule(orgId, r.id).then(load)}
              >
                Remover
              </button>
            </div>
          ))
        )}
      </div>
    </>
  );
}

/**
 * The gaps tab.
 *
 * This is the merchandising signal, surfaced. "14 pessoas perguntaram por banheira" is
 * not an error report — it is the shop owner learning what to stock, or what to write
 * down. It is also the seed of the melhoria contínua loop the client cares most about.
 */
function GapsTab({ orgId }: { orgId: string }) {
  const [gaps, setGaps] = useState<Gap[]>([]);

  useEffect(() => {
    void api.gaps(orgId).then((r) => setGaps(r.gaps)).catch(() => setGaps([]));
  }, [orgId]);

  return (
    <div className="card">
      <h2>O que seus clientes pediram e você não tinha</h2>
      <p className="sub">
        Cada linha é alguém que perguntou e ficou sem resposta. Pode ser um produto pra
        estocar, ou uma informação pra cadastrar.
      </p>
      {gaps.length === 0 ? (
        <div className="empty">Nada ainda. Aparece aqui conforme os clientes conversam.</div>
      ) : (
        gaps.map((g, i) => (
          <div key={i} className="item between">
            <span>{g.question}</span>
            <span className="badge">{g.occurrences}× </span>
          </div>
        ))
      )}
    </div>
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
      <div className="card">
        <p className="hint">O chat ainda não foi ativado.</p>
        <button onClick={() => void api.createWidget(orgId, 'Oi! Como posso ajudar?').then((r) => setPublicKey(r.publicKey))}>
          Ativar chat do site
        </button>
      </div>
    );
  }

  const snippet = `<script src="https://widget.youshops.cloud/widget.js" data-key="${publicKey}"></script>`;

  return (
    <div className="card">
      <h2>Instalar no seu site</h2>
      <p className="sub">Cole esta linha antes do &lt;/body&gt;, em todas as páginas.</p>
      <pre className="snippet">{snippet}</pre>
      <button
        style={{ marginTop: 12 }}
        onClick={() => {
          void navigator.clipboard.writeText(snippet);
          setCopied(true);
          setTimeout(() => setCopied(false), 2000);
        }}
      >
        {copied ? 'Copiado!' : 'Copiar'}
      </button>
    </div>
  );
}
