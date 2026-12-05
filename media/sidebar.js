// @ts-check
(function () {
  // eslint-disable-next-line no-undef
  const vscode = acquireVsCodeApi();
  const ui = Object.assign({ minutes: null, historyOpen: false }, vscode.getState() || {});

  /** @type {any} */
  let state = null;
  let clockOffset = 0;
  let autoKey = '';
  /** Requests answered from this window, kept disabled until they disappear. */
  const busy = new Set();
  /** Requests whose command is shown in full. */
  const expanded = new Set();

  const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id));

  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (!msg || msg.type !== 'state') return;
    state = msg.state;
    clockOffset = state.now - Date.now();
    render();
  });

  const historyBox = /** @type {HTMLDetailsElement} */ ($('history-box'));
  historyBox.open = !!ui.historyOpen;
  historyBox.addEventListener('toggle', () => saveUi({ historyOpen: historyBox.open }));

  vscode.postMessage({ type: 'ready' });
  setInterval(tick, 1000);

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  function now() {
    return Date.now() + clockOffset;
  }

  function saveUi(patch) {
    Object.assign(ui, patch);
    vscode.setState(ui);
  }

  /**
   * Builds an element. Text is always set through textContent: request
   * contents come from Claude Code and must never be parsed as HTML.
   * @param {string} tag
   * @param {Record<string, any>} [attrs]
   * @param {...any} children
   */
  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs || {})) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'class') el.className = value;
      else if (key === 'text') el.textContent = value;
      else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
      else el.setAttribute(key, value === true ? '' : String(value));
    }
    for (const child of children.flat()) {
      if (child === null || child === undefined || child === false) continue;
      el.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return el;
  }

  function age(ts) {
    const s = Math.max(0, Math.round((now() - ts) / 1000));
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m`;
    const hours = Math.floor(m / 60);
    if (hours < 48) return `${hours}h ${m % 60}m`;
    return `${Math.floor(hours / 24)}d`;
  }

  function countdown(ms) {
    const total = Math.max(0, Math.floor(ms / 1000));
    const hh = Math.floor(total / 3600);
    const mm = Math.floor((total % 3600) / 60);
    const ss = total % 60;
    return `${hh}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
  }

  function clock(ts) {
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  function shortPath(p) {
    if (!p) return '';
    return state && state.home && p.startsWith(state.home) ? `~${p.slice(state.home.length)}` : p;
  }

  function baseName(p) {
    if (!p) return '';
    const parts = p.split(/[\\/]/).filter(Boolean);
    return parts[parts.length - 1] || p;
  }

  function entrypointLabel(e) {
    if (!e) return null;
    if (e === 'claude-vscode') return 'VS Code';
    if (e === 'cli') return 'CLI';
    if (e.startsWith('sdk')) return 'SDK';
    return e;
  }

  const DESTINATIONS = {
    session: 'this session',
    localSettings: 'this project (local)',
    projectSettings: 'this project (shared)',
    userSettings: 'all projects',
    cliArg: 'this run',
  };

  function describeUpdate(u) {
    const where = DESTINATIONS[u.destination] || u.destination || '';
    switch (u.type) {
      case 'addRules':
      case 'replaceRules': {
        const rules = (u.rules || []).map((r) => (r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName)).join(', ');
        return `${u.behavior || 'allow'} ${rules} — ${where}`;
      }
      case 'setMode':
        return `${u.mode === 'acceptEdits' ? 'accept all edits' : `switch to ${u.mode} mode`} — ${where}`;
      case 'addDirectories':
        return `allow access to ${(u.directories || []).join(', ')} — ${where}`;
      default:
        return `${u.type} — ${where}`;
    }
  }

  // -------------------------------------------------------------------------
  // Rendering
  // -------------------------------------------------------------------------

  function render() {
    if (!state) return;
    renderAuto();
    renderHooks();
    renderPending();
    renderSessions();
    renderHistory();
    renderFooter();
    tick();
  }

  function renderAuto() {
    const auto = state.auto;
    const key = auto ? `on:${auto.until}` : 'off';
    if (key === autoKey) return;
    autoKey = key;
    const box = $('auto');
    box.className = auto ? 'auto armed' : 'auto';
    box.replaceChildren();

    if (auto) {
      box.append(
        h('div', { class: 'auto-head' }, h('span', { class: 'pill pill-armed', text: 'AUTO' }), h('span', { class: 'auto-title', text: 'ARMED' })),
        h('div', { class: 'countdown', id: 'countdown', text: countdown(auto.until - now()) }),
        h('div', {
          class: 'muted',
          text: `Every permission request is approved until ${clock(auto.until)} (${Math.round(auto.minutes)} min).`,
        }),
        h('button', { class: 'btn btn-danger btn-wide', onclick: () => vscode.postMessage({ type: 'disarm' }) }, 'DISARM'),
      );
      return;
    }

    const input = /** @type {HTMLInputElement} */ (
      h('input', {
        type: 'number',
        min: '1',
        step: '1',
        id: 'minutes',
        'aria-label': 'Minutes of AUTO mode',
        value: String(ui.minutes || state.defaultMinutes || 480),
      })
    );
    const armNow = () => {
      const minutes = Number(input.value);
      if (!Number.isFinite(minutes) || minutes <= 0) {
        input.classList.add('invalid');
        return;
      }
      input.classList.remove('invalid');
      saveUi({ minutes });
      vscode.postMessage({ type: 'arm', minutes });
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') armNow();
    });
    input.addEventListener('input', () => saveUi({ minutes: Number(input.value) || null }));
    box.append(
      h('div', { class: 'auto-head' }, h('span', { class: 'pill', text: 'AUTO' }), h('span', { class: 'auto-title muted', text: 'off' })),
      h(
        'div',
        { class: 'arm-row' },
        input,
        h('span', { class: 'muted', text: 'min' }),
        h('button', { class: 'btn btn-primary', title: 'Approve every request automatically for these minutes', onclick: armNow }, 'ARM'),
      ),
    );
  }

  function renderHooks() {
    const box = $('hooks');
    box.replaceChildren();
    const hooks = state.hooks || {};
    if (hooks.error) {
      box.append(h('div', { class: 'notice notice-error' }, h('strong', { text: 'Claude Code settings unreadable. ' }), hooks.error));
      return;
    }
    if (!hooks.installed) {
      box.append(
        h(
          'div',
          { class: 'notice' },
          h('div', { text: 'Claude Code hooks are not installed: permission requests cannot reach this panel and AUTO mode has no effect.' }),
          h('button', { class: 'btn btn-primary', onclick: () => vscode.postMessage({ type: 'installHooks' }) }, 'Install hooks'),
        ),
      );
    } else if (!hooks.complete) {
      box.append(
        h(
          'div',
          { class: 'notice' },
          h('div', { text: 'Claude Code hooks need an update.' }),
          h('button', { class: 'btn btn-primary', onclick: () => vscode.postMessage({ type: 'installHooks' }) }, 'Update hooks'),
        ),
      );
    }
  }

  function sessionFor(req) {
    return (state.sessions || []).find((s) => s.sessionId === req.sessionId) || null;
  }

  function renderPending() {
    const list = $('pending');
    const pending = state.pending || [];
    $('pending-count').textContent = String(pending.length);
    for (const id of [...busy]) if (!pending.some((r) => r.id === id)) busy.delete(id);
    list.replaceChildren();

    if (pending.length === 0) {
      list.append(h('div', { class: 'empty', text: state.auto ? 'AUTO mode is approving every request.' : 'No requests waiting.' }));
      return;
    }

    for (const req of pending) {
      const session = sessionFor(req);
      const isBusy = busy.has(req.id);
      const send = (action) => {
        busy.add(req.id);
        vscode.postMessage({ type: 'decide', id: req.id, action });
        renderPending();
      };
      const isLong = (req.summary || '').length > 160 || (req.summary || '').split('\n').length > 4;
      const isExpanded = expanded.has(req.id);
      const remember = (req.remember || []).map(describeUpdate);

      list.append(
        h(
          'div',
          { class: `card${isBusy ? ' busy' : ''}` },
          h(
            'div',
            { class: 'card-head' },
            h('span', { class: 'tool', text: req.toolName }),
            h('span', { class: 'project', title: req.cwd, text: baseName(req.cwd) }),
            h('span', { class: 'age', 'data-since': req.createdAt }),
          ),
          h('div', {
            class: 'muted small',
            text: [session ? session.name : null, req.agentType ? `subagent ${req.agentType}` : null].filter(Boolean).join(' · ') || null,
          }),
          req.summary
            ? h('pre', {
                class: `code${isLong && !isExpanded ? ' collapsed' : ''}${isLong ? ' expandable' : ''}`,
                title: isLong ? (isExpanded ? 'Click to collapse' : 'Click to expand') : null,
                text: req.summary,
                onclick: isLong
                  ? () => {
                      if (expanded.has(req.id)) expanded.delete(req.id);
                      else expanded.add(req.id);
                      renderPending();
                    }
                  : null,
              })
            : null,
          req.description ? h('div', { class: 'desc', text: req.description }) : null,
          h(
            'div',
            { class: 'actions' },
            h('button', { class: 'btn btn-primary', disabled: isBusy, onclick: () => send('allow') }, 'Allow'),
            h(
              'button',
              { class: 'btn btn-secondary', disabled: isBusy, title: remember.length ? `Allow and remember:\n${remember.join('\n')}` : null, onclick: () => send('always') },
              'Allow & remember',
            ),
            h('button', { class: 'btn btn-secondary btn-deny', disabled: isBusy, onclick: () => send('deny') }, 'Deny'),
            h(
              'button',
              { class: 'btn btn-link', disabled: isBusy, title: "Remove from this panel and let Claude Code's own prompt handle it", onclick: () => send('pass') },
              'Skip',
            ),
          ),
          remember.length ? h('div', { class: 'remember muted small', text: `Remember: ${remember.join(' · ')}` }) : null,
        ),
      );
    }
  }

  function renderSessions() {
    const list = $('sessions');
    const sessions = state.sessions || [];
    $('sessions-count').textContent = String(sessions.length);
    list.replaceChildren();
    if (sessions.length === 0) {
      list.append(h('div', { class: 'empty', text: 'No running Claude Code sessions.' }));
      return;
    }
    for (const s of sessions) {
      const badges = [entrypointLabel(s.entrypoint), s.kind && s.kind !== 'interactive' ? s.kind : null].filter(Boolean);
      list.append(
        h(
          'div',
          { class: `session state-${s.state}`, title: [s.cwd, s.pid ? `pid ${s.pid}` : null, s.version ? `v${s.version}` : null, s.sessionId].filter(Boolean).join('\n') },
          h('span', { class: 'dot' }),
          h(
            'div',
            { class: 'session-main' },
            h('div', { class: 'session-line' }, h('span', { class: 'session-name', text: s.name }), ...badges.map((b) => h('span', { class: 'badge', text: b }))),
            h(
              'div',
              { class: 'session-state' },
              h('span', { text: s.stateLabel }),
              s.updatedAt ? h('span', { class: 'muted' }, ' · ', h('span', { class: 'age', 'data-since': s.updatedAt })) : null,
            ),
            s.detail ? h('div', { class: 'session-detail mono', text: s.detail }) : null,
            s.lastPrompt && s.state !== 'idle' ? h('div', { class: 'session-detail muted', text: `“${s.lastPrompt}”` }) : null,
            h('div', { class: 'muted small ellipsis', text: shortPath(s.cwd) }),
          ),
        ),
      );
    }
  }

  const ACTIONS = { allow: 'ALLOWED', always: 'ALWAYS', deny: 'DENIED' };

  function renderHistory() {
    const list = $('history');
    const history = state.history || [];
    list.replaceChildren();
    if (history.length === 0) {
      list.append(h('div', { class: 'empty', text: 'Nothing yet.' }));
      return;
    }
    for (const e of history) {
      const label = e.source === 'auto' ? 'AUTO' : ACTIONS[e.action] || e.action;
      list.append(
        h(
          'div',
          { class: 'hist', title: `${new Date(e.ts).toLocaleString()} — ${shortPath(e.cwd)}\n${e.summary || ''}` },
          h('span', { class: `hist-action action-${e.source === 'auto' ? 'auto' : e.action}`, text: label }),
          h('span', { class: 'tool', text: e.toolName }),
          h('span', { class: 'mono ellipsis grow', text: e.summary || '' }),
          h('span', { class: 'age', 'data-since': e.ts }),
        ),
      );
    }
  }

  function renderFooter() {
    const box = $('footer');
    box.replaceChildren();
    if (!state.hooks || !state.hooks.installed) return;
    box.append(
      h('span', { class: 'muted', text: 'Hooks installed · ' }),
      h('button', { class: 'btn btn-link', onclick: () => vscode.postMessage({ type: 'uninstallHooks' }) }, 'Uninstall'),
    );
  }

  function tick() {
    if (!state) return;
    for (const el of document.querySelectorAll('[data-since]')) {
      el.textContent = age(Number(el.getAttribute('data-since')));
    }
    const cd = document.getElementById('countdown');
    if (cd && state.auto) cd.textContent = countdown(state.auto.until - now());
  }
})();
