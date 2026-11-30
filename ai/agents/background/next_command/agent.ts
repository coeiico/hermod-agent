// Guesses the user's next command after one finishes, for the prompt's hint:
// the popup shows it greyed out and Tab fills it in. The worker runs it in the
// background after each finished command; it has no tools.
//
// The model rates how likely the user is to type its guess; below
// MIN_LIKELIHOOD the hint isn't shown, because a wrong hint costs the user more
// (reading it, ignoring it) than no hint. evals/next-command measures both.
import { formatEarlierTurns, type EarlierTurn } from '@/ai/agents/interactive/browser_command/agent';
import type { RunContext } from '@/ai/runtime/context';
import { defineAgent } from '@/ai/runtime/definition';
import type { Model } from '@/ai/runtime/model';
import { streamRun } from '@/ai/runtime/runner';
import { formatPreferences, type Preference } from '@/ai/tools/preferences';
import configYaml from './config.yaml?raw';
import instructions from './instructions.md?raw';
import system from './system.md?raw';
import task from './task.md?raw';

export const nextCommandAgent = defineAgent({ configYaml, system, instructions, task });

// Longer than this is an explanation, not a command.
const MAX_COMMAND_CHARS = 120;
/** The least likelihood (0-100) the model must give its guess for it to be shown. */
export const MIN_LIKELIHOOD = 50;

export interface RecentCommand {
  command: string;
  /** When it ran, in ms. */
  at: number;
}

export interface NextCommandInput {
  /** The snapshot text from buildSnapshot(), taken after the last command. */
  snapshot: string;
  /** The thread's finished commands, oldest first. */
  earlierTurns: readonly EarlierTurn[];
  /** What the user asked Hermod to remember. */
  preferences?: readonly Preference[];
  /** The user's latest commands in their other threads, oldest first. */
  recentCommands?: readonly RecentCommand[];
}

function when(ms: number): string {
  return new Date(ms).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

/** The user's commands elsewhere, as task.md shows them under <recent_commands>. */
export function formatRecentCommands(commands: readonly RecentCommand[]): string {
  return commands.length ? commands.map((c) => `- ${when(c.at)}: ${c.command}`).join('\n') : 'None.';
}

export function streamNextCommand(ctx: RunContext, input: NextCommandInput, options: { model: Model }) {
  return streamRun(nextCommandAgent, ctx, {
    model: options.model,
    variables: {
      thread_history: formatEarlierTurns(input.earlierTurns),
      snapshot: input.snapshot,
      preferences: formatPreferences(input.preferences ?? []),
      recent_commands: formatRecentCommands(input.recentCommands ?? []),
    },
  });
}

/**
 * The command in the model's reply, or undefined for `NONE`, anything that
 * isn't one short line, or a guess it rated below `minLikelihood`. The command
 * is the line just above `likelihood: <0-100>`, or the first line when there
 * is none; a `NONE` line anywhere means no guess, whatever came before it.
 */
export function parseNextCommand(reply: string, minLikelihood = MIN_LIKELIHOOD): string | undefined {
  const lines = reply.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.some((l) => /^none\.?$/i.test(l))) return undefined;
  const ratedAt = lines.findIndex((l) => /^likelihood:\s*\d{1,3}/i.test(l));
  const line = (ratedAt > 0 ? lines[ratedAt - 1] : ratedAt < 0 ? lines[0] : '')?.replace(/^["'`“]+|["'`”]+$/g, '').trim() ?? '';
  if (!line || line.length > MAX_COMMAND_CHARS) return undefined;
  if (ratedAt >= 0 && Number(/\d{1,3}/.exec(lines[ratedAt]!)![0]) < minLikelihood) return undefined;
  return line;
}
