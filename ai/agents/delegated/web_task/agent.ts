// Works inside web pages for the main agent, which starts it with a brief and
// waits for its report. The brief is what the main agent writes; the caller
// attaches what the model must not be trusted to copy (the user's own words,
// their steering, the approval mode).
import { z } from 'zod';
import type { ApprovalMode, RunContext } from '@/ai/runtime/context';
import { defineAgent, type AnswerCheck, type ConfigOverrides } from '@/ai/runtime/definition';
import { PLAN_TOOL, renderLedger, type FailureClass } from '@/ai/runtime/ledger';
import type { Model } from '@/ai/runtime/model';
import { streamRun } from '@/ai/runtime/runner';
import { defineTool, ToolRefusal } from '@/ai/runtime/tools';
import { WEB_TASK_TOOLS } from '@/ai/tools/catalog';
import { askUser } from '@/ai/tools/ask-user';
import { updatePlan } from '@/ai/tools/plan';
import configYaml from './config.yaml?raw';
import instructions from './instructions.md?raw';
import system from './system.md?raw';
import task from './task.md?raw';

/** The brief the main agent writes when it starts a web task. */
export const WebTaskBrief = z.object({
  goal: z.string().min(1).describe("The outcome to reach, in one or two sentences, from the user's point of view."),
  context: z
    .string()
    .default('')
    .describe('Every fact from the thread and snapshot the task needs: names, quantities, preferences, earlier results.'),
  doneWhen: z.string().min(1).describe('How the task knows it has finished, and what it should report back.'),
  constraints: z.string().default('').describe('What not to do, and any limits ("Stop before checkout").'),
  step: z.number().int().optional().describe("The number of the step in your plan this task carries; earlier tries at that step are added to the brief."),
  start: z
    .union([
      z.object({ tabId: z.number().int().describe('An existing tab, when the command is about that page.') }),
      z.object({ url: z.url({ protocol: /^https?$/ }).describe("A page to open in the task's own window.") }),
    ])
    .describe('Where to start: a tab from the snapshot, or a URL to open.'),
});
export type WebTaskBrief = z.infer<typeof WebTaskBrief>;

/** What the task reports with report_result. */
export const WebTaskReport = z.object({
  status: z.enum(['done', 'needs_user', 'failed']),
  summary: z.string().min(1).describe('What you did and found, in a few plain sentences.'),
  evidence: z
    .string()
    .optional()
    .describe('For done: what you saw on the page, after your last action, that shows the goal is met ("Cart (1) lists Colombia Huila 250 g × 2").'),
  basis: z.array(z.number().int()).optional().describe('For done: the #numbers of the calls that did the work and showed the evidence.'),
  leftForUser: z.string().optional().describe('For needs_user: the exact step left for the user.'),
  failureClass: z
    .enum(['recoverable', 'impossible'])
    .optional()
    .describe("For failed: recoverable when another approach might still work, impossible when the page shows it can't be done (sold out, doesn't exist)."),
  tabIds: z.array(z.number().int()).default([]).describe('Pages worth showing the user.'),
  data: z.string().optional().describe('What done_when asked you to report.'),
});
export type WebTaskReport = z.infer<typeof WebTaskReport>;

export const reportResult = defineTool({
  name: 'report_result',
  title: 'Report result',
  effect: 'read',
  description:
    'Report how the task went, once, at the end; then finish with one short line. A done report needs evidence read from the page after your last action and the #numbers of the calls behind it, and no plan steps of your own left open. needs_user and failed mark your open steps blocked.',
  input: WebTaskReport,
  async run(report, ctx) {
    const ledger = ctx.run.ledger;
    if (report.status === 'done') {
      if (!report.evidence?.trim()) throw new ToolRefusal('Not reported: a done report needs evidence, what you saw on the page that shows the goal is met. Read the page if you need to.');
      const problem = ledger.checkBasis({ text: 'The report' }, report.basis, PLAN_TOOL);
      if (problem) throw new ToolRefusal(`Not reported: ${problem}`);
      const own = ledger.open.filter((s) => !s.seeded);
      if (own.length) {
        throw new ToolRefusal(
          `Not reported: steps of your plan are still open:\n${renderLedger({ steps: own })}\nFinish them (or mark them blocked or skipped with update_plan), or report needs_user or failed.`,
        );
      }
      ledger.completeSeeded(report.basis!);
    } else {
      ledger.blockOpen(report.leftForUser?.trim() || report.summary);
    }
    ctx.run.flags.add('reported');
    return 'Reported. End your turn now with one short line.';
  },
});

