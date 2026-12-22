/* Scrapbook agent — the loop.
 *
 * The model is called again and again. Every call carries the WHOLE conversation so far:
 *   question -> model reply (thought + tool call) -> tool result -> model reply -> tool result -> … -> final_answer
 * Each reply is a JSON object checked against a schema (with the one-retry-with-the-error rule from lib/llm.js).
 * Tool arguments are checked against each tool's own schema; a bad call comes back as a tool error the model can read and fix.
 * onEvent() receives every step so the UI (and the log writer) can show the whole chain, not just the answer. */
(function (root) {
  'use strict';

  const dep = (name, file) => (typeof module === 'object' && module.exports ? require(file) : root.Scrapbook)[name];
  const generateJson = dep('generateJson', './llm.js');
  const validate = dep('validate', './schema.js');
  const costUsd = dep('costUsd', './pricing.js');

  const FINAL = 'final_answer';
  const FINAL_PARAMS = {
    type: 'object', required: ['answer', 'citations'], additionalProperties: false,
    properties: {
      answer: { type: 'string', minLength: 3, maxLength: 2500, description: 'the answer for the user, in plain language' },
      citations: { type: 'array', maxItems: 8, description: 'quotes that support the answer; each must have been checked with verify_quote', items: {
        type: 'object', required: ['source_id', 'quote'], additionalProperties: false, properties: { source_id: { type: 'string', minLength: 1 }, quote: { type: 'string', minLength: 8 } } } },
      proposed_highlights: { type: 'array', maxItems: 6, description: 'optional: passages the user may want to highlight', items: {
        type: 'object', required: ['source_id', 'quote'], additionalProperties: false, properties: { source_id: { type: 'string', minLength: 1 }, quote: { type: 'string', minLength: 8 }, note: { type: 'string', maxLength: 300 } } } },
    },
  };

  const stepSchema = (names) => ({
    type: 'object', required: ['thought', 'tool', 'args'], additionalProperties: false,
    properties: {
      thought: { type: 'string', minLength: 3, maxLength: 700, description: 'one or two sentences: what you know and why you are taking this step' },
      tool: { enum: [...names, FINAL] },
      args: { type: 'object', description: 'the arguments for the tool' },
    },
  });

  function systemPrompt(toolbox, sessionName, sourceCount) {
    return [
      'You are the research agent inside Scrapbook, a tool where the user collects web pages, highlights and notes into a research session.',
      'The user\'s session is "' + sessionName + '" with ' + sourceCount + ' saved sources. You can only learn about them through your tools.',
      '',
      'On every turn reply with ONE JSON object: {"thought": "...", "tool": "<tool name>", "args": {...}}.',
      'After each tool call you will receive its result and may call another tool. When you can answer, use the tool "' + FINAL + '".',
      '',
      'TOOLS',
      toolbox.describe(),
      '- ' + FINAL + ': finish. arguments (JSON Schema): ' + JSON.stringify(FINAL_PARAMS),
      '',
      'RULES',
      '- Do not guess what a source says. Read it (read_source) or search for it first.',
      '- Never put a quote in your answer or citations unless verify_quote returned "exact" or "close" for it. If it returned "close", use the matched_text. If it returned "not_found", do not use it.',
      '- Use calculate for every calculation, one simple expression per call (for example 800 * 72/100), and use its results in your answer. Do not do arithmetic in your head.',
      '- If the user quotes or paraphrases something and asks whether a source says it, find the likely source with search_library, read it, and call verify_quote with the user\'s own wording before you answer. Search with different words if the first search finds nothing.',
      '- If a tool returns an error, read the message and fix the call. Do not repeat a call that already failed or succeeded.',
      '- One tool call per turn. Be efficient: stop as soon as you can answer.',
    ].join('\n');
  }

  const clip = (s, n) => (s.length > n ? s.slice(0, n) + '… [cut: ' + (s.length - n) + ' more characters]' : s);
  const sameCall = (a, b) => a.tool === b.tool && JSON.stringify(a.args) === JSON.stringify(b.args);
  const addUsage = (a, b) => (!b ? a : !a ? { ...b } : { promptTokens: a.promptTokens + b.promptTokens, outputTokens: a.outputTokens + b.outputTokens, totalTokens: a.totalTokens + b.totalTokens });

  /**
   * opts: { question, toolbox, sessionName, sourceCount, apiKey, model, baseUrl, fetch, signal, maxSteps, onEvent }
   * Resolves { ok, final, steps, contents, usage, costUsd, latencyMs, stopped, system }.
   */
  async function runAgent(opts) {
    const { question, toolbox, maxSteps = 8, signal } = opts;
    const emit = (e) => { if (opts.onEvent) opts.onEvent(e); };
    const system = systemPrompt(toolbox, opts.sessionName || 'Research', opts.sourceCount || 0);
    const schema = stepSchema(toolbox.names);
    const contents = [{ role: 'user', parts: [{ text: 'QUESTION: ' + question }] }];
    const run = { ok: false, final: null, steps: [], contents, usage: null, latencyMs: 0, stopped: null, system, question, model: opts.model };
    const history = [];

    for (let n = 1; n <= maxSteps; n++) {
      if (signal && signal.aborted) { run.stopped = 'aborted'; emit({ type: 'stopped', reason: 'Stopped.' }); break; }
      emit({ type: 'step', n });
      let r;
      try {
        r = await generateJson({
          apiKey: opts.apiKey, model: opts.model, baseUrl: opts.baseUrl, fetch: opts.fetch, signal, backoffMs: opts.backoffMs, transientRetries: opts.transientRetries,
          system, contents, schema,
          onText: (chunk, full) => emit({ type: 'stream', n, text: full }),
          onReset: () => emit({ type: 'stream', n, text: '' }),
          onStatus: (s) => emit({ ...s, phase: s.type, type: 'status', n }),
        });
      } catch (e) {
        run.stopped = e && e.kind === 'aborted' ? 'aborted' : 'error';
        run.error = String((e && e.message) || e);
        emit({ type: run.stopped === 'aborted' ? 'stopped' : 'error', reason: run.error });
        break;
      }
      run.usage = addUsage(run.usage, r.usage); run.latencyMs += r.latencyMs;
      if (!r.ok) {
        run.stopped = 'invalid'; run.error = 'The model did not return a valid step after one retry: ' + r.errors.join('; ');
        run.steps.push({ n, invalid: true, errors: r.errors, text: r.text, attempts: r.attempts, usage: r.usage, latencyMs: r.latencyMs, model: opts.model });
        emit({ type: 'error', reason: run.error });
        break;
      }
      const { thought, tool, args } = r.value;
      const step = { n, thought, tool, args, attempts: r.attempts, usage: r.usage, latencyMs: r.latencyMs, firstTokenMs: r.firstTokenMs, model: opts.model };
      run.steps.push(step);
      contents.push({ role: 'model', parts: [{ text: JSON.stringify(r.value) }] });
      emit({ type: 'model', n, step });

      /* ---- finish ---- */
      if (tool === FINAL) {
        const v = validate(FINAL_PARAMS, args);
        if (!v.ok) {
          step.result = { ok: false, error: 'Invalid final_answer arguments: ' + v.errors.join('; ') + '. Expected: ' + JSON.stringify(FINAL_PARAMS) };
          emit({ type: 'tool', n, step });
          contents.push({ role: 'user', parts: [{ text: 'TOOL RESULT from ' + FINAL + ':\n' + JSON.stringify(step.result) + '\nFix the arguments and call final_answer again.' }] });
          history.push(step);
          continue;
        }
        const verifier = toolbox.byName.verify_quote;
        const check = async (item) => {
          try { const res = await verifier.run({ source_id: item.source_id, quote: item.quote }); return res.ok ? res.status : 'error'; } catch (e) { return 'error'; }
        };
        const citations = [];
        for (const c of args.citations) citations.push({ ...c, status: await check(c) });
        const proposed = [];
        for (const p of args.proposed_highlights || []) proposed.push({ ...p, status: await check(p) });
        run.final = { answer: args.answer, citations, proposed_highlights: proposed };
        run.ok = true;
        step.final = true;
        emit({ type: 'final', n, final: run.final, step });
        break;
      }

      /* ---- run a tool ---- */
      const def = toolbox.byName[tool];
      const t0 = Date.now();
      let result;
      const v = validate(def.parameters, args);
      if (!v.ok) result = { ok: false, error: 'Invalid arguments for ' + tool + ': ' + v.errors.join('; ') + '. Expected: ' + JSON.stringify(def.parameters) };
      else if (history.some((h) => sameCall(h, step) && h.result && h.result.ok)) result = { ok: false, error: 'You already made exactly this call and it worked. Use its earlier result, make a different call, or call ' + FINAL + '.' };
      else { try { result = await def.run(args); } catch (e) { result = { ok: false, error: tool + ' crashed: ' + (e && e.message ? e.message : e) }; } }
      step.result = result; step.toolMs = Date.now() - t0;
      history.push(step);
      emit({ type: 'tool', n, step });
      contents.push({ role: 'user', parts: [{ text: 'TOOL RESULT from ' + tool + ':\n' + clip(JSON.stringify(result), 6000) + '\n\nNow call the next tool, or ' + FINAL + ' if you can answer.' }] });
    }

    if (!run.ok && !run.stopped) { run.stopped = 'limit'; run.error = 'Stopped after ' + maxSteps + ' steps without a final answer.'; emit({ type: 'limit', reason: run.error }); }
    run.costUsd = costUsd(opts.model, run.usage);
    emit({ type: 'done', run });
    return run;
  }

  const api = { runAgent, systemPrompt, stepSchema, FINAL_PARAMS, FINAL_TOOL: FINAL };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Scrapbook = Object.assign(root.Scrapbook || {}, api);
})(typeof self !== 'undefined' ? self : globalThis);
