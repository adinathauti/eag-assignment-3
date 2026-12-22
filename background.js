/* Scrapbook — service worker. The single writer of all stored data; also tab triage, session restore and shortcuts. */
importScripts('lib/urlnorm.js', 'lib/store.js', 'lib/triage.js');
const S = self.Scrapbook;

const STORAGE_KEY = 'scrapbook';
const CONTENT_FILES = ['lib/urlnorm.js', 'lib/store.js', 'lib/anchor.js', 'lib/metadata.js', 'content.js'];
const GROUP_COLORS = ['blue', 'green', 'yellow', 'red', 'pink', 'purple', 'cyan', 'orange', 'grey'];

/* ---------- state access (serialised so concurrent messages cannot interleave) ---------- */

let cache = null;
let chain = Promise.resolve();

async function loadState() {
  if (cache) return cache;
  const got = await chrome.storage.local.get(STORAGE_KEY);
  const st = got[STORAGE_KEY];
  cache = st && st.sessions && st.sources ? st : S.newState();
  return cache;
}

/** Run fn(state) with exclusive access; persist afterwards. If fn throws, the cache is dropped and nothing is saved. */
function mutate(fn) {
  const run = chain.then(async () => {
    const state = await loadState();
    try {
      const result = await fn(state);
      await chrome.storage.local.set({ [STORAGE_KEY]: state });
      return result;
    } catch (err) {
      cache = null;
      throw err;
    }
  });
  chain = run.catch(() => {});
  return run;
}

function read(fn) {
  const run = chain.then(async () => fn(await loadState()));
  chain = run.catch(() => {});
  return run;
}

/* ---------- helpers ---------- */

async function getTab(tabId) {
  try { return await chrome.tabs.get(tabId); } catch (e) { return null; }
}

/** Rich metadata from the page when we can reach it, otherwise just what the tab object knows. */
async function metaForTab(tab) {
  const basic = { url: tab.url, title: tab.title || tab.url, authors: [], siteName: S.domainOf(tab.url), fallback: true };
  if (!S.isHighlightable(tab.url) || tab.discarded || tab.status === 'unloaded') return basic;
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['lib/urlnorm.js', 'lib/metadata.js'] });
    const [res] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => self.Scrapbook.extractMetadata(document, location.href),
    });
    if (res && res.result && res.result.title) return res.result;
  } catch (e) { /* restricted or crashed tab: fall back */ }
  return basic;
}

function pageState(state, url) {
  const session = state.sessions[state.activeSessionId] || null;
  let source = null;
  if (session && S.isCapturable(url)) source = S.findSource(state, session.id, S.normalizeUrl(url));
  return {
    session: session ? { id: session.id, name: session.name } : null,
    sourceId: source ? source.id : null,
    highlights: source ? source.highlights : [],
  };
}

async function sendToTab(tabId, msg) {
  try { return await chrome.tabs.sendMessage(tabId, msg); } catch (e) { return null; }
}

async function waitForTab(tabId, timeoutMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const tab = await getTab(tabId);
    if (!tab) return null;
    if (tab.status === 'complete') return tab;
    await new Promise((r) => setTimeout(r, 250));
  }
  return getTab(tabId);
}

/* ---------- actions ---------- */

async function addTabs(tabIds, sessionId) {
  const tabs = (await Promise.all(tabIds.map(getTab))).filter((t) => t && t.url && S.isCapturable(t.url));
  const metas = [];
  for (const tab of tabs) metas.push(await metaForTab(tab));
  return mutate((state) => {
    const session = sessionId && state.sessions[sessionId] ? state.sessions[sessionId] : S.ensureActiveSession(state);
    state.activeSessionId = session.id;
    let added = 0, existing = 0;
    for (const meta of metas) {
      const had = S.findSource(state, session.id, S.normalizeUrl(meta.url));
      S.upsertSource(state, session.id, meta);
      if (had) existing++; else added++;
    }
    return { added, existing, skipped: tabIds.length - tabs.length, sessionId: session.id };
  });
}

