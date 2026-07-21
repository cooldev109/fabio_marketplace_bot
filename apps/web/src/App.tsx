import { useEffect, useState } from 'react';
import { api, ApiError, type Organization, type User } from './api';
import { Dashboard } from './Dashboard';
import { Onboarding } from './Onboarding';
import { BrandMark } from './ui';

type State =
  | { phase: 'loading' }
  | { phase: 'auth' }
  | { phase: 'onboarding' }
  | { phase: 'dashboard'; org: Organization };

export function App() {
  const [state, setState] = useState<State>({ phase: 'loading' });
  const [, setUser] = useState<User | null>(null);

  async function resolve() {
    try {
      const { user } = await api.me();
      setUser(user);
      const { organizations } = await api.organizations();
      // An account with no shop has not finished onboarding — resume it rather than
      // dropping them on an empty dashboard and letting them work out what to do.
      setState(organizations[0] ? { phase: 'dashboard', org: organizations[0] } : { phase: 'onboarding' });
    } catch {
      setState({ phase: 'auth' });
    }
  }

  useEffect(() => {
    void resolve();
  }, []);

  if (state.phase === 'loading') {
    return (
      <div className="centered">
        <div className="text-muted hint">Carregando...</div>
      </div>
    );
  }
  if (state.phase === 'auth') return <Auth onDone={() => void resolve()} />;
  if (state.phase === 'onboarding') return <Onboarding onDone={() => void resolve()} />;

  return (
    <Dashboard
      org={state.org}
      onLogout={() => void api.logout().then(() => setState({ phase: 'auth' }))}
    />
  );
}

function Auth({ onDone }: { onDone: () => void }) {
  const [mode, setMode] = useState<'signup' | 'login'>('signup');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (mode === 'signup') await api.signup(email.trim(), password, name.trim());
      else await api.login(email.trim(), password);
      onDone();
    } catch (err) {
      setError(
        err instanceof ApiError
          ? err.code === 'email_taken'
            ? 'Esse e-mail já tem conta. Tente entrar.'
            : err.code === 'invalid_credentials'
              ? 'E-mail ou senha incorretos.'
              : err.code === 'validation_failed'
                ? 'A senha precisa ter pelo menos 8 caracteres.'
                : err.message
          : 'Algo deu errado. Tente de novo.',
      );
      setBusy(false);
    }
  }

  return (
    <div className="auth">
      {/* Brand panel — fills the space and says what the product is. Hidden on mobile. */}
      <aside className="auth-aside">
        <div className="auth-brand">
          <BrandMark />
          <span>youshops</span>
        </div>
        <div className="auth-pitch">
          <h2>Seu atendente de IA, vendendo pela sua loja.</h2>
          <p>
            Conecte seu catálogo e publique no mesmo dia. Ele responde no WhatsApp e no chat
            do seu site — com preço ao vivo e sem inventar.
          </p>
          <ul className="auth-points">
            <li>Entende o que o cliente quer, mesmo sem saber o nome do produto</li>
            <li>Nunca promete preço ou estoque que não existe</li>
            <li>Configuração guiada, sem ninguém pra te ajudar</li>
          </ul>
        </div>
        <div className="auth-foot">youshops.cloud</div>
      </aside>

      {/* Form panel */}
      <div className="auth-main">
        <div className="auth-form">
          <div className="auth-brand mobile-only">
            <BrandMark />
            <span>youshops</span>
          </div>

          <h1 style={{ marginBottom: 4 }}>{mode === 'signup' ? 'Crie sua conta' : 'Bem-vindo de volta'}</h1>
          <p className="sub" style={{ marginBottom: 26 }}>
            {mode === 'signup' ? 'Seu atendente de IA respondendo hoje ainda.' : 'Entre para continuar.'}
          </p>

          <form className="stack" onSubmit={submit}>
            {error && <div className="alert bad">{error}</div>}

            {mode === 'signup' && (
              <div>
                <label htmlFor="n">Seu nome</label>
                <input id="n" type="text" value={name} onChange={(e) => setName(e.target.value)} autoFocus required />
              </div>
            )}
            <div>
              <label htmlFor="e">E-mail</label>
              <input id="e" type="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
            </div>
            <div>
              <label htmlFor="p">Senha</label>
              <input id="p" type="password" value={password} onChange={(e) => setPassword(e.target.value)} required />
              {mode === 'signup' && <p className="hint">Pelo menos 8 caracteres.</p>}
            </div>

            <button className="primary block" type="submit" disabled={busy}>
              {busy ? 'Aguarde...' : mode === 'signup' ? 'Criar conta' : 'Entrar'}
            </button>
          </form>

          <div className="auth-switch">
            {mode === 'signup' ? 'Já tem conta?' : 'Ainda não tem conta?'}{' '}
            <button
              type="button"
              className="link"
              onClick={() => { setMode(mode === 'signup' ? 'login' : 'signup'); setError(null); }}
            >
              {mode === 'signup' ? 'Entrar' : 'Criar uma conta'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
