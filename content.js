/* Scrapbook — content script: selection toolbar, painting highlights, click-to-edit. Runs in the top frame of web pages. */
(() => {
  'use strict';
  const S = self.Scrapbook;
  if (!S || !S.buildIndex) return;
  if (window.__scrapbook && window.__scrapbook.alive()) return; // already running in this world
  const alive = () => { try { return !!chrome.runtime.id; } catch (e) { return false; } };
  if (!S.isHighlightable(location.href)) return;
  const old = document.getElementById('scrapbook-host');
  if (old) old.remove(); // leftover UI from a previous (now dead) instance
  window.__scrapbook = { alive };

  const COLORS = S.COLORS;
  const HEX = { yellow: '#ffd60a', green: '#78dc78', blue: '#78b4ff', pink: '#ff8cbe', orange: '#ffaa50' };
  const MAX_QUOTE = S.LIMITS.quote;

  let state = { sessionId: null, sourceId: null, highlights: [] };
  let lastSig = '';
  let lastColor = 'yellow';
  let currentUrl = location.href;
  const ranges = new Map(); // highlight id -> live Range

  /* ---------- messaging ---------- */

  async function send(msg) {
    if (!alive()) { dead(); return { ok: false, error: 'Extension reloaded' }; }
    try {
      const res = await chrome.runtime.sendMessage(msg);
      return res || { ok: false, error: 'No response' };
    } catch (e) {
      if (!alive()) dead();
      return { ok: false, error: String(e && e.message || e) };
    }
  }

  function dead() {
    try { if (CSS.highlights) COLORS.concat('flash').forEach((c) => CSS.highlights.delete('scrapbook-' + c)); } catch (e) { /* ignore */ }
    const h = document.getElementById('scrapbook-host');
    if (h) h.remove();
  }

  /* ---------- tiny DOM helper ---------- */

  function el(tag, props, ...kids) {
    const n = document.createElement(tag);
    if (props) for (const [k, v] of Object.entries(props)) {
      if (k === 'class') n.className = v;
      else if (k === 'text') n.textContent = v;
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
      else n.setAttribute(k, v);
    }
    for (const kid of kids) if (kid) n.append(kid);
    return n;
  }

  /* ---------- UI (closed shadow root so page CSS cannot touch it) ---------- */

  const CSS_TEXT = `
    :host { all: initial; }
    * { box-sizing: border-box; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; }
    .bar, .pop { position: fixed; z-index: 2147483647; background: #1e2430; color: #f4f6fa; border-radius: 10px;
      box-shadow: 0 6px 24px rgba(0,0,0,.35); font-size: 13px; line-height: 1.3; }
    .bar { display: flex; align-items: center; gap: 6px; padding: 6px 8px; }
    .dot { width: 20px; height: 20px; border-radius: 50%; border: 2px solid rgba(255,255,255,.85); padding: 0; cursor: pointer; }
    .dot:hover { transform: scale(1.15); }
    .dot.sel { border-color: #fff; box-shadow: 0 0 0 2px #4f8cff; }
    .sep { width: 1px; height: 18px; background: rgba(255,255,255,.25); margin: 0 2px; }
    .btn { background: transparent; color: inherit; border: 0; border-radius: 6px; padding: 4px 8px; cursor: pointer; font-size: 13px; }
    .btn:hover { background: rgba(255,255,255,.14); }
    .btn.danger:hover { background: #b3261e; }
    .btn.primary { background: #4f8cff; }
    .pop { width: 300px; padding: 10px; display: flex; flex-direction: column; gap: 8px; }
    .pop .row { display: flex; align-items: center; gap: 6px; }
    .pop .grow { flex: 1; }
    .pop .quote { color: #c9d1e0; font-size: 12px; max-height: 3.9em; overflow: hidden; border-left: 3px solid #4f8cff; padding-left: 8px; }
    textarea { width: 100%; min-height: 78px; resize: vertical; border-radius: 6px; border: 1px solid #3b4558; background: #131822;
      color: #f4f6fa; padding: 6px 8px; font-size: 13px; }
    textarea:focus { outline: 2px solid #4f8cff; border-color: transparent; }
    .toast { position: fixed; z-index: 2147483647; left: 50%; bottom: 28px; transform: translateX(-50%); background: #1e2430; color: #fff;
      padding: 9px 14px; border-radius: 10px; font-size: 13px; box-shadow: 0 6px 24px rgba(0,0,0,.35); max-width: 80vw; }
    [hidden] { display: none !important; }
  `;

  const host = el('div', { id: 'scrapbook-host' });
  host.style.cssText = 'all: initial; position: fixed; top: 0; left: 0; width: 0; height: 0; z-index: 2147483647;';
  const shadow = host.attachShadow({ mode: 'closed' });
  const style = document.createElement('style');
  style.textContent = CSS_TEXT;

  const bar = el('div', { class: 'bar', hidden: '' });
  const pop = el('div', { class: 'pop', hidden: '' });
  const toastEl = el('div', { class: 'toast', hidden: '' });
  shadow.append(style, bar, pop, toastEl);
  (document.documentElement || document.body).appendChild(host);

  for (const c of COLORS) {
    const b = el('button', { class: 'dot', title: 'Highlight ' + c, 'data-color': c });
    b.style.background = HEX[c];
    b.addEventListener('click', () => createHighlight(c, false));
    bar.append(b);
  }
  bar.append(el('div', { class: 'sep' }), el('button', { class: 'btn', title: 'Highlight and add a note', text: '✎ Note', onclick: () => createHighlight(lastColor, true) }));
  // Keep the page selection alive while the user interacts with the toolbar.
  bar.addEventListener('mousedown', (e) => e.preventDefault());

  let toastTimer = 0;
  function toast(text, ms) {
    toastEl.textContent = text;
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastEl.hidden = true; }, ms || 2200);
  }

  function place(node, rect, gap) {
    node.hidden = false;
    node.style.left = '0px'; node.style.top = '0px';
    const w = node.offsetWidth, h = node.offsetHeight;
    let left = Math.min(Math.max(8, rect.left), window.innerWidth - w - 8);
    let top = rect.bottom + (gap || 8);
    if (top + h > window.innerHeight - 8) top = Math.max(8, rect.top - h - (gap || 8));
    node.style.left = left + 'px';
    node.style.top = top + 'px';
  }

  function hideBar() { bar.hidden = true; }

  /* ---------- painting ---------- */

  function paint() {
    if (!window.CSS || !CSS.highlights || typeof Highlight === 'undefined') return;
    const by = {};
    for (const h of state.highlights) {
      const r = ranges.get(h.id);
      if (r) (by[h.color] = by[h.color] || []).push(r);
    }
    for (const c of COLORS) {
      if (by[c]) CSS.highlights.set('scrapbook-' + c, new Highlight(...by[c]));
      else CSS.highlights.delete('scrapbook-' + c);
    }
  }

  let retryTimers = [];
  function applyAll(attempt) {
    attempt = attempt || 0;
    retryTimers.forEach(clearTimeout); retryTimers = [];
    if (!state.highlights.length) { ranges.clear(); paint(); return; }
    const index = S.buildIndex(document);
    const orphans = [];
    ranges.clear();
    for (const h of state.highlights) {
      const r = S.resolveHighlight(index, h);
      if (r) ranges.set(h.id, r); else orphans.push(h.id);
    }
    paint();
    const changed = state.highlights.some((h) => !!h.orphaned !== orphans.includes(h.id));
    if (state.sourceId && changed) send({ type: 'highlight:orphans', sourceId: state.sourceId, ids: orphans });
    // Pages that render late: try again a few times before giving up.
    if (orphans.length && attempt < 3) {
      retryTimers.push(setTimeout(() => applyAll(attempt + 1), [1200, 3500, 8000][attempt]));
    }
  }

  const signature = (hs) => hs.map((h) => h.id + h.color + (h.quote || '').length).join('|');

  async function refresh(force) {
    const res = await send({ type: 'page:get', url: location.href });
    if (!res.ok) return;
    const next = { sessionId: res.session ? res.session.id : null, sourceId: res.sourceId, highlights: res.highlights || [] };
    const sig = next.sessionId + '/' + next.sourceId + '/' + signature(next.highlights);
    if (!force && sig === lastSig) {
      // Nothing visual changed: keep our objects (the popover may hold them) and just sync notes and flags.
      for (const nh of next.highlights) {
        const o = state.highlights.find((h) => h.id === nh.id);
        if (o) { if (nh.id !== popFor) o.note = nh.note; o.orphaned = nh.orphaned; }
      }
      return;
    }
    state = next;
    lastSig = sig;
    if (popFor && !state.highlights.some((h) => h.id === popFor)) closePopover(false);
    applyAll(0);
  }

  /* ---------- creating highlights ---------- */

  function inEditable(node) {
    const e = node && (node.nodeType === 1 ? node : node.parentElement);
    return !!(e && e.closest && e.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]'));
  }

  function selectionRange() {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
    const range = sel.getRangeAt(0);
    if (inEditable(range.commonAncestorContainer) || host.contains(range.commonAncestorContainer)) return null;
    return range;
  }

  function captureSelection() {
    const range = selectionRange();
    if (!range) return { error: 'Select some text on the page first' };
    const index = S.buildIndex(document);
    const off = S.rangeToNormOffsets(index, range);
    if (!off) return { error: 'Could not read that selection' };
    const quote = index.norm.slice(off.start, off.end);
    if (quote.length < 2) return { error: 'Selection is too short' };
    if (quote.length > MAX_QUOTE) return { error: 'Selection is too long (max ' + MAX_QUOTE + ' characters)' };
    const ctx = S.buildContext(index.norm, off.start, off.end);
    return { range: range.cloneRange(), quote, prefix: ctx.prefix, suffix: ctx.suffix };
  }

  async function createHighlight(color, openNote) {
    const info = captureSelection();
    if (info.error) { toast(info.error); return; }
    if (state.highlights.some((h) => h.quote === info.quote && h.prefix === info.prefix)) { toast('Already highlighted'); return; }
    lastColor = color;
    chrome.storage.local.set({ scrapbookPrefs: { color } }).catch(() => {});
    const res = await send({
      type: 'highlight:add', url: location.href, meta: S.extractMetadata(document, location.href),
      h: { quote: info.quote, prefix: info.prefix, suffix: info.suffix, color, note: '' },
    });
    if (!res.ok) { toast('Could not save: ' + res.error, 3500); return; }
    state.sessionId = res.sessionId; state.sourceId = res.sourceId;
    state.highlights.push(res.highlight);
    ranges.set(res.highlight.id, info.range);
    lastSig = state.sessionId + '/' + state.sourceId + '/' + signature(state.highlights);
    paint();
    const rect = lastRect(info.range);
    window.getSelection().removeAllRanges();
    hideBar();
    if (openNote) openPopover(res.highlight.id, rect);
    else toast('Saved to “' + res.sessionName + '”');
  }

  function lastRect(range) {
    const rects = range.getClientRects();
    return rects.length ? rects[rects.length - 1] : range.getBoundingClientRect();
  }

  /* ---------- selection toolbar ---------- */

  function maybeShowBar() {
    const range = selectionRange();
    if (!range || !range.toString().trim()) { hideBar(); return; }
    if (popFor) closePopover(true);
    place(bar, lastRect(range), 8);
    const sel = bar.querySelectorAll('.dot');
    sel.forEach((d) => d.classList.toggle('sel', d.getAttribute('data-color') === lastColor));
  }

  document.addEventListener('mouseup', (e) => {
    if (host.contains(e.target)) return;
    setTimeout(maybeShowBar, 10);
  }, true);
  document.addEventListener('keyup', (e) => {
    if (e.key === 'Shift' || e.key.startsWith('Arrow')) setTimeout(maybeShowBar, 10);
    if (e.key === 'Escape') { hideBar(); closePopover(true); }
  }, true);
  document.addEventListener('selectionchange', () => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) hideBar();
  });
  window.addEventListener('scroll', hideBar, { passive: true });

  /* ---------- editing an existing highlight ---------- */

  let popFor = null;
  let saveTimer = 0;
  let pendingNote = null;

  function flushNote() {
    clearTimeout(saveTimer);
    if (popFor && pendingNote !== null && state.sourceId) {
      send({ type: 'highlight:update', sourceId: state.sourceId, id: popFor, patch: { note: pendingNote } });
    }
    pendingNote = null;
  }

  function closePopover(save) {
    if (save) flushNote(); else { clearTimeout(saveTimer); pendingNote = null; }
    pop.hidden = true;
    popFor = null;
  }

  function openPopover(id, rect) {
    const cur = () => state.highlights.find((x) => x.id === id);
    const h = cur();
    if (!h) return;
    if (popFor && popFor !== id) closePopover(true);
    popFor = id;
    pop.textContent = '';

    const quote = el('div', { class: 'quote', text: h.quote.length > 140 ? h.quote.slice(0, 140) + '…' : h.quote });
    const dots = el('div', { class: 'row' });
    for (const c of COLORS) {
      const d = el('button', { class: 'dot' + (c === h.color ? ' sel' : ''), title: c });
      d.style.background = HEX[c];
      d.addEventListener('click', () => {
        const live = cur(); if (live) live.color = c;
        lastSig = state.sessionId + '/' + state.sourceId + '/' + signature(state.highlights);
        paint();
        dots.querySelectorAll('.dot').forEach((x) => x.classList.toggle('sel', x === d));
        send({ type: 'highlight:update', sourceId: state.sourceId, id, patch: { color: c } });
      });
      dots.append(d);
    }
    const ta = el('textarea', { placeholder: 'Add a note…', maxlength: String(S.LIMITS.note) });
    ta.value = h.note || '';
    ta.addEventListener('input', () => {
      pendingNote = ta.value;
      const live = cur(); if (live) live.note = ta.value;
      clearTimeout(saveTimer);
      saveTimer = setTimeout(flushNote, 600);
    });
    ta.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape' || ((e.ctrlKey || e.metaKey) && e.key === 'Enter')) closePopover(true);
    });
    const del = el('button', { class: 'btn danger', text: 'Delete', onclick: async () => {
      const sourceId = state.sourceId;
      closePopover(false);
      state.highlights = state.highlights.filter((x) => x.id !== id);
      ranges.delete(id); paint();
      lastSig = state.sessionId + '/' + state.sourceId + '/' + signature(state.highlights);
      await send({ type: 'highlight:remove', sourceId, id });
      toast('Highlight deleted');
    } });
    const done = el('button', { class: 'btn primary', text: 'Done', onclick: () => closePopover(true) });
    pop.append(quote, dots, ta, el('div', { class: 'row' }, del, el('div', { class: 'grow' }), done));
    place(pop, rect, 6);
    ta.focus();
  }

  function highlightAt(x, y) {
    let best = null, bestLen = Infinity;
    for (const h of state.highlights) {
      const r = ranges.get(h.id);
      if (!r) continue;
      for (const rc of r.getClientRects()) {
        if (x >= rc.left - 1 && x <= rc.right + 1 && y >= rc.top - 1 && y <= rc.bottom + 1) {
          if (h.quote.length < bestLen) { best = h; bestLen = h.quote.length; }
          break;
        }
      }
    }
    return best;
  }

  document.addEventListener('click', (e) => {
    if (host.contains(e.target)) return;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) return;
    if (e.target.closest && e.target.closest('a[href], button, input, textarea, select, [contenteditable=""], [contenteditable="true"]')) { closePopover(true); return; }
    const h = highlightAt(e.clientX, e.clientY);
    if (h) openPopover(h.id, { left: e.clientX, right: e.clientX, top: e.clientY, bottom: e.clientY + 6 });
    else if (popFor) closePopover(true);
  }, true);

  /* ---------- scroll to a highlight (from the side panel) ---------- */

  function scrollToHighlight(id) {
    if (!ranges.has(id)) applyAll(0);
    const r = ranges.get(id);
    if (!r) return false;
    const rect = r.getBoundingClientRect();
    if (!rect.width && !rect.height) return false;
    window.scrollBy({ top: rect.top - window.innerHeight * 0.33, behavior: 'smooth' });
    if (window.CSS && CSS.highlights && typeof Highlight !== 'undefined') {
      CSS.highlights.set('scrapbook-flash', new Highlight(r));
      setTimeout(() => CSS.highlights.delete('scrapbook-flash'), 1800);
    }
    return true;
  }

  /* ---------- page text for "Digest this page" ---------- */

  function readablePageText() {
    const cands = [...document.querySelectorAll('article, main, [role="main"]')];
    const best = cands.sort((a, b) => (b.innerText || '').length - (a.innerText || '').length)[0];
    const root = best && (best.innerText || '').length > 400 ? best : document.body;
    const text = (root.innerText || '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
    return { title: document.title || '', url: location.href, text: text.slice(0, 20000) };
  }

  /* ---------- wiring ---------- */

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg) return false;
    if (msg.type === 'highlightSelection') {
      createHighlight(COLORS.includes(msg.color) ? msg.color : lastColor, false).then(() => sendResponse({ ok: true }));
      return true;
    }
    if (msg.type === 'scrollTo') { sendResponse({ ok: scrollToHighlight(msg.id) }); return false; }
    if (msg.type === 'getText') { sendResponse({ ok: true, ...readablePageText() }); return false; }
    if (msg.type === 'ping') { sendResponse({ ok: true }); return false; }
    return false;
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (!alive()) return;
    if (area === 'local' && changes.scrapbook) refresh(false);
  });

  // Single-page apps change the URL without reloading: pick up that page's highlights too.
  function onUrlChange() {
    if (location.href === currentUrl) return;
    currentUrl = location.href;
    closePopover(false); hideBar();
    lastSig = '';
    refresh(true);
  }
  if (window.navigation && window.navigation.addEventListener) window.navigation.addEventListener('navigatesuccess', onUrlChange);
  else setInterval(onUrlChange, 1500);
  window.addEventListener('popstate', onUrlChange);
  window.addEventListener('hashchange', onUrlChange);

  chrome.storage.local.get('scrapbookPrefs').then((r) => {
    if (r.scrapbookPrefs && COLORS.includes(r.scrapbookPrefs.color)) lastColor = r.scrapbookPrefs.color;
  }).catch(() => {});

  refresh(true);
  if (document.readyState !== 'complete') window.addEventListener('load', () => setTimeout(() => refresh(true), 400), { once: true });
})();
