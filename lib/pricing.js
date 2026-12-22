/* Scrapbook — Gemini price table (USD per 1M tokens, paid tier list prices).
 * Free-tier keys are not billed. These prices are used to show a *notional* cost, so a number exists to compare models.
 * Source: Google AI Studio pricing page, checked 2026-12-21. Gemini 3.x Flash prices double on 2027-01-01. */
(function (root) {
  'use strict';

  const PRICES = {
    'gemini-3.8-flash': { in: 0.75, out: 3.75 },
    'gemini-3.6-flash': { in: 0.75, out: 3.75 },
    'gemini-3.5-flash': { in: 0.75, out: 3.75 },
    'gemini-3-flash-preview': { in: 0.50, out: 3.00 },
    'gemini-3.5-flash-lite': { in: 0.30, out: 2.50 },
    'gemini-3.1-flash-lite': { in: 0.25, out: 1.50 },
    'gemini-2.5-flash-lite': { in: 0.10, out: 0.40 },
  };

  /** usage = {promptTokens, outputTokens} (outputTokens includes any "thinking" tokens, which are billed as output). */
  function costUsd(model, usage) {
    const p = PRICES[model];
    if (!p || !usage) return null;
    return ((usage.promptTokens || 0) * p.in + (usage.outputTokens || 0) * p.out) / 1e6;
  }

  const api = { PRICES, costUsd };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Scrapbook = Object.assign(root.Scrapbook || {}, api);
})(typeof self !== 'undefined' ? self : globalThis);
