// The loop that runs an agent: model turns, the tool calls between them, and
// their limits. History lives only inside one run; every run starts fresh.
import type Anthropic from '@anthropic-ai/sdk';
import { BUDGET_CONCLUDE_AT, budgetLeft, throwIfStopped, type RunContext, type SteeringMessage } from './context';
import type { AgentDefinition, ConfigOverrides } from './definition';
import { addUsage, ZERO_USAGE, type RunEvent, type ToolResult } from './events';
import { PLAN_TOOL, renderLedger } from './ledger';
import type { Model, ModelResponse } from './model';
import { renderTemplate } from './prompts';
import { executeToolCall } from './tools';

/** Claude declined the request (stop_reason "refusal"). */
export class AgentRefused extends Error {
  override name = 'AgentRefused';
}

/** A response hit max_tokens. Any tool call in it may be cut off, so none are run. */
export class OutputLimitReached extends Error {
  override name = 'OutputLimitReached';
}

// A call identical to one that already failed is not run again; after this
// many such repeats (plan updates aside) the run must answer with what it has.
const MAX_REPEATS = 2;
// When this many working turns are left, the agent is told.
const WARN_TURNS_LEFT = 3;

export interface RunOptions {
  model: Model;
  /** Values for task.md's placeholders. */
  variables: Readonly<Record<string, string>>;
  /** Blocks that follow the rendered task in the first message, such as images and documents the user attached. */
  content?: readonly Anthropic.ContentBlockParam[];
  overrides?: ConfigOverrides;
}

// Page views (outlines, screenshots) are large and go stale as soon as the
// page changes. Once TRIM_AT of them have built up, all but the newest
// KEEP_PAGE_VIEWS are replaced. Changing an earlier message invalidates the
// prompt cache from there on, so trimming happens in batches, not every turn.
const TRIM_AT = 5;
const KEEP_PAGE_VIEWS = 2;
const TRIMMED_PAGE_VIEW = '[Older page view removed; call read_page or screenshot for the current page.]';

/** A result as the model reads it, opening with the call's number (`#7`) so plan steps can cite it. */
function toToolResultBlock(callId: string, n: number, result: ToolResult): Anthropic.ToolResultBlockParam {
  if (result.status === 'error') {
    return { type: 'tool_result', tool_use_id: callId, is_error: true, content: `#${n} ${result.errorType}: ${result.message}` };
  }
  if (result.status === 'ok' && result.image) {
    return {
      type: 'tool_result',
      tool_use_id: callId,
      content: [
        { type: 'text', text: `#${n} ${result.output}` },
        { type: 'image', source: { type: 'base64', media_type: result.image.mediaType, data: result.image.data } },
      ],
    };
  }
  return { type: 'tool_result', tool_use_id: callId, content: `#${n} ${result.output}` };
}

function textBlock(text: string): Anthropic.TextBlockParam {
  return { type: 'text', text };
}

/** The same call: same tool, same input (keys in any order). */
function callKey(name: string, input: unknown): string {
  const sort = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(sort) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, sort(x)])) : v;
  return `${name} ${JSON.stringify(sort(input))}`;
}

function steeringBlock(message: SteeringMessage): Anthropic.TextBlockParam {
  return { type: 'text', text: `<steering>\n${message.text}\n</steering>` };
}

/** Adds blocks to the end of the last message, which is the user's. */
function appendToLastUserMessage(messages: Anthropic.MessageParam[], blocks: Anthropic.ContentBlockParam[]): void {
  const last = messages.at(-1)!;
  const content = typeof last.content === 'string' ? [{ type: 'text' as const, text: last.content }] : last.content;
  messages[messages.length - 1] = { ...last, content: [...content, ...blocks] };
}

/** Where a page-view tool result sits: its user message and its block within it. */
interface PageViewAt {
  message: number;
  block: number;
}

/** Replaces the older page views with a note once enough have built up; returns those still whole. */
function trimPageViews(messages: Anthropic.MessageParam[], pageViews: PageViewAt[]): PageViewAt[] {
  if (pageViews.length < TRIM_AT) return pageViews;
  const old = pageViews.slice(0, pageViews.length - KEEP_PAGE_VIEWS);
  for (const { message, block } of old) {
    const msg = messages[message]!;
    const content = (msg.content as Anthropic.ContentBlockParam[]).slice();
    const result = content[block] as Anthropic.ToolResultBlockParam;
    content[block] = { type: 'tool_result', tool_use_id: result.tool_use_id, content: TRIMMED_PAGE_VIEW };
    messages[message] = { ...msg, content };
  }
  return pageViews.slice(-KEEP_PAGE_VIEWS);
}

