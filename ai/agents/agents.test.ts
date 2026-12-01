import { formatPreferences, rememberPreference } from '@/ai/tools/preferences';
import { askUser } from '@/ai/tools/ask-user';
import { updatePlan } from '@/ai/tools/plan';
// Every agent directory must load, follow the prompt structure, and render.
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AgentConfigSchema, parseConfig } from '../runtime/definition';
import { renderTemplate } from '../runtime/prompts';
import { BROWSER_TOOLS, WEB_TASK_TOOLS } from '../tools/catalog';
import { formatRecentCommands, nextCommandAgent, parseNextCommand } from './background/next_command/agent';
import { formatReport, webTaskAgent } from './delegated/web_task/agent';
import { attachmentBlocks, browserCommandAgent, formatAttachments, formatEarlierTurns, MAX_EARLIER_TURNS, type CommandAttachment, type EarlierTurn } from './interactive/browser_command/agent';
import { DELEGATION_TOOLS } from './interactive/browser_command/delegation';

const raw = (pattern: Record<string, unknown>) => pattern as Record<string, string>;
const configs = raw(import.meta.glob('./**/config.yaml', { query: '?raw', import: 'default', eager: true }));
const systems = raw(import.meta.glob('./**/system.md', { query: '?raw', import: 'default', eager: true }));
const instructions = raw(import.meta.glob('./**/instructions.md', { query: '?raw', import: 'default', eager: true }));
const tasks = raw(import.meta.glob('./**/task.md', { query: '?raw', import: 'default', eager: true }));
const dirs = Object.keys(configs).map((path) => path.replace(/\/config\.yaml$/, ''));

