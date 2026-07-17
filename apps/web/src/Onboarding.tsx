import { useEffect, useState } from 'react';
import { api, ApiError, type Plan, type Readiness, type TestResult } from './api';

/**
 * The onboarding flow.
 *
 * The rule for every screen here: a shop owner with no technical skill, nobody helping,
 * abandons at the first confusing step. So — one decision per screen, no jargon, and
 * every error says what to DO rather than what went wrong.
 *
 * "Se depender dele preencher planilha, não acontece." The platform does the work; the
 * merchant pastes a URL.
 */

type Step = 'org' | 'catalog' | 'knowledge' | 'test' | 'publish';
const STEPS: Step[] = ['org', 'catalog', 'knowledge', 'test', 'publish'];

export function Onboarding({ onDone }: { onDone: (orgId: string) => void }) {
  const [step, setStep] = useState<Step>('org');
  const [orgId, setOrgId] = useState<string | null>(null);

  return (
    <div className="shell">
      <div className="steps">
        {STEPS.map((s) => (
          <div
            key={s}
            className={`step ${STEPS.indexOf(s) < STEPS.indexOf(step) ? 'done' : s === step ? 'now' : ''}`}
          />
        ))}
      </div>

      {step === 'org' && <OrgStep onNext={(id) => { setOrgId(id); setStep('catalog'); }} />}
      {step === 'catalog' && orgId && <CatalogStep orgId={orgId} onNext={() => setStep('knowledge')} />}
      {step === 'knowledge' && orgId && <KnowledgeStep orgId={orgId} onNext={() => setStep('test')} />}
      {step === 'test' && orgId && <TestStep orgId={orgId} onNext={() => setStep('publish')} />}
      {step === 'publish' && orgId && <PublishStep orgId={orgId} onDone={() => onDone(orgId)} />}
    </div>
  );
}

function OrgStep({ onNext }: { onNext: (id: string) => void }) {
  const [name, setName] = useState('');
  const [plans, setPlans] = useState<Plan[]>([]);
  const [planCode, setPlanCode] = useState('professional');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.plans().then((r) => setPlans(r.plans)).catch(() => setPlans([]));
  }, []);

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      const { organization } = await api.createOrganization(name.trim(), planCode);
      onNext(organization.id);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Não consegui criar a loja.');
      setBusy(false);
    }
  }

  return (
    <>
      <h1>Vamos criar seu atendente</h1>
      <p className="sub">Leva uns 5 minutos. No fim ele já está respondendo seus clientes.</p>

      <div className="card stack">
        {error && <div className="alert bad">{error}</div>}
        <div>
          <label htmlFor="name">Qual o nome da sua loja?</label>
          <input
            id="name"
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Casa Bella Móveis"
            autoFocus
          />
          <p className="hint">É o nome que o seu cliente vai ver na conversa.</p>
        </div>

        <div>
          <label htmlFor="plan">Plano</label>
          <select id="plan" value={planCode} onChange={(e) => setPlanCode(e.target.value)}>
            {plans.map((p) => (
              <option key={p.code} value={p.code}>
                {p.name}
                {p.limits.max_skus ? ` — até ${p.limits.max_skus.toLocaleString('pt-BR')} produtos` : ''}
              </option>
            ))}
          </select>
          <p className="hint">Dá pra trocar depois, sem perder nada.</p>
        </div>

        <button onClick={submit} disabled={busy || name.trim().length < 2}>
          {busy ? 'Criando...' : 'Continuar'}
        </button>
      </div>
    </>
  );
}

