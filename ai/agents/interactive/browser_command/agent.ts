// Carries out one typed command in the browser. The caller builds the
// snapshot (so it can show it) and passes it in with the command, the files
// the user attached to it, and the earlier turns of the thread.
import type Anthropic from '@anthropic-ai/sdk';
import type { RunContext } from '@/ai/runtime/context';
import { defineAgent, type ConfigOverrides } from '@/ai/runtime/definition';
import { renderLedger, type LedgerView, type RunOutcome } from '@/ai/runtime/ledger';
import type { Model } from '@/ai/runtime/model';
import { streamRun } from '@/ai/runtime/runner';
import { BROWSER_TOOLS } from '@/ai/tools/catalog';
import { askUser } from '@/ai/tools/ask-user';
import { updatePlan } from '@/ai/tools/plan';
import { formatPreferences, rememberPreference, type Preference } from '@/ai/tools/preferences';
import configYaml from './config.yaml?raw';
import { DELEGATION_TOOLS } from './delegation';
import instructions from './instructions.md?raw';
import system from './system.md?raw';
import task from './task.md?raw';

// The delegation tools come after the browser tools, then update_plan and ask_user, so the cached prefix only grows at its end.
export const browserCommandAgent = defineAgent({
  configYaml,
  system,
  instructions,
  task,
  tools: [...BROWSER_TOOLS, ...DELEGATION_TOOLS, updatePlan, askUser, rememberPreference],
});

/** How many earlier turns the model sees; older ones stay visible in the UI only. */
export const MAX_EARLIER_TURNS = 10;
// Long tool results (page text, history searches) are trimmed so a thread's
// history stays small next to the snapshot.
const MAX_RESULT_CHARS = 1_500;
const MAX_ANSWER_CHARS = 2_000;

/** One earlier command in the thread, as the model is told about it. */
export interface EarlierTurn {
  command: string;
  /** What the user attached to it, by name; their content isn't sent again. */
  attachments?: string[];
  /** Carried on the command before it, which was stopped, interrupted or failed. */
  resumed?: boolean;
  startedAt: number;
  status: 'done' | 'error' | 'stopped' | 'interrupted';
  actions: {
    tool: string;
    input: unknown;
    outcome: 'ok' | 'error' | 'declined' | 'not run';
    /** The tool's result or error text. */
    result?: string;
  }[];
  /** What the user sent while the command ran, oldest first. */
  steering?: string[];
  /** The plan the command kept, as it ended. */
  plan?: LedgerView;
  outcome?: RunOutcome;
  answer?: string;
  error?: string;
}

/** A file the user attached to the command: an image, a PDF, or text (a file or long pasted text). */
export interface CommandAttachment {
  kind: 'image' | 'pdf' | 'text';
  name: string;
  mediaType: string;
  /** Base64 for images and PDFs; the text itself for text. */
  data: string;
  lines?: number;
  /** Long text pasted into the prompt, rather than a file. */
  pasted?: boolean;
}

/** How task.md lists the attachments, which follow the task in the same message. */
export function formatAttachments(attachments: readonly CommandAttachment[]): string {
  if (!attachments.length) return 'None.';
  return attachments
    .map((a, i) => `${i + 1}. ${a.pasted ? 'Pasted text' : `"${a.name}"`}: ${a.kind === 'image' ? 'an image' : a.kind === 'pdf' ? 'a PDF' : `text, ${a.lines ?? 1} lines`}`)
    .join('\n');
}

