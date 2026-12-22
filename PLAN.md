# Scrapbook agent — EAG Session 3 plan

Assignment (due Dec 26, 2026, 1000 pts): turn the extension into a simple **agentic** one. The agent must do something an LLM can't do alone, **call the LLM in a loop** with the full history each time, **show the reasoning chain** (every tool call and result), have **at least 3 custom tools** (clear name, described schema, helpful error messages), and ship **LLM logs** plus a README saying which tools were used for each example. YouTube video + GitHub repo.

Repo: its own repo (`eag-assignment-3`, remote to be supplied). Starts as a copy of `eag2/` (so it inherits the Gemini adapter, schema validator, Settings and bring-your-own-key); `eag2/` is not touched.

## Decisions (signed off)

| # | Decision | Choice |
|---|---|---|
| 1 | Base | **Scrapbook**, built on the Session 2 LLM layer |
| 2 | Provider | **Gemini only**, bring your own free key (same as Session 2). Default model: the more reliable of the two measured in Session 2 |
| 3 | Agent task | A **research agent over your own session**. Example: *"Which of my sources disagree on feeding ratios? Give exact quotes with citations and highlight them."* |
| 4 | Loop | The model replies with JSON `{thought, action: {tool, args} | {final}}`; each turn sends the whole history (query, replies, tool calls, results). Replies are validated with the Session 2 validator and retried once on failure. **Step cap** (default 8) and a stop button |
| 5 | Chain UI | New **Agent** view: each step shows thought, tool call (name + args), result (trimmed, expandable), then the final answer with citations |
| 6 | Logs | Every run is saved as markdown in `logs/` (copy-paste of the conversation, tool calls and results) and committed |
| 7 | Videos / repos | Separate repo; no video files in any repo |

## Tools (4)

| Tool | Args | Does | Why an LLM can't do it alone |
|---|---|---|---|
| `search_library` | `query`, `limit?` | Exact/keyword search across saved sources, highlights and notes of the active session; returns ids, titles, snippets | It cannot see your data |
| `read_source` | `source_id`, `max_chars?` | Fetches and extracts the text of a saved URL (readable text, citation metadata) | It cannot browse, and would invent the content |
| `verify_quote` | `source_id`, `quote` | Checks whether the quote really appears in the source (uses `lib/anchor.js`), returns exact match / fuzzy match / not found | This is where LLMs hallucinate quotes |
| `calculate` | `expression` | Safe arithmetic evaluator (no `eval`): baker's percentages, ratios, unit conversions | LLMs miscompute |

Plus a write action the agent can take at the end, guarded by the user: `add_highlight(source_id, quote, note?)`. **Needs a decision before build: should it be a 5th tool, or a button the user clicks on the final answer?** Recommended: a button (the agent proposes, you confirm), so the agent never edits your data on its own.

Every tool returns `{ok:true, ...}` or `{ok:false, error:"what went wrong and what to try instead"}`; schemas are declared once and also sent to the model in the system prompt.

## Examples for the README and video (each lists the tools used)

1. **Disagreement finder**: which sources disagree on feeding ratios, with verified quotes. (`search_library`, `read_source`, `verify_quote`)
2. **Hydration check**: "what hydration is the recipe in my loaf-lab source, and how much water for 600 g flour at 78%?" (`search_library`, `read_source`, `calculate`)
3. **Catch the made-up quote**: ask the agent to confirm a quote that is slightly wrong; `verify_quote` returns *not found* and the agent corrects it. (`verify_quote`, `search_library`)

## Phases

| Phase | Scope | Effort |
|---|---|---|
| 1 | Copy of eag2; tool registry with schemas and error messages; the four tools with unit tests | ~4 h |
| 2 | Agent loop (history, validation, retry, step cap, stop) with a scripted fake Gemini for tests | ~3 h |
| 3 | Agent view with the visible chain; save logs; confirm-to-highlight button | ~3 h |
| 4 | Run the three examples live, commit logs; README with screenshots and a tool-per-example table; video | ~3 h |

## Risks

- Free-tier 503/429: backoff and a visible "model busy, retrying" step in the chain.
- `read_source` fetches arbitrary saved URLs: only URLs already saved in the session, text extraction only, size cap.
- A small model may loop or invent tool names: the step cap, schema-validated actions and "unknown tool, available tools are …" errors cover this.
- Needs Session 2's layer first. If Session 2 slips, Session 3 slips with it.

## Status (2026-12-22)

- Built: agent loop with full history per call, 4 tools (`search_library`, `read_source`, `verify_quote`, `calculate`) with validated args and model-readable errors, reasoning chain UI, citations re-checked after the answer, "add highlight" button on the answer, downloadable log.
- Three live example runs saved in `logs/` (single runs, non-deterministic); 52 unit tests, e2e with a scripted fake Gemini passing.
- Open: demo video link in README.