function CatalogStep({ orgId, onNext }: { orgId: string; onNext: () => void }) {
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ products: number; indexed: number } | null>(null);

  async function connect() {
    setBusy(true);
    setError(null);
    try {
      const r = await api.connectFeed(orgId, url.trim());
      setResult(r);
    } catch (err) {
      // The merchant's own file is wrong, and the API says exactly how — "Row 4172: SKU is
      // empty". Passing that through beats "erro ao sincronizar".
      setError(err instanceof ApiError ? err.message : 'Não consegui ler esse link.');
    } finally {
      setBusy(false);
    }
  }

  async function upload(file: File) {
    setBusy(true);
    setError(null);
    try {
      const buf = await file.arrayBuffer();
      const b64 = btoa(String.fromCharCode(...new Uint8Array(buf)));
      setResult(await api.uploadCatalog(orgId, file.name, b64));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Não consegui ler esse arquivo.');
    } finally {
      setBusy(false);
    }
  }

  if (result) {
    return (
      <>
        <h1>Catálogo conectado</h1>
        <p className="sub">Seu atendente já conhece seus produtos.</p>
        <div className="card">
          <div className="alert ok">
            {result.products.toLocaleString('pt-BR')} produtos lidos e prontos para busca.
          </div>
          <button onClick={onNext}>Continuar</button>
        </div>
      </>
    );
  }

  return (
    <>
      <h1>Conecte seus produtos</h1>
      <p className="sub">
        Seu atendente precisa conhecer seu catálogo. Ele lê direto da sua loja — você não
        precisa cadastrar nada à mão.
      </p>

      <div className="card stack">
        {error && <div className="alert bad">{error}</div>}

        <div>
          <label htmlFor="feed">Link do seu feed de produtos</label>
          <input
            id="feed"
            type="url"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://sualoja.com.br/feed.xml"
            autoFocus
          />
          {/* The client asked "o que exatamente é o feed?" — a merchant will too. Answer
              it here, in their terms, instead of assuming they know. */}
          <p className="hint">
            É o arquivo que sua loja já gera com todos os produtos — o mesmo que alimenta o
            Google Shopping. Quase toda plataforma tem: procure por "feed", "XML de produtos"
            ou "exportar catálogo" no painel da sua loja.
          </p>
        </div>

        <button onClick={connect} disabled={busy || !url.trim()}>
          {busy ? 'Lendo seu catálogo...' : 'Conectar'}
        </button>

        <div className="between" style={{ borderTop: '1px solid var(--line)', paddingTop: 16 }}>
          <span className="hint" style={{ margin: 0 }}>Não tem feed?</span>
          <label className="link" style={{ cursor: 'pointer', margin: 0 }}>
            Enviar uma planilha
            <input
              type="file"
              accept=".csv,.xml,.json,text/csv"
              style={{ display: 'none' }}
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void upload(file);
              }}
            />
          </label>
        </div>
      </div>
    </>
  );
}

function KnowledgeStep({ orgId, onNext }: { orgId: string; onNext: () => void }) {
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  // The questions every customer asks and no feed contains. Asked as a conversation, not
  // a form to fill in later: "o jeito de tirar isso dele não é formulário, é conversa".
  const QUESTIONS = [
    { key: 'entrega', q: 'Qual o prazo de entrega?', placeholder: 'Ex: até 10 dias úteis para todo o Brasil' },
    { key: 'troca', q: 'Como funciona troca e devolução?', placeholder: 'Ex: até 7 dias após o recebimento' },
    { key: 'pagamento', q: 'Quais formas de pagamento vocês aceitam?', placeholder: 'Ex: cartão, pix e boleto' },
  ];

  async function submit() {
    setBusy(true);
    try {
      for (const { key, q } of QUESTIONS) {
        const answer = answers[key]?.trim();
        if (answer) await api.addKnowledge(orgId, q, answer, key);
      }
      // Every merchant wants a human for complaints. Seeding it means the agent behaves
      // sensibly out of the box rather than the merchant discovering it doesn't.
      await api.addRule(orgId, 'handoff', 'Se o cliente estiver insatisfeito ou falar em reclamação, transfira para um humano.');
      onNext();
    } finally {
      setBusy(false);
    }
  }

  const filled = QUESTIONS.filter((x) => answers[x.key]?.trim()).length;

  return (
    <>
      <h1>O que seus clientes sempre perguntam</h1>
      <p className="sub">
        Isso não está no seu catálogo, mas você sabe de cabeça. Sem essas respostas, o
        atendente chama um humano toda vez que perguntarem.
      </p>

      <div className="card stack">
        {QUESTIONS.map(({ key, q, placeholder }) => (
          <div key={key}>
            <label htmlFor={key}>{q}</label>
            <textarea
              id={key}
              value={answers[key] ?? ''}
              onChange={(e) => setAnswers({ ...answers, [key]: e.target.value })}
              placeholder={placeholder}
            />
          </div>
        ))}

        <div className="row">
          <button onClick={submit} disabled={busy}>
            {busy ? 'Salvando...' : filled === 0 ? 'Pular por enquanto' : 'Continuar'}
          </button>
          {filled > 0 && <span className="hint" style={{ margin: 0 }}>{filled} de 3 respondidas</span>}
        </div>
        <p className="hint">Você pode responder o resto depois, no painel.</p>
      </div>
    </>
  );
}

