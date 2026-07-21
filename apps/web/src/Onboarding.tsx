import { useEffect, useState } from 'react';
import { api, ApiError, type Plan, type Readiness, type TestResult } from './api';
import { BrandMark, Icon, icons } from './ui';

/**
 * The onboarding flow.
 *
 * One decision per screen, no jargon, every error says what to DO. "Se depender dele
 * preencher planilha, não acontece." The platform does the work; the merchant pastes a URL.
 */

type Step = 'org' | 'catalog' | 'knowledge' | 'test' | 'publish';
const STEPS: Step[] = ['org', 'catalog', 'knowledge', 'test', 'publish'];

export function Onboarding({ onDone }: { onDone: (orgId: string) => void }) {
  const [step, setStep] = useState<Step>('org');
  const [orgId, setOrgId] = useState<string | null>(null);
  const idx = STEPS.indexOf(step);

  return (
    <div className="flow">
      <div className="brand" style={{ padding: '0 0 24px', display: 'flex', alignItems: 'center', gap: 10 }}>
        <BrandMark />
        <div className="name" style={{ fontWeight: 600 }}>youshops</div>
      </div>

      <div className="stepper">
        {STEPS.map((s, i) => (
          <div key={s} className={`step ${i < idx ? 'done' : s === step ? 'now' : ''}`}>
            <div className="step-fill" style={{ width: i < idx ? '100%' : s === step ? '100%' : '0%' }} />
          </div>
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

  useEffect(() => { api.plans().then((r) => setPlans(r.plans)).catch(() => setPlans([])); }, []);

  async function submit() {
    setBusy(true); setError(null);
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
      <span className="eyebrow">Passo 1 de 5</span>
      <h1 style={{ margin: '6px 0 4px' }}>Vamos criar seu atendente</h1>
      <p className="sub" style={{ marginBottom: 24 }}>Leva uns 5 minutos. No fim ele já está respondendo seus clientes.</p>

      <div className="card card-pad-lg stack">
        {error && <div className="alert bad">{error}</div>}
        <div>
          <label htmlFor="name">Qual o nome da sua loja?</label>
          <input id="name" type="text" value={name} onChange={(e) => setName(e.target.value)} placeholder="Casa Bella Móveis" autoFocus />
          <p className="hint">É o nome que o seu cliente vê na conversa.</p>
        </div>
        <div>
          <label htmlFor="plan">Plano</label>
          <select id="plan" value={planCode} onChange={(e) => setPlanCode(e.target.value)}>
            {plans.map((p) => (
              <option key={p.code} value={p.code}>
                {p.name}{p.limits.max_skus ? ` — até ${p.limits.max_skus.toLocaleString('pt-BR')} produtos` : ''}
              </option>
            ))}
          </select>
          <p className="hint">Dá pra trocar depois, sem perder nada.</p>
        </div>
        <div>
          <button className="primary" onClick={submit} disabled={busy || name.trim().length < 2}>
            {busy ? 'Criando...' : 'Continuar'}
            {!busy && <Icon className="ico" path={icons.arrow} style={{ marginLeft: 6, verticalAlign: '-4px' }} />}
          </button>
        </div>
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
    setBusy(true); setError(null);
    try { setResult(await api.connectFeed(orgId, url.trim())); }
    catch (err) { setError(err instanceof ApiError ? err.message : 'Não consegui ler esse link.'); }
    finally { setBusy(false); }
  }

  async function upload(file: File) {
    setBusy(true); setError(null);
    try {
      const buf = await file.arrayBuffer();
      const b64 = btoa(String.fromCharCode(...new Uint8Array(buf)));
      setResult(await api.uploadCatalog(orgId, file.name, b64));
    } catch (err) { setError(err instanceof ApiError ? err.message : 'Não consegui ler esse arquivo.'); }
    finally { setBusy(false); }
  }

  if (result) {
    return (
      <>
        <span className="eyebrow">Passo 2 de 5</span>
        <h1 style={{ margin: '6px 0 4px' }}>Catálogo conectado</h1>
        <p className="sub" style={{ marginBottom: 24 }}>Seu atendente já conhece seus produtos.</p>
        <div className="card card-pad-lg">
          <div className="alert ok" style={{ marginBottom: 18 }}>
            <Icon path={icons.check} style={{ width: 16, height: 16, verticalAlign: '-3px', marginRight: 6 }} />
            {result.products.toLocaleString('pt-BR')} produtos lidos e prontos para busca.
          </div>
          <button className="primary" onClick={onNext}>Continuar<Icon className="ico" path={icons.arrow} style={{ marginLeft: 6, verticalAlign: '-4px' }} /></button>
        </div>
      </>
    );
  }

  return (
    <>
      <span className="eyebrow">Passo 2 de 5</span>
      <h1 style={{ margin: '6px 0 4px' }}>Conecte seus produtos</h1>
      <p className="sub" style={{ marginBottom: 24 }}>
        Seu atendente lê o catálogo direto da sua loja — você não precisa cadastrar nada à mão.
      </p>

      <div className="card card-pad-lg stack">
        {error && <div className="alert bad">{error}</div>}
        <div>
          <label htmlFor="feed">Link do seu feed de produtos</label>
          <input id="feed" type="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://sualoja.com.br/feed.xml" autoFocus />
          <p className="hint">
            É o arquivo que sua loja já gera com todos os produtos — o mesmo que alimenta o
            Google Shopping. Procure por "feed", "XML de produtos" ou "exportar catálogo" no
            painel da sua loja.
          </p>
        </div>
        <div><button className="primary" onClick={connect} disabled={busy || !url.trim()}>{busy ? 'Lendo seu catálogo...' : 'Conectar'}</button></div>

        <div className="between" style={{ borderTop: '1px solid var(--line)', paddingTop: 16 }}>
          <span className="hint mt-0">Não tem feed?</span>
          <label className="link" style={{ cursor: 'pointer', margin: 0 }}>
            Enviar uma planilha
            <input type="file" accept=".csv,.xml,.json,text/csv" style={{ display: 'none' }}
              onChange={(e) => { const file = e.target.files?.[0]; if (file) void upload(file); }} />
          </label>
        </div>
      </div>
    </>
  );
}

function KnowledgeStep({ orgId, onNext }: { orgId: string; onNext: () => void }) {
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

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
      await api.addRule(orgId, 'handoff', 'Se o cliente estiver insatisfeito ou falar em reclamação, transfira para um humano.');
      onNext();
    } finally { setBusy(false); }
  }

  const filled = QUESTIONS.filter((x) => answers[x.key]?.trim()).length;

  return (
    <>
      <span className="eyebrow">Passo 3 de 5</span>
      <h1 style={{ margin: '6px 0 4px' }}>O que seus clientes sempre perguntam</h1>
      <p className="sub" style={{ marginBottom: 24 }}>
        Isso não está no catálogo, mas você sabe de cabeça. Sem isso, o atendente chama um
        humano toda vez que perguntarem.
      </p>

      <div className="card card-pad-lg stack">
        {QUESTIONS.map(({ key, q, placeholder }) => (
          <div key={key}>
            <label htmlFor={key}>{q}</label>
            <textarea id={key} value={answers[key] ?? ''} onChange={(e) => setAnswers({ ...answers, [key]: e.target.value })} placeholder={placeholder} />
          </div>
        ))}
        <div className="row">
          <button className="primary" onClick={submit} disabled={busy}>
            {busy ? 'Salvando...' : filled === 0 ? 'Pular por enquanto' : 'Continuar'}
          </button>
          {filled > 0 && <span className="hint mt-0">{filled} de 3 respondidas</span>}
        </div>
        <p className="hint mt-0">Você pode responder o resto depois, no painel.</p>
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
    } finally { setBusy(false); }
  }

  return (
    <>
      <span className="eyebrow">Passo 4 de 5</span>
      <h1 style={{ margin: '6px 0 4px' }}>Teste seu atendente</h1>
      <p className="sub" style={{ marginBottom: 24 }}>Pergunte como um cliente perguntaria. Veja se você confia na resposta.</p>

      <div className="card card-pad-lg">
        {log.length === 0 && (
          <div className="stack" style={{ marginBottom: 18 }}>
            <p className="hint mt-0">Não sabe o que perguntar? Tente uma dessas:</p>
            <div className="row wrap">
              {['O que vocês têm pra sala?', 'Qual o prazo de entrega?', 'Vocês vendem geladeira?'].map((s) => (
                <button key={s} className="chip" onClick={() => void send(s)}>{s}</button>
              ))}
            </div>
          </div>
        )}

        <div className="log">
          {log.map((entry, i) => (
            <div key={i} style={{ display: 'flex', flexDirection: 'column', alignItems: entry.me ? 'flex-end' : 'flex-start', gap: 4 }}>
              <div className={`msg ${entry.me ? 'me' : 'them'}`}>{entry.text}</div>
              {entry.result && (
                <div className="trace">
                  {entry.result.sources.length > 0 ? `consultou: ${entry.result.sources.join(', ')}` : 'não citou nenhum produto'}
                  {entry.result.confidence !== null && ` · confiança ${Math.round(entry.result.confidence * 100)}%`}
                  {entry.result.action === 'handoff' && ' · transferiu para humano'}
                  {entry.result.isApproximate && ' · aproximada'}
                </div>
              )}
            </div>
          ))}
          {busy && <div className="msg them typing">digitando...</div>}
        </div>

        <div className="row">
          <input type="text" className="grow" value={message} onChange={(e) => setMessage(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && void send(message)} placeholder="Escreva como um cliente escreveria..." />
          <button className="primary" onClick={() => void send(message)} disabled={busy || !message.trim()}>Enviar</button>
        </div>
      </div>

      <button className="primary block" onClick={onNext} disabled={log.length === 0}>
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

  if (!readiness || !publicKey) return <div className="card"><p className="hint mt-0">Conferindo tudo...</p></div>;

  const snippet = `<script src="https://widget.youshops.cloud/widget.js" data-key="${publicKey}"></script>`;

  return (
    <>
      <span className="eyebrow">Passo 5 de 5</span>
      <h1 style={{ margin: '6px 0 4px' }}>Seu atendente está pronto</h1>
      <p className="sub" style={{ marginBottom: 24 }}>Cole esta linha no seu site, antes do <code>&lt;/body&gt;</code>. É só isso.</p>

      <div className="card card-pad-lg">
        <pre className="snippet">{snippet}</pre>
        <div className="row" style={{ marginTop: 14 }}>
          <button className="primary sm" onClick={() => { void navigator.clipboard.writeText(snippet); setCopied(true); setTimeout(() => setCopied(false), 2000); }}>
            {copied ? 'Copiado!' : 'Copiar'}
          </button>
          <span className="hint mt-0">Não sabe onde colar? Mande pra quem cuida do seu site.</span>
        </div>
      </div>

      <ReadinessCard readiness={readiness} />
      <button className="primary block" onClick={onDone}>Ir para o painel</button>
    </>
  );
}

/**
 * The readiness card, with the score rendered as a real progress ring. The score must be
 * able to FAIL — a ring that always reads 100% would be worse than no ring.
 */
export function ReadinessCard({ readiness }: { readiness: Readiness }) {
  const r = 36;
  const circ = 2 * Math.PI * r;
  const offset = circ * (1 - readiness.score / 100);

  return (
    <div className="card card-pad-lg">
      <div className="ready-head">
        <div className="ring">
          <svg width="84" height="84">
            <circle className="ring-track" cx="42" cy="42" r={r} fill="none" strokeWidth="7" />
            <circle className={`ring-fill ${readiness.canPublish ? 'ok' : ''}`} cx="42" cy="42" r={r} fill="none"
              strokeWidth="7" strokeDasharray={circ} strokeDashoffset={offset} />
          </svg>
          <div className="ring-label">{readiness.score}%</div>
        </div>
        <div>
          <div className={`ready-status ${readiness.canPublish ? 'ok' : 'blocked'}`}>
            {readiness.canPublish ? 'Pronto para publicar' : 'Falta resolver alguns pontos'}
          </div>
          <p className="hint mt-0">
            {readiness.canPublish
              ? 'Seu atendente pode ir ao ar.'
              : 'Os itens em vermelho precisam ser resolvidos antes de publicar.'}
          </p>
        </div>
      </div>

      <div style={{ marginTop: 14 }}>
        {readiness.checks.map((c) => (
          <div key={c.id} className="check">
            <div className={`dot ${c.status}`} />
            <div className="grow">
              <div className="check-label">{c.label}</div>
              <div className="check-detail">{c.detail}</div>
              {c.action && <div className="check-action">{c.action}</div>}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
