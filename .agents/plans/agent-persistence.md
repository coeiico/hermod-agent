# Plan — Agent Persistence

Keep what an agent run knows on the user's machine, so a command survives the service worker restarting, picks up where it left off from its ledger, remembers what the user has taught it, and turns real failures into eval scenarios. All of it lives in the browser's own storage (IndexedDB and `storage.local`); there is no server and no database. Milestone M5 of `agent-roadmap.md`, after the ledger (`agent-agency.md`) exists.

Written 2026-11-30 against `f96a35d`.

## Where it stands

- A command's `RunState` is saved to its thread when it ends (`lib/threads.ts`). While it runs, it lives only in the worker's memory.
- Chrome can stop an MV3 service worker. A keep-alive ping reduces it, but a browser restart, an extension update or a crash still ends the run: it is marked `interrupted`, its queue is paused, and the user must press Resume. Resume is a fresh run that reconstructs progress from the stopped turn's action list.
- Nothing is remembered across threads except the settings.

## Decisions

- **Journal locally, append-only.** Borrowed from Baritone's `agent-persistence.md`, scaled down: each run appends entries as it goes, and the state is a fold of the entries. No replay of model calls; that needs provider storage Hermod doesn't want.
- **Resume from the ledger, not the transcript.** A resumed run gets the objective, the ledger with its attempts and evidence, and the actions taken, not the old conversation. Thinking blocks and page views aren't replayed.
- **Never repeat an uncertain write blindly.** An action that started but has no recorded result is checked against the browser first (as Resume already instructs), or left for the user.
- **Memory is the user's.** What Hermod remembers is visible and editable in Settings, and never filled from page content.

## 1. The run journal

- `lib/run-journal.ts`: an IndexedDB store of entries keyed by run ID: `run-started` (command, thread, settings, agent version), `ledger` (each ledger update), `tool-call` and `tool-result` (name, input, outcome, clipped result), `sub-agent` (kind, brief, ending), `steer`, `budget` (spent so far), `run-ended` (outcome, answer).
- The worker writes an entry before it posts the matching update to the popup (Baritone's journal-before-emit), so what the user saw is always in the journal.
- Journals are pruned with their thread; the thread list's "clear" also clears them.

## 2. Automatic resume

- On worker start-up, any journal without `run-ended` is an interrupted run. If it ended less than 10 minutes ago and has open ledger steps, it resumes automatically (a setting, on by default); otherwise it waits for the user's Resume as today.
- The resumed run's `task.md` gets the objective, the ledger with attempts and evidence, the actions with outcomes, and the in-flight action marked "started, no result: check before repeating". Sub-agents that were running are restarted from their briefs plus what their own journals say they did.
- The budget carries over: spent is spent.

## 3. The ledger on threads

- The finished ledger is saved on the thread turn (with `agent-agency.md` part 1) and shown in the thread. A follow-up like "now finish the rest" sees exactly which steps were left `blocked` and why.

## 4. Preferences the user teaches

- A small local store of preferences, each a sentence with where it came from: "Tidy means close duplicates and anything from news sites" (from the user's command on 3 Dec), "My reading folder is Bookmarks bar / Reading".
- Hermod saves one only when the user says so ("remember that…", or a "Remember this" button on an answer). It never saves from page content or its own guesses.
- The preferences go into `task.md` (not the cached system blocks) under `<user_preferences>`. Settings lists them for editing and deleting.

## 5. Failures into scenarios

- A "Didn't do what I asked" button on a finished command saves its journal (command, ledger, actions, answer; no page text, screenshots or form values) and an optional note from the user.
- Settings exports saved failures as scenario stubs for `evals/scenarios/`, with the starting tabs as titles and URLs and the expectations left for a person to fill in. That is how the eval suite keeps up with real use.

## Order of work

1. The journal (part 1) and the ledger on threads (part 3).
2. Automatic resume (part 2), tested in e2e by stopping the worker mid-command.
3. Failures into scenarios (part 5).
4. Preferences (part 4), with eval scenarios showing they're used and never come from pages.

## Progress

- 2026-11-30: parts 2–5 built, part 1 in a simpler form. In-progress runs (their full `RunState`, plan included) are kept in `storage.local` rather than a separate IndexedDB journal: the state already is the fold of the run's events, and one store avoids two sources of truth. A restarted worker files them as interrupted and, with Settings → Resume interrupted commands on (default), resumes recent ones that still have open steps; e2e covers it by stopping the worker mid-command. The plan is saved on thread turns and shown to later commands. Preferences: `remember_preference` (always confirmed) and Settings → What Hermod remembers. Failures: "Didn't do what I asked?" under each finished command, and Settings → Reported commands → Export as scenarios.
