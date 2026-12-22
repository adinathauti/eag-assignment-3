/* Scrapbook — "Digest this page": the schema, the prompt, and a thin wrapper around generateJson(). */
(function (root) {
  'use strict';

  const dep = (name, file) => (typeof module === 'object' && module.exports ? require(file) : root.Scrapbook)[name];

  const MAX_PAGE_CHARS = 12000;

  const DIGEST_SCHEMA = {
    type: 'object',
    required: ['summary', 'key_claims', 'tags', 'follow_up_questions'],
    additionalProperties: false,
    properties: {
      summary: { type: 'string', minLength: 20, maxLength: 600, description: '2-3 sentence summary of the page' },
      key_claims: { type: 'array', minItems: 1, maxItems: 5, items: { type: 'string', minLength: 5, maxLength: 300 }, description: 'the main claims the page makes, one sentence each' },
      tags: { type: 'array', minItems: 1, maxItems: 6, items: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]*$', maxLength: 30 }, description: 'lowercase keywords; letters, digits and hyphens only, no spaces' },
      follow_up_questions: { type: 'array', minItems: 1, maxItems: 3, items: { type: 'string', minLength: 5, maxLength: 200 }, description: 'questions this page leaves unanswered' },
    },
  };

  const SYSTEM = 'You are a careful research assistant inside a note-taking tool. Use only the page text you are given. Do not invent facts that are not on the page.';

  /** page = {title, url, text}; highlights = [{quote, note}] */
  function buildPrompt(page, highlights) {
    const text = String(page.text || '').slice(0, MAX_PAGE_CHARS);
    const lines = ['Digest this web page for a research scrapbook.', '', 'TITLE: ' + (page.title || '(untitled)'), 'URL: ' + (page.url || ''), '', 'PAGE TEXT:', text];
    if (highlights && highlights.length) {
      lines.push('', 'THE READER HIGHLIGHTED THESE PASSAGES (pay extra attention to them):');
      highlights.slice(0, 12).forEach((h, i) => lines.push((i + 1) + '. "' + String(h.quote).slice(0, 400) + '"' + (h.note ? ' (reader\'s note: ' + String(h.note).slice(0, 200) + ')' : '')));
    }
    return lines.join('\n');
  }

  /** Run a digest. opts: {apiKey, model, page, highlights, onText, onStatus, onReset, signal, fetch, baseUrl}. */
  async function digestPage(opts) {
    const generateJson = dep('generateJson', './llm.js');
    const r = await generateJson({ ...opts, schema: DIGEST_SCHEMA, system: SYSTEM, prompt: buildPrompt(opts.page, opts.highlights) });
    return r;
  }

  const api = { DIGEST_SCHEMA, MAX_PAGE_CHARS, buildPrompt, digestPage };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Scrapbook = Object.assign(root.Scrapbook || {}, api);
})(typeof self !== 'undefined' ? self : globalThis);
