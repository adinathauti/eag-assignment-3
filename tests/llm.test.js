const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { validate, extractJson } = require('../lib/schema.js');
const { costUsd } = require('../lib/pricing.js');
const { SseParser, streamGemini, generateJson, LlmError } = require('../lib/llm.js');
const { DIGEST_SCHEMA, buildPrompt } = require('../lib/digest.js');

/* ---------- schema validator ---------- */

test('validate: accepts a matching value', () => {
  const r = validate(DIGEST_SCHEMA, { summary: 'A starter is a living culture of yeast and bacteria.', key_claims: ['Yeast makes it rise'], tags: ['sourdough', 'yeast'], follow_up_questions: ['How often to feed?'] });
  assert.deepEqual(r, { ok: true, errors: [] });
});

test('validate: reports every problem in plain English with a path', () => {
  const r = validate(DIGEST_SCHEMA, { summary: 'short', key_claims: [], tags: ['Sour Dough', 'ok'], extra: 1 });
  assert.equal(r.ok, false);
  const text = r.errors.join('\n');
  assert.match(text, /\$\.summary: must be at least 20 characters/);
  assert.match(text, /\$\.key_claims: needs at least 1 items/);
  assert.match(text, /\$\.tags\[0\]: must match pattern/);
  assert.match(text, /missing required property "follow_up_questions"/);
  assert.match(text, /unexpected property "extra"/);
});

test('validate: types, enums, ranges and nested arrays', () => {
  const schema = { type: 'object', properties: { n: { type: 'integer', minimum: 1, maximum: 5 }, c: { enum: ['a', 'b'] }, list: { type: 'array', items: { type: 'number' } }, flag: { type: ['boolean', 'null'] } } };
  assert.equal(validate(schema, { n: 3, c: 'a', list: [1, 2.5], flag: null }).ok, true);
  const bad = validate(schema, { n: 2.5, c: 'z', list: [1, 'x'], flag: 'no' }).errors.join('\n');
  assert.match(bad, /\$\.n: expected integer but got number/);
  assert.match(bad, /\$\.c: must be one of "a", "b"/);
  assert.match(bad, /\$\.list\[1\]: expected number but got string/);
  assert.match(bad, /\$\.flag: expected boolean or null/);
  assert.match(validate({ type: 'object' }, [1]).errors[0], /expected object but got array/);
});

test('extractJson: bare, fenced, and chatty replies; clear error otherwise', () => {
  assert.deepEqual(extractJson('{"a":1}'), { ok: true, value: { a: 1 } });
  assert.deepEqual(extractJson('```json\n{"a":1}\n```'), { ok: true, value: { a: 1 } });
  assert.deepEqual(extractJson('Sure! Here you go:\n{"a":{"b":2}}\nHope that helps'), { ok: true, value: { a: { b: 2 } } });
  const bad = extractJson('{"a":');
  assert.equal(bad.ok, false);
  assert.match(bad.error, /not valid JSON/);
  assert.match(extractJson('').error, /empty/);
});

test('costUsd: tokens x list price, unknown model -> null', () => {
  assert.equal(costUsd('gemini-3.1-flash-lite', { promptTokens: 1e6, outputTokens: 1e6 }), 0.25 + 1.5);
  assert.equal(costUsd('nope', { promptTokens: 1, outputTokens: 1 }), null);
});

/* ---------- SSE parser ---------- */

test('SseParser: events split across arbitrary chunk boundaries, CRLF and LF', () => {
  const p = new SseParser();
  const got = [];
  const stream = 'data: {"a":1}\r\n\r\ndata: {"b":2}\n\ndata: {"c":3}\r\n\r\n';
  for (let i = 0; i < stream.length; i += 3) got.push(...p.push(stream.slice(i, i + 3)));
  assert.deepEqual(got, ['{"a":1}', '{"b":2}', '{"c":3}']);
});

/* ---------- fake Gemini server ---------- */

