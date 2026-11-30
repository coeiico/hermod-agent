// A run's plan, held by the run rather than in the model's memory: the user's
// intent as the agent understood it, and the steps to get there. Every tool
// call in a run is numbered (#1, #2, …) and recorded here, so a step can only
// be marked done by citing the calls that did it, and code can check them.
// Steps seeded by code (from a web task's brief) can be completed but not
// removed. The run loop reads the open steps to decide whether the agent may
// finish.

export type StepStatus = 'pending' | 'in_progress' | 'done' | 'blocked' | 'skipped';

/** How a failure should be handled; see `agent-agency.md`. */
export type FailureClass = 'transient' | 'recoverable' | 'needs_user' | 'refused' | 'impossible';

export interface Attempt {
  /** What was tried, in the agent's words or the brief's goal. */
  approach: string;
  /** The calls or sub-agent that carried it, like "#4" or "web task K2". */
  via?: string;
  outcome: 'done' | 'failed' | 'needs_user' | 'stopped';
  failureClass?: FailureClass;
  /** What happened, briefly. */
  detail?: string;
}

export interface LedgerStep {
  id: number;
  text: string;
  status: StepStatus;
  /** For done: the calls that did it. */
  basis?: number[];
  /** For blocked and skipped: why. */
  note?: string;
  /** Put there by code; can't be removed. */
  seeded?: boolean;
  /** How the agent is going about it now; a change records the old one as a failed attempt. */
  approach?: string;
  attempts: Attempt[];
}

export interface CallRecord {
  n: number;
  name: string;
  ok: boolean;
  /** For a failed call, the error type. */
  error?: string;
}

/** What the UI and threads keep of a ledger. */
export interface LedgerView {
  intent?: string;
  steps: { id: number; text: string; status: StepStatus; note?: string; basis?: number[]; seeded?: boolean; approach?: string; attempts?: Attempt[] }[];
}

/** The run's outcome, from its ledger. */
export type RunOutcome = 'complete' | 'gaps' | 'partial' | 'failed';

export interface StepInput {
  id?: number;
  text: string;
  status: StepStatus;
  basis?: number[];
  note?: string;
  approach?: string;
}

/** A ledger update the agent asked for that breaks a rule; the message says which. */
export class LedgerRefusal extends Error {
  override name = 'LedgerRefusal';
}

const OPEN: readonly StepStatus[] = ['pending', 'in_progress'];

/** The tool that updates the plan (in `ai/tools/plan.ts`). The runner treats it as bookkeeping, not work. */
export const PLAN_TOOL = 'update_plan';

export class Ledger {
  intent?: string;
  steps: LedgerStep[] = [];
  private calls: CallRecord[] = [];
  private nextId = 1;
  /** Bumped on every change, so the runner can tell when to report it. */
  version = 0;
  /** Set once the run is concluding: open steps have been marked blocked. */
  concluded = false;

  /** Numbers a tool call; the runner records its outcome with `finishCall`. */
  startCall(name: string): number {
    const n = this.calls.length + 1;
    this.calls.push({ n, name, ok: false });
    return n;
  }

  finishCall(n: number, ok: boolean, error?: string): void {
    const call = this.calls[n - 1];
    if (call) Object.assign(call, { ok, error });
  }

  get callCount(): number {
    return this.calls.length;
  }

  call(n: number): CallRecord | undefined {
    return this.calls[n - 1];
  }

  /** Adds steps code already knows, which the agent can complete but not remove. */
  seed(texts: readonly string[]): void {
    for (const text of texts) this.steps.push({ id: this.nextId++, text, status: 'pending', seeded: true, attempts: [] });
    this.version++;
  }

  get open(): LedgerStep[] {
    return this.steps.filter((s) => OPEN.includes(s.status));
  }

  get isEmpty(): boolean {
    return this.steps.length === 0;
  }

  /**
   * Checks that `basis` cites successful work calls of this run; returns a
   * problem or null. Calls made before the step was listed count: an agent
   * may act first and write its plan after.
   */
  checkBasis(step: Pick<LedgerStep, 'text'>, basis: readonly number[] | undefined, planTool: string): string | null {
    if (!basis?.length) return `Step "${step.text}" is marked done without a basis: cite the calls (#n) that did it.`;
    for (const n of basis) {
      const call = this.call(n);
      if (!call) return `Step "${step.text}" cites #${n}, which doesn't exist (the last call is #${this.callCount}).`;
      if (call.name === planTool) return `Step "${step.text}" cites #${n}, a plan update; cite the calls that did the work.`;
      if (!call.ok) return `Step "${step.text}" cites #${n} (${call.name}), which failed${call.error ? ` (${call.error})` : ''}; a failed call isn't evidence.`;
    }
    return null;
  }