const mustReport: AnswerCheck = (run) =>
  run.flags.has('reported')
    ? null
    : 'You have not called report_result. Call it now: done with evidence and the calls behind it, needs_user with what is left for the user, or failed with what you tried.';

// update_plan and ask_user come after report_result, so the cached prefix only grows at its end.
export const webTaskAgent = defineAgent({ configYaml, system, instructions, task, tools: [...WEB_TASK_TOOLS, reportResult, updatePlan, askUser], checks: [mustReport] });

export interface WebTaskInput {
  brief: WebTaskBrief;
  /** The user's command, word for word. */
  userCommand: string;
  /** What the user said while the main agent worked, word for word, oldest first. */
  steering: readonly string[];
  /** Where it starts, as the model should read it: the tab's line, or the URL. */
  start: string;
  approval: ApprovalMode;
  now: string;
}

export function streamWebTask(ctx: RunContext, input: WebTaskInput, options: { model: Model; overrides?: ConfigOverrides }) {
  const { brief } = input;
  // The brief's goal and finish line are the plan's first steps, which the task can't drop.
  ctx.ledger.seed([`Reach the goal: ${brief.goal.trim()}`, `Check on the page: ${brief.doneWhen.trim()}`]);
  return streamRun(webTaskAgent, ctx, {
    model: options.model,
    overrides: options.overrides,
    variables: {
      goal: brief.goal.trim(),
      done_when: brief.doneWhen.trim(),
      context: brief.context.trim() || 'None given.',
      constraints: brief.constraints.trim() || 'None given.',
      user_command: input.userCommand.trim(),
      steering: input.steering.length ? input.steering.map((s, i) => `${i + 1}. ${s}`).join('\n') : 'None.',
      start: input.start,
      approval: input.approval,
      now: input.now,
    },
  });
}

/** How a web task ended, from its run: `done`, `needs_user` and `failed` come from its report. */
export type WebTaskOutcome = WebTaskReport['status'] | 'stopped' | 'interrupted' | 'error';

/** The failure class of a task's ending, for the main agent's plan (see agent-agency.md). */
export function failureClassOf(outcome: WebTaskOutcome, report?: WebTaskReport): FailureClass | undefined {
  if (outcome === 'done' || outcome === 'stopped' || outcome === 'interrupted') return undefined;
  if (outcome === 'needs_user') return 'needs_user';
  return report?.failureClass ?? 'recoverable';
}

/** The task's ending as the main agent reads it, from wait_for_web_task. */
export function formatReport(
  id: string,
  ending: { outcome: WebTaskOutcome; report?: WebTaskReport; finalText?: string; error?: string; lastActions?: readonly string[]; unreadSteering?: readonly string[] },
): string {
  const cls = failureClassOf(ending.outcome, ending.report);
  const advice =
    cls === 'recoverable'
      ? ' (recoverable: another approach may work)'
      : cls === 'impossible'
        ? " (impossible: the page shows it can't be done)"
        : cls === 'needs_user'
          ? ' (needs the user)'
          : '';
  const lines = [`Web task ${id} ended: ${ending.outcome}${advice}.`];
  if (ending.report) {
    lines.push(`Summary: ${ending.report.summary}`);
    if (ending.report.evidence) lines.push(`Evidence: ${ending.report.evidence}`);
    if (ending.report.leftForUser) lines.push(`Left for the user: ${ending.report.leftForUser}`);
    if (ending.report.data) lines.push(`Data: ${ending.report.data}`);
    if (ending.report.tabIds.length) lines.push(`Pages to show: ${ending.report.tabIds.map((t) => `T${t}`).join(', ')}`);
  } else if (ending.finalText) {
    lines.push(`It ended without a report. Its last words: ${ending.finalText}`);
  }
  if (ending.error) lines.push(`Error: ${ending.error}`);
  if (ending.lastActions?.length) lines.push('Its last actions, oldest first:', ...ending.lastActions.map((a) => `- ${a}`));
  if (ending.unreadSteering?.length) {
    lines.push('Steering that reached it too late to act on:', ...ending.unreadSteering.map((s) => `- ${s}`));
  }
  return lines.join('\n');
}
