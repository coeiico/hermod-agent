// Tools that act inside a page: click, type, choose, press keys, hover, drag,
// upload, scroll, wait, and answer the page's dialogs. The main agent uses them
// on any tab no web task is using; a web task on its own pages. Each action
// finds its element (in whichever frame it lives), checks it against the
// guardrails, asks when the approval mode says to, then acts with real input
// through Chrome's debugger when it can (input.ts) and script events when it
// can't, waits for the page to settle and says what changed.
import { z } from 'zod';
import { defineTool, ToolRefusal, type Confirmation, type ToolRunContext } from '../runtime/tools';
import { frameOf, frameOffset, locatePoint, runInFrames, runInPage } from './frames';
import { answerDialog, describeDialog, openDialog, parseKeys, realInput, takeFileChooser, type KeyCombo, type MouseButton, type Point, type RealInput } from './input';
import { dialogRefusal, dialogRisk, refusal, risk, type PageAction } from './page-guardrails';
import type { DescribedElement, ElementPoint, PageKey } from './page-script';
import { injectablePage, screenshotToPage } from './pages';
import { downloadName, getDownloads, id, pageTab, type Tab } from './resolve';
import { shortUrl } from './snapshot';

const ref = z.string().min(1).describe('An element ref from read_page or find, like k4.12 or f12.k4.3.');
const consequential = z
  .boolean()
  .default(false)
  .describe('True when this spends money, sends or publishes something, changes account settings, or cannot be undone.');

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
}

function hostOf(tab: Tab): string {
  try {
    return new URL(tab.url ?? '').host || 'this page';
  } catch {
    return 'this page';
  }
}

async function describeRef(tabId: number, elementRef: string, ctx: ToolRunContext): Promise<{ tab: Tab; el: DescribedElement }> {
  const tab = await injectablePage(tabId, ctx);
  return { tab, el: await runInPage<DescribedElement>(tabId, { op: 'describe', ref: elementRef }, frameOf(elementRef)) };
}

/** The element at a screenshot point, and the point in the top frame's visible area. */
async function describePoint(tabId: number, x: number, y: number, ctx: ToolRunContext): Promise<{ tab: Tab; el: DescribedElement; at: Point }> {
  const tab = await injectablePage(tabId, ctx);
  const at = screenshotToPage(tabId, x, y);
  const { frameId, point } = await locatePoint(tabId, at);
  return { tab, el: await runInPage<DescribedElement>(tabId, { op: 'at-point', ...point }, frameId), at };
}

/** Real input for a tab, unless its page reports itself hidden (then input events would never be answered). */
async function inputFor(tab: Tab): Promise<RealInput | null> {
  if (!tab.active) return null;
  const view = await runInPage<{ hidden?: boolean }>(tab.id!, { op: 'viewport' }).catch(() => ({ hidden: false }));
  return realInput(tab, !!view.hidden);
}

/** Where real input should point at an element, in the top frame's visible area, or what covers it. */
async function screenPoint(tabId: number, elementRef: string): Promise<ElementPoint> {
  const frameId = frameOf(elementRef);
  const point = await runInPage<ElementPoint>(tabId, { op: 'point', ref: elementRef }, frameId);
  if (!frameId) return point;
  const offset = await frameOffset(tabId, frameId);
  return { ...point, x: point.x + offset.x, y: point.y + offset.y };
}

/** Throws a refusal when any of the actions crosses a guardrail. */
function guard(el: DescribedElement, actions: PageAction[]): void {
  for (const action of actions) {
    const why = refusal(el.descriptor, action);
    if (why) throw new ToolRefusal(why);
  }
}

/** The approval question for these actions on this element. A refused action asks nothing: its run refuses. */
function approval(el: DescribedElement, actions: PageAction[], question: string, isConsequential: boolean): Confirmation {
  if (actions.some((a) => refusal(el.descriptor, a))) return null;
  const levels = actions.map((a) => risk(el.descriptor, a));
  if (levels.includes('always')) return { question, when: 'always' };
  if (levels.includes('submit') || isConsequential) return { question, when: 'auto' };
  return { question, when: 'ask' };
}

