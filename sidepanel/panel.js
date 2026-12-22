/* Scrapbook — side panel UI. Reads state from storage; all changes go through the background worker. */
(() => {
  'use strict';
  const S = self.Scrapbook;
  const COLORS = S.COLORS;
  const HEX = { yellow: '#ffd60a', green: '#78dc78', blue: '#78b4ff', pink: '#ff8cbe', orange: '#ffaa50' };

  let state = S.newState();
  let windowId = null;
  let activeTab = null;
  let winTabs = [];
  const ui = {
    view: 'page',            // page | library | tabs | export | settings
    agent: { question: '', running: false, steps: [], live: '', status: '', final: null, error: null, controller: null, run: null },
    digest: null,            // the digest run in progress or last failure: {sourceId, running, text, status, error, controller}
    sessionMenu: null,       // null | 'new' | 'rename' | 'delete'
    expanded: new Set(),     // expanded source ids in the library
    selected: new Set(),     // selected tab ids in the tabs view
    confirmRemove: null,     // source id awaiting remove confirmation
  };

  /* ---------- tiny DOM helper ---------- */

  const PROPS = new Set(['value', 'checked', 'disabled', 'selected', 'hidden']);
  function h(tag, props, ...kids) {
    const n = document.createElement(tag);
    if (props) for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') n.className = v;
      else if (k === 'text') n.textContent = v;
      else if (k === 'style') n.style.cssText = v;
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
      else if (PROPS.has(k)) n[k] = v;
      else n.setAttribute(k, v === true ? '' : v);
    }
    (function add(list) {
      for (const kid of list) {
        if (Array.isArray(kid)) add(kid);
        else if (kid !== null && kid !== undefined && kid !== false) n.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
      }
    })(kids);
    return n;
  }

  /* ---------- helpers ---------- */

  const session = () => state.sessions[state.activeSessionId] || null;
  const sources = () => (session() ? S.sourcesOf(state, session().id) : []);
  const sourceForUrl = (url) => (session() && url && S.isCapturable(url) ? S.findSource(state, session().id, S.normalizeUrl(url)) : null);
  const plural = (n, w) => n + ' ' + w + (n === 1 ? '' : 's');
  const domain = (url) => S.domainOf(url) || (url || '').replace(/^\w+:\/\//, '').split('/')[0];

  let toastTimer = 0;
  function toast(text, isErr) {
    const t = document.getElementById('toast');
    t.textContent = text;
    t.className = isErr ? 'err' : '';
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, isErr ? 4500 : 2600);
  }

  async function call(msg, okText) {
    let res;
    try { res = await chrome.runtime.sendMessage(msg); } catch (e) { res = { ok: false, error: String(e.message || e) }; }
    if (!res || !res.ok) { toast((res && res.error) || 'Something went wrong', true); return null; }
    if (okText) toast(typeof okText === 'function' ? okText(res) : okText);
    return res;
  }

  const timers = new Map();
  function debounced(key, fn, ms) {
    clearTimeout(timers.get(key));
    timers.set(key, setTimeout(() => { timers.delete(key); fn(); }, ms));
  }
  function flushAll() {
    // Called when the panel is hidden: don't lose a note that is still waiting for its debounce.
    for (const t of timers.values()) clearTimeout(t);
  }

  function download(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = h('a', { href: url, download: filename });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  function favicon(url, favIconUrl) {
    const d = domain(url) || '?';
    let hue = 0;
    for (const c of d) hue = (hue * 31 + c.charCodeAt(0)) % 360;
    const box = h('div', { class: 'fav', style: 'background:hsl(' + hue + ',55%,45%)' }, d[0].toUpperCase());
    if (favIconUrl && /^https?:/.test(favIconUrl)) {
      const img = h('img', { src: favIconUrl, alt: '' });
      img.addEventListener('load', () => { box.textContent = ''; box.style.background = 'transparent'; box.append(img); });
    }
    return box;
  }

  /* ---------- data loading ---------- */

  async function loadState() {
    const got = await chrome.storage.local.get('scrapbook');
    state = got.scrapbook && got.scrapbook.sessions ? got.scrapbook : S.newState();
  }

  const DEFAULT_MODEL = 'gemini-3.1-flash-lite';
  const MODELS = [
    ['gemini-3.1-flash-lite', 'Gemini 3.1 Flash-Lite (fast, cheap)'],
    ['gemini-3.5-flash-lite', 'Gemini 3.5 Flash-Lite'],
    ['gemini-3.6-flash', 'Gemini 3.6 Flash'],
    ['gemini-3.8-flash', 'Gemini 3.8 Flash'],
    ['gemini-3-flash-preview', 'Gemini 3 Flash (preview)'],
  ];
  let settings = { apiKey: '', model: DEFAULT_MODEL, ack: false };
  async function loadSettings() {
    const got = await chrome.storage.local.get('scrapbookSettings');
    settings = { apiKey: '', model: DEFAULT_MODEL, ack: false, ...(got.scrapbookSettings || {}) };
  }
  const saveSettings = (patch) => { settings = { ...settings, ...patch }; return chrome.storage.local.set({ scrapbookSettings: settings }); };

  async function loadTabs() {
    if (windowId === null) windowId = (await chrome.windows.getCurrent()).id;
    winTabs = await chrome.tabs.query({ windowId });
    activeTab = winTabs.find((t) => t.active) || null;
    for (const id of [...ui.selected]) if (!winTabs.some((t) => t.id === id)) ui.selected.delete(id);
  }

  /* ---------- rendering ---------- */

  let pendingRender = false;
  const isEditing = () => {
    const a = document.activeElement;
    return !!a && a !== document.body && /^(TEXTAREA|INPUT)$/.test(a.tagName) && a.type !== 'checkbox' && !!document.getElementById('app').contains(a);
  };
  function renderSoon() {
    if (isEditing()) { pendingRender = true; return; }
    render();
  }
  document.addEventListener('focusout', () => setTimeout(() => {
    if (pendingRender && !isEditing()) { pendingRender = false; render(); }
  }, 80));

  function render() {
    pendingRender = false;
    const app = document.getElementById('app');
    const scroll = window.scrollY;
    app.textContent = '';
    app.append(renderTop(), h('main', null, renderView()));
    window.scrollTo(0, scroll);
  }

  function renderTop() {
    const sess = session();
    const list = S.sessionList(state);
    const sel = h('select', { 'aria-label': 'Active session', disabled: !list.length, onchange: (e) => call({ type: 'session:activate', id: e.target.value }) },
      list.length ? list.map((s) => h('option', { value: s.id, selected: s.id === state.activeSessionId }, s.name)) : h('option', null, 'No session yet'));

    const top = h('div', { class: 'top' },
      h('div', { class: 'row' },
        h('span', { class: 'brand' }, 'Scrapbook'),
        h('div', { class: 'grow' }, sel),
        h('button', { class: 'btn', title: 'New session', onclick: () => { ui.sessionMenu = ui.sessionMenu === 'new' ? null : 'new'; render(); } }, '＋'),
        sess && h('button', { class: 'btn', title: 'Rename or delete this session', onclick: () => { ui.sessionMenu = ui.sessionMenu ? null : 'rename'; render(); } }, '⋯')));

    if (ui.sessionMenu === 'new') top.append(sessionForm('', 'Name your research session', 'Create', async (name) => {
      if (await call({ type: 'session:create', name }, 'Session created')) { ui.sessionMenu = null; }
    }));
    if (ui.sessionMenu === 'rename' && sess) {
      top.append(sessionForm(sess.name, 'Session name', 'Rename', async (name) => {
        if (await call({ type: 'session:rename', id: sess.id, name })) ui.sessionMenu = null;
      }, h('button', { class: 'btn danger', onclick: () => { ui.sessionMenu = 'delete'; render(); } }, 'Delete…')));
    }
    if (ui.sessionMenu === 'delete' && sess) {
      const n = sources().length;
      top.append(h('div', { class: 'card', style: 'margin-top:8px' },
        h('div', null, 'Delete ', h('b', null, sess.name), ' and its ', plural(n, 'source'), ' with all highlights and notes? This cannot be undone.'),
        h('div', { class: 'row', style: 'margin-top:8px' },
          h('button', { class: 'btn danger solid', onclick: async () => { if (await call({ type: 'session:delete', id: sess.id }, 'Session deleted')) ui.sessionMenu = null; } }, 'Delete session'),
          h('button', { class: 'btn', onclick: () => { ui.sessionMenu = null; render(); } }, 'Cancel'))));
    }

    const srcs = sources();
    const hlCount = srcs.reduce((n, s) => n + s.highlights.length, 0);
    const nav = h('div', { class: 'nav', role: 'tablist' },
      navBtn('page', 'Page'),
      navBtn('library', 'Library', srcs.length ? ' ' + srcs.length : ''),
      navBtn('tabs', 'Tabs', winTabs.length ? ' ' + winTabs.length : ''),
      navBtn('agent', 'Agent'),
      navBtn('export', 'Export'),
      navBtn('settings', '⚙', '', 'AI settings'));
    top.append(nav);
    top.dataset.hl = String(hlCount);
    return top;
  }

  function navBtn(id, label, count, tip) {
    return h('button', { role: 'tab', title: tip, class: ui.view === id ? 'on' : '', 'aria-selected': String(ui.view === id), onclick: () => { ui.view = id; render(); } },
      label, count && h('span', { class: 'count' }, count));
  }

  function sessionForm(value, placeholder, cta, onSubmit, extra) {
    const input = h('input', { type: 'text', value, placeholder, maxlength: '120', 'aria-label': placeholder });
    const go = () => onSubmit(input.value.trim());
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
    setTimeout(() => { input.focus(); input.select(); }, 0);
    return h('div', { class: 'row', style: 'margin-top:8px' }, h('div', { class: 'grow' }, input), h('button', { class: 'btn primary', onclick: go }, cta), extra);
  }

  function renderView() {
    switch (ui.view) {
      case 'library': return viewLibrary();
      case 'tabs': return viewTabs();
      case 'export': return viewExport();
      case 'settings': return viewSettings();
      case 'agent': return viewAgent();
      default: return viewPage();
    }
  }

  /* ---------- Page view ---------- */

  function viewPage() {
    const t = activeTab;
    if (!t || !t.url || !S.isCapturable(t.url)) {
      return h('div', { class: 'empty' }, h('b', null, 'Nothing to save here'), h('br'), 'Browser pages (new tab, settings, extensions) can’t be added. Switch to a web page to start collecting.');
    }
    const src = sourceForUrl(t.url);
    const sess = session();
    const out = [];

    out.push(h('div', { class: 'card' },
      h('div', { class: 'row', style: 'align-items:flex-start' }, favicon(t.url, t.favIconUrl),
        h('div', { class: 'grow' }, h('div', { class: 'title' }, src ? src.title : (t.title || t.url)), h('div', { class: 'muted small' }, domain(t.url)))),
      h('div', { class: 'row', style: 'margin-top:8px' },
        src ? h('span', { class: 'badge ok' }, '✓ In “' + (sess ? sess.name : '') + '”') : h('span', { class: 'badge' }, 'Not in this session'),
        h('div', { class: 'grow' }),
        src
          ? (ui.confirmRemove === src.id
            ? [h('button', { class: 'btn danger solid', onclick: async () => { ui.confirmRemove = null; await call({ type: 'source:remove', sourceId: src.id }, 'Removed from session'); } }, 'Remove source'),
               h('button', { class: 'btn', onclick: () => { ui.confirmRemove = null; render(); } }, 'Cancel')]
            : h('button', { class: 'btn ghost danger', onclick: () => { ui.confirmRemove = src.id; render(); } }, 'Remove'))
          : h('button', { class: 'btn primary', onclick: () => addTabs([t.id]) }, '＋ Add page'))));

    if (!S.isHighlightable(t.url)) {
      out.push(h('div', { class: 'card muted small' }, 'Highlighting isn’t available on this kind of page (for example Chrome’s PDF viewer or the Web Store), but you can still add it as a source and write a note.'));
    }

    if (src) {
      out.push(h('div', { class: 'card' }, h('h3', null, 'Page note'),
        h('textarea', { 'aria-label': 'Page note', placeholder: 'Your thoughts on this page…', value: src.note || '', maxlength: String(S.LIMITS.note),
          oninput: (e) => { const v = e.target.value; debounced('note:' + src.id, () => call({ type: 'source:note', sourceId: src.id, note: v })); },
          onblur: (e) => { const v = e.target.value; if (v !== (src.note || '')) { timers.delete('note:' + src.id); call({ type: 'source:note', sourceId: src.id, note: v }); } } })));

      out.push(digestCard(src, t));

      out.push(h('div', { class: 'card' }, h('h3', null, 'Highlights ', h('span', { class: 'muted' }, '(' + src.highlights.length + ')')),
        src.highlights.length
          ? src.highlights.map((hl) => highlightItem(src, hl))
          : h('div', { class: 'muted small' }, 'Select text on the page and pick a color — or press ', h('span', { class: 'kbd' }, 'Alt'), '+', h('span', { class: 'kbd' }, 'Shift'), '+', h('span', { class: 'kbd' }, 'H'), '. Click a highlight on the page to add a note.')));
    } else if (!sess) {
      out.push(h('div', { class: 'empty' }, h('b', null, 'Start a research session'), h('br'), 'Add this page, or just highlight some text — a session is created for you automatically.'));
    } else {
      out.push(h('div', { class: 'empty' }, 'Add this page to “', sess.name, '” to attach notes and highlights. Highlighting text on the page does it automatically.'));
    }
    return out;
  }

  function highlightItem(src, hl) {
    const open = ui.expanded.has('q' + hl.id);
    return h('div', { class: 'hl' },
      h('div', { class: 'bar', style: 'background:' + HEX[hl.color] }),
      h('div', { class: 'body' },
        h('div', { class: 'quote' + (open ? ' open' : ''), title: 'Click to jump to this highlight on the page',
          onclick: () => call({ type: 'source:open', sourceId: src.id, highlightId: hl.id, windowId }) }, hl.quote),
        hl.orphaned && h('div', null, h('span', { class: 'badge warn', title: 'The page text changed or has not loaded yet' }, 'can’t find on page'),
          ' ', h('button', { class: 'btn ghost small', onclick: () => { ui.expanded.has('q' + hl.id) ? ui.expanded.delete('q' + hl.id) : ui.expanded.add('q' + hl.id); render(); } }, open ? 'Collapse' : 'Show full')),
        h('textarea', { 'aria-label': 'Note for this highlight', placeholder: 'Add a note…', value: hl.note || '', maxlength: String(S.LIMITS.note),
          oninput: (e) => { const v = e.target.value; debounced('hl:' + hl.id, () => call({ type: 'highlight:update', sourceId: src.id, id: hl.id, patch: { note: v } })); },
          onblur: (e) => { const v = e.target.value; if (v !== (hl.note || '')) { timers.delete('hl:' + hl.id); call({ type: 'highlight:update', sourceId: src.id, id: hl.id, patch: { note: v } }); } } }),
        h('div', { class: 'row' },
          h('div', { class: 'dots' }, COLORS.map((c) => h('button', { class: 'dot' + (c === hl.color ? ' on' : ''), title: c, 'aria-label': c, style: 'background:' + HEX[c],
            onclick: () => call({ type: 'highlight:update', sourceId: src.id, id: hl.id, patch: { color: c } }) }))),
          h('div', { class: 'grow' }),
          h('button', { class: 'btn ghost danger', onclick: () => call({ type: 'highlight:remove', sourceId: src.id, id: hl.id }, 'Highlight deleted') }, 'Delete'))));
  }

  /* ---------- AI digest ---------- */

  const aiReady = () => !!(settings.apiKey && settings.ack);

  function digestCard(src, tab) {
    const run = ui.digest && ui.digest.sourceId === src.id ? ui.digest : null;
    const card = h('div', { class: 'card digest' }, h('h3', null, '✨ AI digest'));
    if (run && run.running) {
      const pre = h('pre', { class: 'stream live', id: 'digest-stream' }, run.text || '');
      card.append(h('div', { class: 'status' }, run.status || 'Working…'), pre,
        h('div', { class: 'row', style: 'margin-top:6px' }, h('button', { class: 'btn', onclick: () => run.controller.abort() }, 'Stop')));
      return card;
    }
    if (run && run.error) {
      card.append(h('div', { class: 'err-box' }, run.error),
        h('div', { class: 'row', style: 'margin-top:6px' }, h('button', { class: 'btn primary', onclick: () => runDigest(src, tab) }, 'Try again'),
          h('button', { class: 'btn ghost', onclick: () => { ui.digest = null; render(); } }, 'Dismiss')));
      return card;
    }
    if (src.digest && src.digest.value) {
      const d = src.digest.value;
      card.append(...[h('p', null, d.summary),
        d.key_claims.length > 0 && [h('div', { class: 'label' }, 'Key claims'), h('ul', null, d.key_claims.map((c) => h('li', null, c)))],
        d.follow_up_questions.length > 0 && [h('div', { class: 'label' }, 'Open questions'), h('ul', null, d.follow_up_questions.map((q) => h('li', null, q)))],
        d.tags.length > 0 && h('div', { class: 'chips' }, d.tags.map((t) => h('span', { class: 'chip' }, '#' + t))),
        h('div', { class: 'muted small' }, 'Generated by ' + src.digest.model + ' · ' + plural(src.digest.attempts, 'attempt') + ' · check it against the page.'),
        h('div', { class: 'row', style: 'margin-top:6px' },
          h('button', { class: 'btn', disabled: !aiReady(), onclick: () => runDigest(src, tab) }, 'Re-run'),
          h('button', { class: 'btn ghost danger', onclick: () => call({ type: 'source:digest', sourceId: src.id, digest: null }, 'Digest removed') }, 'Clear'))].flat().filter(Boolean));
      return card;
    }
    if (!aiReady()) {
      card.append(h('div', { class: 'muted small' }, 'Summarise this page into key claims, tags and open questions. Uses your own free Gemini key.'),
        h('div', { class: 'row', style: 'margin-top:6px' }, h('button', { class: 'btn', onclick: () => { ui.view = 'settings'; render(); } }, 'Set up AI…')));
      return card;
    }
    card.append(h('div', { class: 'muted small' }, 'Summarise this page into key claims, tags and open questions. The page text and your highlights are sent to Google (' + settings.model + ').'),
      h('div', { class: 'row', style: 'margin-top:6px' }, h('button', { class: 'btn primary', onclick: () => runDigest(src, tab) }, '✨ Digest this page')));
    return card;
  }

  function setStream(text) {
    const pre = document.getElementById('digest-stream');
    if (pre) { pre.textContent = text; pre.scrollTop = pre.scrollHeight; }
  }

  async function runDigest(src, tab) {
    if (!aiReady()) { ui.view = 'settings'; render(); return; }
    let page;
    try { page = await chrome.tabs.sendMessage(tab.id, { type: 'getText' }); } catch (e) { page = null; }
    if (!page || !page.ok || !page.text) { toast('Could not read this page. Reload it and try again.', true); return; }
    const controller = new AbortController();
    const run = ui.digest = { sourceId: src.id, running: true, text: '', status: 'Asking ' + settings.model + '…', error: null, controller };
    render();
    const live = (patch) => { Object.assign(run, patch); if (ui.digest === run) render(); };
    try {
      const r = await S.digestPage({
        apiKey: settings.apiKey, model: settings.model, baseUrl: settings.baseUrl || undefined, signal: controller.signal,
        page, highlights: src.highlights,
        onText: (chunk, full) => { run.text = full; if (run.status.startsWith('Asking') || run.status.startsWith('Reading')) run.status = 'Streaming reply…'; setStream(full); },
        onReset: () => { run.text = ''; setStream(''); },
        onStatus: (s) => {
          if (s.type === 'waiting') live({ status: (s.kind === 'rate' ? 'Rate limit reached' : 'Gemini is busy') + ': trying again in ' + Math.round(s.delayMs / 1000) + 's…' });
          if (s.type === 'retry') live({ status: 'The reply did not match the schema (' + s.errors[0] + '). Asking once more, with that error…' });
        },
      });
      if (r.ok) {
        const saved = await call({ type: 'source:digest', sourceId: src.id, digest: { value: r.value, model: settings.model, at: Date.now(), attempts: r.attempts } });
        ui.digest = null;
        if (saved) toast('Digest saved' + (r.attempts > 1 ? ' (after one retry)' : ''));
      } else {
        live({ running: false, error: 'The model’s reply still did not match the schema after one retry:\n• ' + r.errors.join('\n• ') });
      }
    } catch (e) {
      live({ running: false, error: e && e.kind === 'aborted' ? 'Stopped.' : String((e && e.message) || e) });
      return;
    }
    render();
  }

  /* ---------- Settings view ---------- */

  function viewSettings() {
    const keyInput = h('input', { type: 'password', id: 'api-key', placeholder: 'Paste your Gemini API key', value: settings.apiKey, autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Gemini API key' });
    const status = h('div', { class: 'status', id: 'key-status' });
    const test = async () => {
      const key = keyInput.value.trim();
      if (!key) { status.textContent = 'Paste a key first.'; return; }
      status.textContent = 'Testing…';
      try {
        const r = await S.streamGemini({ apiKey: key, model: settings.model, baseUrl: settings.baseUrl || undefined, contents: [{ role: 'user', parts: [{ text: 'Reply with the single word: ok' }] }] });
        status.textContent = '✓ Key works (' + Math.round(r.latencyMs) + ' ms)';
      } catch (e) { status.textContent = '✗ ' + (e.message || e); }
    };
    return [
      h('div', { class: 'card' }, h('h3', null, 'AI features (optional)'),
        h('div', { class: 'muted small' }, 'Scrapbook works fully without this. “Digest this page” needs a Gemini API key that you bring yourself. A free key from Google AI Studio is enough.'),
        h('label', { class: 'field-label', for: 'api-key' }, 'Gemini API key'),
        keyInput,
        h('div', { class: 'row', style: 'margin-top:6px' },
          h('button', { class: 'btn primary', onclick: async () => { await saveSettings({ apiKey: keyInput.value.trim() }); toast('Key saved'); } }, 'Save key'),
          h('button', { class: 'btn', onclick: test }, 'Test'),
          settings.apiKey && h('button', { class: 'btn ghost danger', onclick: async () => { await saveSettings({ apiKey: '', ack: false }); toast('Key removed'); } }, 'Remove')),
        status,
        h('div', { class: 'small', style: 'margin-top:6px' }, h('a', { href: 'https://aistudio.google.com/apikey', target: '_blank', rel: 'noopener' }, 'Get a free key'), ' · stored only in this browser, sent only to Google.'),
        h('label', { class: 'field-label', for: 'model' }, 'Model'),
        h('select', { id: 'model', onchange: (e) => saveSettings({ model: e.target.value }) }, MODELS.map(([id, label]) => h('option', { value: id, selected: id === settings.model }, label)))),
      h('div', { class: 'card notice' },
        h('b', null, 'What gets sent'), h('br'),
        'When you click Digest, the text of the page (up to about 12,000 characters) and your highlights on it go to Google’s Gemini API. On a free key, Google says it may use that content to improve its products. Do not digest pages with private or confidential content.',
        h('label', { class: 'check', style: 'margin-top:8px' },
          h('input', { type: 'checkbox', id: 'ack', checked: settings.ack, onchange: (e) => saveSettings({ ack: e.target.checked }) }),
          h('span', null, 'I understand, and I want to use AI features.'))),
    ];
  }

  /* ---------- Agent view ---------- */

  const EXAMPLES = [
    'Compare what my sources say about how long a starter takes to peak. Quote them exactly.',
    'I want a loaf with 800 g flour at 72% hydration and 20% starter (100% hydration). How much water and starter do I add, and how much flour and water does the starter itself bring?',
    'I remember a source saying “a starter in the fridge needs feeding every day”. Is that what it really says?',
  ];

  /** Readable text of a saved page. Fetched without cookies, so it is the public version of the page. */
  async function fetchPageText(url) {
    const res = await fetch(url, { credentials: 'omit', redirect: 'follow' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const type = res.headers.get('content-type') || '';
    const body = await res.text();
    if (!/html/i.test(type) && !/^\s*</.test(body)) return body.slice(0, 80000);
    const doc = new DOMParser().parseFromString(body, 'text/html');
    doc.querySelectorAll('script,style,noscript,template,svg').forEach((n) => n.remove());
    doc.querySelectorAll('p,div,section,article,li,tr,h1,h2,h3,h4,h5,h6,blockquote,br').forEach((n) => n.append(doc.createTextNode('\n')));
    return (doc.body ? doc.body.textContent : '').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim().slice(0, 80000);
  }

  function agentToolbox() {
    return S.makeTools({ getState: () => state, getSessionId: () => state.activeSessionId, fetchText: fetchPageText });
  }

  function compactArgs(args) {
    const s = JSON.stringify(args);
    return s.length > 160 ? s.slice(0, 157) + '…' : s;
  }

  function resultSummary(step) {
    const r = step.result;
    if (!r) return '';
    if (r.ok === false) return 'error: ' + r.error;
    switch (step.tool) {
      case 'search_library': return r.count + ' of ' + r.total_sources + ' sources matched';
      case 'read_source': return 'read ' + r.returned_chars + ' of ' + r.total_chars + ' characters of “' + r.title + '”';
      case 'verify_quote': return r.status === 'exact' ? '✓ quote found word for word' : r.status === 'close' ? '≈ close match only' : '✗ quote is NOT on the page';
      case 'calculate': return r.expression + ' = ' + r.result;
      default: return 'ok';
    }
  }

  function stepCard(step) {
    const bad = step.result && step.result.ok === false;
    const card = h('div', { class: 'card step' },
      h('h3', null, 'Step ' + step.n, h('span', { class: 'badge' }, step.tool === 'final_answer' ? 'answer' : 'tool'),
        step.attempts > 1 && h('span', { class: 'badge warn', title: 'The first reply did not match the schema, so the model was asked once more' }, 'retried')),
      h('div', { class: 'thought' }, step.thought),
      h('div', { class: 'call' }, h('b', null, step.tool), ' ', compactArgs(step.args)));
    if (step.result && step.tool !== 'final_answer') {
      card.append(h('details', { class: 'result' + (bad ? ' bad' : '') }, h('summary', null, resultSummary(step)), h('pre', null, JSON.stringify(step.result, null, 2))));
    }
    card.append(h('div', { class: 'muted small', style: 'margin-top:4px' }, (step.latencyMs / 1000).toFixed(1) + ' s' + (step.usage ? ' · ' + step.usage.promptTokens + ' in / ' + step.usage.outputTokens + ' out tokens' : '')));
    return card;
  }

  function viewAgent() {
    const a = ui.agent;
    const out = [];
    if (!aiReady()) {
      return h('div', { class: 'card' }, h('h3', null, 'Research agent'),
        h('div', { class: 'muted small' }, 'Ask questions about your saved sources. The agent can search your library, read pages, check quotes and do exact arithmetic. It needs your own free Gemini key.'),
        h('div', { class: 'row', style: 'margin-top:6px' }, h('button', { class: 'btn primary', onclick: () => { ui.view = 'settings'; render(); } }, 'Set up AI…')));
    }
    if (!sources().length) return h('div', { class: 'empty' }, h('b', null, 'Nothing to ask about yet'), h('br'), 'Add some pages to the session first (Tabs → Add all).');
    const box = h('textarea', { id: 'agent-q', 'aria-label': 'Question for the agent', placeholder: 'Ask about your sources…', value: a.question, disabled: a.running, maxlength: '600', oninput: (e) => { a.question = e.target.value; const run = document.getElementById('agent-run'); if (run) run.disabled = !a.question.trim(); } });
    out.push(h('div', { class: 'card ask' }, h('h3', null, 'Ask your library'), box,
      h('div', { class: 'row', style: 'margin-top:6px' },
        a.running ? h('button', { class: 'btn', onclick: () => a.controller && a.controller.abort() }, 'Stop')
          : h('button', { class: 'btn primary', id: 'agent-run', disabled: !a.question.trim(), onclick: () => runAgentUi() }, '▶ Run agent'),
        h('div', { class: 'grow' }), h('span', { class: 'muted small' }, settings.model)),
      !a.running && !a.steps.length && h('div', { class: 'chips-col' }, EXAMPLES.map((q) => h('button', { class: 'ex', onclick: () => { a.question = q; render(); } }, q)))));

    for (const step of a.steps) out.push(stepCard(step));
    if (a.running) {
      out.push(h('div', { class: 'card' }, h('div', { class: 'status' }, a.status || 'Thinking…'), a.live && h('pre', { class: 'stream live', id: 'agent-stream' }, a.live)));
    }
    if (a.error) out.push(h('div', { class: 'card' }, h('div', { class: 'err-box' }, a.error)));
    if (a.final) out.push(finalCard(a.final));
    if (a.run && !a.running) {
      out.push(h('div', { class: 'row' }, h('button', { class: 'btn', onclick: downloadLog }, '⬇ Download log (.md)'),
        h('button', { class: 'btn ghost', onclick: () => { Object.assign(ui.agent, { steps: [], final: null, error: null, run: null, live: '' }); render(); } }, 'Clear')));
    }
    return out;
  }

  function finalCard(f) {
    const ok = (s) => s === 'exact' || s === 'close';
    const card = h('div', { class: 'card final' }, h('h3', null, 'Answer'), h('div', { class: 'answer' }, f.answer));
    if (f.citations.length) {
      card.append(h('div', { class: 'label muted small', style: 'margin-top:8px' }, 'Quotes (re-checked against the pages)'));
      for (const c of f.citations) {
        const src = state.sources[c.source_id];
        card.append(h('div', { class: 'cite' }, h('span', { class: 'mark ' + (ok(c.status) ? 'ok' : 'bad'), title: c.status }, ok(c.status) ? '✓' : '⚠'),
          h('div', null, h('q', null, c.quote), h('div', { class: 'muted' }, src ? src.title : 'unknown source ' + c.source_id))));
      }
    }
    if (f.proposed_highlights.length) {
      card.append(h('div', { class: 'label muted small', style: 'margin-top:8px' }, 'Suggested highlights (nothing is added until you click)'));
      for (const p of f.proposed_highlights) {
        const src = state.sources[p.source_id];
        const already = src && src.highlights.some((x) => x.quote.replace(/\s+/g, ' ').trim() === p.quote.replace(/\s+/g, ' ').trim());
        card.append(h('div', { class: 'cite' }, h('span', { class: 'mark ' + (ok(p.status) ? 'ok' : 'bad') }, ok(p.status) ? '✓' : '⚠'),
          h('div', { class: 'grow' }, h('q', null, p.quote), p.note && h('div', { class: 'muted' }, '✎ ' + p.note), h('div', { class: 'muted' }, src ? src.title : '')),
          h('button', { class: 'btn', disabled: !ok(p.status) || !src || already, onclick: async () => { const r = await call({ type: 'highlight:addProposed', sourceId: p.source_id, quote: p.quote, note: p.note }, 'Highlight added'); if (r) render(); } }, already ? 'Added' : 'Add')));
      }
    }
    return card;
  }

  function downloadLog() {
    const run = ui.agent.run;
    if (!run) return;
    const md = S.toMarkdown(run, { date: S.localDate(Date.now()), session: session() ? session().name : '' });
    download(new Blob([md], { type: 'text/markdown;charset=utf-8' }), 'scrapbook-agent-' + Date.now() + '.md');
  }

  async function runAgentUi() {
    const a = ui.agent;
    const question = a.question.trim();
    if (!question || a.running) return;
    const controller = new AbortController();
    Object.assign(a, { running: true, steps: [], live: '', status: 'Starting…', final: null, error: null, run: null, controller });
    render();
    const upd = (patch) => { Object.assign(a, patch); if (ui.agent === a) render(); };
    const run = await S.runAgent({
      question, toolbox: agentToolbox(), sessionName: session() ? session().name : '', sourceCount: sources().length,
      apiKey: settings.apiKey, model: settings.model, baseUrl: settings.baseUrl || undefined, signal: controller.signal,
      onEvent: (e) => {
        switch (e.type) {
          case 'step': upd({ status: 'Step ' + e.n + ': asking ' + settings.model + '…', live: '' }); break;
          case 'stream': a.live = e.text; { const pre = document.getElementById('agent-stream'); if (pre) { pre.textContent = e.text; pre.scrollTop = pre.scrollHeight; } else if (e.text) render(); } break;
          case 'status':
            if (e.phase === 'waiting') upd({ status: (e.kind === 'rate' ? 'Rate limit reached' : 'Gemini is busy') + ': trying again in ' + Math.round(e.delayMs / 1000) + 's…' });
            else if (e.phase === 'retry') upd({ status: 'Reply did not match the schema (' + e.errors[0] + '). Asking once more with that error…' });
            break;
          case 'model': a.steps.push(e.step); upd({ live: '', status: e.step.tool === 'final_answer' ? 'Checking quotes…' : 'Running ' + e.step.tool + '…' }); break;
          case 'tool': upd({}); break;
          case 'final': upd({ final: e.final }); break;
          case 'error': upd({ error: e.reason }); break;
          case 'limit': upd({ error: e.reason }); break;
          case 'stopped': upd({ error: 'Stopped.' }); break;
          default: break;
        }
      },
    });
    upd({ running: false, run, live: '' });
  }

  /* ---------- Library view ---------- */

  function viewLibrary() {
    const sess = session();
    if (!sess) return h('div', { class: 'empty' }, h('b', null, 'No sessions yet'), h('br'), 'Create one with ＋ above, or highlight text on any page.');
    const srcs = sources();
    const hlCount = srcs.reduce((n, s) => n + s.highlights.length, 0);
    const out = [];
    out.push(h('div', { class: 'card' },
      h('div', { class: 'title' }, sess.name),
      h('div', { class: 'muted small' }, plural(srcs.length, 'source'), ' · ', plural(hlCount, 'clipping'), ' · updated ', new Date(sess.updatedAt).toLocaleDateString()),
      h('div', { class: 'row', style: 'margin-top:8px' },
        h('button', { class: 'btn primary grow', disabled: !srcs.length, title: 'Open every source in a new window (tabs load when you click them)',
          onclick: () => call({ type: 'session:restore', id: sess.id }, (r) => 'Restored ' + plural(r.count, 'tab') + ' in a new window') }, '↗ Restore in new window')),
      h('textarea', { style: 'margin-top:8px', 'aria-label': 'Session note', placeholder: 'Session notes: question, goals, conclusions…', value: sess.note || '', maxlength: String(S.LIMITS.note),
        oninput: (e) => { const v = e.target.value; debounced('sn:' + sess.id, () => call({ type: 'session:note', id: sess.id, note: v })); },
        onblur: (e) => { const v = e.target.value; if (v !== (sess.note || '')) { timers.delete('sn:' + sess.id); call({ type: 'session:note', id: sess.id, note: v }); } } })));

    if (!srcs.length) {
      out.push(h('div', { class: 'empty' }, h('b', null, 'This session is empty'), h('br'), 'Add pages from the Page tab, add your open tabs from the Tabs tab, or highlight text on a page.'));
      return out;
    }
    for (const s of srcs) out.push(sourceCard(s));
    return out;
  }

  function sourceCard(s) {
    const open = ui.expanded.has(s.id);
    const meta = [(s.authors || []).slice(0, 2).join(', '), s.siteName || domain(s.url), s.published].filter(Boolean).join(' · ');
    const card = h('div', { class: 'card' },
      h('div', { class: 'src-head', onclick: () => { open ? ui.expanded.delete(s.id) : ui.expanded.add(s.id); render(); } },
        favicon(s.url),
        h('div', { class: 'meta' }, h('div', { class: 'title' }, s.title), h('div', { class: 'muted small' }, meta)),
        h('span', { class: 'badge' }, String(s.highlights.length))));
    if (open) {
      card.append(h('div', { class: 'src-body' },
        s.note && s.note.trim() && h('div', { class: 'small' }, h('b', null, 'Note: '), s.note),
        s.highlights.length ? s.highlights.map((hl) => h('div', { class: 'hl', style: 'padding:4px 0' },
          h('div', { class: 'bar', style: 'background:' + HEX[hl.color] }),
          h('div', { class: 'body' },
            h('div', { class: 'quote', onclick: () => call({ type: 'source:open', sourceId: s.id, highlightId: hl.id, windowId }) }, hl.quote),
            hl.note && h('div', { class: 'muted small' }, '✎ ', hl.note)))) : h('div', { class: 'muted small' }, 'No highlights yet.'),
        h('div', { class: 'row' },
          h('button', { class: 'btn', onclick: () => call({ type: 'source:open', sourceId: s.id, windowId }) }, 'Open'),
          h('div', { class: 'grow' }),
          ui.confirmRemove === s.id
            ? [h('button', { class: 'btn danger solid', onclick: async () => { ui.confirmRemove = null; await call({ type: 'source:remove', sourceId: s.id }, 'Removed from session'); } }, 'Remove source'),
               h('button', { class: 'btn', onclick: () => { ui.confirmRemove = null; render(); } }, 'Cancel')]
            : h('button', { class: 'btn ghost danger', onclick: () => { ui.confirmRemove = s.id; render(); } }, 'Remove…'))));
    }
    return card;
  }

  /* ---------- Tabs view ---------- */

  async function addTabs(ids) {
    const r = await call({ type: 'source:addTabs', tabIds: ids, sessionId: state.activeSessionId });
    if (!r) return;
    const bits = [];
    if (r.added) bits.push('added ' + plural(r.added, 'page'));
    if (r.existing) bits.push(plural(r.existing, 'page') + ' already there');
    if (r.skipped) bits.push(plural(r.skipped, 'browser page') + ' skipped');
    toast((bits.join(', ') || 'Nothing to add') + '.');
    ui.selected.clear();
  }

  function viewTabs() {
    const sum = S.summarize(winTabs);
    const dups = S.findDuplicates(winTabs);
    const dupIds = new Set(dups.flatMap((g) => g.remove.map((t) => t.id)));
    const out = [];
    out.push(h('div', { class: 'stats' },
      h('div', { class: 'stat' }, h('b', null, String(sum.total)), 'tabs'),
      h('div', { class: 'stat' }, h('b', null, String(sum.duplicateTabs)), 'duplicates'),
      h('div', { class: 'stat' }, h('b', null, String(sum.groupableDomains)), 'sites with 2+ tabs')));
    out.push(h('div', { class: 'card' }, h('h3', null, 'Clean up this window'),
      h('div', { class: 'row wrap' },
        h('button', { class: 'btn', disabled: !sum.duplicateTabs, title: 'Closes extra copies of the same page. Pinned and the active tab are kept.',
          onclick: () => call({ type: 'triage:closeDuplicates', windowId }, (r) => 'Closed ' + plural(r.closed, 'duplicate tab')) }, 'Close ' + plural(sum.duplicateTabs, 'duplicate')),
        h('button', { class: 'btn', disabled: !sum.groupableDomains, title: 'Puts tabs from the same site into a named tab group',
          onclick: () => call({ type: 'triage:groupByDomain', windowId }, (r) => 'Made ' + plural(r.groups, 'tab group') + ' from ' + plural(r.tabs, 'tab')) }, 'Group by site'))));

    const capt = winTabs.filter((t) => t.url && S.isCapturable(t.url));
    const sel = [...ui.selected];
    out.push(h('div', { class: 'card' }, h('h3', null, 'Add tabs to ', session() ? '“' + session().name + '”' : 'a new session'),
      h('div', { class: 'row wrap' },
        h('button', { class: 'btn primary', disabled: !capt.length, onclick: () => addTabs(capt.map((t) => t.id)) }, 'Add all ' + capt.length),
        h('button', { class: 'btn', disabled: !sel.length, onclick: () => addTabs(sel) }, 'Add selected (' + sel.length + ')'),
        h('button', { class: 'btn ghost', onclick: () => { capt.length === ui.selected.size ? ui.selected.clear() : capt.forEach((t) => ui.selected.add(t.id)); render(); } }, capt.length === ui.selected.size && capt.length ? 'Select none' : 'Select all')),
      h('div', { style: 'margin-top:6px' }, winTabs.map((t) => {
        const ok = t.url && S.isCapturable(t.url);
        const saved = ok && sourceForUrl(t.url);
        return h('label', { class: 'tabrow' + (ok ? '' : ' off') },
          h('input', { type: 'checkbox', disabled: !ok, checked: ui.selected.has(t.id), onchange: (e) => { e.target.checked ? ui.selected.add(t.id) : ui.selected.delete(t.id); render(); } }),
          favicon(t.url || '', t.favIconUrl),
          h('div', { class: 't', title: t.title || t.url }, t.title || t.url || '(untitled)'),
          saved && h('span', { class: 'badge ok' }, 'saved'),
          dupIds.has(t.id) && h('span', { class: 'badge warn' }, 'duplicate'),
          !ok && h('span', { class: 'badge' }, 'browser page'));
      }))));
    return out;
  }

  /* ---------- Export view ---------- */

  function viewExport() {
    const sess = session();
    const srcs = sources();
    const out = [];
    if (!sess) {
      out.push(h('div', { class: 'empty' }, h('b', null, 'Nothing to export yet'), h('br'), 'Create a session and add some pages first.'));
    } else {
      const has = srcs.length > 0;
      out.push(h('div', { class: 'card' }, h('h3', null, 'Export “' + sess.name + '”'),
        h('div', { class: 'muted small' }, plural(srcs.length, 'source'), ' · ', plural(srcs.reduce((n, s) => n + s.highlights.length, 0), 'clipping')),
        h('div', { class: 'row wrap', style: 'margin-top:8px; flex-direction:column; align-items:stretch' },
          h('button', { class: 'btn primary block', disabled: !has, onclick: exportVault }, '⬇ Obsidian vault (.zip)'),
          h('div', { class: 'muted small' }, 'One note per source with clippings, notes and a citation, an Index note, and references.bib. Unzip into your vault.'),
          h('button', { class: 'btn block', disabled: !has, onclick: exportBib }, '⬇ BibTeX (.bib)'),
          h('button', { class: 'btn block', disabled: !has, onclick: openReport }, '🖨 Printable report (save as PDF)'))));
    }
    out.push(h('div', { class: 'card' }, h('h3', null, 'Backup'),
      h('div', { class: 'muted small' }, 'Everything is stored locally in this browser. Keep a backup before clearing browser data or moving machines.'),
      h('div', { class: 'row wrap', style: 'margin-top:8px' },
        h('button', { class: 'btn', onclick: exportBackup }, '⬇ Backup all sessions (.json)'),
        h('label', { class: 'btn' }, '⬆ Import backup…', h('input', { type: 'file', accept: 'application/json,.json', hidden: true, onchange: importBackup })))));
    return out;
  }

  function exportVault() {
    const { filename, bytes } = S.buildVaultZip(session(), sources(), Date.now());
    download(new Blob([bytes], { type: 'application/zip' }), filename);
    toast('Saved ' + filename);
  }

  function exportBib() {
    const { text } = S.toBibtexAll(sources());
    const name = S.safeFilename(session().name) + '.bib';
    download(new Blob([text], { type: 'text/plain;charset=utf-8' }), name);
    toast('Saved ' + name);
  }

  function openReport() {
    chrome.tabs.create({ url: chrome.runtime.getURL('report/report.html?session=' + encodeURIComponent(session().id)) });
  }

  function exportBackup() {
    const json = JSON.stringify(S.makeBackup(state), null, 2);
    const name = 'scrapbook-backup-' + S.localDate(Date.now()) + '.json';
    download(new Blob([json], { type: 'application/json' }), name);
    toast('Saved ' + name);
  }

  async function importBackup(e) {
    const file = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!file) return;
    let backup;
    try { backup = JSON.parse(await file.text()); } catch (err) { toast('That file is not valid JSON', true); return; }
    await call({ type: 'backup:import', backup }, (r) => 'Imported ' + plural(r.counts.sessions, 'session') + ', ' + plural(r.counts.sources, 'source') + ', ' + plural(r.counts.highlights, 'highlight'));
  }

  /* ---------- wiring ---------- */

  let tabTimer = 0;
  function onTabsChanged() {
    clearTimeout(tabTimer);
    tabTimer = setTimeout(async () => { await loadTabs(); renderSoon(); }, 200);
  }
  for (const ev of ['onActivated', 'onUpdated', 'onRemoved', 'onCreated', 'onMoved', 'onAttached', 'onDetached']) chrome.tabs[ev].addListener(onTabsChanged);
  chrome.windows.onFocusChanged.addListener(() => { onTabsChanged(); });

  chrome.storage.onChanged.addListener(async (changes, area) => {
    if (area === 'local' && changes.scrapbook) { await loadState(); renderSoon(); }
    if (area === 'local' && changes.scrapbookSettings) { await loadSettings(); renderSoon(); }
  });
  window.addEventListener('pagehide', flushAll);

  (async () => {
    await Promise.all([loadState(), loadTabs(), loadSettings()]);
    render();
  })();
})();
