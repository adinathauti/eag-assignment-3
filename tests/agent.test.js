const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { runAgent } = require('../lib/agent.js');
const { toMarkdown } = require('../lib/agentlog.js');

/** A fake Gemini that plays back a script: each entry is the text the model "says" for that request (or {status}). */
async function scripted(script) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      requests.push(JSON.parse(body));
      const entry = script[Math.min(requests.length, script.length) - 1];
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const text = typeof entry === 'string' ? entry : JSON.stringify(entry);
      const half = Math.ceil(text.length / 2);
      for (const [i, part] of [text.slice(0, half), text.slice(half)].entries()) {
        const j = { candidates: [{ content: { parts: [{ text: part }] } }] };
        if (i === 1) j.usageMetadata = { promptTokenCount: 100 * requests.length, candidatesTokenCount: 20, totalTokenCount: 100 * requests.length + 20 };
        res.write('data: ' + JSON.stringify(j) + '\r\n\r\n');
      }
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { baseUrl: 'http://127.0.0.1:' + server.address().port, requests, close: () => server.close() };
}

const step = (tool, args, thought = 'working on it') => ({ thought, tool, args });
async function setup(script, extra = {}) {
  const { fixtureToolbox, SESSION_NAME } = await import('../examples/library.mjs');
  const env = fixtureToolbox();
  const fake = await scripted(script);
  const events = [];
  const run = await runAgent({ question: extra.question || 'test question', toolbox: env.toolbox, sessionName: SESSION_NAME, sourceCount: env.sourceCount,
    apiKey: 'k', model: 'gemini-3.1-flash-lite', baseUrl: fake.baseUrl, onEvent: (e) => events.push(e), backoffMs: [1, 1], ...extra });
  fake.close();
  const id = (part) => Object.values(env.state.sources).find((s) => s.url.includes(part)).id;
  return { run, fake, events, id };
}

test('the loop sends the WHOLE history on every call: question, reply, tool result, reply, tool result …', async () => {
  const script = [
    step('search_library', { query: 'hydration' }),
    step('calculate', { expression: '800 * 72/100' }),
    step('final_answer', { answer: 'You need 576 g of water.', citations: [] }),
  ];
  const { run, fake, events } = await setup(script, { question: 'How much water for 800 g flour at 72%?' });
  assert.equal(run.ok, true);
  assert.equal(fake.requests.length, 3);
  const lens = fake.requests.map((r) => r.contents.length);
  assert.deepEqual(lens, [1, 3, 5], 'each call carries everything before it');
  const third = fake.requests[2].contents;
  assert.deepEqual(third.map((c) => c.role), ['user', 'model', 'user', 'model', 'user']);
  assert.match(third[0].parts[0].text, /QUESTION: How much water/);
  assert.match(third[1].parts[0].text, /search_library/);
  assert.match(third[2].parts[0].text, /TOOL RESULT from search_library/);
  assert.match(third[4].parts[0].text, /"result":576/);
  assert.match(fake.requests[0].systemInstruction.parts[0].text, /search_library[\s\S]*read_source[\s\S]*verify_quote[\s\S]*calculate/);
  assert.deepEqual(events.filter((e) => ['step', 'model', 'tool', 'final'].includes(e.type)).map((e) => e.type + e.n), ['step1', 'model1', 'tool1', 'step2', 'model2', 'tool2', 'step3', 'model3', 'final3']);
  assert.ok(events.some((e) => e.type === 'stream' && e.text.length > 0), 'reply text streams while it arrives');
  assert.equal(run.usage.promptTokens, 100 + 200 + 300);
});