function headings(markdown: string): string[] {
  return markdown.split('\n').filter((line) => /^# /.test(line)).map((line) => line.trim());
}

describe.each(dirs)('%s', (dir) => {
  it('has a valid config.yaml', () => {
    expect(() => parseConfig(configs[`${dir}/config.yaml`]!)).not.toThrow();
  });

  it('has the required prompt files and headings', () => {
    expect(headings(systems[`${dir}/system.md`] ?? '')).toContain('# Behavior');
    expect(headings(instructions[`${dir}/instructions.md`] ?? '')).toEqual(expect.arrayContaining(['# Role', '# Objective']));
    expect(headings(tasks[`${dir}/task.md`] ?? '')).toContain('# Task');
  });
});

describe('_template/config.yaml', () => {
  it('documents every config option', () => {
    const template = configs['./_template/config.yaml']!;
    for (const key of Object.keys(AgentConfigSchema.shape)) {
      expect(template, `option "${key}" is missing from _template/config.yaml`).toMatch(new RegExp(`^${key}:`, 'm'));
    }
  });
});

describe('tools', () => {
  it('lets every write and destructive tool be approved first at the user\'s request', () => {
    const tools = [...BROWSER_TOOLS, ...WEB_TASK_TOOLS, ...DELEGATION_TOOLS, rememberPreference];
    const missing = tools
      .filter((t) => t.effect !== 'read')
      .filter((t) => !Object.keys((z.toJSONSchema(t.input) as { properties?: object }).properties ?? {}).includes('askFirst'))
      .map((t) => t.name);
    expect(missing).toEqual([]);
  });
});

describe('browser_command', () => {
  it('renders its task with the preferences, thread, snapshot and command', () => {
    const rendered = renderTemplate(
      browserCommandAgent.task,
      {
        preferences: formatPreferences([{ id: 'P1', text: 'Tidy means close duplicates.', source: '', createdAt: 0 }]),
        thread_history: formatEarlierTurns([]),
        snapshot: 'W1 focused',
        command: 'close it',
        attachments: formatAttachments([]),
      },
      'task.md',
    );
    expect(rendered).toContain('<user_preferences>\n- Tidy means close duplicates.\n</user_preferences>');
    expect(rendered).toContain('<earlier_in_thread>\nNone. This is the first command in this thread.\n</earlier_in_thread>');
    expect(rendered).toContain('<browser_snapshot>\nW1 focused\n</browser_snapshot>');
    expect(rendered).toContain('<command>\nclose it\n</command>');
    expect(rendered).toContain('<attachments>\nNone.\n</attachments>');
  });

  it('lists attachments in the task and sends their content as blocks after it', () => {
    const attachments: CommandAttachment[] = [
      { kind: 'image', name: 'shot.png', mediaType: 'image/png', data: 'AAAA' },
      { kind: 'pdf', name: 'invoice.pdf', mediaType: 'application/pdf', data: 'JVBE' },
      { kind: 'text', name: 'Pasted text 1.txt', mediaType: 'text/plain', data: 'line 1\nline 2', lines: 2, pasted: true },
    ];
    expect(formatAttachments(attachments)).toBe('1. "shot.png": an image\n2. "invoice.pdf": a PDF\n3. Pasted text: text, 2 lines');
    expect(attachmentBlocks(attachments)).toEqual([
      { type: 'text', text: 'Attachment 1: shot.png' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
      { type: 'document', title: 'Attachment 2: invoice.pdf', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBE' } },
      { type: 'document', title: 'Attachment 3: pasted text', source: { type: 'text', media_type: 'text/plain', data: 'line 1\nline 2' } },
    ]);
  });

  it('names an earlier turn\'s attachments without their content', () => {
    const turn: EarlierTurn = { command: 'what is this?', startedAt: 0, status: 'done', actions: [], attachments: ['shot.png'], answer: 'A chart.' };
    expect(formatEarlierTurns([turn])).toContain('<command>what is this?</command>\n<attached>shot.png</attached>');
  });

  it('formats earlier turns, keeping only the most recent ones and trimming long results', () => {
    const turn = (n: number): EarlierTurn => ({
      command: `command ${n}`,
      startedAt: Date.UTC(2026, 9, 13, 9, n),
      status: n === 12 ? 'stopped' : 'done',
      actions: [{ tool: 'get_page_text', input: { tabId: n }, outcome: 'ok', result: 'x'.repeat(5_000) }],
      answer: `answer ${n}`,
    });
    const text = formatEarlierTurns(Array.from({ length: 12 }, (_, i) => turn(i + 1)));
    expect(text).toMatch(/^\(2 earlier commands not shown\)/);
    expect(text.match(/<turn /g)).toHaveLength(MAX_EARLIER_TURNS);
    expect(text).not.toContain('<command>command 2</command>');
    expect(text).toContain('<turn number="3"');
    expect(text).toContain('- get_page_text {"tabId":12} → ok: ');
    expect(text).toContain('(3500 more characters)');
    expect(text).toContain('<answer>answer 12</answer>\n<ended>stopped</ended>');
  });

  it('marks a resumed command in the thread and in the task', () => {
    const stopped: EarlierTurn = { command: 'close my tabs', startedAt: 0, status: 'stopped', actions: [] };
    expect(formatEarlierTurns([stopped, { ...stopped, status: 'done', resumed: true }])).toContain(
      '<command>Resume: close my tabs</command>',
    );
  });

  it('uses the full browser tool catalog, then the delegation tools, then update_plan, with unique names', () => {
    expect(browserCommandAgent.tools).toEqual([...BROWSER_TOOLS, ...DELEGATION_TOOLS, updatePlan, askUser, rememberPreference]);
    expect(new Set(browserCommandAgent.tools.map((t) => t.name)).size).toBe(browserCommandAgent.tools.length);
  });

  it("shows an earlier turn's plan and outcome", () => {
    const turn: EarlierTurn = {
      command: 'close youtube and pin the PR',
      startedAt: 0,
      status: 'done',
      actions: [],
      plan: { steps: [{ id: 1, text: 'Close YouTube', status: 'done', basis: [2] }, { id: 2, text: 'Pin the PR', status: 'blocked', note: 'No PR tab open' }] },
      outcome: 'gaps',
    };
    expect(formatEarlierTurns([turn])).toContain('<plan outcome="gaps">\n1. [done] Close YouTube (basis #2)\n2. [blocked] Pin the PR (No PR tab open)\n</plan>');
  });

  it('shows what the user steered with in earlier turns', () => {
    const turn: EarlierTurn = { command: 'add this to my cart', startedAt: 0, status: 'done', actions: [], steering: ['make it two'] };
    expect(formatEarlierTurns([turn])).toContain('<command>add this to my cart</command>\n<steering>make it two</steering>');
  });

  it('asks before every destructive tool', () => {
    for (const tool of BROWSER_TOOLS.filter((t) => t.effect === 'destructive')) expect(tool.confirm, tool.name).toBeTypeOf('function');
  });
});

describe('web_task', () => {
  it('has the page tools, report_result and update_plan, and no tab or library tools', () => {
    expect(webTaskAgent.tools.map((t) => t.name)).toEqual([...WEB_TASK_TOOLS.map((t) => t.name), 'report_result', 'update_plan', 'ask_user']);
    // The page tools are shared with the main agent: they act in a web task's own pages, or in any tab no web task is using.
    const shared = webTaskAgent.tools.filter((t) => BROWSER_TOOLS.includes(t)).map((t) => t.name);
    expect(shared.sort()).toEqual(
      ['read_page', 'find', 'screenshot', 'click', 'click_at', 'type_text', 'select_option', 'press_key', 'scroll', 'wait_for', 'inspect_element', 'hover', 'drag', 'upload_file', 'handle_dialog'].sort(),
    );
  });

  it('renders its task with every part of the brief', () => {
    const rendered = renderTemplate(
      webTaskAgent.task,
      {
        goal: 'Add it',
        done_when: 'In the cart',
        context: 'None given.',
        constraints: 'None given.',
        user_command: 'add this to my cart',
        steering: 'None.',
        start: 'T5',
        approval: 'auto',
        now: 'today',
      },
      'task.md',
    );
    expect(rendered).toContain('<user_command>\nadd this to my cart\n</user_command>');
    expect(rendered).toContain('<approval_mode>\nauto\n</approval_mode>');
  });

  it('formats a report for the main agent', () => {
    const text = formatReport('K1', {
      outcome: 'needs_user',
      report: { status: 'needs_user', summary: 'Filled in delivery.', leftForUser: 'Pay.', tabIds: [7] },
      unreadSteering: ['late'],
    });
    expect(text).toBe(
      'Web task K1 ended: needs_user (needs the user).\nSummary: Filled in delivery.\nLeft for the user: Pay.\nPages to show: T7\nSteering that reached it too late to act on:\n- late',
    );
  });
});

describe('next_command', () => {
  it('has no tools and renders its task with the thread, snapshot, preferences and recent commands', () => {
    expect(nextCommandAgent.tools).toEqual([]);
    const rendered = renderTemplate(
      nextCommandAgent.task,
      { thread_history: formatEarlierTurns([]), snapshot: 'W1 focused', preferences: '- I wear M.', recent_commands: formatRecentCommands([]) },
      'task.md',
    );
    expect(rendered).toContain('<browser_snapshot>\nW1 focused\n</browser_snapshot>');
    expect(rendered).toContain('<user_preferences>\n- I wear M.\n</user_preferences>');
    expect(rendered).toContain('<recent_commands>\nNone.\n</recent_commands>');
  });

  it('lists recent commands with when they ran', () => {
    const at = new Date(2026, 10, 29, 9, 2).getTime();
    expect(formatRecentCommands([{ command: 'pin grafana', at }])).toMatch(/^- Sun 29 Nov, 09:02: pin grafana$/);
  });

  it('shows a guess only when its likelihood reaches the bar', () => {
    expect(parseNextCommand('Go to the cart\nlikelihood: 85')).toBe('Go to the cart');
    expect(parseNextCommand('Go to the cart\nlikelihood: 49')).toBeUndefined();
    expect(parseNextCommand('Hermod asked a size, which only the user knows.\n\nNONE')).toBeUndefined();
    expect(parseNextCommand('The cart is the natural next step.\nGo to the cart\nlikelihood: 80')).toBe('Go to the cart');
    expect(parseNextCommand('Go to the cart\nlikelihood: 40', 30)).toBe('Go to the cart');
  });

  it('reads the command from the reply, and nothing from NONE or a rambling reply', () => {
    expect(parseNextCommand('Put the MDN tabs in a new window')).toBe('Put the MDN tabs in a new window');
    expect(parseNextCommand('  "Go to the cart"\n')).toBe('Go to the cart');
    expect(parseNextCommand('Close those\nBecause the user seems done.')).toBe('Close those');
    expect(parseNextCommand('NONE')).toBeUndefined();
    expect(parseNextCommand('none.')).toBeUndefined();
    expect(parseNextCommand('')).toBeUndefined();
    expect(parseNextCommand('x'.repeat(121))).toBeUndefined();
  });
});
