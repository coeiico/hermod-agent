// Tools an agent can call, and how one call is run: input validation, the
// confirmation step, a timeout, and errors turned into results the model can
// recover from.
import { z } from 'zod';
import { throwIfStopped, type ApprovalMode, type RunContext } from './context';
import type { ToolImage, ToolResult } from './events';

/** What a tool does to the browser. `read` changes nothing; `destructive` loses something the user had open. */
export type ToolEffect = 'read' | 'write' | 'destructive';

export interface ToolRunContext {
  signal: AbortSignal;
  callId: string;
  /** The run the call belongs to. */
  run: RunContext;
}

/** What a tool returns: text, or text with an image (a screenshot) or marked as a page view. */
export type ToolOutput = string | { text: string; image?: ToolImage; pageView?: boolean };

/**
 * Thrown by a tool that will not do what was asked in any mode (typing a
 * password, say). The model reads it as a `refused` error.
 */
export class ToolRefusal extends Error {
  override name = 'ToolRefusal';
}

/**
 * Thrown by a tool when the failure is likely to pass if tried again shortly
 * (a page still loading). A `read` tool is retried by the runtime before the
 * model sees it; a write is not, since it may already have taken effect.
 */
export class TransientError extends Error {
  override name = 'TransientError';
}

const TRANSIENT_RETRIES = [400, 1500];

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => (clearTimeout(timer), reject(signal.reason)), { once: true });
  });
}

interface ToolBase<S extends z.ZodType> {
  name: string;
  /** Short label for the UI. */
  title: string;
  description: string;
  /** Validates the model's input. Streamed tool input is not validated by the API, so this always runs. */
  input: S;
  /** Overrides the run's tool timeout, for a tool that is slow by nature. */
  timeoutMs?: number;
  run: (input: z.infer<S>, ctx: ToolRunContext) => Promise<ToolOutput>;
}

/**
 * A question to put to the user before running, or null to run straight away.
 * A plain question is asked in `ask` and `auto` mode (in `never` mode too for
 * an `alwaysAsk` tool). The object form sets that per call: `when` names the
 * least strict mode that still asks (`ask`: only in ask mode; `auto`: in ask
 * and auto; `always`: in every mode but `bypass`, which never asks).
 */
export type Confirmation = string | { question: string; when: 'ask' | 'auto' | 'always' } | null;

type Confirm<S extends z.ZodType> = (input: z.infer<S>, ctx: ToolRunContext) => Promise<Confirmation> | Confirmation;

// A destructive tool must say how it asks for confirmation; it may still skip
// asking for small changes (closing one tab) by returning null. A write tool
// may ask too, for the calls that warrant it (starting a download).
// `alwaysAsk` keeps its question even in `never` mode, for the calls that
// should not go unseen: ones that can't be undone, or that a page could have
// asked for. Only `bypass` skips it, at the user's own choice.
export type Tool<S extends z.ZodType = z.ZodType> = ToolBase<S> &
  (
    | { effect: 'read'; confirm?: undefined; alwaysAsk?: undefined }
    | { effect: 'write'; confirm?: Confirm<S>; alwaysAsk?: boolean }
    | { effect: 'destructive'; confirm: Confirm<S>; alwaysAsk?: boolean }
  );

/**
 * Every write or destructive tool also takes `askFirst`, so the agent can
 * honour a user who asked to approve an action before it happens ("wait for me
 * to confirm before you press Enter"). The user is then asked whatever the
 * approval mode, `bypass` included: their words in the command outrank their
 * standing setting.
 */
const askFirst = z
  .boolean()
  .optional()
  .describe('True only when the user asked to approve this action before it happens ("ask me before…", "wait for me to confirm"). They are then asked first, whatever the approval mode.');

export function defineTool<S extends z.ZodType>(tool: Tool<S>): Tool {
  if (tool.effect === 'read' || !(tool.input instanceof z.ZodObject)) return tool as unknown as Tool;
  return { ...tool, input: tool.input.safeExtend({ askFirst }) } as unknown as Tool;
}