test('citations are re-verified after the final answer; invented quotes are flagged', async () => {
  const { fixtureToolbox } = await import('../examples/library.mjs');
  const env = fixtureToolbox();
  const id = Object.values(env.state.sources).find((s) => s.url.includes('feeding-ratios')).id;
  const fake = await scripted([step('final_answer', {
    answer: 'A 1:5:5 feed takes eight to twelve hours.',
    citations: [{ source_id: id, quote: 'a 1:5:5 feed can take eight to twelve.' }, { source_id: id, quote: 'A 1:5:5 feed always takes ten hours exactly.' }, { source_id: 'ghost', quote: 'something that was never saved' }],
    proposed_highlights: [{ source_id: id, quote: 'Discarding keeps it manageable', note: 'why discard' }] })]);
  const run = await runAgent({ question: 'q', toolbox: env.toolbox, sessionName: 's', sourceCount: 9, apiKey: 'k', model: 'm', baseUrl: fake.baseUrl });
  fake.close();
  assert.equal(run.ok, true);
  assert.deepEqual(run.final.citations.map((c) => c.status), ['exact', 'not_found', 'error']);
  assert.equal(run.final.proposed_highlights[0].status, 'exact');
});

test('a tool call with bad arguments comes back as a readable tool error and the agent recovers', async () => {
  const { run, fake } = await setup([
    step('calculate', { expr: '1+1' }),
    step('calculate', { expression: '1+1' }),
    step('final_answer', { answer: 'It is 2.', citations: [] }),
  ]);
  assert.equal(run.ok, true);
  const first = run.steps[0].result;
  assert.equal(first.ok, false);
  assert.match(first.error, /Invalid arguments for calculate: .*missing required property "expression".*unexpected property "expr"/);
  assert.match(fake.requests[1].contents[2].parts[0].text, /Invalid arguments for calculate/);
  assert.equal(run.steps[1].result.result, 2);
});

test('an unknown tool name fails the step schema, so the model is asked once more with the error', async () => {
  const { run, fake } = await setup([
    step('browse_the_web', { url: 'x' }),
    step('final_answer', { answer: 'ok then', citations: [] }),
  ]);
  assert.equal(run.ok, true);
  assert.equal(run.steps[0].attempts, 2);
  assert.match(fake.requests[1].contents[2].parts[0].text, /\$\.tool: must be one of "search_library"/);
});

test('a reply that is not valid after the one retry stops the run with a clear reason', async () => {
  const { run } = await setup(['I think I should just answer.', 'Still no JSON, sorry.']);
  assert.equal(run.ok, false);
  assert.equal(run.stopped, 'invalid');
  assert.match(run.error, /did not return a valid step after one retry/);
  assert.equal(run.steps[0].invalid, true);
});

test('the step cap stops a run that never finishes, and repeating a successful call is refused', async () => {
  const same = step('calculate', { expression: '1+1' });
  const { run, events } = await setup([same, same, same, same], { maxSteps: 3 });
  assert.equal(run.ok, false);
  assert.equal(run.stopped, 'limit');
  assert.match(run.steps[1].result.error, /already made exactly this call/);
  assert.ok(events.some((e) => e.type === 'limit'));
  assert.equal(run.steps.length, 3);
});

test('stopping mid-run (abort) ends the loop cleanly', async () => {
  const ctrl = new AbortController();
  const { run } = await setup([step('calculate', { expression: '1+1' }), step('calculate', { expression: '2+2' })], { signal: ctrl.signal, onEvent: (e) => { if (e.type === 'tool') ctrl.abort(); } });
  assert.equal(run.ok, false);
  assert.equal(run.stopped, 'aborted');
});

test('the Markdown log lists question, each step, tool call, result and the final answer', async () => {
  const { run } = await setup([step('calculate', { expression: '800*72/100' }, 'Water is flour times hydration.'), step('final_answer', { answer: '576 g of water.', citations: [] })], { question: 'Water for 800 g at 72%?' });
  const md = toMarkdown(run, { date: '2026-12-21', session: 'S' });
  assert.match(md, /^# Agent run: Water for 800 g at 72%\?/);
  assert.match(md, /## Step 1[\s\S]*Water is flour times hydration\.[\s\S]*\*\*Tool call:\*\* `calculate`[\s\S]*"result": 576/);
  assert.match(md, /## Final answer\n\n576 g of water\./);
  assert.match(md, /\| Tools used \| `calculate` \|/);
});
