const test = require('node:test');
const assert = require('node:assert/strict');
const U = require('../lib/urlnorm');
const A = require('../lib/anchor');
const T = require('../lib/triage');
const M = require('../lib/metadata');

test('normalizeUrl strips hash/tracking, sorts params, trims trailing slash', () => {
  assert.equal(U.normalizeUrl('https://Example.com/a/?b=2&a=1&utm_source=x#top'), 'https://example.com/a?a=1&b=2');
  assert.equal(U.normalizeUrl('https://example.com/'), 'https://example.com/');
  assert.equal(U.cleanUrl('https://example.com/p?id=3&fbclid=abc#frag'), 'https://example.com/p?id=3');
});

test('dedupeKey ignores www, scheme, hash', () => {
  assert.equal(U.dedupeKey('http://www.example.com/x/#a'), U.dedupeKey('https://example.com/x'));
  assert.notEqual(U.dedupeKey('https://example.com/x'), U.dedupeKey('https://example.com/y'));
});

test('capturable / highlightable', () => {
  assert.ok(U.isCapturable('https://a.com'));
  assert.ok(!U.isCapturable('chrome://settings'));
  assert.ok(!U.isCapturable('about:blank'));
  assert.ok(U.isHighlightable('https://a.com/page'));
  assert.ok(!U.isHighlightable('https://a.com/paper.pdf'));
  assert.ok(!U.isHighlightable('https://chromewebstore.google.com/detail/x'));
  assert.equal(U.domainOf('https://www.Foo.com/x'), 'foo.com');
  assert.equal(U.domainOf('chrome://x'), '');
});

test('normalizeWithMap collapses whitespace and maps back', () => {
  const { norm, map } = A.normalizeWithMap('a \n\t b  c');
  assert.equal(norm, 'a b c');
  assert.equal(map.length, norm.length + 1);
  assert.equal(map[2], 5); // 'b' is at raw index 5
  assert.equal(map[norm.length], 9);
});

test('findAnchor: unique match', () => {
  const norm = 'The quick brown fox jumps over the lazy dog';
  assert.deepEqual(A.findAnchor(norm, 'brown fox', '', ''), { start: 10, end: 19, exact: true, ambiguous: false });
});

test('findAnchor: picks the occurrence whose context matches', () => {
  const norm = 'apple pie is good. banana pie is bad. cherry pie is fine.';
  const hit = A.findAnchor(norm, 'pie is', 'banana ', ' bad');
  assert.equal(norm.slice(hit.start - 7, hit.start), 'banana ');
  assert.ok(hit.ambiguous);
});

test('findAnchor: fuzzy match when middle text changed', () => {
  const original = 'Scrapbook lets you collect clippings from many pages and export them neatly later';
  const changed = 'Scrapbook lets you collect clippings from lots of pages and export them neatly later';
  const hit = A.findAnchor(changed, original, '', '');
  assert.ok(hit && !hit.exact);
  assert.equal(changed.slice(hit.start, hit.end), changed);
});

test('findAnchor: missing text is orphaned', () => {
  assert.equal(A.findAnchor('hello world', 'nowhere to be found in here', '', ''), null);
  assert.equal(A.findAnchor('hello world', '', '', ''), null);
});

test('rawToNorm trims and maps', () => {
  const raw = 'one   two  three';
  const { norm, map } = A.normalizeWithMap(raw);
  const r = A.rawToNorm(norm, map, 3, 11); // "   two  " region -> trimmed to "two"
  assert.equal(norm.slice(r.start, r.end), 'two');
});

test('buildContext', () => {
  const c = A.buildContext('0123456789', 3, 6, 2);
  assert.deepEqual(c, { prefix: '12', suffix: '67' });
});

test('findDuplicates keeps pinned/active/leftmost, never closes pinned', () => {
  const tabs = [
    { id: 1, index: 0, url: 'https://a.com/x#1' },
    { id: 2, index: 1, url: 'https://www.a.com/x', active: true },
    { id: 3, index: 2, url: 'https://a.com/x', pinned: true },
    { id: 4, index: 3, url: 'https://b.com/' },
    { id: 5, index: 4, url: 'chrome://settings' },
    { id: 6, index: 5, url: 'chrome://settings' },
  ];
  const d = T.findDuplicates(tabs);
  assert.equal(d.length, 1);
  assert.equal(d[0].keep.id, 3);
  assert.deepEqual(d[0].remove.map((t) => t.id).sort(), [1, 2]);
});

test('groupByDomain only ungrouped, unpinned domains with 2+ tabs', () => {
  const tabs = [
    { id: 1, url: 'https://a.com/1', groupId: -1 }, { id: 2, url: 'https://www.a.com/2', groupId: -1 },
    { id: 3, url: 'https://b.com/1', groupId: -1 }, { id: 4, url: 'https://c.com/1', groupId: 7 },
    { id: 5, url: 'https://c.com/2', groupId: 7 }, { id: 6, url: 'https://a.com/3', groupId: -1, pinned: true },
  ];
  const g = T.groupByDomain(tabs);
  assert.equal(g.length, 1);
  assert.equal(g[0].domain, 'a.com');
  assert.equal(g[0].tabs.length, 2);
  assert.deepEqual(T.summarize(tabs), { total: 6, capturable: 6, duplicateTabs: 0, groupableDomains: 1 });
});

test('metadata helpers', () => {
  assert.equal(M.normalizeDate('2024-03-05T10:00:00Z'), '2024-03-05');
  assert.equal(M.normalizeDate('2024/3'), '2024-03');
  assert.equal(M.normalizeDate('March 5, 2024 12:00 UTC'), '2024-03-05');
  assert.equal(M.normalizeDate('garbage'), '');
  assert.deepEqual(M.splitAuthors('By Jane Doe and John Smith'), ['Jane Doe', 'John Smith']);
  assert.deepEqual(M.splitAuthors('Jane Doe, John Smith'), ['Jane Doe', 'John Smith']);
  assert.deepEqual(M.splitAuthors('Smith, John'), ['Smith, John']);
  assert.deepEqual(M.splitAuthors('https://facebook.com/someone'), []);
  const j = M.pickFromJsonLd([{ '@graph': [{ '@type': 'Organization', name: 'X' },
    { '@type': 'NewsArticle', headline: 'H', author: [{ name: 'A B' }, { name: 'C D' }], datePublished: '2023-01-02T00:00:00Z', publisher: { name: 'The Times' } }] }]);
  assert.deepEqual(j.authors, ['A B', 'C D']);
  assert.equal(j.published, '2023-01-02');
  assert.equal(j.publisher, 'The Times');
});
