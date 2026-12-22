// Run the three README examples against the real Gemini API and save the full conversation of each run to logs/.
//   GEMINI_API_KEY=... node examples/run-examples.mjs [--model gemini-3.1-flash-lite] [--only 1,2]
// The agent code is exactly what the extension runs; only the library is a prepared session (examples/fixtures) instead of live tabs.
import fs from 'node:fs'; import path from 'node:path'; import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { fixtureToolbox, SESSION_NAME } from './library.mjs';
const require = createRequire(import.meta.url);
const { runAgent } = require('../lib/agent.js');
const { toMarkdown } = require('../lib/agentlog.js');

const here = path.dirname(fileURLToPath(import.meta.url));
const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] : d; };
const model = arg('model', 'gemini-3.1-flash-lite');
const only = arg('only', '1,2,3').split(',').map(Number);
const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey) { console.error('Set GEMINI_API_KEY in the environment.'); process.exit(1); }

export const EXAMPLES = [
  { n: 1, slug: 'timing-across-sources', question: 'Compare what my sources say about how long a starter takes to peak. Quote them exactly.' },
  { n: 2, slug: 'hydration-calculation', question: 'I want a loaf with 800 g flour at 72% hydration and 20% starter (100% hydration). How much water and starter do I add, and how much flour and water does the starter itself bring?' },
  { n: 3, slug: 'catch-the-made-up-quote', question: 'I remember a source saying “a starter in the fridge needs feeding every day”. Is that what it really says?' },
];

for (const ex of EXAMPLES.filter((e) => only.includes(e.n))) {
  const { toolbox, sourceCount } = fixtureToolbox();
  console.log('\n=== Example ' + ex.n + ': ' + ex.question);
  const run = await runAgent({
    question: ex.question, toolbox, sessionName: SESSION_NAME, sourceCount, apiKey, model, maxSteps: 10, backoffMs: [6000, 15000, 30000, 60000], transientRetries: 4,
    onEvent: (e) => {
      if (e.type === 'model') console.log('step ' + e.n + ': ' + e.step.tool + ' ' + JSON.stringify(e.step.args).slice(0, 110) + (e.step.attempts > 1 ? '  (retried)' : ''));
      if (e.type === 'tool' && e.step.result && e.step.result.ok === false) console.log('   tool error: ' + e.step.result.error.slice(0, 140));
      if (e.type === 'status') console.log('   ' + (e.phase || '') + ' ' + (e.kind || ''));
    },
  });
  console.log(run.ok ? 'ANSWER: ' + run.final.answer.slice(0, 300) : 'STOPPED: ' + run.error);
  fs.writeFileSync(path.join(here, '..', 'logs', ex.n + '-' + ex.slug + '.md'), toMarkdown(run, { date: new Date().toISOString().slice(0, 10), session: SESSION_NAME }));
  await new Promise((r) => setTimeout(r, 5000));
}
