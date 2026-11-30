// How the main agent hands work inside web pages to a web task, and steers or
// stops it. Starting and waiting are separate calls so that waiting is a step
// a user's steer can interrupt: the main agent then decides where it goes.
// Several tasks can run at once; waiting can return when any one ends.
import { z } from 'zod';
import { budgetLeft, type ChildRuns } from '@/ai/runtime/context';
import { defineTool, type ToolRunContext } from '@/ai/runtime/tools';
import { WebTaskBrief } from '@/ai/agents/delegated/web_task/agent';

// A web task can run for 20 minutes; waiting on it must not time out first.
const WAIT_TIMEOUT_MS = 21 * 60_000;

const taskId = z.string().min(1).describe('The web task ID from start_web_task, like K1.');

function children(ctx: ToolRunContext): ChildRuns {
  if (!ctx.run.children) throw new Error('Web tasks are not available in this run.');
  return ctx.run.children;
}

export const startWebTask = defineTool({
  name: 'start_web_task',
  title: 'Start web task',
  effect: 'write',
  description:
    "Hand work inside web pages (clicking, typing, searching or reading through a site) to a web task, which works in its own window and reports back. Write the brief so that it needs nothing else: the task can't see this conversation or the snapshot. Give `step`, the plan step it carries, so earlier tries at that step reach it. Returns at once with the task's ID; start others that can run at the same time (up to 3), then call wait_for_web_task.",
  input: WebTaskBrief,
  confirm: ({ goal }) => ({ question: `Start a web task: ${goal}`, when: 'ask' }),
  async run(brief, ctx) {
    const id = await children(ctx).start(brief, ctx.callId, ctx.run);
    return `Started web task ${id}. Call wait_for_web_task with taskId "${id}" for its report.`;
  },
});

export const waitForWebTask = defineTool({
  name: 'wait_for_web_task',
  title: 'Wait for web task',
  effect: 'read',
  description:
    'Wait for web tasks to finish and get their reports. Give `taskId` for one task, or `taskIds` for several: `mode` "any" returns as soon as one ends (saying which are still running, so you can act on its report while the rest work), "all" waits for every one. Returns early when the user sends you a message while you wait; the tasks keep running.',
  input: z
    .object({
      taskId: taskId.optional(),
      taskIds: z.array(taskId).optional().describe('Several web task IDs, to wait on together.'),
      mode: z.enum(['any', 'all']).default('all').describe('With taskIds: return when any one ends, or when all have.'),
    })
    .refine((v) => v.taskId || v.taskIds?.length, 'Give taskId or taskIds.'),
  timeoutMs: WAIT_TIMEOUT_MS,
  async run({ taskId, taskIds, mode }, ctx) {
    const kids = children(ctx);
    const ids = [...new Set([...(taskId ? [taskId] : []), ...(taskIds ?? [])])];
    const waiting = ids.filter((id) => kids.running(id));
    // Tasks that already ended report at once.
    const ended = ids.filter((id) => !waiting.includes(id));
    const stopWaiting = new AbortController();
    const signal = AbortSignal.any([ctx.signal, stopWaiting.signal]);
    try {
      const reports = new Map<string, string>();
      for (const id of ended) reports.set(id, await kids.wait(id, signal));
      if (waiting.length && !(mode === 'any' && reports.size)) {
        const each = waiting.map((id) => kids.wait(id, signal).then((report) => ({ id, report })));
        const finished =
          mode === 'any'
            ? Promise.race(each).then((r) => [r])
            : Promise.all(each);
        const steered = ctx.run.steering ? [ctx.run.steering.waitForMessage(signal).then(() => undefined)] : [];
        const got = await Promise.race([finished, ...steered]);
        if (!got) {
          return `Web task${waiting.length > 1 ? 's' : ''} ${waiting.join(', ')} ${waiting.length > 1 ? 'are' : 'is'} still running. The user has sent you a message, which follows these results. Decide whether it changes your own work, a web task's, or both: pass it on with steer_web_task, stop a task with stop_web_task, or act on it yourself. Then call wait_for_web_task again.`;
        }
        for (const { id, report } of got) reports.set(id, report);
      }
      const still = ids.filter((id) => !reports.has(id) && kids.running(id));
      const parts = [...reports.values()];
      if (still.length) parts.push(`Still running: ${still.join(', ')}. Call wait_for_web_task again for them.`);
      const left = budgetLeft(ctx.run.budget);
      if (left) parts.push(left);
      return parts.join('\n\n');
    } finally {
      stopWaiting.abort();
    }
  },
});

export const steerWebTask = defineTool({
  name: 'steer_web_task',
  title: 'Steer web task',
  effect: 'read',
  description:
    "Pass the user's message on to a running web task, which reads it at its next step and follows it over its brief. Quote the user's words exactly in `message`; add anything the task needs to act on them in `note`.",
  input: z.object({
    taskId,
    message: z.string().min(1).describe("The user's words, exactly as they wrote them."),
    note: z.string().optional().describe('What the task should do about it, if that needs saying.'),
  }),
  async run({ taskId, message, note }, ctx) {
    const text = `The user says: "${message}"${note ? `\nThe main agent adds: ${note}` : ''}`;
    children(ctx).steer(taskId, text);
    return `Passed it on to web task ${taskId}. Call wait_for_web_task to keep waiting.`;
  },
});

export const stopWebTask = defineTool({
  name: 'stop_web_task',
  title: 'Stop web task',
  effect: 'read',
  description: 'Stop a running web task, for example when the user changed their mind. Then call wait_for_web_task for its final report.',
  input: z.object({ taskId }),
  async run({ taskId }, ctx) {
    children(ctx).stop(taskId);
    return `Stopping web task ${taskId}. Call wait_for_web_task for its final report.`;
  },
});

export const DELEGATION_TOOLS = [startWebTask, waitForWebTask, steerWebTask, stopWebTask];
