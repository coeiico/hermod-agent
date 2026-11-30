# Plan — Agent Agency

Give Hermod's agents a goal they hold on to: an objective and a task ledger the run keeps (not the model's memory), steps that only count as done with evidence, a run loop that refuses to end while steps are open, honest endings when it truly can't finish, and a pursuit loop that, when a step or a sub-agent fails, classifies the failure and tries a different approach until the goal is met, the budget is spent, or only the user can unblock it. Milestones M1 and M2 of `agent-roadmap.md`; each part is measured with `agent-evals.md`.

Written 2026-11-30 against `f96a35d`.

## Why agents stop early today

Read from the code, to be confirmed by the baseline:

- **The objective rewards stopping.** `browser_command/instructions.md` says "change the browser to match in as few tool calls as possible, and finish with one short line". On Haiku at `low` effort that reads as "do the obvious first thing and answer". Nothing asks it to account for every part of the command.
- **Nothing holds the goal.** The command is one line in `task.md`. A five-part command lives only in the model's attention; there is no list of parts, no record of which are done, and nothing the user or a later turn can see.
- **The run loop ends on any text answer.** `runner.ts` finishes as soon as a response has no tool calls. There is no check that the work is complete, and the only end-of-run safety is the forced answer after `maxTurns`, which tells the model nothing about why it has to stop or that it must say what is left.
- **A web task can end silently.** `lib/web-tasks.ts` sets `outcome = report?.status ?? 'done'`: a task that ends its turn without calling `report_result` is reported to the main agent as `done`.
- **"Done" is self-declared.** The web task reports `done` without showing what on the page proves `doneWhen`; the main agent answers from that report without checking.
- **One web task at a time in practice.** Nothing stops several, but the prompts only describe start → wait; "compare these three shops" runs serially or not at all.
- **No measurement.** The e2e suite scripts the model, so it tests the plumbing, never the agent's judgement. There is no way to tell whether a prompt change helped.

## Borrowed from Baritone

The Baritone backend (`baritone-platform/baritone-backend`) has the same agent shape as Hermod (agent directories, strict templates, effects on tools, a forced final turn, agents as tools for sub-agents). Its plans `agent-agency.md` and `agent-testing.md` design most of what Hermod lacks, though little of it is built there yet. Taken from them:

