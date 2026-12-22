const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('../lib/store');
const B = require('../lib/bibtex');
const MD = require('../lib/markdown');
const X = require('../lib/export');

function sampleState() {
  const st = S.newState();
  const sess = S.createSession(st, 'Quantum Research', 1_700_000_000_000);
  const a = S.upsertSource(st, sess.id, {
    url: 'https://en.wikipedia.org/wiki/Qubit?utm_source=x#History', title: 'Qubit - Wikipedia', authors: ['Jane Q. Doe', 'NASA'],
    siteName: 'Wikipedia', published: '2024-03-05',
  }, 1_700_000_100_000);
  S.addHighlight(st, a.id, { quote: 'A qubit is a two-state quantum-mechanical system.', prefix: 'Overview ', suffix: ' It is', color: 'green' });
  S.addHighlight(st, a.id, { quote: 'a very long quote '.repeat(10).trim(), prefix: '', suffix: '', color: 'pink', note: 'check this\nsecond line' });
  S.setSourceNote(st, a.id, 'Great starting point.');
  const b = S.upsertSource(st, sess.id, {
    url: 'https://arxiv.example.org/abs/1234', title: 'Fault-tolerant "design" & 100% _stuff_', authors: ['Smith, John'],
    siteName: 'arXiv', published: '2023-11', doi: '10.1000/xyz_1', journal: 'Phys. Rev. A', entryType: 'article',
  }, 1_700_000_200_000);
  S.upsertSource(st, sess.id, { url: 'https://example.com/untitled', title: '' }, 1_700_000_300_000);
  return { st, sess, a, b };
}

test('store: sessions and active session', () => {
  const st = S.newState();
  const s1 = S.createSession(st, '  ', 1);
  assert.match(s1.name, /^Research \d{4}-\d{2}-\d{2}$/);
  const s2 = S.createSession(st, 'Second', 2);
  assert.equal(st.activeSessionId, s2.id);
  S.deleteSession(st, s2.id);
  assert.equal(st.activeSessionId, s1.id);
  S.deleteSession(st, s1.id);
  assert.equal(st.activeSessionId, null);
  assert.equal(S.ensureActiveSession(st, 5).name.startsWith('Research'), true);
});

test('store: upsertSource dedupes by normalized URL and keeps notes/highlights', () => {
  const { st, sess, a } = sampleState();
  const again = S.upsertSource(st, sess.id, { url: 'https://en.wikipedia.org/wiki/Qubit', title: 'Qubit', authors: [] });
  assert.equal(again.id, a.id);
  assert.equal(again.highlights.length, 2);
  assert.equal(again.note, 'Great starting point.');
  assert.deepEqual(again.authors, ['Jane Q. Doe', 'NASA']); // empty authors do not clobber
  const fb = S.upsertSource(st, sess.id, { url: 'https://en.wikipedia.org/wiki/Qubit', title: 'x', fallback: true });
  assert.equal(fb.title, 'Qubit');
  assert.equal(S.sourcesOf(st, sess.id).length, 3);
  assert.equal(a.url, 'https://en.wikipedia.org/wiki/Qubit'); // tracking + hash stripped
});

test('store: rejects uncapturable pages', () => {
  const { st, sess } = sampleState();
  assert.throws(() => S.upsertSource(st, sess.id, { url: 'chrome://settings', title: 'x' }), /cannot be saved/);
});

test('store: highlight update/remove/orphans', () => {
  const { st, a } = sampleState();
  const h = a.highlights[0];
  S.updateHighlight(st, a.id, h.id, { color: 'blue', note: 'n' });
  assert.equal(h.color, 'blue');
  S.updateHighlight(st, a.id, h.id, { color: 'nonsense' });
  assert.equal(h.color, 'blue');
  assert.equal(S.setOrphans(st, a.id, [h.id]), true);
  assert.equal(S.setOrphans(st, a.id, [h.id]), false);
  assert.equal(h.orphaned, true);
  S.removeHighlight(st, a.id, h.id);
  assert.equal(a.highlights.length, 1);
  assert.throws(() => S.addHighlight(st, a.id, { quote: '   ' }), /Empty/);
});

test('store: backup round trip merges into a fresh state', () => {
  const { st, sess } = sampleState();
  const json = JSON.parse(JSON.stringify(S.makeBackup(st)));
  const fresh = S.newState();
  const counts = S.mergeBackup(fresh, json);
  assert.deepEqual(counts, { sessions: 1, sources: 3, highlights: 2 });
  assert.equal(fresh.activeSessionId, sess.id);
  assert.equal(S.sourcesOf(fresh, sess.id)[0].note, 'Great starting point.');
  assert.throws(() => S.mergeBackup(S.newState(), { nope: 1 }), /Not a Scrapbook backup/);
});