interface Before {
  url?: string;
  title?: string;
  /** Tabs this tab had already opened. */
  children: Set<number | undefined>;
}

async function before(tabId: number): Promise<Before> {
  const [tab, all] = await Promise.all([browser.tabs.get(tabId), browser.tabs.query({})]);
  return { url: tab.url, title: tab.title, children: new Set(all.filter((t) => t.openerTabId === tabId).map((t) => t.id)) };
}

/**
 * Waits for the page to finish what the action started (a navigation, then a
 * quiet DOM, each capped) and describes what changed, as " Then …" or "".
 */
async function settle(tabId: number, was: Before, signal: AbortSignal): Promise<string> {
  await sleep(200, signal);
  let tab = await browser.tabs.get(tabId).catch(() => undefined);
  if (!tab) return ' The tab closed.';
  const dialog = openDialog(tabId);
  if (dialog) return ` Then the page opened ${describeDialog(dialog)}. Nothing else on it works until it's answered: use handle_dialog.`;
  for (const deadline = Date.now() + 10_000; tab.status === 'loading' && Date.now() < deadline; ) {
    await sleep(250, signal);
    tab = await browser.tabs.get(tabId).catch(() => undefined);
    if (!tab) return ' The tab closed.';
  }
  // A quiet DOM matters for single-page apps; a page that never settles is
  // still usable, so failing to wait is not an error.
  await runInPage(tabId, { op: 'quiet' }).catch(() => undefined);
  tab = (await browser.tabs.get(tabId).catch(() => undefined)) ?? tab;

  const changes: string[] = [];
  if (tab.url !== was.url) changes.push(`the page navigated to ${shortUrl(tab.url, 120)}`);
  if (tab.title !== was.title) changes.push(`its title is now "${tab.title ?? ''}"`);
  if (tab.status === 'loading') changes.push('it is still loading');
  const opened = (await browser.tabs.query({})).filter((t) => t.openerTabId === tabId && !was.children.has(t.id));
  for (const t of opened) changes.push(`it opened T${t.id} "${t.title || t.pendingUrl || t.url || ''}"`);
  if (takeFileChooser(tabId)) changes.push('it tried to open a file chooser, which Hermod kept closed (use upload_file to choose files)');
  return changes.length ? ` Then ${changes.join('; ')}.` : '';
}

// ------------------------------------------------------------ clicking

const button = z.enum(['left', 'right', 'middle']).default('left').describe('right opens the page\'s context menu; middle usually opens a link in a new tab.');
const double = z.boolean().default(false).describe('Double-click, as for opening an item or selecting a word.');

function clickVerb(which: MouseButton, count: number): string {
  if (which === 'right') return 'Right-clicked';
  if (which === 'middle') return 'Middle-clicked';
  return count > 1 ? 'Double-clicked' : 'Clicked';
}

/** Clicks an element: real input at its point on screen, or a script click when it can't (or something covers it). */
async function pointerClick(tab: Tab, input: RealInput | null, elementRef: string, which: MouseButton, count: number): Promise<string> {
  const tabId = tab.id!;
  if (input) {
    const at = await screenPoint(tabId, elementRef);
    if (!at.covered) {
      await input.click(at, { button: which, count });
      return '';
    }
    await runInPage(tabId, { op: 'click', ref: elementRef, button: which, count }, frameOf(elementRef));
    return ` On screen ${at.covered} covers it, so Hermod clicked it with a script event; if nothing happened, close what covers it and try again.`;
  }
  await runInPage(tabId, { op: 'click', ref: elementRef, button: which, count }, frameOf(elementRef));
  return '';
}

