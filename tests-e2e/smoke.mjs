// End-to-end smoke test: loads the unpacked extension into Chromium (via Playwright) and exercises the real flows.
// Usage: node tests-e2e/smoke.mjs
//   Needs the `playwright` package (npm i playwright && npx playwright install chromium).
//   PLAYWRIGHT_DIR=<folder containing a package.json with playwright> uses a copy installed elsewhere; CHROMIUM_PATH=<chrome binary> overrides the browser.
import { createRequire } from 'node:module';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const require = createRequire(process.env.PLAYWRIGHT_DIR ? path.join(process.env.PLAYWRIGHT_DIR, 'package.json') : import.meta.url);
const { chromium } = require('playwright');
const extPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const shots = path.join(extPath, 'tests-e2e', 'out');
fs.mkdirSync(shots, { recursive: true });

let failures = 0;
const check = (name, ok, extra) => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok || extra === undefined ? '' : '  -> ' + JSON.stringify(extra))); if (!ok) failures++; };

/* ---- tiny site ---- */
const ARTICLE = `<!doctype html><html><head><title>Fox Study - Journal of Foxes</title>
<meta name="author" content="Jane Q. Doe"><meta property="article:published_time" content="2024-03-05T10:00:00Z">
<meta property="og:site_name" content="Fox Weekly"><meta property="og:title" content="A Study of the Quick Brown Fox"></head>
<body style="font:18px sans-serif;max-width:640px;margin:40px auto">
<h1>A Study of the Quick Brown Fox</h1>
<p id="p1">In the first chapter the quick brown fox jumps over the lazy dog near the river bank.</p>
<p id="p2">In the second chapter the quick brown fox jumps over the sleeping cat near the old barn.</p>
<p id="p3">Final remarks: <b>foxes</b> are <a href="/other.html">fascinating</a> animals and <i>deserve</i> more study than they get.</p>
<div style="height:1600px"></div><p id="p4">Bottom paragraph: scroll target for jump-to-highlight verification.</p>
</body></html>`;
const server = http.createServer((req, res) => {
  res.setHeader('content-type', 'text/html');
  if (req.url.startsWith('/article')) return res.end(ARTICLE);
  res.end('<!doctype html><title>Page ' + req.url + '</title><body><p>Plain page ' + req.url + '</p></body>');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + server.address().port;

/* ---- fake Gemini (SSE) so the AI digest can be tested without a key or network ---- */
const geminiRequests = [];
const GOOD_DIGEST = JSON.stringify({ summary: 'A study of how a quick brown fox jumps over a lazy dog and a sleeping cat.', key_claims: ['The fox jumps over the dog', 'Foxes deserve more study'], tags: ['foxes', 'animal-behaviour'], follow_up_questions: ['Why does the fox jump?'] });
const BAD_DIGEST = GOOD_DIGEST.replace('"foxes"', '"Quick Foxes"'); // breaks the tag pattern
const gemini = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', async () => {
    geminiRequests.push({ url: req.url, key: req.headers['x-goog-api-key'], body: JSON.parse(body) });
    const n = geminiRequests.length;
    if (req.headers['x-goog-api-key'] !== 'TESTKEY') { res.writeHead(400, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: { code: 400, message: 'API key not valid.' } })); }
    const text = n === 1 ? BAD_DIGEST : GOOD_DIGEST;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const parts = text.match(/[\s\S]{1,12}/g);
    for (let i = 0; i < parts.length; i++) {
      const j = { candidates: [{ content: { parts: [{ text: parts[i] }] } }] };
      if (i === parts.length - 1) j.usageMetadata = { promptTokenCount: 300, candidatesTokenCount: 80, totalTokenCount: 380 };
      res.write('data: ' + JSON.stringify(j) + '\r\n\r\n');
      await new Promise((ok) => setTimeout(ok, 80));
    }
    res.end();
  });
});
await new Promise((r) => gemini.listen(0, '127.0.0.1', r));
const geminiBase = 'http://127.0.0.1:' + gemini.address().port;