/** The attachments as content blocks: each labelled with its number, then the image or document itself. */
export function attachmentBlocks(attachments: readonly CommandAttachment[]): Anthropic.ContentBlockParam[] {
  return attachments.flatMap((a, i): Anthropic.ContentBlockParam[] => {
    const title = a.pasted ? `Attachment ${i + 1}: pasted text` : `Attachment ${i + 1}: ${a.name}`;
    if (a.kind === 'image') {
      return [
        { type: 'text', text: title },
        { type: 'image', source: { type: 'base64', media_type: a.mediaType as Anthropic.Base64ImageSource['media_type'], data: a.data } },
      ];
    }
    if (a.kind === 'pdf') return [{ type: 'document', title, source: { type: 'base64', media_type: 'application/pdf', data: a.data } }];
    return [{ type: 'document', title, source: { type: 'text', media_type: 'text/plain', data: a.data } }];
  });
}

export interface BrowserCommandInput {
  /** The snapshot text from buildSnapshot(). */
  snapshot: string;
  command: string;
  /** Carry on the thread's last command (the same text) instead of starting it fresh. */
  resumed: boolean;
  /** Earlier turns of the thread, oldest first. */
  earlierTurns: readonly EarlierTurn[];
  /** What the user asked Hermod to remember. */
  preferences?: readonly Preference[];
  /** Files the user attached to this command. */
  attachments?: readonly CommandAttachment[];
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}… (${text.length - max} more characters)` : text;
}

/** The command as the model reads it; instructions.md says what "Resume:" means. */
function commandLine(command: string, resumed: boolean | undefined): string {
  return resumed ? `Resume: ${command.trim()}` : command.trim();
}

function time(ms: number): string {
  return new Date(ms).toLocaleString('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit' });
}

/** The thread's earlier turns as the text task.md shows under <earlier_in_thread>. */
export function formatEarlierTurns(turns: readonly EarlierTurn[]): string {
  if (!turns.length) return 'None. This is the first command in this thread.';
  const shown = turns.slice(-MAX_EARLIER_TURNS);
  const skipped = turns.length - shown.length;
  const blocks = shown.map((turn, i) => {
    const lines = [`<turn number="${skipped + i + 1}" time="${time(turn.startedAt)}">`, `<command>${commandLine(turn.command, turn.resumed)}</command>`];
    if (turn.attachments?.length) lines.push(`<attached>${turn.attachments.join(', ')}</attached>`);
    for (const message of turn.steering ?? []) lines.push(`<steering>${message}</steering>`);
    if (turn.actions.length) {
      lines.push('<actions>');
      for (const action of turn.actions) {
        const result = action.result ? `: ${clip(action.result.replace(/\s+\n/g, '\n'), MAX_RESULT_CHARS)}` : '';
        lines.push(`- ${action.tool} ${JSON.stringify(action.input ?? {})} → ${action.outcome}${result}`);
      }
      lines.push('</actions>');
    }
    if (turn.plan?.steps.length) lines.push(`<plan${turn.outcome ? ` outcome="${turn.outcome}"` : ''}>`, renderLedger({ ...turn.plan, steps: turn.plan.steps.map(({ attempts: _, ...s }) => s) }), '</plan>');
    if (turn.answer) lines.push(`<answer>${clip(turn.answer, MAX_ANSWER_CHARS)}</answer>`);
    if (turn.status !== 'done') lines.push(`<ended>${turn.status}${turn.error ? `: ${turn.error}` : ''}</ended>`);
    lines.push('</turn>');
    return lines.join('\n');
  });
  if (skipped) blocks.unshift(`(${skipped} earlier command${skipped === 1 ? '' : 's'} not shown)`);
  return blocks.join('\n\n');
}

export function streamBrowserCommand(
  ctx: RunContext,
  input: BrowserCommandInput,
  options: { model: Model; overrides?: ConfigOverrides },
) {
  return streamRun(browserCommandAgent, ctx, {
    model: options.model,
    overrides: options.overrides,
    variables: {
      preferences: formatPreferences(input.preferences ?? []),
      thread_history: formatEarlierTurns(input.earlierTurns),
      snapshot: input.snapshot,
      command: commandLine(input.command, input.resumed),
      attachments: formatAttachments(input.attachments ?? []),
    },
    content: attachmentBlocks(input.attachments ?? []),
  });
}
