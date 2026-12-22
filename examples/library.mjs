// A ready-made research session for the examples and tests: the fictional sourdough pages in examples/fixtures,
// saved the way Scrapbook would save them, with a few highlights and notes. No browser needed.
import fs from 'node:fs'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const S = require('../lib/store.js');
const { makeTools } = require('../lib/tools.js');

const here = path.dirname(fileURLToPath(import.meta.url));
export const SESSION_NAME = 'Sourdough starters: how they work';
const fixtures = fs.readdirSync(path.join(here, 'fixtures')).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(fs.readFileSync(path.join(here, 'fixtures', f), 'utf8')));
const byUrl = new Map(fixtures.map((f) => [f.url, f]));

const META = { // fixture id -> citation details (as the page metadata extractor would have found them)
  microbiome: { authors: ['Dr. Maren Okafor'], siteName: 'Microbe Matters', published: '2024-02-14' },
  'why-sour': { authors: ['Dr. Maren Okafor'], siteName: 'Microbe Matters', published: '2024-05-02' },
  'from-scratch': { authors: ['Tomás Weir'], siteName: 'Crumb & Crust', published: '2023-09-21' },
  'feeding-ratios': { authors: ['Tomás Weir'], siteName: 'Crumb & Crust', published: '2023-11-08' },
  temperature: { authors: ['Prof. Eleni Varga'], siteName: 'Northfield University Extension', published: '2022-06-30' },
  'grey-liquid': { authors: [], siteName: 'Bakers\' Forum', published: '2026-01-10' },
  digestion: { authors: ['Priya Nair, RD'], siteName: 'Nutrition Notes', published: '2024-01-19' },
  percentages: { authors: ['Jonas Lindqvist'], siteName: 'LoafLab', published: '2023-03-12' },
  'dutch-oven': { authors: ['Jonas Lindqvist'], siteName: 'LoafLab', published: '2023-04-02' },
};
const HIGHLIGHTS = {
  microbiome: [['In short: the yeasts make it rise, the bacteria make it sour, and the acid they make protects the whole community.', 'green', ''], ['the regional character of a starter owes less to the local air than to the flour, the temperature and the feeding routine the baker uses', 'orange', 'Myth: it is not the air.']],
  'feeding-ratios': [['The more fresh flour you add relative to the starter, the longer it takes to peak.', 'blue', '']],
  temperature: [['fermentation roughly doubles in speed for every 10 °C rise in temperature', 'blue', '']],
  digestion: [['Sourdough fermentation can reduce phytic acid more than a quick yeast rise does.', 'orange', 'Verify: is the digestion claim backed up?']],
  percentages: [['Hydration is the weight of the water divided by the weight of the flour.', 'blue', '']],
};

export function buildState() {
  const state = S.newState();
  const sess = S.createSession(state, SESSION_NAME, Date.now(), true);
  for (const f of fixtures) {
    const src = S.upsertSource(state, sess.id, { url: f.url, title: f.title.replace(/ – .*$/, ''), ...(META[f.id] || {}) });
    for (const [quote, color, note] of HIGHLIGHTS[f.id] || []) S.addHighlight(state, src.id, { quote, color, note });
  }
  return { state, sessionId: sess.id };
}

/** A toolbox backed by the fixtures instead of the live web. */
export function fixtureToolbox() {
  const { state, sessionId } = buildState();
  const toolbox = makeTools({
    getState: () => state, getSessionId: () => sessionId,
    fetchText: async (url) => { const f = byUrl.get(url) || byUrl.get(url.replace(/\/$/, '')); if (!f) throw new Error('HTTP 404'); return f.text; },
  });
  return { toolbox, state, sessionId, sourceCount: Object.keys(state.sources).length };
}
