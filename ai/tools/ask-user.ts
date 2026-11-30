// ask_user: a question to the user mid-run, for a choice or fact only they
// have ("250 g or 1 kg?"). The run waits for their reply, which is their next
// message in the thread, instead of ending the command to ask.
import { z } from 'zod';
import { defineTool } from '../runtime/tools';

// The reply can take a while: as long as a confirmation may wait in a web task, and a little more.
const ASK_TIMEOUT_MS = 11 * 60_000;

export const askUser = defineTool({
  name: 'ask_user',
  title: 'Question',
  effect: 'read',
  description:
    "Ask the user a short question and wait for their reply, when you need a choice or fact only they have (which size, which of two accounts) to carry on. Don't use it for what the command or the page already tells you, to confirm an action (the tools ask for approval themselves), or for passwords, card numbers or codes, which you never handle.",
  input: z.object({
    question: z.string().min(1).describe('One short question, with the options if there are a few.'),
  }),
  timeoutMs: ASK_TIMEOUT_MS,
  async run({ question }, ctx) {
    if (!ctx.run.ask) throw new Error("Questions can't be asked in this run. Do what you can and say what you'd need to know.");
    const answer = await ctx.run.ask(question, ctx.signal);
    if (answer === null) return "The user didn't answer. Carry on with what you can, and say in your answer what you still need from them.";
    return `The user answered: "${answer}"`;
  },
});
