/*
 * Scrapbook — text anchoring.
 *
 * A highlight is stored as {quote, prefix, suffix} (whitespace-normalised text), not as DOM paths,
 * so it survives most page changes. The pure string functions at the top are unit-tested in Node;
 * the DOM functions below turn a document into a searchable text index and map ranges both ways.
 */
(function (root) {
  'use strict';

  /* ---------- pure string helpers ---------- */

  function isSpace(c) {
    return c === 32 || (c >= 9 && c <= 13) || c === 160 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) ||
      c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff;
  }

  /**
   * Collapse whitespace runs to a single space. `map[i]` is the index in `raw` of normalised char i;
   * `map[norm.length]` is raw.length (so the array always has norm.length + 1 entries).
   */
  function normalizeWithMap(raw) {
    const map = [];
    const out = [];
    let prevSpace = false;
    for (let i = 0; i < raw.length; i++) {
      if (isSpace(raw.charCodeAt(i))) {
        if (!prevSpace) { out.push(' '); map.push(i); prevSpace = true; }
      } else {
        out.push(raw[i]); map.push(i); prevSpace = false;
      }
    }
    map.push(raw.length);
    return { norm: out.join(''), map };
  }

  function normalizeText(s) {
    return normalizeWithMap(String(s == null ? '' : s)).norm.trim();
  }

  function commonSuffixLen(a, b) {
    let n = 0;
    while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++;
    return n;
  }

  function commonPrefixLen(a, b) {
    let n = 0;
    while (n < a.length && n < b.length && a[n] === b[n]) n++;
    return n;
  }

  function buildContext(norm, start, end, n) {
    n = n || 32;
    return { prefix: norm.slice(Math.max(0, start - n), start), suffix: norm.slice(end, end + n) };
  }

  function contextScore(norm, start, end, prefix, suffix) {
    let s = 0;
    if (prefix) s += commonSuffixLen(norm.slice(Math.max(0, start - prefix.length), start), prefix);
    if (suffix) s += commonPrefixLen(norm.slice(end, end + suffix.length), suffix);
    return s;
  }

  function allIndexes(hay, needle, cap) {
    const out = [];
    if (!needle) return out;
    let i = hay.indexOf(needle);
    while (i !== -1 && out.length < cap) { out.push(i); i = hay.indexOf(needle, i + 1); }
    return out;
  }

  /**
   * Find a stored highlight inside the page's normalised text.
   * Returns {start, end, exact, ambiguous} in normalised coordinates, or null (orphaned).
   */
  function findAnchor(norm, quote, prefix, suffix) {
    if (!quote) return null;
    prefix = prefix || ''; suffix = suffix || '';

    const occ = allIndexes(norm, quote, 500);
    if (occ.length) {
      let best = occ[0], bestScore = -1;
      for (const i of occ) {
        const sc = contextScore(norm, i, i + quote.length, prefix, suffix);
        if (sc > bestScore) { best = i; bestScore = sc; }
      }
      return { start: best, end: best + quote.length, exact: true, ambiguous: occ.length > 1 };
    }

    // Fuzzy: the text in the middle changed slightly, but its beginning and end are still there.
    if (quote.length >= 40) {
      const k = 20;
      const head = quote.slice(0, k), tail = quote.slice(-k);
      const heads = allIndexes(norm, head, 200), tails = allIndexes(norm, tail, 200);
      let best = null;
      for (const i of heads) {
        for (const j of tails) {
          const end = j + tail.length;
          const len = end - i;
          if (j < i || len < quote.length * 0.6 || len > quote.length * 1.6) continue;
          const sc = contextScore(norm, i, end, prefix, suffix) * 10 - Math.abs(len - quote.length);
          if (!best || sc > best.sc) best = { start: i, end, sc };
        }
      }
      if (best) return { start: best.start, end: best.end, exact: false, ambiguous: false };
    }
    return null;
  }

  /** Smallest index i in sorted `arr` with arr[i] >= x (arr.length if none). */
  function lowerBound(arr, x) {
    let lo = 0, hi = arr.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (arr[mid] < x) lo = mid + 1; else hi = mid;
    }
    return lo;
  }

  /** Convert raw [start,end) offsets to a trimmed normalised [start,end) using the map from normalizeWithMap. */
  function rawToNorm(norm, map, rawStart, rawEnd) {
    let s = lowerBound(map, rawStart);
    let e = lowerBound(map, rawEnd);
    if (e > norm.length) e = norm.length;
    while (s < e && norm[s] === ' ') s++;
    while (e > s && norm[e - 1] === ' ') e--;
    return e > s ? { start: s, end: e } : null;
  }

  /* ---------- DOM helpers ---------- */

  const BLOCK = new Set(['ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'BODY', 'BR', 'CAPTION', 'DD', 'DETAILS', 'DIALOG',
    'DIV', 'DL', 'DT', 'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
    'HEADER', 'HGROUP', 'HR', 'LI', 'MAIN', 'MENU', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'SUMMARY', 'TABLE', 'TBODY',
    'TD', 'TFOOT', 'TH', 'THEAD', 'TR', 'UL']);
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'SELECT', 'OPTION', 'TEMPLATE', 'IFRAME', 'OBJECT',
    'CANVAS', 'SVG', 'HEAD', 'TITLE', 'META', 'LINK']);

  function blockOf(node, rootEl, cache) {
    let el = node.parentNode;
    if (cache.has(el)) return cache.get(el);
    let cur = el;
    while (cur && cur !== rootEl && !(cur.nodeType === 1 && BLOCK.has(cur.tagName))) cur = cur.parentNode;
    cache.set(el, cur || rootEl);
    return cur || rootEl;
  }

  /** Build a searchable text index for a document. Our own UI host is excluded. */
  function buildIndex(doc) {
    const rootEl = doc.body || doc.documentElement;
    const walker = doc.createTreeWalker(rootEl, 1 | 4, {
      acceptNode(n) {
        if (n.nodeType === 1) {
          if (n.id === 'scrapbook-host') return 2; // REJECT: skip the whole subtree
          return SKIP.has(String(n.localName).toUpperCase()) ? 2 : 3; // 3 = SKIP node but descend
        }
        return n.nodeValue && n.nodeValue.length ? 1 : 3;
      },
    });
    const nodes = [];
    const cache = new Map();
    let raw = '';
    let prevBlock = null;
    let n;
    while ((n = walker.nextNode())) {
      const block = blockOf(n, rootEl, cache);
      if (nodes.length && block !== prevBlock) raw += ' ';
      const start = raw.length;
      raw += n.nodeValue;
      nodes.push({ node: n, start, end: raw.length });
      prevBlock = block;
    }
    const { norm, map } = normalizeWithMap(raw);
    return { doc, nodes, raw, norm, map };
  }

  /** DOM Range -> trimmed normalised offsets in index.norm (or null if the range holds no indexed text). */
  function rangeToNormOffsets(index, range) {
    let rawStart = -1, rawEnd = -1;
    for (const e of index.nodes) {
      const n = e.node;
      if (rawStart < 0 && range.comparePoint(n, n.nodeValue.length) >= 0) {
        rawStart = n === range.startContainer ? e.start + range.startOffset : e.start;
      }
      if (rawStart >= 0) {
        if (range.comparePoint(n, 0) > 0) break;
        rawEnd = n === range.endContainer ? e.start + range.endOffset : e.end;
      }
    }
    if (rawStart < 0 || rawEnd <= rawStart) return null;
    return rawToNorm(index.norm, index.map, rawStart, rawEnd);
  }

  /** Normalised [start,end) -> DOM Range (or null). */
  function normToRange(index, start, end) {
    if (end <= start || !index.nodes.length) return null;
    const rawStart = index.map[start];
    const rawEnd = index.map[end - 1] + 1;
    const nodes = index.nodes;
    // first node whose end is after rawStart
    let lo = 0, hi = nodes.length;
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (nodes[mid].end <= rawStart) lo = mid + 1; else hi = mid; }
    const si = lo;
    // last node whose start is before rawEnd
    lo = 0; hi = nodes.length;
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (nodes[mid].start < rawEnd) lo = mid + 1; else hi = mid; }
    const ei = lo - 1;
    if (si >= nodes.length || ei < 0 || si > ei) return null;
    const s = nodes[si], e = nodes[ei];
    const range = index.doc.createRange();
    try {
      range.setStart(s.node, Math.max(0, rawStart - s.start));
      range.setEnd(e.node, Math.min(e.node.nodeValue.length, rawEnd - e.start));
    } catch (err) { return null; }
    return range.collapsed ? null : range;
  }

  /** Locate a stored highlight in the current page. Returns a Range or null. */
  function resolveHighlight(index, h) {
    const hit = findAnchor(index.norm, h.quote, h.prefix, h.suffix);
    return hit ? normToRange(index, hit.start, hit.end) : null;
  }

  const api = {
    normalizeWithMap, normalizeText, buildContext, findAnchor, rawToNorm, lowerBound,
    buildIndex, rangeToNormOffsets, normToRange, resolveHighlight,
  };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Scrapbook = Object.assign(root.Scrapbook || {}, api);
})(typeof self !== 'undefined' ? self : globalThis);