function TestStep({ orgId, onNext }: { orgId: string; onNext: () => void }) {
  const [message, setMessage] = useState('');
  const [log, setLog] = useState<Array<{ me: boolean; text: string; result?: TestResult }>>([]);
  const [busy, setBusy] = useState(false);

  async function send(text: string) {
    if (!text.trim() || busy) return;
    setBusy(true);
    setLog((l) => [...l, { me: true, text }]);
    setMessage('');
    try {
      const result = await api.test(orgId, text);
      setLog((l) => [...l, { me: false, text: result.message, result }]);
    } catch (err) {
      setLog((l) => [...l, { me: false, text: err instanceof ApiError ? err.message : 'Erro no teste.' }]);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <h1>Teste seu atendente</h1>
      <p className="sub">Pergunte como um cliente perguntaria. Veja se você confia na resposta.</p>

      <div className="card">
        {log.length === 0 && (
          <div className="stack" style={{ marginBottom: 16 }}>
            <p className="hint" style={{ margin: 0 }}>Não sabe o que perguntar? Tente uma dessas:</p>
            <div className="row" style={{ flexWrap: 'wrap' }}>
              {['O que vocês têm pra sala?', 'Qual o prazo de entrega?', 'Vocês vendem geladeira?'].map((s) => (
                <button key={s} className="ghost" onClick={() => void send(s)}>
                  {s}
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="log">
          {log.map((entry, i) => (
            <div key={i} style={{ display: 'flex', flexDirection: 'column', alignItems: entry.me ? 'flex-end' : 'flex-start' }}>
              <div className={`msg ${entry.me ? 'me' : 'them'}`}>{entry.text}</div>
              {/* Showing the trace is deliberate: it is how a merchant learns the agent is
                  grounded in their catalog rather than making things up. It is also what
                  makes a bad answer diagnosable instead of mysterious. */}
              {entry.result && (
                <div className="trace">
                  {entry.result.sources.length > 0
                    ? `consultou: ${entry.result.sources.join(', ')}`
                    : 'não citou nenhum produto'}
                  {entry.result.confidence !== null && ` · confiança ${Math.round(entry.result.confidence * 100)}%`}
                  {entry.result.action === 'handoff' && ' · transferiu para humano'}
                  {entry.result.isApproximate && ' · resposta aproximada'}
                </div>
              )}
            </div>
          ))}
          {busy && <div className="msg them">digitando...</div>}
        </div>

        <div className="row">
          <input
            type="text"
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && void send(message)}
            placeholder="Escreva como um cliente escreveria..."
          />
          <button onClick={() => void send(message)} disabled={busy || !message.trim()}>
            Enviar
          </button>
        </div>
      </div>

      <button onClick={onNext} disabled={log.length === 0}>
        {log.length === 0 ? 'Faça um teste para continuar' : 'Continuar'}
      </button>
    </>
  );
}

function PublishStep({ orgId, onDone }: { orgId: string; onDone: () => void }) {
  const [readiness, setReadiness] = useState<Readiness | null>(null);
  const [publicKey, setPublicKey] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    void (async () => {
      const existing = await api.widget(orgId).catch(() => ({ widget: null }));
      const key = existing.widget?.publicKey ?? (await api.createWidget(orgId, 'Oi! Como posso ajudar?')).publicKey;
      setPublicKey(key);
      setReadiness(await api.readiness(orgId));
    })();
  }, [orgId]);

  if (!readiness || !publicKey) {
    return <div className="card"><p className="hint">Conferindo tudo...</p></div>;
  }

  const snippet = `<script src="https://widget.youshops.cloud/widget.js" data-key="${publicKey}"></script>`;

  return (
    <>
      <h1>Seu atendente está pronto</h1>
      <p className="sub">Cole esta linha no seu site, antes do &lt;/body&gt;. É só isso.</p>

      <div className="card">
        <pre className="snippet">{snippet}</pre>
        <div className="row" style={{ marginTop: 12 }}>
          <button
            onClick={() => {
              void navigator.clipboard.writeText(snippet);
              setCopied(true);
              setTimeout(() => setCopied(false), 2000);
            }}
          >
            {copied ? 'Copiado!' : 'Copiar'}
          </button>
          <span className="hint" style={{ margin: 0 }}>
            Não sabe onde colar? Mande pra quem cuida do seu site.
          </span>
        </div>
      </div>

      <ReadinessCard readiness={readiness} />

      <button onClick={onDone}>Ir para o painel</button>
    </>
  );
}

export function ReadinessCard({ readiness }: { readiness: Readiness }) {
  return (
    <div className="card">
      <div className="between" style={{ marginBottom: 18 }}>
        <div>
          <div className="score">{readiness.score}%</div>
          <div className="score-label">
            {readiness.canPublish ? 'Pronto para publicar' : 'Falta resolver alguns pontos'}
          </div>
        </div>
      </div>

      {readiness.checks.map((c) => (
        <div key={c.id} className="check">
          <div className={`dot ${c.status}`} />
          <div className="check-body">
            <div className="check-label">{c.label}</div>
            <div className="check-detail">{c.detail}</div>
            {c.action && <div className="check-action">{c.action}</div>}
          </div>
        </div>
      ))}
    </div>
  );
}