function sseChunks(text, usage) {
  const parts = text.match(/[\s\S]{1,7}/g) || [''];
  return parts.map((t, i) => {
    const j = { candidates: [{ content: { role: 'model', parts: [{ text: t }] } }] };
    if (i === parts.length - 1) { j.candidates[0].finishReason = 'STOP'; j.usageMetadata = usage || { promptTokenCount: 100, candidatesTokenCount: 50, thoughtsTokenCount: 10, totalTokenCount: 160 }; }
    return 'data: ' + JSON.stringify(j) + '\r\n\r\n';
  });
}

/** handler(requestBody, n) -> {status?, text?} ; records requests. */
async function fakeGemini(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', async () => {
      const parsed = JSON.parse(body || '{}');
      requests.push({ url: req.url, headers: req.headers, body: parsed });
      const r = await handler(parsed, requests.length);
      if (r.status && r.status !== 200) { res.writeHead(r.status, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { code: r.status, message: r.message || 'boom' } })); }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const c of sseChunks(r.text, r.usage)) { res.write(c); await new Promise((ok) => setTimeout(ok, 2)); }
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { baseUrl: 'http://127.0.0.1:' + server.address().port, requests, close: () => server.close() };
}

const GOOD = JSON.stringify({ summary: 'A starter is a living culture of wild yeast and bacteria.', key_claims: ['Yeast makes it rise'], tags: ['sourdough'], follow_up_questions: ['How often should I feed it?'] });

test('streamGemini: streams text chunks in order, returns usage, sends the key in a header only', async () => {
  const fake = await fakeGemini(() => ({ text: 'Hello streaming world' }));
  const seen = [];
  const r = await streamGemini({ apiKey: 'KEY123', model: 'm1', baseUrl: fake.baseUrl, contents: [{ role: 'user', parts: [{ text: 'hi' }] }], onText: (c) => seen.push(c) });
  fake.close();
  assert.equal(r.text, 'Hello streaming world');
  assert.ok(seen.length > 1, 'arrived in several chunks');
  assert.equal(seen.join(''), 'Hello streaming world');
  assert.deepEqual(r.usage, { promptTokens: 100, outputTokens: 60, thoughtTokens: 10, totalTokens: 160 });
  assert.ok(r.firstTokenMs !== null && r.latencyMs >= r.firstTokenMs);
  assert.equal(fake.requests[0].headers['x-goog-api-key'], 'KEY123');
  assert.ok(!fake.requests[0].url.includes('KEY123'), 'key must not be in the URL');
  assert.match(fake.requests[0].url, /\/v1beta\/models\/m1:streamGenerateContent\?alt=sse$/);
});

test('generateJson: valid on the first try -> one attempt', async () => {
  const fake = await fakeGemini(() => ({ text: '```json\n' + GOOD + '\n```' }));
  const r = await generateJson({ apiKey: 'k', model: 'gemini-3.1-flash-lite', baseUrl: fake.baseUrl, schema: DIGEST_SCHEMA, prompt: 'digest' });
  fake.close();
  assert.equal(r.ok, true);
  assert.equal(r.attempts, 1);
  assert.equal(r.firstAttemptValid, true);
  assert.equal(r.value.tags[0], 'sourdough');
  assert.ok(r.costUsd > 0);
  assert.match(fake.requests[0].body.systemInstruction.parts[0].text, /JSON Schema/);
});

test('generateJson: invalid reply -> retries ONCE and the retry includes the validation error', async () => {
  const bad = JSON.stringify({ summary: 'A starter is a living culture of wild yeast and bacteria.', key_claims: ['x is a claim'], tags: ['Sour Dough'], follow_up_questions: ['Why is it sour?'] });
  const fake = await fakeGemini((body, n) => ({ text: n === 1 ? bad : GOOD }));
  const statuses = [];
  const r = await generateJson({ apiKey: 'k', model: 'm', baseUrl: fake.baseUrl, schema: DIGEST_SCHEMA, prompt: 'digest', onStatus: (s) => statuses.push(s.type) });
  fake.close();
  assert.equal(r.ok, true);
  assert.equal(r.attempts, 2);
  assert.equal(r.firstAttemptValid, false);
  assert.equal(fake.requests.length, 2);
  const turns = fake.requests[1].body.contents;
  assert.equal(turns.length, 3);
  assert.equal(turns[1].role, 'model');
  assert.match(turns[2].parts[0].text, /\$\.tags\[0\]: must match pattern/, 'the error message is sent back to the model');
  assert.deepEqual(statuses, ['retry']);
  assert.ok(r.usage.promptTokens === 200, 'usage is summed over both attempts');
});

