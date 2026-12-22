const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluate } = require('../lib/tools.js');

let lib; // the fixture-backed toolbox (ESM helper, loaded once)
const toolbox = async () => (lib = lib || (await import('../examples/library.mjs')).fixtureToolbox());
const call = async (name, args) => { const { toolbox: t } = await toolbox(); return t.byName[name].run(args); };
const idOf = async (part) => { const { state } = await toolbox(); return Object.values(state.sources).find((s) => s.url.includes(part)).id; };

test('calculate: precedence, brackets, functions and exponent', () => {
  assert.equal(evaluate('2 + 3 * 4'), 14);
  assert.equal(evaluate('(2 + 3) * 4'), 20);
  assert.equal(evaluate('800 * 72/100'), 576);
  assert.equal(evaluate('2^3^2'), 512);
  assert.equal(evaluate('-2^2'), -4);
  assert.equal(evaluate('round(10/3, 2)'), 3.33);
  assert.equal(evaluate('sqrt(16) + max(1, 7, 3)'), 11);
});

test('calculate: errors are explained, never thrown as crashes', async () => {
  for (const [expr, re] of [['1 / 0', /Division by zero/], ['2 +', /ends too early/], ['abc(3)', /Unknown word "abc"/], ['(1+2', /Missing "\)"/], ['5 % 2', /Unexpected "%"/], ['alert(1)', /Unknown word/]]) {
    const r = await call('calculate', { expression: expr });
    assert.equal(r.ok, false, expr);
    assert.match(r.error, re, expr);
  }
  const ok = await call('calculate', { expression: '0.1 + 0.2' });
  assert.deepEqual(ok, { ok: true, expression: '0.1 + 0.2', result: 0.3 });
});

test('search_library: "*" lists every source; keywords rank by title, highlights and notes', async () => {
  const all = await call('search_library', { query: '*', limit: 15 });
  assert.equal(all.ok, true);
  assert.equal(all.count, 9);
  const r = await call('search_library', { query: 'hydration' });
  assert.equal(r.results[0].title, 'Baker\'s Percentages and Hydration, Explained');
  assert.ok(r.results[0].highlights[0].quote.startsWith('Hydration is the weight'));
  const none = await call('search_library', { query: 'zeppelin' });
  assert.equal(none.ok, true);
  assert.equal(none.count, 0);
  assert.match(none.hint, /query "\*"/);
  assert.match((await call('search_library', { query: '!!' })).error, /no searchable words/);
});

test('read_source: returns text in parts, with a clear error for unknown ids', async () => {
  const id = await idOf('feeding-ratios');
  const a = await call('read_source', { source_id: id, max_chars: 300 });
  assert.equal(a.ok, true);
  assert.equal(a.truncated, true);
  assert.equal(a.text.length, 300);
  const b = await call('read_source', { source_id: id, offset: 300, max_chars: 12000 });
  assert.equal(b.truncated, false);
  assert.ok((a.text + b.text).includes('1:5:5 feed can take eight to twelve'));
  const bad = await call('read_source', { source_id: 'nope' });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /No source with id "nope"\. Valid source_id values: /);
  assert.match((await call('read_source', { source_id: id, offset: 99999 })).error, /past the end/);
});

test('verify_quote: exact, close, and invented quotes are told apart', async () => {
  const id = await idOf('feeding-ratios');
  const exact = await call('verify_quote', { source_id: id, quote: 'a 1:5:5 feed can take eight to twelve.' });
  assert.equal(exact.status, 'exact');
  const caps = await call('verify_quote', { source_id: id, quote: 'The More Fresh Flour You Add Relative To The Starter' });
  assert.equal(caps.status, 'close');
  assert.equal(caps.matched_text, 'The more fresh flour you add relative to the starter');
  const fake = await call('verify_quote', { source_id: id, quote: 'A 1:5:5 feed always takes exactly ten hours to peak.' });
  assert.equal(fake.status, 'not_found');
  assert.match(fake.closest_passage, /1:5:5 feed can take eight to twelve/);
  assert.match(fake.note, /NOT on the page/);
  const nothing = await call('verify_quote', { source_id: id, quote: 'Quantum chromodynamics of neutron stars' });
  assert.equal(nothing.status, 'not_found');
  assert.equal(nothing.closest_passage, null);
});

test('read_source / verify_quote: a page that cannot be fetched gives a helpful error', async () => {
  const { makeTools } = require('../lib/tools.js');
  const S = require('../lib/store.js');
  const state = S.newState(); const sess = S.createSession(state, 'x', Date.now(), true);
  const src = S.upsertSource(state, sess.id, { url: 'http://gone.test/page', title: 'Gone' });
  const t = makeTools({ getState: () => state, getSessionId: () => sess.id, fetchText: async () => { throw new Error('HTTP 404'); } });
  const r = await t.byName.read_source.run({ source_id: src.id });
  assert.equal(r.ok, false);
  assert.match(r.error, /Could not fetch http:\/\/gone\.test\/page \(HTTP 404\)/);
  assert.match(r.error, /search_library still shows the highlights/);
});