/* ---- fake Gemini playing a scripted agent: search -> verify -> calculate -> final answer ---- */
const agentRequests = [];
const agentGemini = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', async () => {
    const b = JSON.parse(body);
    agentRequests.push(b);
    const n = agentRequests.length;
    const history = JSON.stringify(b.contents);
    const sid = (/\\"source_id\\":\\"([^"\\]+)\\"/.exec(history) || [])[1] || 'missing';
    const steps = [
      { thought: 'List the sources first to get their ids.', tool: 'search_library', args: { query: '*' } },
      { thought: 'Check the quote I want to use.', tool: 'verify_quote', args: { source_id: sid, quote: 'the quick brown fox jumps over the lazy dog near the river bank' } },
      { thought: 'Work out the numbers with the calculator.', tool: 'calculate', args: { expression: '2 * 3 + 4' } },
      { thought: 'I can answer now.', tool: 'final_answer', args: {
        answer: 'The first chapter says the fox jumps over the lazy dog. 2 * 3 + 4 = 10.',
        citations: [{ source_id: sid, quote: 'the quick brown fox jumps over the lazy dog near the river bank' }, { source_id: sid, quote: 'Foxes are always brown and weigh exactly nine kilos' }],
        proposed_highlights: [{ source_id: sid, quote: 'foxes are fascinating animals and deserve more study than they get', note: 'worth keeping' }] } },
    ];
    const text = JSON.stringify(steps[Math.min(n, steps.length) - 1]);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const part of text.match(/[\s\S]{1,30}/g)) { res.write('data: ' + JSON.stringify({ candidates: [{ content: { parts: [{ text: part }] } }] }) + '\r\n\r\n'); await new Promise((ok) => setTimeout(ok, 15)); }
    res.write('data: ' + JSON.stringify({ usageMetadata: { promptTokenCount: 200 * n, candidatesTokenCount: 40, totalTokenCount: 200 * n + 40 } }) + '\r\n\r\n');
    res.end();
  });
});
await new Promise((r) => agentGemini.listen(0, '127.0.0.1', r));
const agentBase = 'http://127.0.0.1:' + agentGemini.address().port;

/* ---- browser with the extension ---- */
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'scrapbook-e2e-'));
const ctx = await chromium.launchPersistentContext(userData, {
  ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : { channel: 'chromium' }), headless: true, viewport: { width: 1000, height: 700 },
  acceptDownloads: true,
  args: ['--disable-extensions-except=' + extPath, '--load-extension=' + extPath],
});
let sw = ctx.serviceWorkers()[0];
if (!sw) sw = await ctx.waitForEvent('serviceworker', { timeout: 15000 });
const extId = new URL(sw.url()).host;
console.log('extension id', extId);
const swEval = (fn, arg) => sw.evaluate(fn, arg);
const errors = [];
ctx.on('page', (p) => { p.on('pageerror', (e) => errors.push('pageerror: ' + e.message)); p.on('console', (m) => { if (m.type() === 'error' && !/favicon|Failed to load resource/.test(m.text())) errors.push('console: ' + m.text()); }); });
sw.on('console', (m) => { if (m.type() === 'error') errors.push('sw: ' + m.text()); });
const getState = async () => (await swEval(() => chrome.storage.local.get('scrapbook'))).scrapbook;