export const click = defineTool({
  name: 'click',
  title: 'Click',
  effect: 'write',
  description: 'Click an element by its ref. Checkboxes, radios and custom dropdown options are clicked too. `button` "right" right-clicks; `double` double-clicks.',
  input: z.object({ tabId: id, ref, button, double, consequential }),
  async confirm({ tabId, ref, consequential }, ctx) {
    const { tab, el } = await describeRef(tabId, ref, ctx);
    return approval(el, ['click'], `Click ${el.label} on ${hostOf(tab)}?`, consequential);
  },
  async run({ tabId, ref, button: which, double: twice }, ctx) {
    const { tab, el } = await describeRef(tabId, ref, ctx);
    guard(el, ['click']);
    const was = await before(tabId);
    const count = twice ? 2 : 1;
    const note = await pointerClick(tab, await inputFor(tab), el.ref, which, count);
    return `${clickVerb(which, count)} ${el.label}.${note}${await settle(tabId, was, ctx.signal)}`;
  },
});

export const clickAt = defineTool({
  name: 'click_at',
  title: 'Click at point',
  effect: 'write',
  description:
    "Click a point in the tab's last screenshot (x, y in the image's pixels): for canvases, maps and things with no ref. Prefer click when the element has a ref. The result names the element under the point.",
  input: z.object({ tabId: id, x: z.number().min(0), y: z.number().min(0), button, double, consequential }),
  async confirm({ tabId, x, y, consequential }, ctx) {
    const { tab, el } = await describePoint(tabId, x, y, ctx);
    return approval(el, ['click'], `Click ${el.label} on ${hostOf(tab)}?`, consequential);
  },
  async run({ tabId, x, y, button: which, double: twice }, ctx) {
    const { tab, el, at } = await describePoint(tabId, x, y, ctx);
    guard(el, ['click']);
    const was = await before(tabId);
    const count = twice ? 2 : 1;
    const input = await inputFor(tab);
    if (input) await input.click(at, { button: which, count });
    else await runInPage(tabId, { op: 'click', ref: el.ref, button: which, count }, frameOf(el.ref));
    return `${clickVerb(which, count)} ${el.label}.${await settle(tabId, was, ctx.signal)}`;
  },
});

// ------------------------------------------------------------ typing

function typeActions(submit: boolean): PageAction[] {
  return submit ? ['type', 'enter'] : ['type'];
}

const ENTER: KeyCombo = parseKeys('Enter') as KeyCombo;

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * Types with real key presses into a field it has focused, falling back to
 * script typing when focus can't be put on the field (keys would land
 * elsewhere) or the keys changed nothing.
 */
async function typeReal(tab: Tab, input: RealInput, elementRef: string, text: string, clear: boolean): Promise<string> {
  const tabId = tab.id!;
  const frameId = frameOf(elementRef);
  const was = await runInPage<string>(tabId, { op: 'value', ref: elementRef }, frameId);
  let { focused } = await runInPage<{ focused: boolean }>(tabId, { op: 'focus', ref: elementRef, clear }, frameId);
  if (!focused) {
    const at = await screenPoint(tabId, elementRef);
    if (!at.covered) {
      await input.click(at);
      ({ focused } = await runInPage<{ focused: boolean }>(tabId, { op: 'focus', ref: elementRef, clear }, frameId));
    }
  }
  if (focused) {
    if (text) await input.type(text);
    else if (clear && was) await input.press(parseKeys('Backspace') as KeyCombo);
    const now = await runInPage<string>(tabId, { op: 'value', ref: elementRef }, frameId);
    const changed = now !== was || (clear && was === text);
    if (changed || !text) return `The field now reads "${clip(now.replace(/\s+/g, ' ').trim(), 80)}".`;
  }
  return runInPage<string>(tabId, { op: 'type', ref: elementRef, text, clear }, frameId);
}

