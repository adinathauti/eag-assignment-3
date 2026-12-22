/* Scrapbook — tab triage: duplicate detection and grouping by domain (pure functions over chrome.tabs.Tab-like objects). */
(function (root) {
  'use strict';
  const U = typeof require === 'function' ? require('./urlnorm') : root.Scrapbook;

  /**
   * Groups of tabs that point at the same page. In each group we keep one tab (pinned > active > leftmost)
   * and propose closing the rest; pinned tabs are never proposed for closing.
   */
  function findDuplicates(tabs) {
    const byKey = new Map();
    for (const t of tabs) {
      if (!t.url || !U.isCapturable(t.url)) continue;
      const key = U.dedupeKey(t.url);
      if (!byKey.has(key)) byKey.set(key, []);
      byKey.get(key).push(t);
    }
    const out = [];
    for (const [key, group] of byKey) {
      if (group.length < 2) continue;
      const ranked = group.slice().sort((a, b) => {
        if (!!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1;
        if (!!a.active !== !!b.active) return a.active ? -1 : 1;
        return a.index - b.index;
      });
      const keep = ranked[0];
      const remove = ranked.slice(1).filter((t) => !t.pinned);
      if (remove.length) out.push({ key, keep, remove });
    }
    return out;
  }

  /** Ungrouped, unpinned web tabs bucketed by domain; only domains with at least `minSize` tabs. */
  function groupByDomain(tabs, minSize) {
    minSize = minSize || 2;
    const byDomain = new Map();
    for (const t of tabs) {
      if (t.pinned || (t.groupId !== undefined && t.groupId !== -1)) continue;
      const d = U.domainOf(t.url || '');
      if (!d) continue;
      if (!byDomain.has(d)) byDomain.set(d, []);
      byDomain.get(d).push(t);
    }
    return [...byDomain.entries()]
      .filter(([, list]) => list.length >= minSize)
      .map(([domain, list]) => ({ domain, tabs: list }))
      .sort((a, b) => b.tabs.length - a.tabs.length || (a.domain < b.domain ? -1 : 1));
  }

  function summarize(tabs) {
    const dups = findDuplicates(tabs);
    return {
      total: tabs.length,
      capturable: tabs.filter((t) => t.url && U.isCapturable(t.url)).length,
      duplicateTabs: dups.reduce((n, g) => n + g.remove.length, 0),
      groupableDomains: groupByDomain(tabs).length,
    };
  }

  const api = { findDuplicates, groupByDomain, summarize };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Scrapbook = Object.assign(root.Scrapbook || {}, api);
})(typeof self !== 'undefined' ? self : globalThis);
