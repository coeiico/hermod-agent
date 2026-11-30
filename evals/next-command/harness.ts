// Runs the real next_command agent outside the extension, for its eval: the
// same prompts, thread formatting, request and reply parsing the worker uses.
// Loaded by run.mjs through Vite's module runner (it handles the ?raw prompt
// imports and the @ alias).
import { formatRecentCommands, nextCommandAgent, parseNextCommand, streamNextCommand, type NextCommandInput } from '@/ai/agents/background/next_command/agent';
import { formatEarlierTurns, type EarlierTurn } from '@/ai/agents/interactive/browser_command/agent';
import { costOf } from '@/ai/models';
import { createRunContext } from '@/ai/runtime/context';
import { AnthropicModel, createAnthropicClient } from '@/ai/runtime/providers/anthropic';

export const AGENT_ID = nextCommandAgent.config.id;
export const AGENT_MODEL = nextCommandAgent.config.model;

export { formatEarlierTurns, formatRecentCommands };
export type { EarlierTurn };

export interface Suggestion {
  /** What the prompt would show, or undefined for none. */
  command?: string;
  /** The model's whole reply. */
  reply: string;
  costUsd: number;
  latencyMs: number;
}

export async function suggest(apiKey: string, input: NextCommandInput): Promise<Suggestion> {
  const ctx = createRunContext({
    cancel: new AbortController().signal,
    approval: () => 'ask',
    confirm: async () => false,
    // As the worker runs it: one call, given up after 20 seconds.
    limits: { maxTurns: 1, runTimeoutMs: 20_000 },
  });
  const started = Date.now();
  let reply = '';
  let cost = 0;
  for await (const event of streamNextCommand(ctx, input, { model: new AnthropicModel(createAnthropicClient(apiKey)) })) {
    if (event.type === 'response-completed') cost += costOf(event.usage, event.model);
    if (event.type === 'run-finished') reply = event.result.text;
  }
  return { command: parseNextCommand(reply), reply, costUsd: cost, latencyMs: Date.now() - started };
}