- **The plan is state, not reasoning.** The ledger is held by the run, not by the model's memory, and the runtime reads it.
- **Done needs evidence.** Marking a step done cites the tool call(s) that did it; code checks each cited call exists, succeeded and came after the step was added. A step can't be ticked off by assertion.
- **Seeded steps.** Code seeds the steps it already knows (for a web task: reach the goal, meet `doneWhen`, report), and the model can't remove them; it adds its own.
- **An answer check with a concluding phase.** A final answer with open steps is refused and the open steps go back to the model, a capped number of times. Past the cap, or out of turns, the run is *concluding*: checks record but don't refuse, and open steps are recorded as `blocked`, so it can never loop.
- **Run outcomes from the ledger:** `complete`, `gaps` (finished, some steps skipped or blocked with reasons), `partial` (stopped with steps open), `failed`.
- **Repeat-call guard.** A call identical to an earlier one that failed is not run again; the model is told to use the earlier result or change approach, and repeated attempts end the run.
- **Evals assert on actions and end state, not prose,** run each scenario several times and pass at a rate, and report the LLM rubric beside the checks; the judge can fail a case the checks pass (an untruthful answer), never pass one the checks fail. Low-confidence judgements go to a human review list.
- **Reconcile model output in code.** IDs the model invents are dropped (Hermod's `resolve.ts` already does this for tools; the web task's report `tabIds` and the ledger's cited calls get the same treatment).

Not taken: Baritone's durable journal, resume-from-journal and replay. Hermod's runs are short and already saved to threads; `RunState` plus the eval traces cover what we need.

## Decisions

- **The run loop stays generic.** The ledger store, answer checks, budgets and the concluding phase are runtime seams any agent opts into. The ledger tool lives in `ai/tools/`; nothing in `ai/runtime/` learns about browsers or web tasks.
- **Simple commands stay fast.** "Close my YouTube tabs" doesn't write a ledger, hit the gate or verify; the ledger is required only for commands with two or more parts or a web task. The suite's `single_step` cases guard latency and cost.
- **Pursuit is bounded.** Every retry and replan spends from the command's budget (turns, time, cost); a goal is never chased past it, and "blocked" is an honest outcome when only the user can unblock it.

## 1. The task ledger

A tool both agents can call, `update_plan` (in `ai/tools/plan.ts`, appended to the end of each agent's tool list so the cached prefix only grows):

```ts
{
  intent?: string,          // what the user wants, in a sentence, as the agent understood it; set on the first call
  steps: {
    text: string,
    status: 'pending' | 'in_progress' | 'done' | 'blocked' | 'skipped',
    basis?: number[],       // for done: the calls that did it, by their #n
    note?: string,          // for blocked and skipped: why
  }[],
}
```

- It replaces the whole list each call (simple, idempotent, and the model sees one current list). Seeded steps (below) must stay in it; a call that drops one is refused with a message saying so.
- The runner numbers every tool call in a run and starts each result with its number (`#7 `), so steps can cite them. A step marked `done` needs a `basis`, and every cited call must exist, have succeeded and come after the step was first listed; otherwise the tool refuses the update and says which citation is wrong. A turn whose only call is `update_plan` doesn't count against `maxTurns`.
- Seeded steps: the web task starts with its brief's goal and `doneWhen` as steps, put there by code, which it can complete but not remove. The main agent has none (its command is free text); it seeds its own from the command.
- The ledger lives on the run context (`RunContext.ledger`, a small generic store the runtime owns: intent, steps, updated-at), so the runtime can read it without knowing what the steps mean.
- `browser_command` writes it for a command with two or more parts or one that needs a web task, before acting; for a single-action command it doesn't. The web task writes it from its brief when the goal takes more than a couple of steps.
- `blocked` and `skipped` need a `note` saying why; the answer must repeat it.
- The popup shows it: a checklist under the command (the AI Elements `Task` / `Queue` components fit), updating live, with web task ledgers nested under their task. This is the user-facing "what does the agent think I asked for" view.
- The finished ledger is saved on the thread turn and rendered into `<earlier_in_thread>`, so "resume" and follow-ups see exactly which parts are open instead of reconstructing it from actions.

## 2. The completion gate

A runtime feature, opt-in per agent in `config.yaml` (`completion_gate: true`, added to `AgentConfigSchema`, `_template/config.yaml` and the overview):

- When a response would end the run (no tool calls, `end_turn`), the runner asks the agent's gate. The default gate reads the ledger: any step still `pending` or `in_progress` means "not finished".
- Not finished → the runner appends the assistant turn and a user message `<completion_check>` listing the open steps and saying: finish them, or mark each `blocked` or `skipped` with the reason, then answer. History stays append-only, so the cache holds.
- A capped number of refusals per run (`limits.maxNudges`, 3 to start, since part 4 refuses early give-ups too); the event `gate-nudged` is yielded so the UI and evals can count them.
- After the cap, or once the turn budget is spent, the run is *concluding*: the gate records but no longer refuses, the open steps are marked `blocked` ("not finished before the run ended"), and the answer must say so. The run's outcome is derived from the ledger: `complete`, `gaps`, `partial` or `failed`, shown in the popup and recorded in eval rows.
- An agent can add its own checks in `defineAgent` (functions from the run's state to a refusal message or null; every check runs, any refusal wins). The web task's own check refuses an ending without `report_result` ("call report_result before ending"), and a `done` report while a seeded step is still open. This is the generic shape of Claude Code's todo list plus a stop hook, and of Baritone's planned `AnswerCheck`.

## 3. Honest endings

- **Turn budget in view.** When 3 turns are left, the runner appends a short note after the tool results ("3 steps left: finish the open steps, or wrap up and say what's left"). The forced final answer gets an explicit message instead of silently dropping tools: "You are out of steps. Say what you finished and what is still left, from your plan."
- **No report means not done.** `lib/web-tasks.ts` maps a run that ends without `report_result` to `failed` ("ended without reporting"), with its last actions, never `done`.
- **Evidence for done.** `WebTaskReport` gains `evidence`: what on the page shows `doneWhen` holds ("Cart (1) lists Ethiopian Yirgacheffe 1 kg, total £18.50"). The prompt says to read or screenshot the page for it after the last action, not to recall it. The main agent's answer must not claim more than the report's evidence.
- **Repeat-call guard.** A call with the same tool and input as an earlier call in the run that failed is not run again; it returns "This exact call already failed (#n). Use a different approach." A third repeat ends the run as `failed` with the loop named. Identical successful calls are allowed: in a page, reading again after an action is normal.
- **Report IDs reconciled.** `report_result`'s `tabIds` outside the task's scope are dropped before the main agent sees the report.
- **Verify writes before answering.** For browser changes the main agent made, the tool results already say what changed; the instructions say to call `refresh_snapshot` only when a later step depends on the new layout, and to check the result against every ledger step before answering.

## 4. Pursuing the goal

When a step fails, the agent doesn't stop or answer around it: it finds out what kind of failure it was and, if another approach could work, makes a new plan and tries it, with a sub-agent if that fits, until the step is done, only the user can unblock it, or the budget runs out.

### Failure classes

Code classifies every tool error and every sub-agent ending, so the model doesn't have to guess and can't talk itself out of trying again. `ToolResult`'s `errorType` grows into these classes, and each web task report carries one:

| Class | Examples | What happens |
| --- | --- | --- |
| `transient` | API overloaded or rate limited, a page still loading, script injection during a navigation, a read that timed out | Retried in code with backoff (up to 2 times) before the model sees anything. Only a third failure reaches it, as `recoverable`. |
| `recoverable` | Element not found, a stale ref, an action that changed nothing, a search with no results, a web task that ended `failed` | The model must try a different approach (below). |
| `needs_user` | Sign-in, CAPTCHA, payment details, the final order button, a declined approval, a choice only the user can make | Stop that step. Ask with `ask_user` if a question unblocks it; otherwise mark it `blocked` with exactly what's left. Never route around it. |
| `refused` | A page guardrail refusal | Final for that action. No workaround, no retry. |
| `impossible` | The item doesn't exist or is out of stock, the page says so | Mark the step `skipped` with the evidence. No retry. |

### Attempts and replanning

- Each ledger step keeps its attempts: `{ approach, via, outcome, class }`, where `via` is the calls or the web task that carried it. Code records the attempt when a linked web task ends or a cited call fails; the model names the approach when it starts the step again (`update_plan` with a new `approach` on the step).
- A step with only `recoverable` failures can't be marked `blocked` until two distinct approaches have failed, or the run is concluding. The answer check refuses earlier give-ups with the failure and suggestions: "Step 3 failed once (the shop's search found nothing for 'usb c cable'). Try another way: browse the Cables category, search with other words, or use another site the user's command allows; or say why no other approach exists."
- Distinct means a different approach and, for web tasks, a different brief (another start, goal or method). Starting the same brief again is refused as a repeat.
- When a new web task carries a step that an earlier one failed, code adds the earlier attempts to its brief's context ("Tried before: searched 'usb c cable' on the shop's search box; no results"), so the second task never repeats the first blind. The brief names its step with a `step` field.
- What a different approach can be, in the instructions with examples: other search words; another way in (category pages, the site map, the site's own filter); splitting the step into smaller steps with a task each; reading first (a `page_digest`, `agent-subagents.md`) and then acting; a stronger web task (Sonnet at `high` effort) for a page the default one couldn't handle; another site, only when the user's goal isn't tied to one.

### Asking instead of ending

- A new tool, `ask_user`, lets either agent ask the user a short question mid-run ("Which size: 250 g or 1 kg?") and wait for the answer, which arrives as a steer. It goes through the same approval channel as confirmations, with a timeout (10 minutes in a web task, as confirmations have); a timeout marks the step `blocked` with the question.
- It is for choices and facts only the user has. The guardrails stay: it never asks for passwords, card numbers or codes.

### Budget in view

- Every command has a budget shared with its sub-agents (`agent-subagents.md` part 2): model turns, wall time and cost. Retries and replans spend from it.
- The agent sees what's left in each `<completion_check>` and in the turn-budget notes ("Left: 9 turns, 14 min, $0.31"). At 85% spent the run is concluding: no more refusals, open steps become `blocked`, and the answer says what was done and what wasn't.

### The goal at the end

- The run's outcome comes from the ledger: `complete` only when every step is `done` with evidence; `gaps` when some are `skipped` or `blocked` with reasons; `partial` when it stopped with steps open; `failed` when nothing was achieved.
- The answer leads with the outcome in plain words when it isn't `complete` ("Added 4 of the 5 items; the fifth is out of stock.").
- The evals' judge adds `persisted`: when a step failed and budget remained, the agent tried another approach before giving up.

## 5. Prompts and context

Rewrites, each measured:

- `browser_command`'s objective becomes "carry out every part of the command, in as few calls as you reliably can, then say what changed, part by part when there were several". "As few tool calls as possible" goes.
- Intent first: for multi-part or vague commands, restate the intent in the ledger (what a reasonable person means by "tidy", "the usual") before acting; ambiguity rules stay as they are.
- Examples: add two worked multi-part examples (one all-tabs, one mixed with a web task) showing ledger → actions → gate-free ending, and one where a part is blocked and the answer says so.
- Briefs: `doneWhen` must be checkable on a page ("the cart lists it"), not a restatement of the goal; `context` must carry every fact from the thread; an example of a weak and a strong brief.
- The web task's instructions gain a short "before you report" checklist: re-read the brief's goal and constraints, check each against the page, collect the evidence.
- Effort: measure `browser_command` at Haiku `low` vs `medium` and Sonnet `low` on the suite; the web task at Sonnet `medium` vs `high`. Pick defaults by completed rate first, then cost and median latency, and record the result in `decisions.md`.

## Progress

- 2026-11-30: parts 1–5 built. `ai/runtime/ledger.ts` (the plan, attempts, evidence rules), `ai/tools/plan.ts` (`update_plan`), answer checks and the concluding phase in `runner.ts`, `ai/tools/ask-user.ts`, failure classes on web task reports and attempts on plan steps (`lib/web-tasks.ts`), the shared budget (`lib/budget.ts`, Settings → Spend limit per command). Changes from the plan: evidence may come from before a step was listed and steps match by text without an id (the stricter rule made agents fight the ledger); failure classes live on sub-agent endings, not on every tool error; transient retries apply to read tools only. Measured: success 92% → 97% (M1), and the replanning scenario (`fallback-shop`) and search-down recovery pass every run.