test('generateJson: still invalid after the one retry -> ok:false with errors, never a third call', async () => {
  const fake = await fakeGemini(() => ({ text: 'I cannot do that, sorry.' }));
  const r = await generateJson({ apiKey: 'k', model: 'm', baseUrl: fake.baseUrl, schema: DIGEST_SCHEMA, prompt: 'digest' });
  fake.close();
  assert.equal(r.ok, false);
  assert.equal(r.attempts, 2);
  assert.equal(fake.requests.length, 2);
  assert.match(r.errors[0], /not valid JSON/);
});

test('generateJson: a content check() failure also triggers the retry', async () => {
  const fake = await fakeGemini((b, n) => ({ text: n === 1 ? '{"q":"made up"}' : '{"q":"real"}' }));
  const schema = { type: 'object', required: ['q'], properties: { q: { type: 'string' } } };
  const r = await generateJson({ apiKey: 'k', model: 'm', baseUrl: fake.baseUrl, schema, prompt: 'x', check: (v) => (v.q === 'real' ? null : 'q is not a quote from the page') });
  fake.close();
  assert.equal(r.ok, true);
  assert.equal(r.attempts, 2);
  assert.match(fake.requests[1].body.contents[2].parts[0].text, /not a quote from the page/);
});

test('errors: bad key, rate limit and overload are classified; transient ones back off and recover', async () => {
  let fake = await fakeGemini(() => ({ status: 400, message: 'API key not valid. Please pass a valid API key.' }));
  await assert.rejects(() => generateJson({ apiKey: 'bad', model: 'm', baseUrl: fake.baseUrl, schema: DIGEST_SCHEMA, prompt: 'x' }), (e) => e instanceof LlmError && e.kind === 'auth');
  fake.close();

  fake = await fakeGemini((b, n) => (n <= 2 ? { status: n === 1 ? 503 : 429, message: 'busy' } : { text: GOOD }));
  const waits = [];
  const r = await generateJson({ apiKey: 'k', model: 'm', baseUrl: fake.baseUrl, schema: DIGEST_SCHEMA, prompt: 'x', backoffMs: [5, 5, 5], onStatus: (s) => s.type === 'waiting' && waits.push(s.kind) });
  fake.close();
  assert.equal(r.ok, true);
  assert.equal(r.attempts, 1, 'a transient failure is not a validation retry');
  assert.deepEqual(waits, ['overloaded', 'rate']);
  assert.equal(r.transientRetries, 2);

  fake = await fakeGemini(() => ({ status: 503 }));
  await assert.rejects(() => generateJson({ apiKey: 'k', model: 'm', baseUrl: fake.baseUrl, schema: DIGEST_SCHEMA, prompt: 'x', backoffMs: [1, 1], transientRetries: 1 }), (e) => e.kind === 'overloaded');
  fake.close();
});

test('no key -> a helpful error before any network call', async () => {
  await assert.rejects(() => generateJson({ apiKey: '', model: 'm', schema: DIGEST_SCHEMA, prompt: 'x' }), /Add your Gemini key in Settings/);
});

test('buildPrompt: includes page text (truncated) and highlights with notes', () => {
  const p = buildPrompt({ title: 'T', url: 'http://x', text: 'a'.repeat(20000) }, [{ quote: 'q1', note: 'n1' }]);
  assert.ok(p.length < 13500);
  assert.match(p, /TITLE: T/);
  assert.match(p, /"q1" \(reader's note: n1\)/);
});
