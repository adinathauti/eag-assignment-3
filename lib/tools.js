/* Scrapbook agent — the tools the agent may call.
 *
 * Every tool has a name, a description, a JSON-Schema for its arguments (checked with lib/schema.js before it runs) and a run() that
 * resolves to {ok:true, ...} or {ok:false, error:"what went wrong and what to try next"}. Errors are written for the MODEL to read.
 *
 *   search_library  look through the saved sources, highlights and notes of the active session
 *   read_source     fetch the readable text of a saved source (the model cannot browse)
 *   verify_quote    is this quote really on that page? (models make quotes up)
 *   calculate       exact arithmetic (models get sums wrong)
 *
 * env = { getState(), getSessionId(), fetchText(url) -> Promise<string> }. */
(function (root) {
  'use strict';

  const dep = (name, file) => (typeof module === 'object' && module.exports ? require(file) : root.Scrapbook)[name];
  const sourcesOf = dep('sourcesOf', './store.js');
  const normalizeText = dep('normalizeText', './anchor.js');
  const findAnchor = dep('findAnchor', './anchor.js');

  const clipText = (s, n) => { s = String(s || ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
  const words = (s) => String(s || '').toLowerCase().split(/[^\p{L}\p{N}°]+/u).filter((w) => w.length > 1);

  /* ---------------------------------------------------------------- calculate (no eval) */

  const FUNCS = { sqrt: Math.sqrt, abs: Math.abs, round: (x, n) => { const f = Math.pow(10, n || 0); return Math.round(x * f) / f; }, floor: Math.floor, ceil: Math.ceil, min: Math.min, max: Math.max };

  function evaluate(expr) {
    const src = String(expr);
    let i = 0;
    const fail = (msg) => { throw new Error(msg); };
    const ws = () => { while (i < src.length && /\s/.test(src[i])) i++; };
    function number() {
      ws();
      const m = /^(\d+\.?\d*|\.\d+)(e[+-]?\d+)?/i.exec(src.slice(i));
      if (!m) return null;
      i += m[0].length;
      return parseFloat(m[0]);
    }
    function primary() {
      ws();
      const c = src[i];
      if (c === '(') { i++; const v = sum(); ws(); if (src[i] !== ')') fail('Missing ")" to close the bracket that opens before position ' + i + '.'); i++; return v; }
      if (c === '-') { i++; return -power(); }
      if (c === '+') { i++; return power(); }
      const id = /^[a-z]+/i.exec(src.slice(i));
      if (id) {
        const name = id[0].toLowerCase();
        if (!FUNCS[name]) fail('Unknown word "' + id[0] + '" at position ' + i + '. calculate only knows numbers, + - * / ^ ( ) and the functions ' + Object.keys(FUNCS).join(', ') + '.');
        i += id[0].length; ws();
        if (src[i] !== '(') fail('Write ' + name + ' with brackets, for example ' + name + '(4).');
        i++;
        const args = [];
        ws();
        if (src[i] !== ')') { args.push(sum()); ws(); while (src[i] === ',') { i++; args.push(sum()); ws(); } }
        if (src[i] !== ')') fail('Missing ")" after the arguments of ' + name + '.');
        i++;
        return FUNCS[name](...args);
      }
      const n = number();
      if (n === null) fail(i >= src.length ? 'The expression ends too early; a number is missing at the end.' : 'Unexpected "' + src[i] + '" at position ' + i + '. calculate only supports numbers, + - * / ^ ( ) and ' + Object.keys(FUNCS).join(', ') + '. Write percentages as fractions, e.g. 72/100.');
      return n;
    }
    function power() {
      let base = primary();
      ws();
      if (src[i] === '^' || (src[i] === '*' && src[i + 1] === '*')) { i += src[i] === '^' ? 1 : 2; const exp = power(); base = Math.pow(base, exp); }
      return base;
    }
    function product() {
      let v = power();
      for (;;) {
        ws();
        const c = src[i];
        if (c === '*' && src[i + 1] !== '*') { i++; v *= power(); }
        else if (c === '/') { i++; const d = power(); if (d === 0) fail('Division by zero.'); v /= d; }
        else return v;
      }
    }
    function sum() {
      let v = product();
      for (;;) {
        ws();
        const c = src[i];
        if (c === '+') { i++; v += product(); }
        else if (c === '-') { i++; v -= product(); }
        else return v;
      }
    }
    const result = sum();
    ws();
    if (i < src.length) fail('Unexpected "' + src[i] + '" at position ' + i + '.');
    if (!Number.isFinite(result)) fail('The result is not a finite number.');
    return result;
  }

  /* ---------------------------------------------------------------- verify_quote helpers */

  const stem = (w) => w.replace(/(ing|es|s)$/, '');
  const bag = (s) => new Set(String(s || '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1 || /\d/.test(w)).map(stem));

  /** The sentence on the page that shares the most words with the (probably invented) quote, or null. */
  function closestPassage(text, quote) {
    const q = bag(quote);
    if (!q.size) return null;
    let best = null;
    for (const s of text.split(/(?<=[.!?])\s+|\n+/)) {
      const w = bag(s);
      if (w.size < 3) continue;
      let inter = 0; for (const x of q) if (w.has(x)) inter++;
      const score = inter / Math.sqrt(q.size * w.size);
      if (!best || score > best.score) best = { score, s: s.trim() };
    }
    return best && best.score >= 0.25 ? best.s : null;
  }

  /* ---------------------------------------------------------------- the toolbox */

  function makeTools(env) {
    const cache = new Map(); // source id -> page text, so verifying five quotes fetches the page once
    const list = () => sourcesOf(env.getState(), env.getSessionId());
    const idsHint = () => {
      const s = list();
      return s.length ? 'Valid source_id values: ' + s.slice(0, 12).map((x) => x.id + ' ("' + clipText(x.title, 40) + '")').join('; ') + (s.length > 12 ? '; …' : '') + '.' : 'The session has no sources yet.';
    };
    const getSource = (id) => list().find((s) => s.id === id) || null;
    async function pageText(source) {
      if (cache.has(source.id)) return cache.get(source.id);
      const text = String(await env.fetchText(source.url)).replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
      cache.set(source.id, text);
      return text;
    }
    const noSource = (id) => ({ ok: false, error: 'No source with id "' + id + '". ' + idsHint() + ' Use search_library with query "*" to list every source.' });
    const fetchFail = (source, e) => ({ ok: false, error: 'Could not fetch ' + source.url + ' (' + (e && e.message ? e.message : e) + '). The page may be offline or need a login. search_library still shows the highlights and notes saved for this source.' });

    const tools = [
      {
        name: 'search_library',
        description: 'Search the saved sources, highlights and notes of the current research session. Use query "*" to list every source. Returns source ids to use with the other tools.',
        parameters: { type: 'object', required: ['query'], additionalProperties: false, properties: {
          query: { type: 'string', minLength: 1, maxLength: 200, description: 'keywords to look for, or "*" for everything' },
          limit: { type: 'integer', minimum: 1, maximum: 15, description: 'maximum number of sources to return (default 6)' } } },
        async run(args) {
          const all = list();
          if (!all.length) return { ok: false, error: 'The session has no sources yet. Ask the user to add pages to the session first.' };
          const limit = args.limit || 6;
          const listAll = args.query.trim() === '*';
          const terms = listAll ? [] : words(args.query);
          if (!listAll && !terms.length) return { ok: false, error: 'The query "' + args.query + '" has no searchable words. Try a keyword such as "feeding ratio", or "*" to list everything.' };
          const scored = all.map((s) => {
            const dg = s.digest && s.digest.value ? [s.digest.value.summary, ...s.digest.value.key_claims, ...s.digest.value.tags].join(' ') : '';
            const fields = [['title', s.title, 3], ['site', [s.siteName, (s.authors || []).join(' ')].join(' '), 1], ['note', s.note, 2], ['digest', dg, 1]];
            let score = 0; const where = [];
            for (const [name, text, weight] of fields) {
              const w = new Set(words(text));
              const hit = terms.filter((t) => w.has(t) || [...w].some((x) => x.startsWith(t) || (t.length > 3 && t.startsWith(x) && x.length > 3))).length;
              if (hit) { score += hit * weight; where.push(name); }
            }
            const hl = s.highlights.map((h) => {
              const w = new Set(words(h.quote + ' ' + (h.note || '')));
              const hit = terms.filter((t) => w.has(t) || [...w].some((x) => x.startsWith(t))).length;
              return { h, hit };
            });
            const matched = listAll ? hl : hl.filter((x) => x.hit);
            score += matched.reduce((n, x) => n + x.hit * 2, 0);
            if (matched.length) where.push('highlights');
            return { s, score: listAll ? 1 : score, where, highlights: (listAll ? [] : matched).slice(0, 4).map((x) => ({ highlight_id: x.h.id, quote: clipText(x.h.quote, 300), note: clipText(x.h.note, 200) })) };
          }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score).slice(0, limit);
          if (!scored.length) return { ok: true, count: 0, results: [], hint: 'Nothing matched "' + args.query + '". Try fewer or different words, or query "*" to list every source (' + all.length + ' in this session).' };
          return { ok: true, count: scored.length, total_sources: all.length, results: scored.map((x) => ({
            source_id: x.s.id, title: x.s.title, site: x.s.siteName, authors: x.s.authors, published: x.s.published, url: x.s.url,
            matched_in: x.where, note: clipText(x.s.note, 200), highlights: x.highlights, highlight_count: x.s.highlights.length })) };
        },
      },
      {
        name: 'read_source',
        description: 'Fetch the readable text of one saved source. Long pages are returned in parts: use offset to read on.',
        parameters: { type: 'object', required: ['source_id'], additionalProperties: false, properties: {
          source_id: { type: 'string', minLength: 1, description: 'an id returned by search_library' },
          max_chars: { type: 'integer', minimum: 200, maximum: 12000, description: 'how many characters to return (default 4000)' },
          offset: { type: 'integer', minimum: 0, description: 'character position to start from (default 0)' } } },
        async run(args) {
          const source = getSource(args.source_id);
          if (!source) return noSource(args.source_id);
          let text;
          try { text = await pageText(source); } catch (e) { return fetchFail(source, e); }
          if (!text) return { ok: false, error: 'The page at ' + source.url + ' has no readable text (it may be a PDF, an image or a page that builds its content with scripts).' };
          const offset = args.offset || 0, max = args.max_chars || 4000;
          if (offset >= text.length) return { ok: false, error: 'offset ' + offset + ' is past the end of the page, which has ' + text.length + ' characters.' };
          const part = text.slice(offset, offset + max);
          return { ok: true, source_id: source.id, title: source.title, url: source.url, offset, returned_chars: part.length, total_chars: text.length, truncated: offset + part.length < text.length, text: part };
        },
      },
      {
        name: 'verify_quote',
        description: 'Check whether a quote really appears on a saved source\'s page. Always use this before presenting a quote as the source\'s own words.',
        parameters: { type: 'object', required: ['source_id', 'quote'], additionalProperties: false, properties: {
          source_id: { type: 'string', minLength: 1 },
          quote: { type: 'string', minLength: 8, maxLength: 1500, description: 'the exact words to look for' } } },
        async run(args) {
          const source = getSource(args.source_id);
          if (!source) return noSource(args.source_id);
          let text;
          try { text = await pageText(source); } catch (e) { return fetchFail(source, e); }
          const norm = normalizeText(text), q = normalizeText(args.quote);
          const m = findAnchor(norm, q, '', '');
          if (m && m.exact) return { ok: true, status: 'exact', matched_text: norm.slice(m.start, m.end), note: 'The quote appears word for word.' };
          if (m) return { ok: true, status: 'close', matched_text: norm.slice(m.start, m.end), note: 'The page says this instead; quote the matched_text, not your version.' };
          const lower = norm.toLowerCase(), at = lower.length === norm.length ? lower.indexOf(q.toLowerCase()) : -1;
          if (at >= 0) return { ok: true, status: 'close', matched_text: norm.slice(at, at + q.length), note: 'Only the capital letters differ; quote the matched_text.' };
          const near = closestPassage(norm, q);
          return { ok: true, status: 'not_found', closest_passage: near, note: near ? 'That quote is NOT on the page. The most similar passage is closest_passage; use it only if it says what you need.' : 'That quote is NOT on the page and nothing similar was found. Do not present it as a quote.' };
        },
      },
      {
        name: 'calculate',
        description: 'Evaluate an arithmetic expression exactly. Supports + - * / ^ ( ) and sqrt, abs, round(x, digits), floor, ceil, min, max. Write percentages as fractions (72/100).',
        parameters: { type: 'object', required: ['expression'], additionalProperties: false, properties: {
          expression: { type: 'string', minLength: 1, maxLength: 200, description: 'for example 800 * 72/100' } } },
        async run(args) {
          try {
            const result = evaluate(args.expression);
            return { ok: true, expression: args.expression, result: Number(result.toPrecision(12)) };
          } catch (e) { return { ok: false, error: e.message }; }
        },
      },
    ];
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    const describe = () => tools.map((t) => '- ' + t.name + ': ' + t.description + '\n  arguments (JSON Schema): ' + JSON.stringify(t.parameters)).join('\n');
    return { tools, byName, names: tools.map((t) => t.name), describe };
  }

  const api = { makeTools, evaluate };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Scrapbook = Object.assign(root.Scrapbook || {}, api);
})(typeof self !== 'undefined' ? self : globalThis);
