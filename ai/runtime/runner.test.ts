import type Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createRunContext, RunCancelled, SteeringInbox, type ApprovalMode, type Limits } from './context';
import { defineAgent } from './definition';
import { ZERO_USAGE, type ModelEvent, type RunEvent } from './events';
import type { Model, ModelRequest, ModelResponse } from './model';
import { PLAN_TOOL } from './ledger';
import { AgentRefused, OutputLimitReached, streamRun } from './runner';
import { defineTool, type Tool } from './tools';

// ------------------------------------------------------------ fakes

type Block = Anthropic.ContentBlock;

function message(content: Block[], stop: Anthropic.StopReason): Anthropic.Message {
  return {
    id: 'msg_test',
    type: 'message',
    role: 'assistant',
    model: 'claude-test',
    content,
    stop_reason: stop,
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 5 },
  } as unknown as Anthropic.Message;
}

const text = (t: string) => ({ type: 'text', text: t, citations: null }) as Block;
const toolUse = (id: string, name: string, input: unknown) => ({ type: 'tool_use', id, name, input }) as Block;

/** Answers each request with the next scripted message and records what it was sent. */
class ScriptedModel implements Model {
  requests: ModelRequest[] = [];
  constructor(private script: ((req: ModelRequest) => Anthropic.Message)[]) {}

  async *respond(request: ModelRequest): AsyncGenerator<ModelEvent | ModelResponse> {
    this.requests.push({ ...request, messages: structuredClone([...request.messages]) });
    const next = this.script.shift();
    if (!next) throw new Error('script ran out');
    const msg = next(request);
    yield { type: 'text-started', block: 0 };
    yield { type: 'response', message: msg, usage: { ...ZERO_USAGE, inputTokens: 10, outputTokens: 5 } };
  }
}

const moveRun = vi.fn(async ({ ids }: { ids: number[] }) => `moved ${ids.join(',')}`);
const deleteRun = vi.fn(async () => 'deleted');

const move = defineTool({
  name: 'move',
  title: 'Move',
  effect: 'write',
  description: 'Move things.',
  input: z.object({ ids: z.array(z.number()) }),
  run: moveRun,
});

const remove = defineTool({
  name: 'remove',
  title: 'Remove',
  effect: 'destructive',
  description: 'Remove things.',
  input: z.object({ id: z.number() }),
  confirm: ({ id }) => `Remove ${id}?`,
  run: deleteRun,
});

const purgeRun = vi.fn(async () => 'purged');

const purge = defineTool({
  name: 'purge',
  title: 'Purge',
  effect: 'destructive',
  alwaysAsk: true,
  description: 'Purge things for good.',
  input: z.object({ id: z.number() }),
  confirm: ({ id }) => `Purge ${id} for good?`,
  run: purgeRun,
});

const slow = defineTool({
  name: 'slow',
  title: 'Slow',
  effect: 'read',
  description: 'Never finishes.',
  input: z.object({}),
  timeoutMs: 20,
  run: () => new Promise<string>(() => {}),
});

const hang = defineTool({
  name: 'hang',
  title: 'Hang',
  effect: 'write',
  description: 'Never finishes, well within its timeout.',
  input: z.object({}),
  timeoutMs: 60_000,
  run: () => new Promise<string>(() => {}),
});

const look = defineTool({
  name: 'look',
  title: 'Look',
  effect: 'read',
  description: 'Look at the page.',
  input: z.object({ n: z.number() }),
  run: async ({ n }) => ({ text: `view ${n}`, image: { mediaType: 'image/png' as const, data: 'AAAA' }, pageView: true }),
});

const pressRun = vi.fn(async () => 'pressed');

const press = defineTool({
  name: 'press',
  title: 'Press',
  effect: 'write',
  description: 'Press a button.',
  input: z.object({ level: z.enum(['ask', 'auto', 'always']) }),
  confirm: ({ level }) => ({ question: `Press (${level})?`, when: level }),
  run: pressRun,
});