  /**
   * Replaces the plan with the agent's list. Existing steps are matched by id.
   * Throws LedgerRefusal (changing nothing) when a rule is broken.
   */
  update(input: { intent?: string; steps: readonly StepInput[] }, planTool: string): void {
    const problems: string[] = [];
    const byId = new Map(this.steps.map((s) => [s.id, s]));
    const kept = new Set<number>();
    const next: LedgerStep[] = [];
    const sameText = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
    for (const item of input.steps) {
      // A step without an id is the existing one with the same text, if any.
      const existing =
        item.id !== undefined ? byId.get(item.id) : this.steps.find((s) => !kept.has(s.id) && sameText(s.text, item.text));
      if (item.id !== undefined && !existing) {
        problems.push(`There is no step ${item.id}; leave out id for a new step.`);
        continue;
      }
      const step: LedgerStep = existing
        ? { ...existing, text: existing.seeded ? existing.text : item.text, status: item.status, basis: item.basis, note: item.note, attempts: [...existing.attempts] }
        : { id: -1, text: item.text, status: item.status, basis: item.basis, note: item.note, attempts: [] };
      if (existing) kept.add(existing.id);
      const approach = item.approach?.trim();
      if (approach && existing?.approach && approach !== existing.approach) {
        step.attempts.push({ approach: existing.approach, outcome: 'failed', detail: 'replaced by a new approach' });
      }
      if (approach) step.approach = approach;
      if (step.status === 'done') {
        const problem = this.checkBasis(step, step.basis, planTool);
        if (problem) problems.push(problem);
      } else if ((step.status === 'blocked' || step.status === 'skipped') && !step.note?.trim()) {
        problems.push(`Step "${step.text}" is ${step.status} without a note saying why.`);
      } else if ((step.status === 'blocked' || step.status === 'skipped') && !this.concluded) {
        const problem = gaveUpEarly(step);
        if (problem) problems.push(problem);
      }
      next.push(step);
    }
    for (const step of this.steps) {
      if (step.seeded && !kept.has(step.id)) problems.push(`Step ${step.id} ("${step.text}") was set by the brief and can't be removed; include it with its id.`);
    }
    if (problems.length) throw new LedgerRefusal(problems.join('\n'));
    for (const step of next) if (step.id === -1) step.id = this.nextId++;
    if (input.intent?.trim()) this.intent = input.intent.trim();
    this.steps = next;
    this.version++;
  }

  /** Records an attempt at a step (from code: a sub-agent's ending). */
  addAttempt(stepId: number, attempt: Attempt): void {
    const step = this.steps.find((s) => s.id === stepId);
    if (!step) return;
    step.attempts.push(attempt);
    this.version++;
  }

  /** Marks the given open steps done with `basis` (already checked by the caller). */
  completeSeeded(basis: number[]): void {
    for (const step of this.steps) if (step.seeded && OPEN.includes(step.status)) Object.assign(step, { status: 'done', basis });
    this.version++;
  }

  /** Marks every open step blocked with `note`. */
  blockOpen(note: string): void {
    for (const step of this.open) Object.assign(step, { status: 'blocked', note });
    this.version++;
  }

  /** The run is ending without its open steps: they are marked blocked with `note`. */
  conclude(note: string): void {
    this.blockOpen(note);
    this.concluded = true;
  }

  outcome(): RunOutcome | undefined {
    if (this.isEmpty) return undefined;
    if (this.open.length) return 'partial';
    if (this.steps.every((s) => s.status === 'done')) return 'complete';
    if (this.steps.some((s) => s.status === 'done')) return 'gaps';
    return 'failed';
  }

  view(): LedgerView {
    return {
      ...(this.intent ? { intent: this.intent } : {}),
      steps: this.steps.map((s) => ({
        id: s.id,
        text: s.text,
        status: s.status,
        ...(s.note ? { note: s.note } : {}),
        ...(s.basis?.length ? { basis: s.basis } : {}),
        ...(s.seeded ? { seeded: true } : {}),
        ...(s.approach ? { approach: s.approach } : {}),
        ...(s.attempts.length ? { attempts: s.attempts } : {}),
      })),
    };
  }
}

/**
 * A step whose sub-agent failed in a way another approach could fix can't be
 * given up after one try: the agent must try a second way first, or say in
 * the note why no other approach exists.
 */
function gaveUpEarly(step: LedgerStep): string | null {
  const failed = step.attempts.filter((a) => a.outcome === 'failed');
  if (!failed.length || failed.some((a) => a.failureClass && a.failureClass !== 'recoverable')) return null;
  if (new Set(failed.map((a) => a.approach)).size >= 2) return null;
  if (/^no other approach/i.test(step.note?.trim() ?? '')) return null;
  const last = failed.at(-1)!;
  return `Step "${step.text}" has had one try (${last.approach}${last.via ? ` via ${last.via}` : ''}: ${last.detail ?? 'failed'}). Try another way first: other search words, the site's categories or filters, a smaller step, or a new web task whose brief says what was tried. If truly no other approach exists, start the note with "No other approach:" and say why.`;
}

/** The plan as the model reads it in tool results and checks. */
export function renderLedger(view: LedgerView): string {
  if (!view.steps.length) return 'The plan is empty.';
  const lines = view.intent ? [`Intent: ${view.intent}`] : [];
  for (const s of view.steps) {
    const extra = [s.basis?.length ? `basis ${s.basis.map((n) => `#${n}`).join(', ')}` : '', s.note ?? '', s.approach && s.status !== 'done' ? `approach: ${s.approach}` : '', s.seeded ? 'from the brief' : ''].filter(Boolean).join('; ');
    lines.push(`${s.id}. [${s.status}] ${s.text}${extra ? ` (${extra})` : ''}`);
    for (const a of s.attempts ?? []) lines.push(`   tried: ${a.approach}${a.via ? ` via ${a.via}` : ''} → ${a.outcome}${a.failureClass ? ` (${a.failureClass})` : ''}${a.detail ? `: ${a.detail}` : ''}`);
  }
  return lines.join('\n');
}