try {
  /* ---- 1. highlight with the shortcut path ---- */
  const page = await ctx.newPage();
  await page.goto(base + '/article.html');
  await page.waitForTimeout(800); // content script at document_idle + first refresh
  const select = (id, phrase) => page.evaluate(([id, phrase]) => {
    const p = document.getElementById(id);
    const w = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
    let n; while ((n = w.nextNode())) { const i = n.nodeValue.indexOf(phrase); if (i >= 0) {
      const r = document.createRange(); r.setStart(n, i); r.setEnd(n, i + phrase.length);
      const s = getSelection(); s.removeAllRanges(); s.addRange(r);
      const b = r.getBoundingClientRect(); document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      return { left: b.left, bottom: b.bottom, top: b.top };
    } }
    return null;
  }, [id, phrase]);

  const rect = await select('p2', 'quick brown fox jumps over the sleeping cat');
  check('selected text in second paragraph', !!rect);
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(shots, '1-toolbar.png') });
  // Click the 2nd colour dot (green) of the selection toolbar: bar padding 8 + dot 20 + gap 6.
  await page.mouse.click(rect.left + 8 + 10 + 26, rect.bottom + 8 + 6 + 10);
  await page.waitForTimeout(500);
  let st = await getState();
  const sess = Object.values(st.sessions)[0];
  const src = Object.values(st.sources)[0];
  check('session auto-created', !!sess && /^Research \d{4}-/.test(sess.name), sess);
  check('source saved with metadata', src && src.title === 'A Study of the Quick Brown Fox' && src.authors[0] === 'Jane Q. Doe' && src.published === '2024-03-05' && src.siteName === 'Fox Weekly', src && { t: src.title, a: src.authors, p: src.published, s: src.siteName });
  check('one highlight stored via toolbar click (green)', src && src.highlights.length === 1 && src.highlights[0].color === 'green', src && src.highlights);
  check('highlight quote is the selected text', src && src.highlights[0].quote === 'quick brown fox jumps over the sleeping cat', src && src.highlights[0].quote);
  check('toolbar click cleared selection', await page.evaluate(() => getSelection().isCollapsed));
  const painted = await page.evaluate(() => (CSS.highlights.get('scrapbook-green') || { size: 0 }).size);
  check('highlight painted (CSS Custom Highlight)', painted === 1, painted);
  await page.screenshot({ path: path.join(shots, '2-highlighted.png') });

  /* ---- 2. second highlight via the background shortcut/context-menu path, on the ambiguous phrase ---- */
  await select('p1', 'quick brown fox jumps over the lazy dog');
  const tabId = await swEval(async (u) => (await chrome.tabs.query({ url: u + '/*' }))[0].id, base);
  await swEval((id) => chrome.tabs.sendMessage(id, { type: 'highlightSelection', color: 'pink' }), tabId);
  await page.waitForTimeout(500);
  st = await getState();
  const hls = Object.values(st.sources)[0].highlights;
  check('second highlight added via highlightSelection message', hls.length === 2 && hls[1].color === 'pink', hls.map((h) => h.color));

  /* ---- 3. reload: highlights re-anchored to the right paragraphs ---- */
  await page.reload();
  await page.waitForTimeout(1200);
  const where = await page.evaluate(() => {
    const out = {};
    for (const c of ['green', 'pink']) {
      const hl = CSS.highlights.get('scrapbook-' + c);
      out[c] = hl && hl.size ? [...hl][0].startContainer.parentElement.closest('p').id : null;
    }
    return out;
  });
  check('after reload: green is in p2, pink in p1 (disambiguated by context)', where.green === 'p2' && where.pink === 'p1', where);

  /* ---- 4. highlight spanning inline elements (<b>, <a>, <i>) ---- */
  await select('p3', 'Final remarks');
  const spanRect = await page.evaluate(() => {
    const p = document.getElementById('p3');
    const r = document.createRange(); r.setStart(p.firstChild, 7); r.setEnd(p.querySelector('i').firstChild, 3);
    const s = getSelection(); s.removeAllRanges(); s.addRange(r); return r.toString();
  });
  await swEval((id) => chrome.tabs.sendMessage(id, { type: 'highlightSelection', color: 'blue' }), tabId);
  await page.waitForTimeout(500);
  st = await getState();
  const h3 = Object.values(st.sources)[0].highlights[2];
  check('cross-element selection stored as plain text', h3 && h3.quote === 'emarks: foxes are fascinating animals and des', h3 && h3.quote);
  await page.reload(); await page.waitForTimeout(1200);
  const blue = await page.evaluate(() => { const hl = CSS.highlights.get('scrapbook-blue'); return hl && hl.size ? [...hl][0].toString() : null; });
  check('cross-element highlight re-applied after reload', blue === 'emarks: foxes are fascinating animals and des', blue);

  /* ---- 5. edit via side-panel messages; jump-to-highlight scrolls ---- */
  const panel = await ctx.newPage();
  await panel.goto('chrome-extension://' + extId + '/sidepanel/index.html');
  await panel.waitForTimeout(600);
  const hid = (await getState()).sources[src.id].highlights[0].id;
  await panel.evaluate(([sid, id]) => chrome.runtime.sendMessage({ type: 'highlight:update', sourceId: sid, id, patch: { note: 'my note', color: 'orange' } }), [src.id, hid]);
  await page.waitForTimeout(500);
  check('recolor from panel repaints page', await page.evaluate(() => (CSS.highlights.get('scrapbook-orange') || { size: 0 }).size) === 1);
  check('note saved', (await getState()).sources[src.id].highlights[0].note === 'my note');

  /* ---- 6. panel views render ---- */
  for (const view of ['Library', 'Tabs', 'Export']) {
    await panel.getByRole('tab', { name: new RegExp('^' + view) }).click();
    await panel.waitForTimeout(250);
    await panel.screenshot({ path: path.join(shots, '3-panel-' + view.toLowerCase() + '.png') });
  }
  await panel.getByRole('tab', { name: /^Library/ }).click();
  check('library lists the source', await panel.getByText('A Study of the Quick Brown Fox').count() > 0);

  /* ---- 6b. Page view driven through the real UI ---- */
  await swEval((id) => chrome.tabs.sendMessage(id, { type: 'ping' }), tabId);
  await select('p4', 'scroll target for jump-to-highlight');
  await swEval((id) => chrome.tabs.sendMessage(id, { type: 'highlightSelection', color: 'yellow' }), tabId);
  await page.waitForTimeout(400);
  const articleUrl = base + '/article.html';
  const pv = await ctx.newPage();
  await pv.addInitScript((url) => {
    const q = chrome.tabs.query.bind(chrome.tabs);
    chrome.tabs.query = async (info) => { const tabs = await q(info); return info && info.windowId !== undefined ? tabs.map((x) => ({ ...x, active: x.url === url })) : tabs; };
  }, articleUrl);
  await pv.goto('chrome-extension://' + extId + '/sidepanel/index.html');
  await pv.waitForTimeout(700);
  check('page view: shows source as in session', await pv.getByText(/In “Research/).count() === 1);
  check('page view: lists 4 highlights', await pv.locator('.hl').count() === 4, await pv.locator('.hl').count());
  await pv.screenshot({ path: path.join(shots, '3-panel-page.png') });
  const pageNote = pv.getByLabel('Page note');
  await pageNote.fill('Remember to cite the second chapter.');
  await pv.waitForTimeout(1300);
  check('typing a page note saves it (debounced)', (await getState()).sources[src.id].note === 'Remember to cite the second chapter.');
  await page.evaluate(() => scrollTo(0, 0));
  await pv.locator('.quote', { hasText: 'scroll target' }).first().click();
  await page.waitForTimeout(1200);
  check('clicking a highlight in the panel scrolls the page to it', await page.evaluate(() => scrollY) > 500, await page.evaluate(() => scrollY));
  const noteBoxes = pv.getByLabel('Note for this highlight');
  await noteBoxes.nth(1).fill('pink note typed in panel');
  await noteBoxes.nth(1).blur();
  await pv.waitForTimeout(600);
  check('highlight note typed in panel is saved', (await getState()).sources[src.id].highlights.some((h) => h.note === 'pink note typed in panel'));
  await pv.getByRole('button', { name: 'Delete' }).last().click();
  await pv.waitForTimeout(600);
  check('deleting a highlight in the panel removes it everywhere', (await getState()).sources[src.id].highlights.length === 3 && await pv.locator('.hl').count() === 3);
  check('deleted highlight no longer painted on the page', await page.evaluate(() => (CSS.highlights.get('scrapbook-yellow') || { size: 0 }).size) === 0);

  /* ---- 6c. AI digest through the real UI (fake Gemini) ---- */
  await pv.getByRole('tab', { name: '⚙' }).click();
  check('settings: privacy notice and key field are shown', await pv.getByText(/may use that content to improve its products/).count() === 1 && await pv.locator('#api-key').count() === 1);
  await pv.screenshot({ path: path.join(shots, '6-settings.png') });
  await pv.getByRole('tab', { name: /^Page/ }).click();
  check('digest: before setup the card offers "Set up AI…" instead of calling anything', await pv.getByRole('button', { name: /Set up AI/ }).count() === 1 && geminiRequests.length === 0);
  await pv.evaluate((base) => chrome.storage.local.set({ scrapbookSettings: { apiKey: 'TESTKEY', model: 'gemini-3.1-flash-lite', ack: true, baseUrl: base } }), geminiBase);
  await pv.waitForTimeout(500);
  await pv.getByRole('button', { name: /Digest this page/ }).click();
  await pv.locator('#digest-stream').waitFor({ timeout: 5000 });
  await pv.waitForFunction(() => { const e = document.getElementById('digest-stream'); return e && e.textContent.length > 20; }, null, { timeout: 5000 });
  const midText = await pv.locator('#digest-stream').textContent();
  check('digest: reply streams into the panel while it arrives', midText.length > 20 && midText.length < 200, midText.length);
  await pv.screenshot({ path: path.join(shots, '6-digest-streaming.png') });
  await pv.getByText(/Generated by gemini-3.1-flash-lite/).waitFor({ timeout: 20000 });
  check('digest: first reply failed validation, so the model was asked exactly once more', geminiRequests.length === 2, geminiRequests.length);
  const retryText = geminiRequests[1].body.contents[2].parts[0].text;
  check('digest: the retry message contains the validation error', /\$\.tags\[0\]: must match pattern/.test(retryText), retryText.slice(0, 200));
  check('digest: the page text and the schema were sent', /quick brown fox/i.test(geminiRequests[0].body.contents[0].parts[0].text) && /JSON Schema/.test(geminiRequests[0].body.systemInstruction.parts[0].text));
  check('digest: key travels in a header, never in the URL', geminiRequests.every((q) => q.key === 'TESTKEY' && !q.url.includes('TESTKEY')));
  st = await getState();
  const dg = st.sources[src.id].digest;
  check('digest: validated result saved on the source (2 attempts)', dg && dg.attempts === 2 && dg.value.tags[0] === 'foxes' && dg.model === 'gemini-3.1-flash-lite', dg);
  check('digest: rendered summary, claims and tags in the panel', await pv.getByText(/A study of how a quick brown fox/).count() === 1 && await pv.locator('.chip').count() === 2 && await pv.locator('.digest li').count() === 3 && !(await pv.locator('.digest').innerText()).includes('[object'), await pv.locator('.digest').innerText());
  await pv.screenshot({ path: path.join(shots, '6-digest-done.png') });
  const vaultText = await pv.evaluate(() => chrome.storage.local.get('scrapbook').then((g) => { const s = g.scrapbook; const sess = s.sessions[s.activeSessionId]; return Scrapbook.buildVault(sess, Scrapbook.sourcesOf(s, sess.id), Date.now()).files.map((f) => f.data).join('\n'); }));
  check('digest: included in the Obsidian export with a "check it" warning', /## AI digest/.test(vaultText) && /Check it against the page/.test(vaultText) && /#animal-behaviour/.test(vaultText));
  await pv.getByRole('button', { name: 'Clear' }).click();
  await pv.waitForTimeout(500);
  check('digest: can be cleared', !(await getState()).sources[src.id].digest);
  await pv.close();

  /* ---- 6d. the agent through the real UI (scripted fake Gemini) ---- */
  const av = await ctx.newPage();
  await av.goto('chrome-extension://' + extId + '/sidepanel/index.html');
  await av.evaluate((base) => chrome.storage.local.set({ scrapbookSettings: { apiKey: 'TESTKEY', model: 'gemini-3.1-flash-lite', ack: true, baseUrl: base } }), agentBase);
  await av.waitForTimeout(500);
  await av.getByRole('tab', { name: 'Agent' }).click();
  check('agent: example questions are offered', await av.locator('.ex').count() === 3);
  await av.getByLabel('Question for the agent').fill('What does the first chapter say, and what is 2 * 3 + 4?');
  await av.getByRole('button', { name: /Run agent/ }).click();
  await av.getByText('Step 4').waitFor({ timeout: 30000 });
  await av.getByText(/Suggested highlights/).waitFor({ timeout: 15000 });
  check('agent: the model was called 4 times, each call carrying the whole history', agentRequests.map((r) => r.contents.length).join(',') === '1,3,5,7', agentRequests.map((r) => r.contents.length));
  check('agent: every step is shown (3 tool calls + the answer) with its tool call visible', await av.locator('.step').count() === 4 && await av.locator('.call b').allTextContents().then((t) => t.join(',') === 'search_library,verify_quote,calculate,final_answer'));
  check('agent: tool results are inspectable', await av.locator('.result summary').allTextContents().then((t) => /sources matched/.test(t[0]) && /word for word/.test(t[1]) && /= 10/.test(t[2])), await av.locator('.result summary').allTextContents());
  check('agent: the sources are fetched live, so verify_quote saw the real page', await av.getByText('✓ quote found word for word').count() === 1);
  check('agent: a real quote shows ✓, an invented quote shows ⚠ after re-checking', await av.locator('.cite .mark.ok').count() >= 1 && await av.locator('.cite .mark.bad').count() === 1);
  await av.screenshot({ path: path.join(shots, '7-agent.png'), fullPage: true });
  const hlBefore = (await getState()).sources[src.id].highlights.length;
  await av.getByRole('button', { name: 'Add', exact: true }).click();
  await av.waitForTimeout(600);
  check('agent: a suggested highlight is only added when the user clicks, and is saved', (await getState()).sources[src.id].highlights.length === hlBefore + 1);
  const logPromise = av.waitForEvent('download');
  await av.getByRole('button', { name: /Download log/ }).click();
  const logFile = await (await logPromise).createReadStream();
  let logText = ''; for await (const c of logFile) logText += c;
  check('agent: the downloaded log has every step, tool call and result', /## Step 4/.test(logText) && /\*\*Tool call:\*\* `verify_quote`/.test(logText) && /Final answer/.test(logText), logText.slice(0, 200));
  await av.close();

  /* ---- 7. add tabs, triage, restore ---- */
  const a = await ctx.newPage(); await a.goto(base + '/dup.html');
  const b = await ctx.newPage(); await b.goto(base + '/dup.html#again');
  const c = await ctx.newPage(); await c.goto(base + '/other.html');
  const winId = await swEval(async () => (await chrome.windows.getLastFocused()).id);
  let r = await panel.evaluate(([w]) => chrome.runtime.sendMessage({ type: 'source:addWindow', windowId: w }), [winId]);
  check('add whole window: 2 new pages, 2 already saved, 2 browser pages skipped', r.ok && r.added === 2 && r.existing === 2 && r.skipped === 2, r);
  st = await getState();
  check('session now has article + dup + other', Object.values(st.sources).length === 3, Object.values(st.sources).map((s) => s.url));
  r = await panel.evaluate(([w]) => chrome.runtime.sendMessage({ type: 'triage:closeDuplicates', windowId: w }), [winId]);
  check('close duplicates closed exactly one tab', r.ok && r.closed === 1, r);
  r = await panel.evaluate(([w]) => chrome.runtime.sendMessage({ type: 'triage:groupByDomain', windowId: w }), [winId]);
  check('group by domain made a group', r.ok && r.groups >= 1, r);
  const before = ctx.pages().length;
  r = await panel.evaluate(([id]) => chrome.runtime.sendMessage({ type: 'session:restore', id }), [sess.id]);
  check('restore opens a new window with 3 tabs', r.ok && r.count === 3, r);
  await panel.waitForTimeout(1200);
  const wins = await swEval(async () => (await chrome.windows.getAll({ populate: true })).map((w) => w.tabs.map((t) => ({ u: t.url, d: t.discarded, g: t.groupId }))));
  const restored = wins.find((w) => w.length === 3 && w.every((t) => t.g !== -1));
  check('restored tabs are in a tab group', !!restored, wins);
  check('restored tabs are unloaded until clicked (at least 1 discarded)', restored && restored.some((t) => t.d), restored);

  const lazy = await swEval(async () => {
    const w = (await chrome.windows.getAll({ populate: true })).find((x) => x.tabs.length === 3 && x.tabs.every((t) => t.groupId !== -1));
    const d = w.tabs.find((t) => t.discarded);
    return d ? { id: d.id, pending: d.pendingUrl || d.url } : null;
  });
  check('discarded tab still knows its URL', lazy && /^http:\/\/127\.0\.0\.1/.test(lazy.pending), lazy);
  await swEval((id) => chrome.tabs.update(id, { active: true }), lazy.id);
  await panel.waitForTimeout(1200);
  const loaded = await swEval(async (id) => { const t = await chrome.tabs.get(id); return { url: t.url, title: t.title, discarded: t.discarded }; }, lazy.id);
  check('clicking a discarded tab loads the original page', loaded.url === lazy.pending && !loaded.discarded && /Page|Study/.test(loaded.title), loaded);

  /* ---- 8. export vault zip ---- */
  await panel.bringToFront();
  await panel.getByRole('tab', { name: /^Export/ }).click();
  const [dl] = await Promise.all([panel.waitForEvent('download'), panel.getByRole('button', { name: /Obsidian vault/ }).click()]);
  const zipPath = path.join(shots, dl.suggestedFilename());
  await dl.saveAs(zipPath);
  const outDir = path.join(shots, 'unzipped'); fs.rmSync(outDir, { recursive: true, force: true }); fs.mkdirSync(outDir);
  const tarBin = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'tar.exe') : 'tar';
  const tar = spawnSync(tarBin, ['-xf', zipPath, '-C', outDir]);
  check('vault zip extracts', tar.status === 0, String(tar.stderr));
  const root = path.join(outDir, fs.readdirSync(outDir)[0]);
  const files = fs.readdirSync(path.join(root, 'Sources'));
  check('vault has Index, references.bib and 3 source notes', fs.existsSync(path.join(root, 'Index.md')) && fs.existsSync(path.join(root, 'references.bib')) && files.length === 3, files);
  const note = fs.readFileSync(path.join(root, 'Sources', 'A Study of the Quick Brown Fox.md'), 'utf8');
  check('note has quote, jump link, tag and BibTeX', note.includes('> quick brown fox jumps over the sleeping cat') && note.includes('#:~:text=') && note.includes('#scrapbook/orange') && note.includes('@misc{doe2024study,'), note.slice(0, 400));
  const bib = fs.readFileSync(path.join(root, 'references.bib'), 'utf8');
  check('references.bib contains 3 entries', (bib.match(/^@misc\{/gm) || []).length === 3, bib.slice(0, 200));
  console.log('\n--- sample note ---\n' + note);
  check('side panel opens on toolbar-icon click', (await swEval(() => chrome.sidePanel.getPanelBehavior())).openPanelOnActionClick === true);

  /* ---- 9. printable report ---- */
  const rep = await ctx.newPage();
  await rep.goto('chrome-extension://' + extId + '/report/report.html?session=' + sess.id);
  await rep.waitForTimeout(400);
  check('report renders sources and BibTeX', (await rep.locator('section.source').count()) === 3 && (await rep.locator('pre').innerText()).includes('@misc{doe2024study'));
  await rep.screenshot({ path: path.join(shots, '4-report.png'), fullPage: true });

  /* ---- 10. click an existing highlight opens the popover (visual check) ---- */
  await page.bringToFront();
  await page.evaluate(() => scrollTo(0, 0));
  const hr = await page.evaluate(() => { const r = [...CSS.highlights.get('scrapbook-orange')][0].getBoundingClientRect(); return { x: r.left + 20, y: r.top + r.height / 2 }; });
  await page.mouse.click(hr.x, hr.y);
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(shots, '5-popover.png') });
  check('no console/page/service-worker errors', errors.length === 0, errors);
} catch (err) {
  failures++;
  console.log('ERROR', err);
} finally {
  await ctx.close();
  server.close();
  gemini.close();
  agentGemini.close();
  console.log(failures ? '\n' + failures + ' FAILURE(S)' : '\nALL CHECKS PASSED');
  process.exit(failures ? 1 : 0);
}
