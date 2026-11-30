# Plan — Sub-agents

Turn Hermod's one sub-agent (the web task) into a small, general sub-agent framework the main agent orchestrates: several kinds of sub-agent behind one interface, several running at once, one budget shared across the whole run tree, failures that come back classified so the main agent can replan, and an independent check of web work before the main agent says it's done. Milestones M2 and M3 of `agent-roadmap.md`; the replanning rules themselves are in `agent-agency.md` part 4.

Written 2026-11-30 against `f96a35d`.

## Where it stands

- `RunContext.children` (`ChildRuns`: start, wait, steer, stop) is generic, but `lib/web-tasks.ts` implements it for `web_task` only, and `start` takes only a web task brief.
- The main agent's prompts describe start → wait for one task. Several can be started, but nothing says when or how.
- Each web task has its own limits (60 turns, 20 minutes); the command has its own (20 turns, 30 minutes). Nothing adds them up, and there is no cost limit at all.
- A web task's ending reaches the main agent as text (`formatReport`), with no failure class and no link to what part of the command it carried.

## Decisions

- **The main agent is the orchestrator.** It owns the objective and the ledger; sub-agents own a step (or part of one) each and report back. Sub-agents never start sub-agents (depth 1), which keeps cost and confusion bounded; a sub-agent that needs help reports `failed` or `needs_user` and the main agent replans.
- **Sub-agents are chosen by the job, not by default.** Tab, window and library work stays with the main agent. Work inside pages goes to a web task. Reading many pages to answer a question goes to a page digest. Checking that web work really happened goes to the verifier. Each kind is added only when a scenario shows the need.
- **One budget for the run tree.** A command's turns, time and cost cover its sub-agents. The user sets the per-command cost cap in Settings.

## 1. One interface, several kinds

- `ChildRuns.start(input, parentCallId)` becomes `start(kind, input, parentCallId)`. The worker (`lib/sub-agents.ts`, grown from `lib/web-tasks.ts`) maps each kind to its agent, input schema, limits, scope and report format.
- Each kind's start tool is defined beside the main agent (`delegation.ts`), so the model sees `start_web_task`, `start_page_digest`, … with their own schemas, while `wait_for_sub_agents`, `steer_sub_agent` and `stop_sub_agent` are shared. The old web task tool names stay until the evals show the renamed ones work as well, then go (appending, never reordering, the catalog).
- Every brief carries `step`: the index of the main ledger step it serves. The worker records the sub-agent's ending as an attempt on that step (`agent-agency.md` part 4) and adds earlier failed attempts for that step to the new brief's context.
- Every ending comes back structured: `{ id, kind, step, outcome: done | needs_user | failed | stopped | error, class, summary, evidence?, leftForUser?, data?, tabIds, spent: { turns, seconds, usd } }`, rendered for the model by one `formatReport`.

## 2. Shared budget

- `RunContext` gains `budget`: a shared ledger of turns, seconds and USD for the whole command, with a parent and children drawing from it. The runner charges every model response (from its usage and the model's prices in `ai/models.ts`) and checks before each turn.
- Defaults: the per-command cost cap from Settings (proposed default $0.50, adjustable; the evals raise it per scenario where needed), 30 minutes, and the existing turn limits per agent. A sub-agent may also be given a slice ("this task may spend up to $0.15").
- At 85% of any budget the whole tree is concluding (`agent-agency.md` part 2): sub-agents are told to wrap up and report; the main agent stops starting new ones and answers.
- Budget left is shown to the main agent in each report and in the completion check, so replanning is priced.

## 3. Parallel sub-agents

- `wait_for_sub_agents` takes `ids: string[]` and `mode: 'any' | 'all'`: `any` returns as soon as one ends (with the others' state), so the main agent can react, replan or start the next while the rest run. It still returns early on a steer.
- A cap of 3 running sub-agents per command (`MAX_RUNNING_SUB_AGENTS`), refused with a message the model can act on.
- The instructions describe when to fan out ("compare three shops", "do X on each of these tabs", "find it on any of these sites") and to give each its own complete brief, and when not to (steps that depend on each other).
- Web tasks on the same site run in separate windows; scope claiming (`ai/tools/scope.ts`) already keeps their tabs apart.

## 4. Page digest

`delegated/page_digest` (Haiku 5.5, `low` effort, read-only tools `get_page_text`, `get_page_links`, `read_page`, `find`, no actions): reads the tabs or URLs it is given, follows links within one site when the question needs it (up to a page limit), and returns a structured digest: an answer to the question, per-source findings with the tab or URL each came from, and what it couldn't read. "Which of these tabs mention Rust", "summarise my open tabs", "what does this page's pricing say for teams".

It keeps long page text out of the main agent's context and costs a fraction of a web task. Added when the baseline shows read-heavy scenarios bloating the main agent or Haiku misreading long pages.

## 5. Verifier

`delegated/web_verify` (Haiku 5.5, read-only page tools in the web task's own tabs): after a web task reports `done`, the worker (code, not the model) runs it with the brief's `doneWhen`, the report's `evidence` and the task's tabs. It reads the pages fresh and answers `confirmed`, `contradicted` (with what it saw) or `unclear`.

- `contradicted` turns the ending into `failed` (`recoverable`) with the verifier's observation, and the main agent replans.
- `unclear` passes the report through with the note, and the main agent's answer hedges.
- It runs only for web tasks whose brief changes something (`effect: write`); a pure lookup is checked by its evidence alone.

This is Baritone's "fence" idea, made cheap: an independent look at the end state, enforced by code. It is added when the evals show web tasks reporting `done` while the checks fail.

## 6. The orchestrator's instructions

`browser_command/instructions.md` gets a section on orchestration, with worked examples:

- Plan the ledger first; decide per step who does it (itself, a web task, a digest), and which steps can run at once.
- Write each brief so it stands alone: goal, `doneWhen` checkable on a page, every fact the task needs, constraints, the step it serves.
- Read each report against its step: `done` with evidence → mark the step done citing the wait call; anything else → follow the failure class (`agent-agency.md` part 4).
- Never claim a sub-agent's result beyond its evidence; say what's left for the user.

## Order of work

1. Structured endings and `step` on briefs (part 1, keeping the web task tool names) and the shared budget (part 2): M2, with the replanning rules.
2. Parallel waits (part 3) and the orchestration instructions (part 6): M3.
3. Page digest (part 4) and verifier (part 5), each only when its eval signal is there.

Each lands with an eval run and updates `hermod-agents-overview.md` (kinds, budget, depth), `e2e/model.mjs` (renamed tools) and `codebase-map.md`.

## Progress

- 2026-11-30: parts 1 (partly), 2, 3 and 6 built. Briefs carry `step`; endings come back with a failure class and feed attempts on the main plan; the budget is shared; `wait_for_web_task` waits on several tasks (`any` or `all`), up to 3 at once; the main agent's instructions cover fanning out, briefs that leave personal choices to the user, and comparisons that check the whole set. `ChildRuns.start` takes the parent run context (for the plan) instead of a `kind`: with only one kind of sub-agent, a kind parameter would be speculative. Parts 4 (page digest) and 5 (verifier) are not built: the evals show no need yet (see `agent-roadmap.md` Status).