export const typeText = defineTool({
  name: 'type_text',
  title: 'Type',
  effect: 'write',
  description:
    'Type into a text field or editor by its ref, with real key presses. `clear` replaces what is there; otherwise the text is added at the end. `submit` presses Enter afterwards, which usually submits the form or sends the message.',
  input: z.object({
    tabId: id,
    ref,
    text: z.string().max(5_000),
    clear: z.boolean().default(true),
    submit: z.boolean().default(false),
    consequential,
  }),
  async confirm({ tabId, ref, text, submit, consequential }, ctx) {
    const { tab, el } = await describeRef(tabId, ref, ctx);
    const shown = text.length > 60 ? `${text.slice(0, 59)}…` : text;
    return approval(el, typeActions(submit), `Type "${shown}" into ${el.label}${submit ? ' and submit' : ''} on ${hostOf(tab)}?`, consequential);
  },
  async run({ tabId, ref, text, clear, submit }, ctx) {
    const { tab, el } = await describeRef(tabId, ref, ctx);
    guard(el, typeActions(submit));
    const was = await before(tabId);
    const input = await inputFor(tab);
    let result = input ? await typeReal(tab, input, ref, text, clear) : await runInPage<string>(tabId, { op: 'type', ref, text, clear }, frameOf(ref));
    if (submit) {
      if (input) {
        await input.press(ENTER);
        result += ' Pressed Enter.';
      } else {
        result += ` ${await runInPage<string>(tabId, { op: 'key', key: 'Enter', ref }, frameOf(ref))}`;
      }
    }
    return `Typed into ${el.label}. ${result}${await settle(tabId, was, ctx.signal)}`;
  },
});

export const selectOption = defineTool({
  name: 'select_option',
  title: 'Choose option',
  effect: 'write',
  description: 'Choose an option in a <select> dropdown by its ref, by the option\'s text or value. For custom dropdowns, click to open them and click the option.',
  input: z.object({ tabId: id, ref, option: z.string().min(1), consequential }),
  async confirm({ tabId, ref, option, consequential }, ctx) {
    const { tab, el } = await describeRef(tabId, ref, ctx);
    return approval(el, ['select'], `Choose "${option}" in ${el.label} on ${hostOf(tab)}?`, consequential);
  },
  async run({ tabId, ref, option }, ctx) {
    const { el } = await describeRef(tabId, ref, ctx);
    guard(el, ['select']);
    const was = await before(tabId);
    const result = await runInPage<string>(tabId, { op: 'select', ref, option }, frameOf(ref));
    return `${result} in ${el.label}.${await settle(tabId, was, ctx.signal)}`;
  },
});

// ------------------------------------------------------------ keys

// The keys script events can stand in for when real input isn't available.
const SCRIPT_KEYS = new Set<string>([
  'Enter', 'Escape', 'Tab', 'Shift+Tab', 'Space', 'Backspace', 'Delete',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End',
] satisfies PageKey[]);

const BUTTON_INPUTS = ['button', 'submit', 'reset', 'image', 'checkbox', 'radio'];

/** What pressing these keys on this element amounts to, for the guardrails. */
function keyActions(keys: KeyCombo, el: DescribedElement): PageAction[] {
  const main = keys.key.key;
  if (main !== 'Enter' && main !== ' ') return [];
  const { tag, type, role } = el.descriptor;
  const modified = keys.modifiers.some((m) => m !== 'Shift');
  // Enter in a text area adds a line; with Control or Meta it usually sends.
  if (tag === 'textarea') return main === 'Enter' && modified ? ['enter'] : [];
  const field = tag === 'select' || (tag === 'input' && !BUTTON_INPUTS.includes(type ?? '')) || role === 'textbox';
  if (field) return main === 'Enter' ? ['enter'] : [];
  return ['click'];
}

const keysInput = z
  .string()
  .min(1)
  .max(40)
  .describe('A key or combination: Enter, Escape, Tab, Shift+Tab, ArrowDown, PageDown, Home, F5, a single character like "j" or "/", or a shortcut like Control+K, Control+Shift+P or Meta+Enter (Meta is Cmd on a Mac).');

function keysOf(key: string): KeyCombo {
  const parsed = parseKeys(key);
  if (typeof parsed === 'string') throw new Error(parsed);
  return parsed;
}

