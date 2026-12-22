/* Scrapbook — URL helpers. Works as a classic script (extension) and as a CommonJS module (tests). */
(function (root) {
  'use strict';

  const TRACKING = /^(utm_[a-z0-9_]*|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid|igshid|yclid|_hsenc|_hsmi|ref_src|spm)$/i;

  function parse(url) {
    try { return new URL(url); } catch (e) { return null; }
  }

  /** Remove the #fragment and known tracking parameters. Keeps everything else as-is. */
  function cleanUrl(url) {
    const u = parse(url);
    if (!u) return String(url || '').trim();
    u.hash = '';
    const keep = [];
    for (const [k, v] of u.searchParams.entries()) if (!TRACKING.test(k)) keep.push([k, v]);
    u.search = keep.length ? new URLSearchParams(keep).toString() : '';
    return u.toString();
  }

  /** Canonical form used to decide "is this the same page". */
  function normalizeUrl(url) {
    const u = parse(cleanUrl(url));
    if (!u) return String(url || '').trim();
    const params = [...u.searchParams.entries()];
    params.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    u.search = params.length ? new URLSearchParams(params).toString() : '';
    if (u.pathname.length > 1) u.pathname = u.pathname.replace(/\/+$/, '') || '/';
    return u.toString();
  }

  /** Looser key for duplicate-tab detection: ignores www., http vs https, #fragment, tracking params. */
  function dedupeKey(url) {
    const n = normalizeUrl(url);
    const u = parse(n);
    if (!u) return n;
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      return u.host.replace(/^www\./, '') + u.pathname + u.search;
    }
    return u.toString();
  }

  function domainOf(url) {
    const u = parse(url);
    if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:')) return '';
    return u.hostname.replace(/^www\./, '');
  }

  /** Pages we can store as sources (and reopen later). */
  function isCapturable(url) {
    const u = parse(url);
    return !!u && (u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'file:');
  }

  /** Pages where a content script can run and paint highlights. */
  function isHighlightable(url) {
    const u = parse(url);
    if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:' && u.protocol !== 'file:')) return false;
    if (u.hostname === 'chromewebstore.google.com') return false;
    if (u.hostname === 'chrome.google.com' && u.pathname.startsWith('/webstore')) return false;
    if (/\.pdf$/i.test(u.pathname)) return false; // Chrome's PDF viewer blocks content scripts
    return true;
  }

  const api = { cleanUrl, normalizeUrl, dedupeKey, domainOf, isCapturable, isHighlightable };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Scrapbook = Object.assign(root.Scrapbook || {}, api);
})(typeof self !== 'undefined' ? self : globalThis);
