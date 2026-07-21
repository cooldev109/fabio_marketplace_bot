(function () {
  'use strict';

  // The merchant pastes ONE line into their site:
  //   <script src="https://widget.youshops.cloud/widget.js" data-key="wk_..."></script>
  //
  // Everything below runs on a stranger's page, in a browser we do not control, next to
  // code we have never seen. So: no dependencies, no globals beyond one guard, all state
  // closed over, and every DOM node created here rather than injected as HTML.

  var script = document.currentScript;
  var API = (script && script.getAttribute('data-api')) || 'https://api.youshops.cloud';
  var KEY = script && script.getAttribute('data-key');

  if (!KEY) {
    console.error('[youshops] missing data-key on the widget script tag');
    return;
  }

  if (window.__youshopsWidgetLoaded) return;
  window.__youshopsWidgetLoaded = true;

  var sessionToken = null;
  var sending = false;

  // ---------------------------------------------------------------------------
  // Styles are scoped to a prefix and injected into a shadow root, so a merchant's CSS
  // cannot break the widget and the widget cannot break their site.
  // ---------------------------------------------------------------------------
  var host = document.createElement('div');
  host.setAttribute('data-youshops', 'widget');
  var root = host.attachShadow({ mode: 'open' });

  var style = document.createElement('style');
  style.textContent = [
    ':host { all: initial; }',
    '* { box-sizing: border-box; font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; }',
    '.bubble { position: fixed; bottom: 20px; right: 20px; width: 56px; height: 56px; border-radius: 50%;',
    '  background: #18181b; color: #fff; border: none; cursor: pointer; font-size: 24px; z-index: 2147483000;',
    '  box-shadow: 0 4px 16px rgba(0,0,0,.24); display: grid; place-items: center; }',
    '.bubble:hover { transform: scale(1.05); }',
    '.panel { position: fixed; bottom: 88px; right: 20px; width: 360px; max-width: calc(100vw - 40px);',
    '  height: 520px; max-height: calc(100vh - 120px); background: #fff; border-radius: 12px;',
    '  box-shadow: 0 8px 40px rgba(0,0,0,.18); display: none; flex-direction: column; overflow: hidden;',
    '  z-index: 2147483000; border: 1px solid rgba(0,0,0,.08); }',
    '.panel.open { display: flex; }',
    '.head { padding: 14px 16px; background: #18181b; color: #fff; font-weight: 600; font-size: 15px;',
    '  display: flex; justify-content: space-between; align-items: center; }',
    '.close { background: none; border: none; color: #fff; cursor: pointer; font-size: 20px; line-height: 1; }',
    '.log { flex: 1; overflow-y: auto; padding: 16px; display: flex; flex-direction: column; gap: 10px;',
    '  background: #fafafa; }',
    '.msg { max-width: 82%; padding: 9px 13px; border-radius: 14px; font-size: 14px; line-height: 1.45;',
    '  white-space: pre-wrap; word-wrap: break-word; }',
    '.msg.them { background: #fff; color: #18181b; align-self: flex-start; border: 1px solid rgba(0,0,0,.07); }',
    '.msg.me { background: #18181b; color: #fff; align-self: flex-end; }',
    '.msg.err { background: #fef2f2; color: #991b1b; align-self: flex-start; font-size: 13px; }',
    '.typing { align-self: flex-start; color: #71717a; font-size: 13px; padding: 4px 13px; }',
    '.foot { display: flex; gap: 8px; padding: 12px; border-top: 1px solid rgba(0,0,0,.07); background: #fff; }',
    '.foot input { flex: 1; padding: 10px 12px; border: 1px solid rgba(0,0,0,.14); border-radius: 8px;',
    '  font-size: 14px; outline: none; }',
    '.foot input:focus { border-color: #18181b; }',
    '.foot button { padding: 10px 14px; background: #18181b; color: #fff; border: none; border-radius: 8px;',
    '  cursor: pointer; font-size: 14px; font-weight: 500; }',
    '.foot button:disabled { opacity: .45; cursor: default; }',
  ].join('\n');

  var bubble = el('button', 'bubble');
  bubble.textContent = '💬';
  bubble.setAttribute('aria-label', 'Abrir chat');

  var panel = el('div', 'panel');
  var head = el('div', 'head');
  var title = document.createElement('span');
  title.textContent = 'Atendimento';
  var closeBtn = el('button', 'close');
  closeBtn.textContent = '×';
  closeBtn.setAttribute('aria-label', 'Fechar');
  head.appendChild(title);
  head.appendChild(closeBtn);

  var log = el('div', 'log');
  var foot = el('div', 'foot');
  var input = document.createElement('input');
  input.type = 'text';
  input.placeholder = 'Escreva sua mensagem...';
  input.setAttribute('aria-label', 'Mensagem');
  var send = document.createElement('button');
  send.textContent = 'Enviar';
  foot.appendChild(input);
  foot.appendChild(send);

  panel.appendChild(head);
  panel.appendChild(log);
  panel.appendChild(foot);
  root.appendChild(style);
  root.appendChild(bubble);
  root.appendChild(panel);
  document.body.appendChild(host);

  function el(tag, cls) {
    var node = document.createElement(tag);
    node.className = cls;
    return node;
  }

  // textContent, never innerHTML. The agent's reply is model output rendered on a
  // merchant's page — treating it as markup would be an XSS vector wearing a friendly hat.
  function addMessage(text, kind) {
    var node = el('div', 'msg ' + kind);
    node.textContent = text;
    log.appendChild(node);
    log.scrollTop = log.scrollHeight;
    return node;
  }

  function setTyping(on) {
    var existing = root.querySelector('.typing');
    if (existing) existing.remove();
    if (on) {
      var node = el('div', 'typing');
      node.textContent = 'digitando...';
      log.appendChild(node);
      log.scrollTop = log.scrollHeight;
    }
  }

  async function ensureSession() {
    if (sessionToken) return sessionToken;

    var res = await fetch(API + '/widget/session', {
      method: 'POST',
      // No content-type header: this request has no body, and a browser fetch that
      // declares application/json with an empty body is rejected by the server. Only the
      // message request below carries JSON.
      headers: { 'x-widget-key': KEY },
    });
    if (!res.ok) throw new Error('session');

    var data = await res.json();
    sessionToken = data.session_token;
    if (data.greeting) addMessage(data.greeting, 'them');
    return sessionToken;
  }

  async function submit() {
    var text = input.value.trim();
    if (!text || sending) return;

    sending = true;
    send.disabled = true;
    input.value = '';
    addMessage(text, 'me');
    setTyping(true);

    try {
      var token = await ensureSession();
      var res = await fetch(API + '/widget/message', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-widget-key': KEY,
          'x-widget-session': token,
        },
        body: JSON.stringify({ message: text }),
      });

      setTyping(false);
      var data = await res.json().catch(function () {
        return {};
      });

      if (!res.ok) {
        // Say what happened in the customer's language. A raw error code on a
        // merchant's storefront is worse than saying nothing.
        addMessage(
          data.error === 'session_limit_reached' || data.error === 'daily_limit_reached'
            ? 'Chegamos ao limite de mensagens por agora. Tente de novo mais tarde.'
            : 'Tive um problema aqui. Pode tentar de novo?',
          'err',
        );
        return;
      }

      addMessage(data.message, 'them');
    } catch (err) {
      setTyping(false);
      addMessage('Não consegui conectar. Verifique sua internet e tente de novo.', 'err');
    } finally {
      sending = false;
      send.disabled = false;
      input.focus();
    }
  }

  bubble.addEventListener('click', function () {
    panel.classList.add('open');
    input.focus();
    ensureSession().catch(function () {
      addMessage('Não consegui iniciar o atendimento agora.', 'err');
    });
  });

  closeBtn.addEventListener('click', function () {
    panel.classList.remove('open');
  });

  send.addEventListener('click', submit);
  input.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') submit();
  });
})();