function userAskedFirst(input: unknown): boolean {
  return typeof input === 'object' && input !== null && (input as { askFirst?: unknown }).askFirst === true;
}

export interface ToolCall {
  callId: string;
  name: string;
  input: unknown;
}

function error(errorType: string, message: string): ToolResult {
  return { status: 'error', errorType, message };
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The question to ask before this call under the run's approval mode, or null to run without asking. */
async function approvalQuestion(tool: Tool, input: unknown, mode: ApprovalMode, ctx: ToolRunContext): Promise<string | null> {
  if (tool.effect === 'read') return null;
  const userAsked = userAskedFirst(input);
  if (mode === 'bypass' && !userAsked) return null;
  const asked = tool.confirm ? await tool.confirm(input, ctx) : null;
  const { question, when } =
    asked === null
      ? { question: null, when: 'auto' }
      : typeof asked === 'string'
        ? { question: asked, when: tool.alwaysAsk ? 'always' : 'auto' }
        : asked;
  if (userAsked) return question ?? `${tool.title}?`;
  if (mode === 'never') return when === 'always' ? question : null;
  if (mode === 'auto') return when === 'ask' ? null : question;
  return question ?? `${tool.title}?`;
}

class ToolTimeout extends Error {
  override name = 'ToolTimeout';
}

/**
 * Settles with `work`, or rejects when it runs past `ms` or `signal` aborts.
 * The run moves on at once when stopped; the browser call itself may still
 * finish (browser APIs cannot be cancelled).
 */
async function withTimeout<T>(work: Promise<T>, ms: number, label: string, signal: AbortSignal): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ToolTimeout(`${label} did not finish within ${Math.round(ms / 1000)} seconds.`)), ms);
    onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

/** Runs one call. Never throws for a tool failure; throws only when the run itself has stopped. */
export async function executeToolCall(
  tools: ReadonlyMap<string, Tool>,
  call: ToolCall,
  ctx: RunContext,
): Promise<ToolResult> {
  const tool = tools.get(call.name);
  if (!tool) return error('unknown_tool', `Tool "${call.name}" is not available.`);

  const parsed = tool.input.safeParse(call.input);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ');
    return error('invalid_input', `${issues}. Input received: ${JSON.stringify(call.input)}`);
  }
  const input = parsed.data;
  const toolCtx: ToolRunContext = { signal: ctx.signal, callId: call.callId, run: ctx };

  let question: string | null;
  try {
    question = await approvalQuestion(tool, input, ctx.approval(), toolCtx);
  } catch (err) {
    return error('confirmation_failed', describe(err));
  }
  if (question) {
    const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(ctx.limits.confirmTimeoutMs)]);
    const approved = await ctx.confirm({ callId: call.callId, toolName: tool.name, question, signal });
    throwIfStopped(ctx);
    if (!approved) {
      const output = signal.aborted
        ? 'The user did not answer the confirmation in time. Nothing was changed.'
        : 'The user declined this action. Nothing was changed. Do not retry it.';
      return { status: 'declined', output };
    }
  }

  for (let attempt = 0; ; attempt++) {
    try {
      const output = await withTimeout(
        tool.run(input, toolCtx),
        tool.timeoutMs ?? ctx.limits.toolTimeoutMs,
        `Tool "${tool.name}"`,
        ctx.signal,
      );
      if (typeof output === 'string') return { status: 'ok', output };
      return { status: 'ok', output: output.text, ...(output.image ? { image: output.image } : {}), ...(output.pageView ? { pageView: true } : {}) };
    } catch (err) {
      throwIfStopped(ctx);
      if (err instanceof ToolRefusal) return error('refused', err.message);
      if (err instanceof TransientError && tool.effect === 'read' && attempt < TRANSIENT_RETRIES.length) {
        await pause(TRANSIENT_RETRIES[attempt]!, ctx.signal).catch(() => throwIfStopped(ctx));
        continue;
      }
      return error(err instanceof ToolTimeout ? 'timeout' : 'failed', describe(err));
    }
  }
}