export const pressKey = defineTool({
  name: 'press_key',
  title: 'Press key',
  effect: 'write',
  description:
    "Press a key or keyboard shortcut, on an element by its ref (focused first) or on whatever has focus. Enter and Space need a ref: Enter in a field submits its form, and on a button presses it. Use the site's own shortcuts when they're quicker than clicking. `times` repeats it, as for moving down a list.",
  input: z
    .object({ tabId: id, key: keysInput, ref: ref.optional(), times: z.number().int().min(1).max(20).default(1), consequential })
    .superRefine((v, issue) => {
      const parsed = parseKeys(v.key);
      if (typeof parsed === 'string') issue.addIssue({ code: 'custom', path: ['key'], message: parsed });
      else if (v.ref === undefined && (parsed.key.key === 'Enter' || parsed.key.key === ' ')) issue.addIssue({ code: 'custom', path: ['ref'], message: 'Enter and Space need a ref.' });
    }),
  async confirm({ tabId, key, ref, consequential }, ctx) {
    const keys = keysOf(key);
    if (!ref) return { question: `Press ${keys.label}?`, when: consequential ? 'auto' : 'ask' };
    const { tab, el } = await describeRef(tabId, ref, ctx);
    return approval(el, keyActions(keys, el), `Press ${keys.label} on ${el.label} on ${hostOf(tab)}?`, consequential);
  },
  async run({ tabId, key, ref, times }, ctx) {
    const keys = keysOf(key);
    let label = 'the focused element';
    const tab = await injectablePage(tabId, ctx);
    if (ref) {
      const { el } = await describeRef(tabId, ref, ctx);
      guard(el, keyActions(keys, el));
      label = el.label;
    }
    const was = await before(tabId);
    const input = await inputFor(tab);
    let effect = '';
    if (input) {
      if (ref) await runInPage(tabId, { op: 'focus-element', ref }, frameOf(ref));
      for (let i = 0; i < times; i++) await input.press(keys);
      const focus = await runInPage<string | null>(tabId, { op: 'active' }).catch(() => null);
      if (focus) effect = ` Focus is on ${focus}.`;
    } else {
      if (!SCRIPT_KEYS.has(keys.label)) {
        throw new Error(`${keys.label} needs real input (Chrome's debugger), which isn't available here: it's off in Settings, or T${tabId} isn't the visible tab of its window.`);
      }
      for (let i = 0; i < times; i++) effect = ` ${await runInPage<string>(tabId, { op: 'key', key: keys.label as PageKey, ref }, ref ? frameOf(ref) : 0)}`;
    }
    return `Pressed ${keys.label}${times > 1 ? ` ${times} times` : ''} on ${label}.${effect}${await settle(tabId, was, ctx.signal)}`;
  },
});

// ------------------------------------------------------------ pointing, dragging, uploading

const pointInput = {
  ref: ref.optional(),
  x: z.number().min(0).optional().describe("A point's x in the tab's latest screenshot (the image's pixels), with y, for things with no ref."),
  y: z.number().min(0).optional(),
};

function oneTarget(v: { ref?: string; x?: number; y?: number }): boolean {
  return (v.ref !== undefined) !== (v.x !== undefined && v.y !== undefined) && (v.x === undefined) === (v.y === undefined);
}

type Target = { ref?: string; x?: number; y?: number };

/** An element by ref or screenshot point, with where to point real input at it. */
async function resolveTarget(tabId: number, target: Target, ctx: ToolRunContext): Promise<{ el: DescribedElement; at?: Point }> {
  if (target.ref !== undefined) return { el: (await describeRef(tabId, target.ref, ctx)).el };
  const { el, at } = await describePoint(tabId, target.x!, target.y!, ctx);
  return { el, at };
}