async function restoreSession(sessionId) {
  const info = await read((state) => {
    const session = state.sessions[sessionId];
    if (!session) throw new Error('No such session');
    return { name: session.name, urls: S.sourcesOf(state, sessionId).map((s) => s.url).filter(S.isCapturable) };
  });
  if (!info.urls.length) throw new Error('This session has no pages to restore');
  const win = await chrome.windows.create({ url: info.urls[0], focused: true });
  const first = (win.tabs && win.tabs[0]) || (await chrome.tabs.query({ windowId: win.id }))[0];
  const created = [];
  for (const url of info.urls.slice(1)) {
    created.push(await chrome.tabs.create({ windowId: win.id, url, active: false }));
  }
  // Keep memory and network low: unload the background tabs so they only load when clicked. A tab must have
  // committed its navigation first (otherwise it would be discarded as a blank page), and discarding can
  // give the tab a new id, so we use the id that discard returns.
  const tabIds = [first.id];
  for (const tab of created) {
    let id = tab.id;
    for (let i = 0; i < 40; i++) {
      const cur = await getTab(id);
      if (!cur || cur.url || cur.status === 'complete') break;
      await new Promise((r) => setTimeout(r, 100));
    }
    try {
      const discarded = await chrome.tabs.discard(id);
      if (discarded && discarded.id) id = discarded.id;
    } catch (e) { /* tab may refuse to be discarded: it just stays loaded */ }
    tabIds.push(id);
  }
  try {
    const groupId = await chrome.tabs.group({ tabIds, createProperties: { windowId: win.id } });
    await chrome.tabGroups.update(groupId, { title: info.name.slice(0, 40), color: 'blue' });
  } catch (e) { /* grouping is cosmetic */ }
  return { windowId: win.id, count: info.urls.length };
}

async function closeDuplicates(windowId) {
  const tabs = await chrome.tabs.query({ windowId });
  const ids = S.findDuplicates(tabs).flatMap((g) => g.remove.map((t) => t.id));
  if (ids.length) await chrome.tabs.remove(ids);
  return { closed: ids.length };
}

async function groupByDomain(windowId) {
  const tabs = await chrome.tabs.query({ windowId });
  const buckets = S.groupByDomain(tabs, 2);
  let i = 0;
  for (const b of buckets) {
    const groupId = await chrome.tabs.group({ tabIds: b.tabs.map((t) => t.id), createProperties: { windowId } });
    await chrome.tabGroups.update(groupId, { title: b.domain, color: GROUP_COLORS[i++ % GROUP_COLORS.length] });
  }
  return { groups: buckets.length, tabs: buckets.reduce((n, b) => n + b.tabs.length, 0) };
}

/** Focus the source in an existing tab of `windowId` or open it, then scroll to the highlight if asked. */
async function openSource(sourceId, highlightId, windowId) {
  const src = await read((state) => state.sources[sourceId] || null);
  if (!src) throw new Error('Source not found');
  const key = S.dedupeKey(src.url);
  const tabs = await chrome.tabs.query(windowId ? { windowId } : {});
  let tab = tabs.find((t) => t.url && S.dedupeKey(t.url) === key);
  if (tab) {
    await chrome.tabs.update(tab.id, { active: true });
    if (tab.windowId) await chrome.windows.update(tab.windowId, { focused: true });
  } else {
    tab = await chrome.tabs.create({ url: src.url, windowId, active: true });
  }
  if (highlightId) {
    const ready = await waitForTab(tab.id, 15000);
    if (ready) {
      for (let i = 0; i < 6; i++) {
        const r = await sendToTab(tab.id, { type: 'scrollTo', id: highlightId });
        if (r && r.ok) break;
        await new Promise((res) => setTimeout(res, 600));
      }
    }
  }
  return { tabId: tab.id };
}

async function highlightInTab(tabId, color) {
  if (!tabId) return;
  const r = await sendToTab(tabId, { type: 'highlightSelection', color });
  if (r === null) {
    // content script not present (page opened before install, or restricted page)
    await injectInto(tabId);
    await sendToTab(tabId, { type: 'highlightSelection', color });
  }
}

async function injectInto(tabId) {
  const tab = await getTab(tabId);
  if (!tab || !tab.url || !S.isHighlightable(tab.url)) return false;
  try {
    await chrome.scripting.insertCSS({ target: { tabId }, files: ['content.css'] });
    await chrome.scripting.executeScript({ target: { tabId }, files: CONTENT_FILES });
    return true;
  } catch (e) { return false; }
}

/* ---------- message router ---------- */

