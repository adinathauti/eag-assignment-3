/* Scrapbook — Gemini client: streaming, structured JSON, validation and one retry with the error message.
 *
 *   streamGemini()  one streamed request; calls onText(chunk) as text arrives
 *   generateJson()  streamed request -> parse -> validate against a schema; on failure ONE retry that includes the error text
 *
 * Works in the extension (side panel) and in Node (the eval harness); `fetch` and the base URL can be injected for tests.
 * The API key travels in the x-goog-api-key header, never in a URL. */
(function (root) {
  'use strict';

  const dep = (name, file) => (typeof module === 'object' && module.exports ? require(file) : root.Scrapbook)[name];
  const validate = dep('validate', './schema.js');
  const extractJson = dep('extractJson', './schema.js');
  const costUsd = dep('costUsd', './pricing.js');

  const DEFAULT_BASE = 'https://generativelanguage.googleapis.com';
  const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const sleep = (ms, signal) => new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(new LlmError('aborted', 'Stopped.'));
    const t = setTimeout(resolve, ms);
    if (signal) signal.addEventListener('abort', () => { clearTimeout(t); reject(new LlmError('aborted', 'Stopped.')); }, { once: true });
  });

  /** kind: auth | rate | overloaded | network | model | blocked | bad_request | aborted | http */
  class LlmError extends Error {
    constructor(kind, message, status) { super(message); this.name = 'LlmError'; this.kind = kind; this.status = status; }
  }
  const TRANSIENT = new Set(['rate', 'overloaded', 'network']);

  /** Incremental Server-Sent-Events parser: push() text chunks, get back the data payloads of completed events. */
  class SseParser {
    constructor() { this.buf = ''; }
    push(chunk) {
      this.buf += chunk;
      const out = [];
      let m;
      while ((m = /\r?\n\r?\n/.exec(this.buf))) {
        const block = this.buf.slice(0, m.index);
        this.buf = this.buf.slice(m.index + m[0].length);
        const data = block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
        if (data) out.push(data);
      }
      return out;
    }
    flush() { const rest = this.buf; this.buf = ''; return rest.startsWith('data:') ? [rest.slice(5).trim()] : []; }
  }

  function classify(status, bodyText) {
    let message = '';
    try { message = JSON.parse(bodyText).error.message || ''; } catch (e) { message = String(bodyText || '').slice(0, 200); }
    message = message.replace(/\s+/g, ' ').trim();
    if (status === 401 || status === 403 || (status === 400 && /api key/i.test(message))) {
      return new LlmError('auth', 'Google rejected the API key. Check it in Settings (' + (message || 'HTTP ' + status) + ').', status);
    }
    if (status === 404) return new LlmError('model', 'That model is not available for this key (' + (message || 'HTTP 404') + ').', status);
    if (status === 429) return new LlmError('rate', 'Rate limit reached (free keys allow only a few requests per minute). ' + message, status);
    if (status >= 500) return new LlmError('overloaded', 'Gemini is overloaded or down right now. ' + message, status);
    return new LlmError(status === 400 ? 'bad_request' : 'http', 'Gemini returned HTTP ' + status + '. ' + message, status);
  }

  function readUsage(u) {
    if (!u) return null;
    const promptTokens = u.promptTokenCount || 0;
    const outputTokens = (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0);
    return { promptTokens, outputTokens, thoughtTokens: u.thoughtsTokenCount || 0, totalTokens: u.totalTokenCount || promptTokens + outputTokens };
  }

  /**
   * One streamed request. `contents` is Gemini's chat format: [{role:'user'|'model', parts:[{text}]}].
   * @returns {Promise<{text, usage, firstTokenMs, latencyMs, finishReason}>}
   */
  async function streamGemini(opts) {
    const { apiKey, model, contents, system, jsonMode, temperature, signal, onText } = opts;
    const doFetch = opts.fetch || (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
    if (!apiKey) throw new LlmError('auth', 'No API key yet. Add your Gemini key in Settings.');
    if (!doFetch) throw new LlmError('network', 'fetch is not available here.');
    const body = { contents, generationConfig: {} };
    if (system) body.systemInstruction = { parts: [{ text: system }] };
    if (jsonMode) body.generationConfig.responseMimeType = 'application/json';
    if (temperature !== undefined) body.generationConfig.temperature = temperature;

    const url = (opts.baseUrl || DEFAULT_BASE) + '/v1beta/models/' + encodeURIComponent(model) + ':streamGenerateContent?alt=sse';
    const t0 = now();
    let res;
    try {
      res = await doFetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey }, body: JSON.stringify(body), signal });
    } catch (e) {
      if (signal && signal.aborted) throw new LlmError('aborted', 'Stopped.');
      throw new LlmError('network', 'Could not reach Gemini (' + (e.message || e) + ').');
    }
    if (!res.ok) throw classify(res.status, await res.text().catch(() => ''));

    let text = '', usage = null, finishReason = null, firstTokenMs = null, blocked = null;
    const parser = new SseParser();
    const handle = (data) => {
      let j;
      try { j = JSON.parse(data); } catch (e) { return; }
      if (j.error) throw classify(j.error.code || 500, JSON.stringify({ error: j.error }));
      if (j.promptFeedback && j.promptFeedback.blockReason) blocked = j.promptFeedback.blockReason;
      const u = readUsage(j.usageMetadata);
      if (u) usage = u;
      for (const c of j.candidates || []) {
        if (c.finishReason) finishReason = c.finishReason;
        for (const p of (c.content && c.content.parts) || []) {
          if (typeof p.text !== 'string' || p.thought) continue;
          if (firstTokenMs === null && p.text) firstTokenMs = now() - t0;
          text += p.text;
          if (onText && p.text) onText(p.text, text);
        }
      }
    };
    try {
      if (res.body && res.body.getReader) {
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          for (const d of parser.push(dec.decode(value, { stream: true }))) handle(d);
        }
        for (const d of parser.push(dec.decode())) handle(d);
      } else {
        for (const d of parser.push(await res.text())) handle(d);
      }
      for (const d of parser.flush()) handle(d);
    } catch (e) {
      if (e instanceof LlmError) throw e;
      if (signal && signal.aborted) throw new LlmError('aborted', 'Stopped.');
      throw new LlmError('network', 'The connection dropped mid-reply (' + (e.message || e) + ').');
    }
    if (blocked && !text) throw new LlmError('blocked', 'Gemini declined this request (' + blocked + ').');
    return { text, usage, firstTokenMs, latencyMs: now() - t0, finishReason };
  }

  const addUsage = (a, b) => (!a ? b : !b ? a : { promptTokens: a.promptTokens + b.promptTokens, outputTokens: a.outputTokens + b.outputTokens, thoughtTokens: a.thoughtTokens + b.thoughtTokens, totalTokens: a.totalTokens + b.totalTokens });

  /** One request, retried with a pause when Gemini is rate-limiting or overloaded. Counts the pauses so callers can report them. */
  async function streamWithBackoff(opts, stats) {
    const delays = opts.backoffMs || [2500, 7000, 15000];
    for (let i = 0; ; i++) {
      try { return await streamGemini(opts); } catch (e) {
        if (!(e instanceof LlmError) || !TRANSIENT.has(e.kind) || i >= (opts.transientRetries === undefined ? delays.length : opts.transientRetries)) throw e;
        stats.transientRetries++; stats.transientKinds.push(e.kind);
        if (opts.onStatus) opts.onStatus({ type: 'waiting', kind: e.kind, attempt: i + 1, delayMs: delays[Math.min(i, delays.length - 1)], message: e.message });
        if (opts.onReset) opts.onReset();
        await sleep(delays[Math.min(i, delays.length - 1)], opts.signal);
      }
    }
  }

  function schemaInstruction(schema) {
    return 'Reply with ONLY one JSON object (no markdown fences, no commentary) that follows this JSON Schema exactly:\n' + JSON.stringify(schema, null, 1);
  }

  /**
   * Ask for JSON that follows `schema`; validate the reply; if it fails, retry ONCE with the error message included.
   * Resolves with ok:true + value, or ok:false + errors. Throws LlmError only for transport problems (bad key, offline, …).
   * `check(value)` may return an extra problem string (e.g. "quote not found in the page") that is treated like a schema error.
   */
  async function generateJson(opts) {
    const { schema, prompt, check } = opts;
    const maxRetries = opts.maxRetries === undefined ? 1 : opts.maxRetries;
    const system = [opts.system, schemaInstruction(schema)].filter(Boolean).join('\n\n');
    // `contents` lets the agent pass its whole history; a plain `prompt` starts a fresh one-turn conversation.
    const contents = opts.contents ? opts.contents.slice() : [{ role: 'user', parts: [{ text: prompt }] }];
    const stats = { transientRetries: 0, transientKinds: [] };
    const result = { ok: false, value: null, attempts: 0, errors: [], firstAttemptValid: false, usage: null, latencyMs: 0, firstTokenMs: null, text: '', model: opts.model, ...stats };
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      result.attempts = attempt + 1;
      if (attempt > 0 && opts.onStatus) opts.onStatus({ type: 'retry', errors: result.errors });
      if (opts.onReset) opts.onReset(attempt);
      const r = await streamWithBackoff({ ...opts, system, contents, onReset: () => opts.onReset && opts.onReset(attempt) }, stats);
      result.text = r.text;
      result.usage = addUsage(result.usage, r.usage);
      result.latencyMs += r.latencyMs;
      if (attempt === 0) result.firstTokenMs = r.firstTokenMs;
      let errors;
      const parsed = extractJson(r.text);
      if (!parsed.ok) errors = [parsed.error];
      else {
        const v = validate(schema, parsed.value);
        errors = v.errors.slice();
        if (v.ok && check) { const extra = check(parsed.value); if (extra) errors.push(extra); }
        if (errors.length === 0) { result.ok = true; result.value = parsed.value; result.errors = []; if (attempt === 0) result.firstAttemptValid = true; break; }
      }
      result.errors = errors;
      if (r.finishReason === 'MAX_TOKENS') errors.push('The reply was cut off. Keep it shorter.');
      contents.push({ role: 'model', parts: [{ text: r.text || '(empty)' }] });
      contents.push({ role: 'user', parts: [{ text: 'That reply was not valid. Problems:\n- ' + errors.join('\n- ') + '\nReply again with ONLY the corrected JSON object.' }] });
    }
    result.transientRetries = stats.transientRetries; result.transientKinds = stats.transientKinds;
    result.costUsd = costUsd(opts.model, result.usage);
    return result;
  }

  const api = { LlmError, SseParser, streamGemini, generateJson, schemaInstruction, DEFAULT_BASE };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Scrapbook = Object.assign(root.Scrapbook || {}, api);
})(typeof self !== 'undefined' ? self : globalThis);
