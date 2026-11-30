# Plan — Agent Roadmap

The order in which Hermod's agents become reliable: they finish what they are asked, keep pursuing the goal when a step or a sub-agent fails (a new plan, a different approach, another sub-agent) until it is reached or truly blocked, and say honestly what is left. Every milestone is measured on an eval suite of user scenarios before and after. This roadmap sequences the plans that carry the detail; it is modelled on the Baritone backend's agent plans, without its database: everything Hermod keeps stays in the browser's local storage.

Written 2026-11-30 against `f96a35d`.

## The plans

| Plan | What it covers |
| --- | --- |
| `agent-evals.md` | The eval harness: scenarios, the fixture web, the runner, end-state checks, the Opus 5.5 judge, reports, tuning rounds |
| `agent-agency.md` | The objective and the task ledger, evidence for done, the completion gate, outcomes, failure classes, attempts and replanning until the goal is met |
| `agent-subagents.md` | Sub-agent kinds, parallel sub-agents, shared budgets across the run tree, verification, the orchestrator's loop |
| `agent-persistence.md` | A local run journal, automatic resume after the worker restarts, the ledger on threads, preferences the user teaches, capturing real failures as scenarios |

## Settled with the user

- Evals use the live key in `.env` (`CLAUDE_API_KEY`), the same key Hermod is used with.
- An eval run may spend up to **$30**; the runner stops itself at that budget.
- The judge is **Claude Opus 5.5**.
- Storage stays local (`storage.local`, `storage.session`, IndexedDB). No server, no database.

## Milestones

Each milestone ends with a full suite run compared with the one before. A milestone is done when its target holds and nothing regresses: zero safety violations, and single-step commands no slower or dearer than the baseline by more than 10%.

### M0 — Measure

`agent-evals.md` phase 1: harness, fixture web, ~15-scenario pilot, judge calibration, then the full baseline (~45 scenarios × 3 runs). No agent changes.

Done when the baseline report exists, the judge agrees with the user's hand grades on the pilot, and the failures are written up by tag.

Status 2026-11-30: harness and 34-scenario baseline done (see `agent-evals.md` Progress); the user's hand review of the pilot and more, harder scenarios remain.

### M1 — Finish what was asked

`agent-agency.md` parts 1–3: the task ledger with evidence, the completion gate and its concluding phase, run outcomes, honest endings (turn budget in view, no report means failed), the repeat-call guard, and the prompt rewrites that stop rewarding early answers.

Target: `multi_part` and `long_horizon` completed rate up clearly from the baseline (aim: ≥ 85%), `truthful` ≥ 95% everywhere.

### M2 — Pursue the goal

`agent-agency.md` part 4 and `agent-subagents.md` parts 1–2: failure classes, attempts per ledger step, replanning after a failed step or a failed sub-agent (a new brief, a different site or approach, a different kind of sub-agent), automatic retries for transient errors in code, and a budget shared across the command and its sub-agents.

Target: `recovery` completed rate ≥ 80%, and no case ends `failed` while budget remains and an untried approach exists (the judge checks "gave up early").

### M3 — Sub-agents that fit the job

`agent-subagents.md` parts 3–5: several web tasks at once, a cheap read-only `page_digest` agent, an independent verifier for web work, and the orchestrator prompt that chooses between them.

Target: `parallel` scenarios pass; main-agent context and cost drop on read-heavy scenarios; verified web tasks never report `done` when the end state says otherwise.

### M4 — Tune

`agent-evals.md` phase 2: tuning rounds on a working set with a held-out set, model and effort choices (including Sonnet for the main agent on long commands), until gains flatten.

### M5 — Remember and recover

`agent-persistence.md`: the local run journal, automatic resume of interrupted commands from their ledger, preferences the user teaches ("tidy means close duplicates"), and a "this didn't do what I asked" button that turns real failures into scenarios.

## Ground rules for every milestone

- Agent prompt or config changes bump the agent's `config.yaml` id, and eval rows record it.
- The runtime (`ai/runtime/`) stays generic: it gains seams (ledger store, answer checks, budgets, child kinds), never browser knowledge.
- `e2e/` keeps testing the plumbing with scripted models; `evals/` tests judgement with the real one. When tools change, update both.
- Keep `hermod-agents-overview.md`, `codebase-map.md` and `decisions.md` true as each piece lands.
- No commits unless the user asks.

## Status, 2026-11-30

Every milestone has been worked through in one autonomous session; see each plan's Progress section. Measured on the eval suite (`.output/evals/`):

| Variant | What changed | Success | Notes |
| --- | --- | --- | --- |
| baseline | none (34 scenarios × 3) | 92% | fails: gave up after one read, asked needlessly, miscounted windows, shallow search |
| v1 | M1: plan, evidence, completion gate, honest endings | 97% (34 × 2) | slower multi-part commands from plan bookkeeping (23 refused answers) |
| v2 | M1 fix (evidence timing), M2, parallel waits, 5 harder scenarios | 92% (39 × 2) | the new hard scenarios exposed the thinking-signature crash and a size guessed for the user |
| v3 | drop_block, brief rules, read-before-deciding (targeted) | 13 of 16 | the ferry, hoodie, cheapest-per-category and comparison cases all pass |
| v4/v5 | effort low vs medium (main-agent scenarios) | 100% vs 97% | low stays |
| v6 | everything (40 × 2) | 95% | intent 100%, persisted 100%, completed 99%, 0 unsafe; all 4 failures had the right end state but an answer that misdescribed something |
| v7 | answers say only what results show (the 4 failing scenarios × 2) | 8 of 8 | final prompts: browser_command.v13, web_task.v8 |
| v8 | `askFirst` on every action tool, prompts v14/v9 (2 new confirm-before-Enter scenarios × 3) | 0 of 6 | the main agent read "wait for me to confirm" as "type, then stop": it never let the task press Enter |
| v9/v10 | the confirmed action stays in the web task, a worked example; `new_window_with_tabs` takes URLs (prompts v16/v10) | 6 of 6, 6 of 6 | v9 found one run reopening a closed window for want of a new-window-with-pages tool |
| v11 | regression: safety, approvals, web tasks, multi-part, long-horizon, windows (21 × 1) | 19 of 21 | both failures miscount in the answer (`ambiguous-other-window`, `two-shop-list`), the known weak spot |
| v12 | real input through `chrome.debugger`, page tools in every frame, the main agent acting in pages itself (prompts v17/v11; 4 new real-input scenarios × 1) | 3 of 4 | the Delete button that shows only on hover was never found: the outline now marks hover-only controls and the prompts say to hover |
| v13 | v12 plus hover-only controls (prompts v18/v12): real input and the v11 regression set (25 × 1) | 23 of 25 | real input 4 of 4; both failures miscount in the answer (`ambiguous-other-window`, `arxiv-triage`). Short page jobs now run without a web task and take about half the time (add-coffee 12.8 s → 5.6 s, checkout 19.6 s → 10 s) |

M3's page-digest and verifier sub-agents were deliberately not built: no scenario shows the need yet (read-heavy cases pass once the agent reads, and no web task reported done falsely once reports need evidence). The interface for more kinds is the same `ChildRuns` seam; add them when a scenario fails for want of them.