test('bibtex: escaping, authors, keys, entry types', () => {
  assert.equal(B.escapeBib('50% & _x_ {y} $5 #1'), '50\\% \\& \\_x\\_ \\{y\\} \\$5 \\#1');
  assert.equal(B.bibAuthor('Jane Q. Doe'), 'Doe, Jane Q.');
  assert.equal(B.bibAuthor('Smith, John'), 'Smith, John');
  assert.equal(B.bibAuthor('NASA'), '{NASA}');
  const { st, sess } = sampleState();
  const sources = S.sourcesOf(st, sess.id);
  const { text, keys } = B.toBibtexAll(sources);
  assert.equal(keys[sources[0].id], 'doe2024qubit');
  assert.match(text, /@misc\{doe2024qubit,/);
  assert.match(text, /author = \{Doe, Jane Q\. and \{NASA\}\}/);
  assert.match(text, /howpublished = \{Wikipedia\}/);
  assert.match(text, /month = mar,/);
  assert.match(text, /@article\{smith2023fault,/);
  assert.match(text, /journal = \{Phys\. Rev\. A\}/);
  assert.match(text, /doi = \{10\.1000\/xyz_1\}/);
  assert.match(text, /title = \{\{Fault-tolerant "design" \\& 100\\% \\_stuff\\_\}\}/);
  // every entry is brace-balanced and has no trailing comma before the closing brace
  for (const entry of text.trim().split('\n\n')) {
    const open = (entry.match(/(?<!\\)\{/g) || []).length, close = (entry.match(/(?<!\\)\}/g) || []).length;
    assert.equal(open, close, entry);
    assert.doesNotMatch(entry, /,\n\}$/);
  }
  const used = new Set(['x2024a']);
  const k1 = B.citeKey({ authors: ['X Y'], title: 'A', published: '2024' }, new Set());
  assert.equal(k1, 'y2024a');
  const dupKeys = new Set(['doe2024qubit']);
  assert.equal(B.citeKey(sources[0], dupKeys), 'doe2024qubita');
  assert.ok(used.size === 1);
});

test('markdown: filenames, text fragments, notes', () => {
  assert.equal(MD.safeFilename('A/B: C? "D" [x]#y|z'), 'A B C D x y z');
  assert.equal(MD.safeFilename('con'), 'con untitled');
  assert.equal(MD.safeFilename('   '), 'untitled');
  assert.deepEqual(MD.uniqueNames(['Same', 'same', 'Other']), ['Same', 'same (2)', 'Other']);
  assert.equal(MD.textFragmentUrl('https://a.com/p#old', 'hello, world-wide', '', ''), 'https://a.com/p#:~:text=hello%2C%20world%2Dwide');
  const long = 'one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty';
  assert.equal(MD.textFragmentUrl('https://a.com/', long), 'https://a.com/#:~:text=one%20two%20three%20four%20five,sixteen%20seventeen%20eighteen%20nineteen%20twenty');
});

test('export: vault layout and contents', () => {
  const { st, sess } = sampleState();
  const sources = S.sourcesOf(st, sess.id);
  const v = X.buildVault(st.sessions[sess.id], sources, 1_700_001_000_000);
  const names = v.files.map((f) => f.name);
  assert.equal(v.folder, 'Scrapbook - Quantum Research');
  assert.ok(names.includes('Scrapbook - Quantum Research/Index.md'));
  assert.ok(names.includes('Scrapbook - Quantum Research/references.bib'));
  assert.ok(names.includes('Scrapbook - Quantum Research/Sources/Qubit - Wikipedia.md'));
  const note = v.files.find((f) => f.name.endsWith('Qubit - Wikipedia.md')).data;
  assert.match(note, /^---\ntitle: "Qubit - Wikipedia"/);
  assert.match(note, /citekey: "doe2024qubit"/);
  assert.match(note, /> A qubit is a two-state quantum-mechanical system\./);
  assert.match(note, /#:~:text=A%20qubit%20is%20a%20two%2Dstate/);
  assert.match(note, /#scrapbook\/green/);
  assert.match(note, /\*\*Note:\*\* check this\nsecond line/);
  assert.match(note, /## Notes\n\nGreat starting point\./);
  assert.match(note, /```bibtex\n@misc\{doe2024qubit,/);
  const index = v.files.find((f) => f.name.endsWith('Index.md')).data;
  assert.match(index, /\[\[Sources\/Qubit - Wikipedia\]\]/);
  assert.match(index, /2 clippings/);
  assert.match(index, /sources: 3/);
  const html = X.renderReport(st.sessions[sess.id], sources, 1_700_001_000_000);
  assert.match(html, /<h1>Quantum Research<\/h1>/);
  assert.doesNotMatch(html, /<script/i);
  const evil = X.renderReport({ name: '<img src=x onerror=1>', note: '' }, [], 1);
  assert.doesNotMatch(evil, /<img/);
});
