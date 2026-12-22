/*
 * Scrapbook — data model + pure state transitions.
 *
 * state = { version, activeSessionId, sessions: {id: Session}, sources: {id: Source} }
 * Session = { id, name, note, createdAt, updatedAt }
 * Source  = { id, sessionId, url, normUrl, title, authors[], siteName, published, description, doi, journal,
 *             entryType, accessed, addedAt, note, highlights: Highlight[] }
 * Highlight = { id, quote, prefix, suffix, color, note, createdAt, orphaned }
 *
 * Every function mutates the state it is given (the background worker is the only writer).
 */
(function (root) {
  'use strict';
  const U = typeof require === 'function' ? require('./urlnorm') : root.Scrapbook;

  const VERSION = 1;
  const COLORS = ['yellow', 'green', 'blue', 'pink', 'orange'];
  const LIMITS = { quote: 5000, note: 20000, name: 120, title: 500 };

  function newId() {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
    return 'id-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  }

  function localDate(ms) {
    const d = new Date(ms);
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }

  function clip(s, n) {
    s = s == null ? '' : String(s);
    return s.length > n ? s.slice(0, n) : s;
  }

  function newState() {
    return { version: VERSION, activeSessionId: null, sessions: {}, sources: {} };
  }

  function touch(state, sessionId, now) {
    const s = state.sessions[sessionId];
    if (s) s.updatedAt = now;
  }

  /* ---------- sessions ---------- */

  function createSession(state, name, now, activate) {
    now = now || Date.now();
    const id = newId();
    const clean = clip(name, LIMITS.name).trim() || 'Research ' + localDate(now);
    state.sessions[id] = { id, name: clean, note: '', createdAt: now, updatedAt: now };
    if (activate !== false || !state.activeSessionId) state.activeSessionId = id;
    return state.sessions[id];
  }

  function renameSession(state, id, name, now) {
    const s = state.sessions[id];
    if (!s) throw new Error('No such session');
    const clean = clip(name, LIMITS.name).trim();
    if (clean) s.name = clean;
    touch(state, id, now || Date.now());
    return s;
  }

  function setSessionNote(state, id, note, now) {
    const s = state.sessions[id];
    if (!s) throw new Error('No such session');
    s.note = clip(note, LIMITS.note);
    touch(state, id, now || Date.now());
    return s;
  }

  function deleteSession(state, id) {
    if (!state.sessions[id]) return;
    delete state.sessions[id];
    for (const sid of Object.keys(state.sources)) if (state.sources[sid].sessionId === id) delete state.sources[sid];
    if (state.activeSessionId === id) {
      const rest = Object.values(state.sessions).sort((a, b) => b.updatedAt - a.updatedAt);
      state.activeSessionId = rest.length ? rest[0].id : null;
    }
  }

  function setActiveSession(state, id) {
    if (!state.sessions[id]) throw new Error('No such session');
    state.activeSessionId = id;
  }

  /** Active session, creating a default one if there are none. */
  function ensureActiveSession(state, now) {
    const cur = state.sessions[state.activeSessionId];
    if (cur) return cur;
    const any = Object.values(state.sessions).sort((a, b) => b.updatedAt - a.updatedAt)[0];
    if (any) { state.activeSessionId = any.id; return any; }
    return createSession(state, '', now || Date.now());
  }

  function sessionList(state) {
    return Object.values(state.sessions).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /* ---------- sources ---------- */

  function sourcesOf(state, sessionId) {
    return Object.values(state.sources).filter((s) => s.sessionId === sessionId).sort((a, b) => a.addedAt - b.addedAt);
  }

  function findSource(state, sessionId, normUrl) {
    for (const s of Object.values(state.sources)) if (s.sessionId === sessionId && s.normUrl === normUrl) return s;
    return null;
  }

  function cleanAuthors(a) {
    if (!Array.isArray(a)) return [];
    return a.map((x) => clip(x, 200).trim()).filter(Boolean).slice(0, 20);
  }

  /** Add a page to a session, or refresh its metadata if it is already there (notes/highlights are kept). */
  function upsertSource(state, sessionId, meta, now) {
    now = now || Date.now();
    if (!state.sessions[sessionId]) throw new Error('No such session');
    if (!meta || !meta.url || !U.isCapturable(meta.url)) throw new Error('This page cannot be saved');
    const normUrl = U.normalizeUrl(meta.url);
    let src = findSource(state, sessionId, normUrl);
    if (src && meta.fallback) return src; // thin metadata must not clobber what we already know

    const fields = {
      title: clip(meta.title, LIMITS.title).trim(),
      authors: cleanAuthors(meta.authors),
      siteName: clip(meta.siteName, 200).trim(),
      published: clip(meta.published, 10),
      description: clip(meta.description, 1000).trim(),
      doi: clip(meta.doi, 200).trim(),
      journal: clip(meta.journal, 300).trim(),
    };
    if (!src) {
      src = {
        id: newId(), sessionId, url: U.cleanUrl(meta.url), normUrl,
        title: fields.title || U.cleanUrl(meta.url), authors: fields.authors, siteName: fields.siteName,
        published: fields.published, description: fields.description, doi: fields.doi, journal: fields.journal,
        entryType: meta.entryType === 'article' ? 'article' : 'misc',
        accessed: localDate(now), addedAt: now, note: '', highlights: [],
      };
      state.sources[src.id] = src;
    } else {
      for (const k of Object.keys(fields)) {
        const v = fields[k];
        if (Array.isArray(v) ? v.length : v) src[k] = v;
      }
      if (meta.entryType === 'article') src.entryType = 'article';
    }
    touch(state, sessionId, now);
    return src;
  }

  function removeSource(state, sourceId, now) {
    const s = state.sources[sourceId];
    if (!s) return;
    delete state.sources[sourceId];
    touch(state, s.sessionId, now || Date.now());
  }

  function setSourceNote(state, sourceId, note, now) {
    const s = state.sources[sourceId];
    if (!s) throw new Error('No such source');
    s.note = clip(note, LIMITS.note);
    touch(state, s.sessionId, now || Date.now());
    return s;
  }

  /** Keep only a well-formed digest ({summary, key_claims[], tags[], follow_up_questions[]} plus model/time); null clears it. */
  function cleanDigest(d) {
    if (!d || typeof d !== 'object' || !d.value || typeof d.value.summary !== 'string') return null;
    const strs = (a, max) => (Array.isArray(a) ? a : []).filter((x) => typeof x === 'string').slice(0, max).map((x) => clip(x, 400));
    return {
      value: { summary: clip(d.value.summary, 800), key_claims: strs(d.value.key_claims, 8), tags: strs(d.value.tags, 10).map((t) => clip(t, 40)), follow_up_questions: strs(d.value.follow_up_questions, 6) },
      model: clip(d.model, 80), at: Number(d.at) || Date.now(), attempts: Math.min(Number(d.attempts) || 1, 5),
    };
  }

  function setSourceDigest(state, sourceId, digest, now) {
    const s = state.sources[sourceId];
    if (!s) throw new Error('No such source');
    const clean = digest === null ? null : cleanDigest(digest);
    if (digest !== null && !clean) throw new Error('Malformed digest');
    if (clean) s.digest = clean; else delete s.digest;
    touch(state, s.sessionId, now || Date.now());
    return s;
  }

  /* ---------- highlights ---------- */

  function addHighlight(state, sourceId, h, now) {
    now = now || Date.now();
    const src = state.sources[sourceId];
    if (!src) throw new Error('No such source');
    const quote = clip(h.quote, LIMITS.quote).trim();
    if (!quote) throw new Error('Empty highlight');
    const hl = {
      id: newId(), quote, prefix: clip(h.prefix, 80), suffix: clip(h.suffix, 80),
      color: COLORS.includes(h.color) ? h.color : 'yellow', note: clip(h.note, LIMITS.note),
      createdAt: now, orphaned: false,
    };
    src.highlights.push(hl);
    touch(state, src.sessionId, now);
    return hl;
  }

  function updateHighlight(state, sourceId, hid, patch, now) {
    const src = state.sources[sourceId];
    const hl = src && src.highlights.find((x) => x.id === hid);
    if (!hl) throw new Error('No such highlight');
    if (patch.color !== undefined && COLORS.includes(patch.color)) hl.color = patch.color;
    if (patch.note !== undefined) hl.note = clip(patch.note, LIMITS.note);
    touch(state, src.sessionId, now || Date.now());
    return hl;
  }

  function removeHighlight(state, sourceId, hid, now) {
    const src = state.sources[sourceId];
    if (!src) return;
    src.highlights = src.highlights.filter((x) => x.id !== hid);
    touch(state, src.sessionId, now || Date.now());
  }

  /** Record which highlights could not be re-found on the page. Returns true if anything changed. */
  function setOrphans(state, sourceId, orphanIds) {
    const src = state.sources[sourceId];
    if (!src) return false;
    const set = new Set(orphanIds);
    let changed = false;
    for (const h of src.highlights) {
      const o = set.has(h.id);
      if (!!h.orphaned !== o) { h.orphaned = o; changed = true; }
    }
    return changed;
  }

  function countHighlights(state, sessionId) {
    return sourcesOf(state, sessionId).reduce((n, s) => n + s.highlights.length, 0);
  }

  /* ---------- backup ---------- */

  function makeBackup(state, now) {
    return { app: 'scrapbook', version: VERSION, exportedAt: new Date(now || Date.now()).toISOString(), data: state };
  }

  /** Merge a backup into state (same ids overwrite). Throws on malformed input. Returns counts. */
  function mergeBackup(state, backup) {
    if (!backup || backup.app !== 'scrapbook' || !backup.data || typeof backup.data !== 'object') {
      throw new Error('Not a Scrapbook backup file');
    }
    const d = backup.data;
    if (!d.sessions || typeof d.sessions !== 'object' || !d.sources || typeof d.sources !== 'object') {
      throw new Error('Backup is missing sessions or sources');
    }
    let sessions = 0, sources = 0, highlights = 0;
    for (const s of Object.values(d.sessions)) {
      if (!s || typeof s.id !== 'string') continue;
      state.sessions[s.id] = {
        id: s.id, name: clip(s.name, LIMITS.name) || 'Imported', note: clip(s.note, LIMITS.note),
        createdAt: Number(s.createdAt) || Date.now(), updatedAt: Number(s.updatedAt) || Date.now(),
      };
      sessions++;
    }
    for (const s of Object.values(d.sources)) {
      if (!s || typeof s.id !== 'string' || !state.sessions[s.sessionId]) continue;
      const hs = Array.isArray(s.highlights) ? s.highlights : [];
      state.sources[s.id] = {
        id: s.id, sessionId: s.sessionId, url: clip(s.url, 2000), normUrl: U.normalizeUrl(s.url || ''),
        title: clip(s.title, LIMITS.title) || s.url, authors: cleanAuthors(s.authors), siteName: clip(s.siteName, 200),
        published: clip(s.published, 10), description: clip(s.description, 1000), doi: clip(s.doi, 200),
        journal: clip(s.journal, 300), entryType: s.entryType === 'article' ? 'article' : 'misc',
        accessed: clip(s.accessed, 10), addedAt: Number(s.addedAt) || Date.now(), note: clip(s.note, LIMITS.note),
        ...(cleanDigest(s.digest) ? { digest: cleanDigest(s.digest) } : {}),
        highlights: hs.filter((h) => h && typeof h.id === 'string' && h.quote).map((h) => ({
          id: h.id, quote: clip(h.quote, LIMITS.quote), prefix: clip(h.prefix, 80), suffix: clip(h.suffix, 80),
          color: COLORS.includes(h.color) ? h.color : 'yellow', note: clip(h.note, LIMITS.note),
          createdAt: Number(h.createdAt) || Date.now(), orphaned: false,
        })),
      };
      sources++;
      highlights += state.sources[s.id].highlights.length;
    }
    if (!state.activeSessionId || !state.sessions[state.activeSessionId]) {
      const first = sessionList(state)[0];
      state.activeSessionId = first ? first.id : null;
    }
    return { sessions, sources, highlights };
  }

  const api = {
    VERSION, COLORS, LIMITS, newId, localDate, newState,
    createSession, renameSession, setSessionNote, deleteSession, setActiveSession, ensureActiveSession, sessionList,
    sourcesOf, findSource, upsertSource, removeSource, setSourceNote, setSourceDigest, cleanDigest,
    addHighlight, updateHighlight, removeHighlight, setOrphans, countHighlights,
    makeBackup, mergeBackup,
  };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Scrapbook = Object.assign(root.Scrapbook || {}, api);
})(typeof self !== 'undefined' ? self : globalThis);