async function handle(msg, sender) {
  switch (msg.type) {
    case 'page:get':
      return read((state) => ({ ok: true, ...pageState(state, msg.url) }));

    case 'highlight:add':
      return mutate((state) => {
        const session = S.ensureActiveSession(state);
        const source = S.upsertSource(state, session.id, { ...msg.meta, url: msg.url });
        const highlight = S.addHighlight(state, source.id, msg.h);
        return { ok: true, sessionId: session.id, sourceId: source.id, highlight, sessionName: session.name };
      });
    case 'highlight:update':
      return mutate((state) => ({ ok: true, highlight: S.updateHighlight(state, msg.sourceId, msg.id, msg.patch) }));
    case 'highlight:remove':
      return mutate((state) => { S.removeHighlight(state, msg.sourceId, msg.id); return { ok: true }; });
    case 'highlight:orphans': {
      const changed = await read((state) => {
        const src = state.sources[msg.sourceId];
        if (!src) return false;
        const set = new Set(msg.ids);
        return src.highlights.some((h) => !!h.orphaned !== set.has(h.id));
      });
      if (changed) await mutate((state) => { S.setOrphans(state, msg.sourceId, msg.ids); });
      return { ok: true };
    }

    case 'source:addTabs': return { ok: true, ...(await addTabs(msg.tabIds, msg.sessionId)) };
    case 'source:addWindow': {
      const tabs = await chrome.tabs.query({ windowId: msg.windowId });
      return { ok: true, ...(await addTabs(tabs.map((t) => t.id), msg.sessionId)) };
    }
    case 'source:remove': return mutate((state) => { S.removeSource(state, msg.sourceId); return { ok: true }; });
    case 'source:note': return mutate((state) => { S.setSourceNote(state, msg.sourceId, msg.note); return { ok: true }; });
    case 'highlight:addProposed': return mutate((state) => {
      const src = state.sources[msg.sourceId];
      if (!src) return { ok: false, error: 'That source is no longer in the session.' };
      const q = S.normalizeQuote ? S.normalizeQuote(msg.quote) : String(msg.quote).replace(/\s+/g, ' ').trim();
      if (src.highlights.some((h) => h.quote.replace(/\s+/g, ' ').trim() === q)) return { ok: true, duplicate: true };
      const hl = S.addHighlight(state, src.id, { quote: q, note: msg.note || '', color: 'yellow' });
      return { ok: true, highlight: hl };
    });
    case 'source:digest': return mutate((state) => { S.setSourceDigest(state, msg.sourceId, msg.digest); return { ok: true }; });
    case 'source:open': return { ok: true, ...(await openSource(msg.sourceId, msg.highlightId, msg.windowId)) };

    case 'session:create': return mutate((state) => ({ ok: true, session: S.createSession(state, msg.name) }));
    case 'session:rename': return mutate((state) => { S.renameSession(state, msg.id, msg.name); return { ok: true }; });
    case 'session:note': return mutate((state) => { S.setSessionNote(state, msg.id, msg.note); return { ok: true }; });
    case 'session:delete': return mutate((state) => { S.deleteSession(state, msg.id); return { ok: true }; });
    case 'session:activate': return mutate((state) => { S.setActiveSession(state, msg.id); return { ok: true }; });
    case 'session:restore': return { ok: true, ...(await restoreSession(msg.id)) };

    case 'triage:closeDuplicates': return { ok: true, ...(await closeDuplicates(msg.windowId)) };
    case 'triage:groupByDomain': return { ok: true, ...(await groupByDomain(msg.windowId)) };

    case 'backup:import':
      return mutate((state) => ({ ok: true, counts: S.mergeBackup(state, msg.backup) }));

    default:
      return { ok: false, error: 'Unknown message: ' + msg.type };
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string') return false;
  handle(msg, sender).then(sendResponse, (err) => sendResponse({ ok: false, error: String(err && err.message || err) }));
  return true; // async response
});

/* ---------- setup, shortcuts, context menu ---------- */

function setupUi() {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
}

chrome.runtime.onInstalled.addListener(async () => {
  setupUi();
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'scrapbook-highlight', title: 'Highlight in Scrapbook', contexts: ['selection'] });
  });
  // Make the extension work immediately in tabs that were already open.
  const tabs = await chrome.tabs.query({});
  for (const t of tabs) if (t.id && t.url && S.isHighlightable(t.url) && !t.discarded) injectInto(t.id);
});
chrome.runtime.onStartup.addListener(setupUi);
setupUi();

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === 'scrapbook-highlight' && tab) highlightInTab(tab.id);
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'highlight-selection') return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab) highlightInTab(tab.id);
});