const agent = defineAgent({
  configYaml: 'id: test_agent.v1\nmodel: claude-test\neffort: low\nmax_tokens: 1000',
  system: '# Behavior\n\nBe helpful.',
  instructions: '# Role\n\nTester.\n\n# Objective\n\nTest.',
  task: '# Task\n\n{{ command }}',
  tools: [move, remove, purge, slow, hang, look, press],
});

function context(
  options: {
    approval?: ApprovalMode;
    confirm?: (q: string) => boolean;
    limits?: Partial<Limits>;
    cancel?: AbortController;
    steering?: SteeringInbox;
  } = {},
) {
  const cancel = options.cancel ?? new AbortController();
  return createRunContext({
    cancel: cancel.signal,
    approval: () => options.approval ?? 'auto',
    confirm: async (req) => options.confirm?.(req.question) ?? false,
    limits: options.limits,
    steering: options.steering,
  });
}

async function collect(events: AsyncIterable<RunEvent>): Promise<RunEvent[]> {
  const out: RunEvent[] = [];
  for await (const e of events) out.push(e);
  return out;
}

// ------------------------------------------------------------ tests

describe('streamRun', () => {
  it('renders the prompts, runs tool calls, and returns all results in one user message', async () => {
    const model = new ScriptedModel([
      () => message([toolUse('t1', 'move', { ids: [1, 2] }), toolUse('t2', 'move', { ids: 'nope' })], 'tool_use'),
      () => message([text('Moved them.')], 'end_turn'),
    ]);
    const events = await collect(streamRun(agent, context(), { model, variables: { command: 'move 1 and 2' } }));

    const first = model.requests[0]!;
    expect(first.system).toEqual(['# Behavior\n\nBe helpful.', '# Role\n\nTester.\n\n# Objective\n\nTest.']);
    expect(first.messages).toEqual([{ role: 'user', content: '# Task\n\nmove 1 and 2' }]);
    expect(first.config.effort).toBe('low');

    const second = model.requests[1]!;
    expect(second.messages).toHaveLength(3);
    expect(second.messages[1]!.role).toBe('assistant');
    const results = second.messages[2]!.content as Anthropic.ToolResultBlockParam[];
    expect(results.map((r) => r.tool_use_id)).toEqual(['t1', 't2']);
    expect(results[0]).toMatchObject({ content: '#1 moved 1,2' });
    expect(results[1]).toMatchObject({ is_error: true });
    expect(String(results[1]!.content)).toMatch(/^#2 invalid_input:/);

    const finished = events.at(-1);
    expect(finished).toMatchObject({ type: 'run-finished', result: { text: 'Moved them.', turns: 2, forcedAnswer: false } });
    expect(finished?.type === 'run-finished' && finished.result.usage.inputTokens).toBe(20);
  });

  it('sends extra content blocks after the task, in the first message', async () => {
    const model = new ScriptedModel([() => message([text('ok')], 'end_turn')]);
    const image: Anthropic.ImageBlockParam = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } };
    await collect(streamRun(agent, context(), { model, variables: { command: 'what is this?' }, content: [image] }));
    const first = model.requests[0]!.messages[0]!;
    expect(Array.isArray(first.content) && first.content.map((b) => b.type)).toEqual(['text', 'image']);
    expect(Array.isArray(first.content) && first.content[0]!.type === 'text' && first.content[0]!.text).toContain('what is this?');
  });

  it('applies overrides over the config', async () => {
    const model = new ScriptedModel([() => message([text('ok')], 'end_turn')]);
    await collect(streamRun(agent, context(), { model, variables: { command: 'x' }, overrides: { model: 'other', effort: undefined } }));
    expect(model.requests[0]!.config).toMatchObject({ model: 'other', effort: 'low' });
  });

  it('asks before a destructive tool and reports a decline without running it', async () => {
    deleteRun.mockClear();
    const questions: string[] = [];
    const model = new ScriptedModel([
      () => message([toolUse('t1', 'remove', { id: 7 })], 'tool_use'),
      () => message([text('Left it.')], 'end_turn'),
    ]);
    const events = await collect(
      streamRun(agent, context({ confirm: (q) => (questions.push(q), false) }), { model, variables: { command: 'x' } }),
    );
    expect(questions).toEqual(['Remove 7?']);
    expect(deleteRun).not.toHaveBeenCalled();
    expect(events.find((e) => e.type === 'tool-call-finished')).toMatchObject({ result: { status: 'declined' } });
  });

  it('runs a destructive tool once the user approves', async () => {
    deleteRun.mockClear();
    const model = new ScriptedModel([
      () => message([toolUse('t1', 'remove', { id: 7 })], 'tool_use'),
      () => message([text('Removed.')], 'end_turn'),
    ]);
    await collect(streamRun(agent, context({ confirm: () => true }), { model, variables: { command: 'x' } }));
    expect(deleteRun).toHaveBeenCalledOnce();
  });

  it('asks before every change in ask mode, and never in never mode', async () => {
    const script = () =>
      new ScriptedModel([
        () => message([toolUse('t1', 'move', { ids: [1] }), toolUse('t2', 'remove', { id: 7 })], 'tool_use'),
        () => message([text('Done.')], 'end_turn'),
      ]);

    const asked: string[] = [];
    await collect(streamRun(agent, context({ approval: 'ask', confirm: (q) => (asked.push(q), true) }), { model: script(), variables: { command: 'x' } }));
    expect(asked).toEqual(['Move?', 'Remove 7?']);

    deleteRun.mockClear();
    const neverAsked: string[] = [];
    await collect(streamRun(agent, context({ approval: 'never', confirm: (q) => (neverAsked.push(q), false) }), { model: script(), variables: { command: 'x' } }));
    expect(neverAsked).toEqual([]);
    expect(deleteRun).toHaveBeenCalledOnce();
  });

  it('still asks before an alwaysAsk tool in never mode', async () => {
    purgeRun.mockClear();
    const model = new ScriptedModel([
      () => message([toolUse('t1', 'purge', { id: 7 })], 'tool_use'),
      () => message([text('Left it.')], 'end_turn'),
    ]);
    const asked: string[] = [];
    await collect(streamRun(agent, context({ approval: 'never', confirm: (q) => (asked.push(q), false) }), { model, variables: { command: 'x' } }));
    expect(asked).toEqual(['Purge 7 for good?']);
    expect(purgeRun).not.toHaveBeenCalled();
  });

  it('turns a tool timeout into an error result', async () => {
    const model = new ScriptedModel([
      () => message([toolUse('t1', 'slow', {})], 'tool_use'),
      () => message([text('It timed out.')], 'end_turn'),
    ]);
    const events = await collect(streamRun(agent, context(), { model, variables: { command: 'x' } }));
    expect(events.find((e) => e.type === 'tool-call-finished')).toMatchObject({ result: { status: 'error', errorType: 'timeout' } });
  });

  it('forces a final answer without tools once turns run out', async () => {
    const model = new ScriptedModel([
      () => message([toolUse('t1', 'move', { ids: [1] })], 'tool_use'),
      () => message([toolUse('t2', 'move', { ids: [2] })], 'tool_use'),
      () => message([text('Did two moves.')], 'end_turn'),
    ]);
    const events = await collect(streamRun(agent, context({ limits: { maxTurns: 2 } }), { model, variables: { command: 'x' } }));
    expect(model.requests.map((r) => r.toolChoice)).toEqual([undefined, undefined, 'none']);
    expect(events.at(-1)).toMatchObject({ type: 'run-finished', result: { forcedAnswer: true, turns: 3 } });
  });

  it('throws on a refusal and on a truncated response, running no tools', async () => {
    moveRun.mockClear();
    const refused = new ScriptedModel([() => message([], 'refusal')]);
    await expect(collect(streamRun(agent, context(), { model: refused, variables: { command: 'x' } }))).rejects.toBeInstanceOf(AgentRefused);

    const truncated = new ScriptedModel([() => message([toolUse('t1', 'move', { ids: [1] })], 'max_tokens')]);
    await expect(collect(streamRun(agent, context(), { model: truncated, variables: { command: 'x' } }))).rejects.toBeInstanceOf(OutputLimitReached);
    expect(moveRun).not.toHaveBeenCalled();
  });

  it('stops with RunCancelled when cancelled', async () => {
    const cancel = new AbortController();
    const model = new ScriptedModel([
      () => {
        cancel.abort();
        return message([toolUse('t1', 'move', { ids: [1] })], 'tool_use');
      },
    ]);
    await expect(collect(streamRun(agent, context({ cancel }), { model, variables: { command: 'x' } }))).rejects.toBeInstanceOf(RunCancelled);
  });

  it('stops at once during a tool call that has not finished', async () => {
    const cancel = new AbortController();
    const model = new ScriptedModel([() => message([toolUse('t1', 'hang', {})], 'tool_use')]);
    const run = collect(
      (async function* () {
        for await (const event of streamRun(agent, context({ approval: 'never', cancel }), { model, variables: { command: 'x' } })) {
          if (event.type === 'tool-call-started') setTimeout(() => cancel.abort(), 5);
          yield event;
        }
      })(),
    );
    await expect(run).rejects.toBeInstanceOf(RunCancelled);
  });

  it('asks per call by the level its confirm gives', async () => {
    const asked = async (approval: ApprovalMode) => {
      const questions: string[] = [];
      const model = new ScriptedModel([
        () =>
          message(
            [toolUse('t1', 'press', { level: 'ask' }), toolUse('t2', 'press', { level: 'auto' }), toolUse('t3', 'press', { level: 'always' })],
            'tool_use',
          ),
        () => message([text('Done.')], 'end_turn'),
      ]);
      await collect(streamRun(agent, context({ approval, confirm: (q) => (questions.push(q), true) }), { model, variables: { command: 'x' } }));
      return questions;
    };
    expect(await asked('ask')).toEqual(['Press (ask)?', 'Press (auto)?', 'Press (always)?']);
    expect(await asked('auto')).toEqual(['Press (auto)?', 'Press (always)?']);
    expect(await asked('never')).toEqual(['Press (always)?']);
    expect(await asked('bypass')).toEqual([]);
  });

  it('asks before a call the user asked to approve first, in every mode', async () => {
    for (const approval of ['ask', 'auto', 'never', 'bypass'] as const) {
      const questions: string[] = [];
      const model = new ScriptedModel([
        () => message([toolUse('t1', 'press', { level: 'ask', askFirst: true }), toolUse('t2', 'move', { ids: [1], askFirst: true })], 'tool_use'),
        () => message([text('Done.')], 'end_turn'),
      ]);
      await collect(streamRun(agent, context({ approval, confirm: (q) => (questions.push(q), true) }), { model, variables: { command: 'x' } }));
      expect(questions, approval).toEqual(['Press (ask)?', 'Move?']);
    }
  });

  it('offers askFirst on write and destructive tools only', () => {
    const props = (t: Tool) => Object.keys((z.toJSONSchema(t.input) as { properties: object }).properties);
    expect(props(press)).toContain('askFirst');
    expect(props(remove)).toContain('askFirst');
    expect(props(look)).not.toContain('askFirst');
  });

  it('reads the approval mode at each call, so a switch mid-run applies to the next call', async () => {
    let mode: ApprovalMode = 'never';
    const questions: string[] = [];
    const model = new ScriptedModel([
      () => message([toolUse('t1', 'press', { level: 'always' })], 'tool_use'),
      () => message([toolUse('t2', 'press', { level: 'always' })], 'tool_use'),
      () => message([text('Done.')], 'end_turn'),
    ]);
    const ctx = createRunContext({
      cancel: new AbortController().signal,
      approval: () => mode,
      confirm: async (req) => {
        questions.push(req.question);
        mode = 'bypass';
        return true;
      },
    });
    await collect(streamRun(agent, ctx, { model, variables: { command: 'x' } }));
    expect(questions).toEqual(['Press (always)?']);
  });

  it('sends an image result as text and image blocks', async () => {
    const model = new ScriptedModel([
      () => message([toolUse('t1', 'look', { n: 1 })], 'tool_use'),
      () => message([text('Seen.')], 'end_turn'),
    ]);
    await collect(streamRun(agent, context(), { model, variables: { command: 'x' } }));
    const [result] = model.requests[1]!.messages[2]!.content as Anthropic.ToolResultBlockParam[];
    expect(result!.content).toEqual([
      { type: 'text', text: '#1 view 1' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
    ]);
  });

  it('trims older page views in batches, keeping the newest two', async () => {
    const script = Array.from({ length: 6 }, (_, i) => () => message([toolUse(`t${i + 1}`, 'look', { n: i + 1 })], 'tool_use'));
    const model = new ScriptedModel([...script, () => message([text('Done.')], 'end_turn')]);
    await collect(streamRun(agent, context({ limits: { maxTurns: 10 } }), { model, variables: { command: 'x' } }));

    const views = (req: ModelRequest) =>
      req.messages
        .filter((m) => m.role === 'user' && Array.isArray(m.content))
        .map((m) => {
          const content = (m.content as Anthropic.ToolResultBlockParam[])[0]!.content;
          return typeof content === 'string' ? 'trimmed' : (content as Anthropic.TextBlockParam[])[0]!.text.replace(/^#\d+ /, '');
        });
    // Four page views: nothing trimmed yet.
    expect(views(model.requests[4]!)).toEqual(['view 1', 'view 2', 'view 3', 'view 4']);
    // The fifth triggers a trim down to the newest two, which then grows again.
    expect(views(model.requests[5]!)).toEqual(['trimmed', 'trimmed', 'trimmed', 'view 4', 'view 5']);
    expect(views(model.requests[6]!)).toEqual(['trimmed', 'trimmed', 'trimmed', 'view 4', 'view 5', 'view 6']);
  });

  it('adds a steer after the next tool results', async () => {
    const steering = new SteeringInbox();
    const model = new ScriptedModel([
      () => {
        steering.push({ id: 's1', text: 'Also do 3.' });
        return message([toolUse('t1', 'move', { ids: [1] })], 'tool_use');
      },
      () => message([text('Done.')], 'end_turn'),
    ]);
    const events = await collect(streamRun(agent, context({ steering }), { model, variables: { command: 'x' } }));
    const content = model.requests[1]!.messages[2]!.content as Anthropic.ContentBlockParam[];
    expect(content.map((b) => b.type)).toEqual(['tool_result', 'text']);
    expect(content[1]).toEqual({ type: 'text', text: '<steering>\nAlso do 3.\n</steering>' });
    expect(events).toContainEqual({ type: 'steering-read', ids: ['s1'] });
  });

  it('carries on instead of ending when a steer arrives with the answer', async () => {
    const steering = new SteeringInbox();
    const model = new ScriptedModel([
      () => {
        steering.push({ id: 's1', text: 'Wait, one more.' });
        return message([text('All done.')], 'end_turn');
      },
      () => message([text('Did the one more too.')], 'end_turn'),
    ]);
    const events = await collect(streamRun(agent, context({ steering }), { model, variables: { command: 'x' } }));
    expect(model.requests[1]!.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(events.at(-1)).toMatchObject({ type: 'run-finished', result: { text: 'Did the one more too.' } });
  });

  it('fails the render when task.md names a variable that was not given', async () => {
    const model = new ScriptedModel([]);
    await expect(collect(streamRun(agent, context(), { model, variables: {} }))).rejects.toThrow('{{ command }}');
  });
});

// A plan tool like ai/tools/plan.ts, without importing from tools/.
const plan = defineTool({
  name: PLAN_TOOL,
  title: 'Plan',
  effect: 'read',
  description: 'Update the plan.',
  input: z.object({ steps: z.array(z.object({ id: z.number().optional(), text: z.string(), status: z.enum(['pending', 'in_progress', 'done', 'blocked', 'skipped']), basis: z.array(z.number()).optional(), note: z.string().optional() })) }),
  async run(input, ctx) {
    ctx.run.ledger.update(input, PLAN_TOOL);
    return 'Plan updated.';
  },
});

const fail = defineTool({ name: 'fail', title: 'Fail', effect: 'read', description: 'Always fails.', input: z.object({ n: z.number() }), run: async () => { throw new Error('nope'); } });

const gated = defineAgent({
  configYaml: 'id: gated_agent.v1\nmodel: claude-test\nmax_tokens: 1000\ncompletion_gate: true',
  system: '# Behavior',
  instructions: '# Role',
  task: '# Task\n\n{{ command }}',
  tools: [move, plan, fail],
});

const userTexts = (req: ModelRequest) =>
  req.messages.filter((m) => m.role === 'user' && Array.isArray(m.content)).flatMap((m) => (m.content as Anthropic.ContentBlockParam[]).filter((b) => b.type === 'text').map((b) => (b as Anthropic.TextBlockParam).text));

describe('the plan and the completion gate', () => {
  it('refuses an answer while plan steps are open, then accepts once they are done with evidence', async () => {
    const model = new ScriptedModel([
      () => message([toolUse('p1', PLAN_TOOL, { steps: [{ text: 'Move 1', status: 'pending' }, { text: 'Move 2', status: 'pending' }] })], 'tool_use'),
      () => message([toolUse('m1', 'move', { ids: [1] })], 'tool_use'),
      () => message([text('Moved 1.')], 'end_turn'),
      () => message([toolUse('m2', 'move', { ids: [2] })], 'tool_use'),
      () => message([toolUse('p2', PLAN_TOOL, { steps: [{ id: 1, text: 'Move 1', status: 'done', basis: [2] }, { id: 2, text: 'Move 2', status: 'done', basis: [3] }] })], 'tool_use'),
      () => message([text('Moved 1 and 2.')], 'end_turn'),
    ]);
    const events = await collect(streamRun(gated, context(), { model, variables: { command: 'move 1 and 2' } }));
    expect(events.filter((e) => e.type === 'gate-nudged')).toHaveLength(1);
    expect(userTexts(model.requests[3]!).at(-1)).toMatch(/<completion_check>[\s\S]*Move 1[\s\S]*Move 2/);
    expect(events.at(-1)).toMatchObject({ type: 'run-finished', result: { text: 'Moved 1 and 2.', outcome: 'complete' } });
  });

  it('concludes after the refusal cap: open steps become blocked and the answer is forced', async () => {
    const model = new ScriptedModel([
      () => message([toolUse('p1', PLAN_TOOL, { steps: [{ text: 'Move 1', status: 'pending' }] })], 'tool_use'),
      () => message([text('Done.')], 'end_turn'),
      () => message([text('Done.')], 'end_turn'),
      (req) => {
        expect(req.toolChoice).toBe('none');
        return message([text("I couldn't move 1.")], 'end_turn');
      },
    ]);
    const events = await collect(streamRun(gated, context({ limits: { maxNudges: 1 } }), { model, variables: { command: 'x' } }));
    expect(userTexts(model.requests[3]!).at(-1)).toMatch(/no more retries/);
    expect(events.at(-1)).toMatchObject({ type: 'run-finished', result: { outcome: 'failed', ledger: { steps: [{ status: 'blocked' }] } } });
  });

  it("doesn't count plan-only turns, warns near the limit and explains the forced answer", async () => {
    const model = new ScriptedModel([
      () => message([toolUse('p1', PLAN_TOOL, { steps: [{ text: 'Move', status: 'pending' }] })], 'tool_use'),
      () => message([toolUse('m1', 'move', { ids: [1] })], 'tool_use'),
      () => message([toolUse('m2', 'move', { ids: [2] })], 'tool_use'),
      () => message([text('Out of steps; moved 1 and 2, step left open.')], 'end_turn'),
    ]);
    const events = await collect(streamRun(gated, context({ limits: { maxTurns: 2 } }), { model, variables: { command: 'x' } }));
    expect(model.requests[2]!.toolChoice).toBeUndefined();
    expect(userTexts(model.requests[2]!).join('\n')).toMatch(/1 steps left/);
    expect(model.requests[3]!.toolChoice).toBe('none');
    expect(userTexts(model.requests[3]!).at(-1)).toMatch(/<run_limit>[\s\S]*used all your steps/);
    expect(events.at(-1)).toMatchObject({ type: 'run-finished', result: { forcedAnswer: true, outcome: 'failed' } });
  });

  it('makes the run answer once the shared budget is nearly spent', async () => {
    const budget = { spentUsd: 0, limitUsd: 1, charge() { this.spentUsd += 0.5; } };
    const model = new ScriptedModel([
      () => message([toolUse('p1', PLAN_TOOL, { steps: [{ text: 'Move 1', status: 'pending' }, { text: 'Move 2', status: 'pending' }] })], 'tool_use'),
      () => message([toolUse('m1', 'move', { ids: [1] })], 'tool_use'),
      (req) => {
        expect(req.toolChoice).toBe('none');
        return message([text('Out of budget; moved 1.')], 'end_turn');
      },
    ]);
    const ctx = { ...context(), budget };
    const events = await collect(streamRun(gated, ctx, { model, variables: { command: 'x' } }));
    expect(userTexts(model.requests[2]!).at(-1)).toMatch(/used its budget \(\$1\.00 of \$1\.00\)/);
    expect(events.at(-1)).toMatchObject({ type: 'run-finished', result: { forcedAnswer: true, outcome: 'failed' } });
  });

  it("doesn't run a call that already failed, and makes a run that keeps repeating it answer", async () => {
    const model = new ScriptedModel([
      () => message([toolUse('f1', 'fail', { n: 1 })], 'tool_use'),
      () => message([toolUse('f2', 'fail', { n: 1 })], 'tool_use'),
      () => message([toolUse('f3', 'fail', { n: 1 })], 'tool_use'),
      () => message([toolUse('f4', 'fail', { n: 1 })], 'tool_use'),
      (req) => {
        expect(req.toolChoice).toBe('none');
        return message([text("I couldn't do it: the call keeps failing.")], 'end_turn');
      },
    ]);
    const events = await collect(streamRun(gated, context(), { model, variables: { command: 'x' } }));
    const second = model.requests[2]!.messages.at(-1)!.content as Anthropic.ToolResultBlockParam[];
    expect(String(second[0]!.content)).toMatch(/^#2 repeated: This exact call already failed \(#1\)/);
    expect(userTexts(model.requests[4]!).at(-1)).toMatch(/keep repeating calls that already failed/);
    expect(events.at(-1)).toMatchObject({ type: 'run-finished', result: { forcedAnswer: true } });
  });
});

describe('defineAgent', () => {
  const base = { configYaml: 'id: a.v1\nmodel: m', system: '# Behavior', instructions: '# Role', task: '# Task' };

  it('rejects an unknown config key', () => {
    expect(() => defineAgent({ ...base, configYaml: 'id: a.v1\nmodel: m\ntemperature: 1' })).toThrow(/temperature/);
  });

  it('rejects template variables in the cached prompts', () => {
    expect(() => defineAgent({ ...base, system: '# Behavior\n{{ now }}' })).toThrow(/system\.md/);
  });

  it('rejects duplicate tool names', () => {
    expect(() => defineAgent({ ...base, tools: [move, move] })).toThrow(/twice/);
  });
});
