// update_plan: the agent's plan for the run, kept by the run (RunContext.ledger)
// so it can't be forgotten halfway. The intent as the agent understood it, and
// the steps; a step counts as done only when it cites the calls (#n) that did
// it, and the run won't end while steps are open (the completion gate).
import { z } from 'zod';
import { LedgerRefusal, PLAN_TOOL, renderLedger } from '../runtime/ledger';
import { defineTool, ToolRefusal } from '../runtime/tools';

const Step = z.object({
  id: z.number().int().optional().describe("The step's number from the current plan. Without it, a step with the same text is the same step."),
  text: z.string().min(1).describe('The step, as an outcome: "Close the 3 YouTube tabs".'),
  status: z.enum(['pending', 'in_progress', 'done', 'blocked', 'skipped']),
  basis: z
    .array(z.number().int())
    .optional()
    .describe('For done: the numbers of the calls that did it (each result starts with its number, like #4).'),
  note: z.string().optional().describe('For blocked or skipped: why, and what is left for the user.'),
  approach: z.string().optional().describe('How you are going about it now. Change it when you try another way after a failure.'),
});

export const updatePlan = defineTool({
  name: PLAN_TOOL,
  title: 'Plan',
  effect: 'read',
  description:
    'Write or update your plan for this command: the intent and every step, each with its status. Pass the whole list each time. A step is done only with a basis: the #numbers of the calls that did it. Mark a step blocked or skipped only with a note saying why. You cannot finish while steps are pending or in progress.',
  input: z.object({
    intent: z.string().optional().describe('What the user wants, in one sentence, as you understand it. Set it on the first call.'),
    steps: z.array(Step).min(1),
  }),
  async run(input, ctx) {
    const ledger = ctx.run.ledger;
    try {
      ledger.update(input, PLAN_TOOL);
    } catch (err) {
      if (err instanceof LedgerRefusal) throw new ToolRefusal(`Plan not updated:\n${err.message}`);
      throw err;
    }
    const open = ledger.open.length;
    return `${renderLedger(ledger.view())}\n${open ? `${open} step${open === 1 ? '' : 's'} open.` : 'Every step is settled.'}`;
  },
});
