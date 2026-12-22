/* Scrapbook agent — turn a finished run into a readable Markdown log (the "LLM log" of the conversation, tool calls and results). */
(function (root) {
  'use strict';

  const fence = (lang, text) => '```' + lang + '\n' + text + '\n```';
  const j = (v) => JSON.stringify(v, null, 2);
  const secs = (ms) => (ms / 1000).toFixed(1) + ' s';

  function toMarkdown(run, meta) {
    meta = meta || {};
    const L = [];
    L.push('# Agent run: ' + run.question, '');
    L.push('| | |', '|---|---|');
    L.push('| Model | `' + run.model + '` |');
    if (meta.date) L.push('| Date | ' + meta.date + ' |');
    if (meta.session) L.push('| Session | ' + meta.session + ' |');
    L.push('| Steps | ' + run.steps.length + ' |');
    L.push('| Tools used | ' + ([...new Set(run.steps.map((s) => s.tool).filter((t) => t && t !== 'final_answer'))].map((t) => '`' + t + '`').join(', ') || 'none') + ' |');
    if (run.usage) L.push('| Tokens | ' + run.usage.promptTokens + ' in / ' + run.usage.outputTokens + ' out |');
    if (run.costUsd !== null && run.costUsd !== undefined) L.push('| Notional cost | $' + run.costUsd.toFixed(5) + ' (free-tier key: nothing billed) |');
    L.push('| Model time | ' + secs(run.latencyMs) + ' |');
    L.push('| Outcome | ' + (run.ok ? 'final answer' : 'stopped: ' + (run.error || run.stopped)) + ' |', '');
    L.push('<details><summary>System prompt (sent with every call)</summary>', '', fence('text', run.system), '', '</details>', '');
    L.push('## Query 1 (user)', '', fence('text', run.question), '');
    for (const s of run.steps) {
      L.push('## Step ' + s.n, '');
      if (s.invalid) { L.push('**LLM response (invalid after one retry)**', '', fence('text', s.text || ''), '', 'Validation errors: ' + s.errors.join('; '), ''); continue; }
      L.push('**LLM response** (' + s.model + ', ' + s.attempts + ' attempt' + (s.attempts === 1 ? '' : 's') + ', ' + secs(s.latencyMs) + (s.usage ? ', ' + s.usage.promptTokens + ' tokens in / ' + s.usage.outputTokens + ' out' : '') + ')', '');
      L.push('> ' + s.thought, '');
      L.push('**Tool call:** `' + s.tool + '`', '', fence('json', j(s.args)), '');
      if (s.tool !== 'final_answer' || s.result) {
        const r = s.result;
        L.push('**Tool result' + (r && r.ok === false ? ' (error)' : '') + ':**', '', fence('json', j(r)), '');
      }
    }
    if (run.final) {
      L.push('## Final answer', '', run.final.answer, '');
      if (run.final.citations.length) {
        L.push('**Citations** (each re-checked against the page after the agent finished)', '');
        run.final.citations.forEach((c) => L.push('- ' + (c.status === 'exact' || c.status === 'close' ? '✓' : '⚠ ' + c.status) + ' `' + c.source_id + '`: "' + c.quote + '"'));
        L.push('');
      }
      if (run.final.proposed_highlights.length) {
        L.push('**Proposed highlights** (nothing is added until the user clicks)', '');
        run.final.proposed_highlights.forEach((c) => L.push('- ' + (c.status === 'exact' || c.status === 'close' ? '✓' : '⚠ ' + c.status) + ' `' + c.source_id + '`: "' + c.quote + '"' + (c.note ? ' — ' + c.note : '')));
        L.push('');
      }
    } else if (run.error) {
      L.push('## Stopped', '', run.error, '');
    }
    return L.join('\n');
  }

  const api = { toMarkdown };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Scrapbook = Object.assign(root.Scrapbook || {}, api);
})(typeof self !== 'undefined' ? self : globalThis);
