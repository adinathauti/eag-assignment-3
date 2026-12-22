<div align="center">

# 📎 Scrapbook agent

**Session 3: an agent inside the Scrapbook extension.** It answers questions about your saved research by *calling tools*: search your library, read a page, check a quote, do the maths. Every thought, tool call and result is shown.

![Manifest V3](https://img.shields.io/badge/Chrome-Manifest%20V3-4285F4?logo=googlechrome&logoColor=white)
![Tools](https://img.shields.io/badge/custom%20tools-4-purple)
![No dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)
![Bring your own key](https://img.shields.io/badge/API%20key-bring%20your%20own-orange)
![License](https://img.shields.io/badge/license-MIT-lightgrey)

▶ **Demo video:** link to be added after upload

<img src="docs/images/02-agent-quote-check.png" alt="The agent's reasoning chain in the side panel" width="340">

</div>

An LLM on its own can't see your saved pages, can't browse, makes up quotes that sound right, and gets arithmetic wrong. This agent gets a small toolbox for exactly those four gaps and is allowed to use it in a loop until it can answer.

## How the loop works

```mermaid
sequenceDiagram
  participant U as You
  participant A as Agent loop (lib/agent.js)
  participant G as Gemini
  participant T as Tools (lib/tools.js)
  U->>A: question
  loop until final_answer (max 8 steps)
    A->>G: the WHOLE conversation so far
    G-->>A: JSON {thought, tool, args}  (validated, one retry with the error)
    A->>T: run the tool (arguments validated against its schema)
    T-->>A: result, or a helpful error message
    A-->>U: show the step (thought, call, result)
  end
  G-->>A: final_answer {answer, citations, proposed_highlights}
  A->>T: re-verify every quote with verify_quote
  A-->>U: answer, with a check mark per quote
```

Each call to the model carries everything before it: **query 1, reply, tool call, tool result, query 2, reply, tool call, tool result, …** The unit test `the loop sends the WHOLE history on every call` asserts exactly this (history lengths 1, 3, 5 across three calls; 1, 3, 5, 7 in the end-to-end test).

## The four tools

Every tool has a name, a described argument schema (checked before it runs), and error messages written for the model to read and act on.

| Tool | What it does | Why a model can't do this alone | Example error message |
|---|---|---|---|
| `search_library` | Searches the titles, notes, highlights and AI digests of your session. Query `*` lists every source. | It cannot see your data | `Nothing matched "zeppelin". Try fewer or different words, or query "*" to list every source (9 in this session).` |
| `read_source` | Fetches the readable text of a saved page, in parts (`offset`, `max_chars`). | It cannot browse, and would invent the content | `Could not fetch http://… (HTTP 404). The page may be offline or need a login. search_library still shows the highlights and notes saved for this source.` |
| `verify_quote` | Says whether a quote is on the page: `exact`, `close` (returns the real wording) or `not_found` (returns the most similar passage). | Models invent plausible quotes | `That quote is NOT on the page. The most similar passage is closest_passage; use it only if it says what you need.` |
| `calculate` | Exact arithmetic with a small hand-written parser (no `eval`): `+ - * / ^`, brackets, `sqrt`, `round`, … | Models get sums wrong | `Unexpected "%" at position 2. calculate only supports numbers, + - * / ^ ( ) … Write percentages as fractions, e.g. 72/100.` |

Other things that make the loop robust (all covered by tests):

- **Bad tool arguments** come back as `Invalid arguments for calculate: $: missing required property "expression"; unexpected property "expr". Expected: {…}` and the model fixes the call.
- **Unknown tool names** fail the step schema, so the model is asked once more with that error.
- **A repeated, already-successful call** is refused with a hint, so it can't spin.
- **Step cap** (8) and a **Stop** button.
- **Citations are re-checked after the agent finishes.** Whatever the model claims, each quote gets a ✓ only if `verify_quote` finds it on the page, otherwise ⚠.
- **The agent never edits your data on its own.** It can *suggest* highlights; nothing is saved until you click **Add**.

## Examples, and the tools each one used

The three examples run against the sample research session in [`examples/`](examples) (fictional sourdough pages; no real sites or people). Full conversation logs, copied from real runs, are in [`logs/`](logs): the system prompt, every model reply, every tool call and result, the final answer and the re-check.

| Example | Question | Tools the agent used | Steps | Log |
|---|---|---|---|---|
| 1. Timing across sources | “Compare what my sources say about how long a starter takes to peak. Quote them exactly.” | `search_library`, `read_source`, `verify_quote` | 4 | [1-timing-across-sources.md](logs/1-timing-across-sources.md) |
| 2. Hydration calculation | “I want a loaf with 800 g flour at 72% hydration and 20% starter (100% hydration). How much water and starter do I add, and how much flour and water does the starter itself bring?” | `search_library`, `calculate` | 4 | [2-hydration-calculation.md](logs/2-hydration-calculation.md) |
| 3. Catch the made-up quote | “I remember a source saying “a starter in the fridge needs feeding every day”. Is that what it really says?” | `search_library`, `read_source`, `verify_quote` | 4 | [3-catch-the-made-up-quote.md](logs/3-catch-the-made-up-quote.md) |

These are single real runs. A small model is not deterministic: the same question can take a different route next time (for example, in one earlier run of example 2 the agent skipped `calculate` and did the sums in its reasoning, which is why the system prompt now insists on it).

<table>
<tr><td width="50%"><img src="docs/images/02-agent-quote-check.png" alt="Catching a half-remembered quote"></td><td width="50%"><img src="docs/images/04-agent-calculation.png" alt="Reading a page and calculating"></td></tr>
<tr><td align="center"><b>Example 3.</b> I half-remember a quote. <code>verify_quote</code> says it is <i>not on the page</i>, and the agent answers with what the source really says.</td><td align="center"><b>Example 2.</b> A recipe question: it reads the page, calls <code>calculate</code>, then answers with the quote that backs the method.</td></tr>
<tr><td><img src="docs/images/03-tool-result.png" alt="An expanded tool result"></td><td><img src="docs/images/05-log.png" alt="A saved log"></td></tr>
<tr><td align="center">Every tool result can be expanded.</td><td align="center">Every run can be saved as a Markdown log (button in the panel).</td></tr>
</table>

## Try it

1. Load this folder at `chrome://extensions` (Developer mode, **Load unpacked**).
2. Get a free key at [Google AI Studio](https://aistudio.google.com/apikey). In the Scrapbook panel open **⚙**, paste it, press **Test**, tick the consent box.
3. Add some pages to a session (**Tabs → Add all**), open the **Agent** tab and ask a question, or click an example.

Default model: `gemini-3.1-flash-lite`. Free keys are small: `gemini-3-flash` allows only 20 requests a day, and one agent run uses 3 to 8 requests, so Flash-Lite is the better default.

To reproduce the logs without a browser:

```bash
GEMINI_API_KEY=... node examples/run-examples.mjs            # writes logs/1-…, 2-…, 3-….md
```

## Privacy

Agent runs send Google the question, the system prompt, what the tools return (search hits, page text) and the conversation so far. `read_source` fetches only pages you already saved, without your cookies. Google says free-tier content may be used to improve its products; the Settings panel says so next to the key, and you must tick a consent box before any AI feature runs. The key is stored in this browser and sent only in the `x-goog-api-key` header to Google. Without a key, Scrapbook still works fully offline.

## Tests

```bash
node --test                 # unit tests: tools, agent loop (scripted fake Gemini), validator, streaming, plus Scrapbook itself
node tests-e2e/smoke.mjs    # real Chromium: the agent through the real UI, with a fake Gemini playing a 4-step run
```

The agent tests check, among other things: the whole history is sent each call; bad arguments become readable errors the model recovers from; an unknown tool is rejected and retried once; invalid output stops the run with a clear reason; the step cap and abort work; invented citations get a ⚠; the Markdown log is complete. The end-to-end test needs Playwright (`npm i playwright && npx playwright install chromium`; or set `PLAYWRIGHT_DIR` / `CHROMIUM_PATH`).

## Project layout

```
lib/tools.js       the four tools + their schemas and error messages
lib/agent.js       the loop: history, step schema, argument validation, citation re-check
lib/agentlog.js    run -> Markdown log
lib/llm.js         Gemini client (streaming, JSON validation, one retry, backoff)  [from assignment 2]
lib/schema.js      JSON-Schema validator                                           [from assignment 2]
sidepanel/         the panel; the Agent view is new
examples/          sample session + run-examples.mjs
logs/              real conversation logs of the three examples
(everything else is Scrapbook: highlights, sessions, restore, export)
```

## License

[MIT](LICENSE)