export const hover = defineTool({
  name: 'hover',
  title: 'Hover',
  effect: 'read',
  description:
    'Move the mouse over an element (by ref) or a screenshot point, to open a menu or show a tooltip that appears on hover. Read the page afterwards to see what appeared.',
  input: z.object({ tabId: id, ...pointInput }).refine(oneTarget, 'Give a ref, or x and y.'),
  async run(target, ctx) {
    const tab = await injectablePage(target.tabId, ctx);
    const { el, at } = await resolveTarget(target.tabId, target, ctx);
    const was = await before(target.tabId);
    const input = await inputFor(tab);
    if (input) {
      const point = at ?? (await screenPoint(target.tabId, el.ref));
      await input.hover(point);
    } else {
      await runInPage(target.tabId, { op: 'hover', ref: el.ref }, frameOf(el.ref));
    }
    return `The mouse is over ${el.label}.${await settle(target.tabId, was, ctx.signal)}`;
  },
});

const dragEnd = z.object(pointInput).refine(oneTarget, 'Give a ref, or x and y.');

export const drag = defineTool({
  name: 'drag',
  title: 'Drag',
  effect: 'write',
  description:
    'Drag from one element or screenshot point to another, as with the mouse button held down: to move a card between lists, reorder items, move a slider or drop something on a target.',
  input: z.object({ tabId: id, from: dragEnd, to: dragEnd, consequential }),
  async confirm({ tabId, from, to, consequential }, ctx) {
    const [source, target] = [await resolveTarget(tabId, from, ctx), await resolveTarget(tabId, to, ctx)];
    const tab = await pageTab(tabId, ctx);
    return approval(source.el, ['click'], `Drag ${source.el.label} to ${target.el.label} on ${hostOf(tab)}?`, consequential);
  },
  async run({ tabId, from, to }, ctx) {
    const tab = await injectablePage(tabId, ctx);
    const source = await resolveTarget(tabId, from, ctx);
    const target = await resolveTarget(tabId, to, ctx);
    guard(source.el, ['click']);
    const was = await before(tabId);
    const input = await inputFor(tab);
    if (input) {
      const start = source.at ?? (await screenPoint(tabId, source.el.ref));
      const end = target.at ?? (await screenPoint(tabId, target.el.ref));
      await input.drag(start, end);
    } else {
      if (frameOf(source.el.ref) !== frameOf(target.el.ref)) throw new Error('Dragging between frames needs real input, which is off or unavailable here.');
      await runInPage(tabId, { op: 'drag', from: source.el.ref, to: target.el.ref }, frameOf(source.el.ref));
    }
    return `Dragged ${source.el.label} to ${target.el.label}.${await settle(tabId, was, ctx.signal)}`;
  },
});

export const uploadFile = defineTool({
  name: 'upload_file',
  title: 'Upload file',
  effect: 'write',
  description:
    "Put files from the user's downloads into a file field (by its ref, or the button or label that opens it), as if chosen in the file picker. Only downloaded files can be uploaded: find their IDs with list_downloads. The user is always asked first.",
  input: z.object({ tabId: id, ref, downloadIds: z.array(id).min(1).max(10).describe('Download IDs from list_downloads.') }),
  async confirm({ tabId, ref, downloadIds }, ctx) {
    const { tab, el } = await describeRef(tabId, ref, ctx);
    const names = (await getDownloads(downloadIds)).map((d) => `"${downloadName(d)}"`).join(', ');
    return { question: `Upload ${names} to ${el.label} on ${hostOf(tab)}?`, when: 'always' };
  },
  async run({ tabId, ref, downloadIds }, ctx) {
    const { tab, el } = await describeRef(tabId, ref, ctx);
    const downloads = await getDownloads(downloadIds);
    const missing = downloads.filter((d) => d.state !== 'complete' || d.exists === false);
    if (missing.length) throw new Error(`${missing.map((d) => `"${downloadName(d)}"`).join(', ')} isn't a finished download that's still on disk.`);
    const input = await inputFor(tab);
    if (!input) throw new Error(`Uploading files needs real input (Chrome's debugger), which isn't available here: it's off in Settings, or T${tabId} isn't the visible tab of its window.`);
    const token = Math.random().toString(36).slice(2, 10);
    const frameId = frameOf(ref);
    const field = await runInPage<string>(tabId, { op: 'mark-upload', ref, token }, frameId);
    const was = await before(tabId);
    try {
      await input.setFiles(token, downloads.map((d) => d.filename));
    } finally {
      await runInPage(tabId, { op: 'unmark-upload', token }, frameId).catch(() => undefined);
    }
    takeFileChooser(tabId);
    const names = downloads.map((d) => `"${downloadName(d)}"`).join(', ');
    return `Put ${names} in ${field}${field === el.label ? '' : ` (for ${el.label})`}.${await settle(tabId, was, ctx.signal)}`;
  },
});