function definedOnly<T extends object>(value: T | undefined): Partial<T> {
  return Object.fromEntries(Object.entries(value ?? {}).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/**
 * Runs the agent to its final answer, reporting each step. Ends with
 * `run-finished`; a failure throws (RunCancelled, RunDeadlineExceeded,
 * AgentRefused, OutputLimitReached, ModelError).
 */
export async function* streamRun(definition: AgentDefinition, ctx: RunContext, options: RunOptions): AsyncGenerator<RunEvent> {
  const config = { ...definition.config, ...definedOnly(options.overrides) };
  const started = Date.now();
  const tools = new Map(definition.tools.map((t) => [t.name, t]));
  const system = [definition.system, definition.instructions].filter(Boolean);
  const task = renderTemplate(definition.task, options.variables, `${config.id} task.md`);
  const messages: Anthropic.MessageParam[] = [
    { role: 'user', content: options.content?.length ? [textBlock(task), ...options.content] : task },
  ];
  let usage = ZERO_USAGE;
  let pageViews: PageViewAt[] = [];
  const ledger = ctx.ledger;
  let ledgerVersion = ledger.version;
  const ledgerUpdate = (): RunEvent | undefined => {
    if (ledger.version === ledgerVersion) return undefined;
    ledgerVersion = ledger.version;
    return { type: 'ledger-updated', ledger: ledger.view() };
  };
  // Turns that did work: plan updates alone don't count against maxTurns.
  let working = 0;
  let nudges = 0;
  // Why the run must now answer without tools: out of steps, out of budget, or out of retries.
  let mustAnswer = false;
  let warned = false;
  let repeats = 0;
  let looping = false;
  const failedCalls = new Map<string, number>();
  // A backstop: plan-only turns and refused answers don't count as working turns.
  const hardCap = ctx.limits.maxTurns * 2 + ctx.limits.maxNudges + 5;

  for (let turn = 1; turn <= hardCap; turn++) {
    throwIfStopped(ctx);
    // The forced answer: no tools, from what the run has.
    const budget = ctx.budget;
    const overBudget = !!budget && budget.spentUsd >= budget.limitUsd * BUDGET_CONCLUDE_AT;
    const forced = mustAnswer || looping || working >= ctx.limits.maxTurns || turn === hardCap || overBudget;
    if (forced && !mustAnswer) {
      const why = looping
        ? 'You keep repeating calls that already failed'
        : overBudget
          ? `The command has used its budget ($${budget!.spentUsd.toFixed(2)} of $${budget!.limitUsd.toFixed(2)})`
          : 'You have used all your steps';
      console.warn(`[hermod] ${config.id} ${looping ? 'looping' : overBudget ? 'out of budget' : 'out of turns'}, forcing a final answer`);
      if (ledger.open.length) {
        ledger.conclude(looping ? 'Not finished: the same failing calls kept being repeated.' : overBudget ? 'Not finished: the command ran out of budget.' : 'Not finished: the run ran out of steps.');
      }
      appendToLastUserMessage(messages, [
        textBlock(
          `<run_limit>\n${why}, so you can't call tools any more. Answer now: say what you finished and, plainly, what is still left${ledger.isEmpty ? '' : ' (open plan steps are now marked blocked)'}.\n</run_limit>`,
        ),
      ]);
      mustAnswer = true;
    } else if (!forced && !warned && ctx.limits.maxTurns - working <= WARN_TURNS_LEFT && working > 0) {
      warned = true;
      appendToLastUserMessage(messages, [
        textBlock(`<run_limit>\n${ctx.limits.maxTurns - working} steps left. Finish the open steps, or wrap up and say what is left.\n</run_limit>`),
      ]);
    }
    const update = ledgerUpdate();
    if (update) yield update;
    // Steers go after the tool results, so history stays append-only.
    const steers = ctx.steering?.take() ?? [];
    if (steers.length) {
      appendToLastUserMessage(messages, steers.map(steeringBlock));
      yield { type: 'steering-read', ids: steers.map((m) => m.id) };
    }
    pageViews = trimPageViews(messages, pageViews);
    yield { type: 'turn-started', turn };

    const callStarted = Date.now();
    let response: ModelResponse | undefined;
    try {
      for await (const item of options.model.respond({
        config,
        system,
        // A snapshot: the run's own list keeps growing after the request is sent.
        messages: [...messages],
        tools: definition.tools,
        toolChoice: forced ? 'none' : undefined,
        signal: ctx.signal,
      })) {
        if (item.type === 'response') response = item;
        else yield item;
      }
    } catch (err) {
      throwIfStopped(ctx);
      throw err;
    }
    if (!response) throw new Error(`${config.id}: the model produced no response.`);

    const { message } = response;
    usage = addUsage(usage, response.usage);
    ctx.budget?.charge(config.model, response.usage);
    const durationMs = Date.now() - callStarted;
    console.info(
      `[hermod] ${config.id} turn ${turn} ${config.model}: input ${response.usage.inputTokens}, cache read ${response.usage.cacheReadTokens}, cache write ${response.usage.cacheWrite5mTokens + response.usage.cacheWrite1hTokens}, output ${response.usage.outputTokens}, stop ${message.stop_reason}, ${durationMs}ms`,
    );
    yield { type: 'response-completed', turn, model: config.model, usage: response.usage, stopReason: message.stop_reason, durationMs };

    if (message.stop_reason === 'refusal') throw new AgentRefused('Claude declined this request.');
    if (message.stop_reason === 'max_tokens') {
      throw new OutputLimitReached('The response hit the output token limit before finishing. Try a simpler command or lower effort.');
    }

    const calls = message.content.filter((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use');
    const answered = message.stop_reason !== 'tool_use' || calls.length === 0;
    // A steer that came in while the model wrote its answer is still read:
    // the run carries on with it instead of ending.
    if (answered && !forced && ctx.steering?.size) {
      messages.push({ role: 'assistant', content: message.content });
      const late = ctx.steering.take();
      messages.push({ role: 'user', content: late.map(steeringBlock) });
      yield { type: 'steering-read', ids: late.map((m) => m.id) };
      continue;
    }
    const text = message.content
      .filter((b): b is Anthropic.TextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('\n')
      .trim();
    if (answered && !forced) {
      // The answer checks: the completion gate (open plan steps) and the agent's own.
      const refusals: string[] = [];
      if (config.completion_gate && ledger.open.length) {
        refusals.push(
          `Your plan still has open steps:\n${renderLedger({ steps: ledger.view().steps.filter((s) => s.status === 'pending' || s.status === 'in_progress') })}\nCarry them out now. If one truly can't be done, mark it blocked or skipped with update_plan and a note saying why; then answer.${ctx.budget ? ` ${budgetLeft(ctx.budget)}` : ''}`,
        );
      }
      for (const check of definition.checks) {
        const refusal = check(ctx, text);
        if (refusal) refusals.push(refusal);
      }
      if (refusals.length) {
        nudges++;
        messages.push({ role: 'assistant', content: message.content });
        if (nudges > ctx.limits.maxNudges) {
          if (ledger.open.length) ledger.conclude('Not finished before the run ended.');
          mustAnswer = true;
          messages.push({
            role: 'user',
            content: [textBlock(`<completion_check>\n${refusals.join('\n\n')}\n\nThere are no more retries: the open steps are now marked blocked. Write your final answer, saying plainly what was done and what wasn't.\n</completion_check>`)],
          });
        } else {
          messages.push({ role: 'user', content: [textBlock(`<completion_check>\n${refusals.join('\n\n')}\n</completion_check>`)] });
        }
        yield { type: 'gate-nudged', message: refusals.join('\n\n') };
        continue;
      }
    }
    if (answered) {
      const final = ledgerUpdate();
      if (final) yield final;
      yield {
        type: 'run-finished',
        result: {
          text,
          turns: turn,
          usage,
          durationMs: Date.now() - started,
          forcedAnswer: forced,
          ...(ledger.isEmpty ? {} : { outcome: ledger.outcome(), ledger: ledger.view() }),
        },
      };
      return;
    }
    if (forced) throw new Error(`${config.id}: the forced final answer still asked for tools.`);

    // The assistant turn goes back unchanged, thinking blocks included: history
    // stays append-only within a run.
    messages.push({ role: 'assistant', content: message.content });

    // Calls run one at a time, in the order the model wrote them: browser
    // actions often depend on the one before (move, then focus).
    const results: Anthropic.ToolResultBlockParam[] = [];
    for (const call of calls) {
      throwIfStopped(ctx);
      const n = ledger.startCall(call.name);
      yield { type: 'tool-call-started', callId: call.id, name: call.name, input: call.input };
      const key = callKey(call.name, call.input);
      const failedAt = failedCalls.get(key);
      let result: ToolResult;
      if (failedAt !== undefined) {
        // A refused plan update repeated is bookkeeping gone wrong, not a loop of work.
        if (call.name !== PLAN_TOOL && ++repeats > MAX_REPEATS) looping = true;
        result = { status: 'error', errorType: 'repeated', message: `This exact call already failed (#${failedAt}). Don't repeat it: use a different approach.` };
      } else {
        result = await executeToolCall(tools, { callId: call.id, name: call.name, input: call.input }, ctx);
      }
      ledger.finishCall(n, result.status === 'ok', result.status === 'error' ? result.errorType : result.status === 'declined' ? 'declined' : undefined);
      // A timeout may pass on a retry; any other failure would fail the same way again.
      if (result.status === 'error' && failedAt === undefined && result.errorType !== 'timeout') failedCalls.set(key, n);
      yield { type: 'tool-call-finished', callId: call.id, name: call.name, result };
      if (result.status === 'ok' && result.pageView) pageViews.push({ message: messages.length, block: results.length });
      results.push(toToolResultBlock(call.id, n, result));
      const changed = ledgerUpdate();
      if (changed) yield changed;
    }
    // All results go back in one user message.
    messages.push({ role: 'user', content: results });
    if (calls.some((c) => c.name !== PLAN_TOOL)) working++;
  }
  throw new Error(`${config.id}: the run passed its turn limit.`);
}