export const handleDialog = defineTool({
  name: 'handle_dialog',
  title: 'Answer dialog',
  effect: 'write',
  description:
    "Answer the alert, confirm, prompt or \"leave this page?\" dialog a page opened: `accept` true presses OK (with `text` for a prompt), false presses Cancel. While it's open, nothing else on the page works.",
  input: z.object({ tabId: id, accept: z.boolean(), text: z.string().max(500).optional().describe("For a prompt dialog: what to type in it.") }),
  async confirm({ tabId, accept }, ctx) {
    await pageTab(tabId, ctx);
    const dialog = openDialog(tabId);
    if (!dialog || !accept || dialogRefusal(dialog.message)) return null;
    return { question: `Answer OK to ${describeDialog(dialog)}?`, when: dialogRisk(dialog.message) };
  },
  async run({ tabId, accept, text }, ctx) {
    await pageTab(tabId, ctx);
    const dialog = openDialog(tabId);
    if (!dialog) throw new Error(`T${tabId} has no open dialog that Hermod can see.`);
    if (accept) {
      const why = dialogRefusal(dialog.message);
      if (why) throw new ToolRefusal(why);
    }
    const was = await before(tabId);
    await answerDialog(tabId, accept, text);
    return `Answered ${accept ? 'OK' : 'Cancel'} to ${describeDialog(dialog)}.${await settle(tabId, was, ctx.signal)}`;
  },
});

// ------------------------------------------------------------ scrolling and waiting

export const scrollPage = defineTool({
  name: 'scroll',
  title: 'Scroll',
  effect: 'read',
  description: "Scroll a tab's page up or down by most of a screen, to the top or bottom, or until an element (by ref) is in view.",
  input: z.object({ tabId: id, direction: z.enum(['up', 'down', 'top', 'bottom']).optional(), ref: ref.optional() }),
  async run({ tabId, direction, ref }, ctx) {
    await injectablePage(tabId, ctx);
    return runInPage<string>(tabId, { op: 'scroll', direction, ref }, ref ? frameOf(ref) : 0);
  },
});

export const waitFor = defineTool({
  name: 'wait_for',
  title: 'Wait for',
  effect: 'read',
  description: "Wait until text appears on a tab's page, or an element (by ref) is visible, for up to `seconds`. Use after an action that loads content slowly.",
  input: z
    .object({ tabId: id, text: z.string().min(1).optional(), ref: ref.optional(), seconds: z.number().min(1).max(20).default(10) })
    .refine((v) => v.text !== undefined || v.ref !== undefined, 'Give text or a ref to wait for.'),
  async run({ tabId, text, ref, seconds }, ctx) {
    await injectablePage(tabId, ctx);
    const what = text !== undefined ? `"${text}"` : ref!;
    for (const deadline = Date.now() + seconds * 1000; Date.now() < deadline; ) {
      // While a page loads, the script may not run yet; keep polling.
      const found = ref
        ? await runInPage<boolean>(tabId, { op: 'has', ref }, frameOf(ref)).catch(() => false)
        : (await runInFrames<boolean>(tabId, { op: 'has', text }).catch(() => [])).some((r) => r.value);
      if (found) return `${what} is on the page.`;
      await sleep(400, ctx.signal);
    }
    throw new Error(`${what} did not appear within ${seconds} seconds.`);
  },
});
