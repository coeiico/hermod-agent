// Real mouse and keyboard input through Chrome's debugger (the DevTools
// Protocol's Input domain). Pages receive trusted events, as from the user's
// own hands, so apps that ignore script-made events (editors, canvases, drag
// and drop, games) respond, and keyboard shortcuts work. Attaching also lets
// Hermod see and answer the page's alert, confirm and prompt dialogs, and keeps
// file choosers from opening on the user's screen.
//
// While attached, Chrome shows a "started debugging this browser" bar. Hermod
// detaches after a short idle spell, and stops attaching for a while when the
// user cancels the bar. realInput() returns null whenever real input can't be
// used; callers then fall back to script events (page-script.ts).

type Tab = Browser.tabs.Tab;

const PROTOCOL = '1.3';
// Detach this long after the last action, which removes Chrome's bar. Shorter
// than the service worker's own 30 s idle limit, so the timer fires first.
const IDLE_MS = 15_000;
// A debugger command that hasn't answered by now never will (a hidden page).
const COMMAND_MS = 5_000;
// After the user cancels the debugging bar, Hermod leaves it alone this long.
const DECLINED_MS = 10 * 60_000;
// A long text goes in as one insertion rather than key by key.
const KEY_BY_KEY_MAX = 300;

const MAC = typeof navigator !== 'undefined' && /Mac/i.test(navigator.userAgent);

export interface Dialog {
  type: 'alert' | 'confirm' | 'prompt' | 'beforeunload';
  message: string;
  defaultPrompt?: string;
}

interface Session {
  attached: Promise<boolean>;
  idle?: ReturnType<typeof setTimeout>;
  /** The page's open alert, confirm, prompt or leave-page dialog. */
  dialog?: Dialog;
  /** Called when a dialog opens, so input waiting on the page stops waiting. */
  onDialog: Set<() => void>;
  /** The data of a drag the debugger intercepted, to drop at the target. */
  drag?: unknown;
  /** A file chooser the page opened since the last check, held back from the user's screen. */
  fileChooser?: boolean;
}

let enabled = true;
let declinedUntil = 0;
let listening = false;
const sessions = new Map<number, Session>();

/** Turns real input on or off (Settings). Off detaches from every tab. */
export function setRealInput(on: boolean): void {
  enabled = on;
  if (!on) for (const tabId of [...sessions.keys()]) void detach(tabId);
}

function listen(): void {
  if (listening) return;
  listening = true;
  browser.debugger.onEvent.addListener((source, method, params) => {
    const session = source.tabId === undefined ? undefined : sessions.get(source.tabId);
    if (!session) return;
    const p = (params ?? {}) as Record<string, unknown>;
    if (method === 'Page.javascriptDialogOpening') {
      session.dialog = { type: p.type as Dialog['type'], message: String(p.message ?? ''), defaultPrompt: p.defaultPrompt as string | undefined };
      for (const notify of session.onDialog) notify();
    } else if (method === 'Page.javascriptDialogClosed') {
      session.dialog = undefined;
    } else if (method === 'Input.dragIntercepted') {
      session.drag = p.data;
    } else if (method === 'Page.fileChooserOpened') {
      session.fileChooser = true;
    }
  });
  browser.debugger.onDetach.addListener((source, reason) => {
    if (source.tabId === undefined) return;
    clearTimeout(sessions.get(source.tabId)?.idle);
    sessions.delete(source.tabId);
    if (reason === 'canceled_by_user') declinedUntil = Date.now() + DECLINED_MS;
  });
}

function withTimeout<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} got no answer from the page within ${ms / 1000} seconds. It may be hidden or busy; read it to see what happened.`)), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

function command<T = unknown>(tabId: number, method: string, params?: Record<string, unknown>): Promise<T> {
  return withTimeout(browser.debugger.sendCommand({ tabId }, method, params) as unknown as Promise<T>, COMMAND_MS, method);
}

async function detach(tabId: number): Promise<void> {
  clearTimeout(sessions.get(tabId)?.idle);
  sessions.delete(tabId);
  await browser.debugger.detach({ tabId }).catch(() => {});
}

function touch(tabId: number, session: Session): void {
  clearTimeout(session.idle);
  session.idle = setTimeout(() => void detach(tabId), IDLE_MS);
}

async function attach(tabId: number): Promise<Session | undefined> {
  let session = sessions.get(tabId);
  if (!session) {
    listen();
    const created: Session = {
      onDialog: new Set(),
      attached: (async () => {
        try {
          await browser.debugger.attach({ tabId }, PROTOCOL);
        } catch (err) {
          // A worker that restarted lost track of its own attachment: take it back.
          if (!/already attached/i.test(String(err))) return false;
          await browser.debugger.detach({ tabId }).catch(() => {});
          if (!(await browser.debugger.attach({ tabId }, PROTOCOL).then(() => true, () => false))) return false;
        }
        // Dialog events, a page that keeps its focus while its window is in
        // the background, and file choosers kept off the user's screen.
        await Promise.all(
          [
            command(tabId, 'Page.enable'),
            command(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: true }),
            command(tabId, 'Page.setInterceptFileChooserDialog', { enabled: true }),
          ].map((p) => p.catch(() => undefined)),
        );
        return true;
      })(),
    };
    sessions.set(tabId, created);
    session = created;
  }
  if (!(await session.attached)) {
    if (sessions.get(tabId) === session) sessions.delete(tabId);
    return undefined;
  }
  if (sessions.get(tabId) !== session) return undefined;
  touch(tabId, session);
  return session;
}

/** The page's open dialog, if Hermod is attached and one is open. */
export function openDialog(tabId: number): Dialog | undefined {
  return sessions.get(tabId)?.dialog;
}

/** Describes an open dialog for the model. */
export function describeDialog(dialog: Dialog): string {
  const kind = dialog.type === 'beforeunload' ? 'a "leave this page?" dialog' : `${dialog.type === 'alert' ? 'an' : 'a'} ${dialog.type} dialog`;
  return `${kind} saying "${dialog.message.slice(0, 300)}"`;
}

/** Answers the page's open dialog: OK (with text for a prompt) or Cancel. */
export async function answerDialog(tabId: number, accept: boolean, text?: string): Promise<void> {
  const session = sessions.get(tabId);
  if (!session?.dialog) throw new Error(`T${tabId} has no open dialog.`);
  await command(tabId, 'Page.handleJavaScriptDialog', { accept, ...(text !== undefined ? { promptText: text } : {}) });
  session.dialog = undefined;
  touch(tabId, session);
}

/** Whether the page opened a file chooser since the last call (Hermod held it back). */
export function takeFileChooser(tabId: number): boolean {
  const session = sessions.get(tabId);
  const opened = !!session?.fileChooser;
  if (session) session.fileChooser = false;
  return opened;
}

// ------------------------------------------------------------ keys

const MODIFIER_BITS = { Alt: 1, Control: 2, Meta: 4, Shift: 8 } as const;
type Modifier = keyof typeof MODIFIER_BITS;

interface KeyDef {
  key: string;
  code: string;
  keyCode: number;
  /** What the key types, when it types something. */
  text?: string;
  location?: number;
}

const NAMED: Record<string, KeyDef> = {
  Enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  Insert: { key: 'Insert', code: 'Insert', keyCode: 45 },
  Space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  Home: { key: 'Home', code: 'Home', keyCode: 36 },
  End: { key: 'End', code: 'End', keyCode: 35 },
  Control: { key: 'Control', code: 'ControlLeft', keyCode: 17, location: 1 },
  Shift: { key: 'Shift', code: 'ShiftLeft', keyCode: 16, location: 1 },
  Alt: { key: 'Alt', code: 'AltLeft', keyCode: 18, location: 1 },
  Meta: { key: 'Meta', code: 'MetaLeft', keyCode: 91, location: 1 },
};
for (let n = 1; n <= 12; n++) NAMED[`F${n}`] = { key: `F${n}`, code: `F${n}`, keyCode: 111 + n };

const ALIASES: Record<string, string> = {
  ctrl: 'Control', control: 'Control', cmd: 'Meta', command: 'Meta', meta: 'Meta', win: 'Meta', super: 'Meta',
  option: 'Alt', opt: 'Alt', alt: 'Alt', shift: 'Shift', esc: 'Escape', return: 'Enter', del: 'Delete', ins: 'Insert',
  up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight', pgup: 'PageUp', pgdn: 'PageDown',
  spacebar: 'Space', space: 'Space', plus: '+',
};

// US layout: the unshifted character for each code, and the shifted one.
const PUNCTUATION: [code: string, keyCode: number, plain: string, shifted: string][] = [
  ['Minus', 189, '-', '_'], ['Equal', 187, '=', '+'], ['BracketLeft', 219, '[', '{'], ['BracketRight', 221, ']', '}'],
  ['Backslash', 220, '\\', '|'], ['Semicolon', 186, ';', ':'], ['Quote', 222, "'", '"'], ['Comma', 188, ',', '<'],
  ['Period', 190, '.', '>'], ['Slash', 191, '/', '?'], ['Backquote', 192, '`', '~'],
];
const DIGIT_SHIFTED = ')!@#$%^&*(';

/** The key that types `char` on a US keyboard, or undefined for characters it has no key for. */
function charKey(char: string): KeyDef | undefined {
  if (/^[a-z]$/i.test(char)) {
    const upper = char.toUpperCase();
    return { key: char, code: `Key${upper}`, keyCode: upper.charCodeAt(0), text: char };
  }
  if (/^[0-9]$/.test(char)) return { key: char, code: `Digit${char}`, keyCode: 48 + Number(char), text: char };
  const digit = DIGIT_SHIFTED.indexOf(char);
  if (digit >= 0) return { key: char, code: `Digit${digit}`, keyCode: 48 + digit, text: char };
  for (const [code, keyCode, plain, shifted] of PUNCTUATION) {
    if (char === plain || char === shifted) return { key: char, code, keyCode, text: char };
  }
  if (char === ' ') return NAMED.Space;
  return undefined;
}

export interface KeyCombo {
  /** As written back to the model, like "Control+Shift+K". */
  label: string;
  key: KeyDef;
  modifiers: Modifier[];
}

/** Parses a key or combination ("Enter", "a", "Control+K", "Meta+Shift+z"); a string is the reason it can't. */
export function parseKeys(combo: string): KeyCombo | string {
  const trimmed = combo.trim();
  if (!trimmed) return 'Give a key, like Enter or Control+K.';
  // "Control++" presses plus; otherwise "+" separates the keys.
  const parts = trimmed.endsWith('++') ? [...trimmed.slice(0, -2).split('+'), '+'] : trimmed === '+' ? ['+'] : trimmed.split('+');
  const modifiers: Modifier[] = [];
  let key: KeyDef | undefined;
  for (const [i, raw] of parts.entries()) {
    const part = raw.trim();
    if (!part) return `"${combo}" has an empty key.`;
    const name = ALIASES[part.toLowerCase()] ?? (NAMED[part] ? part : Object.keys(NAMED).find((k) => k.toLowerCase() === part.toLowerCase()) ?? part);
    const last = i === parts.length - 1;
    if (!last) {
      if (!(name in MODIFIER_BITS)) return `"${part}" in "${combo}" isn't a modifier: use Control, Shift, Alt or Meta before the last key.`;
      if (!modifiers.includes(name as Modifier)) modifiers.push(name as Modifier);
      continue;
    }
    key = NAMED[name] ?? (name.length === 1 ? charKey(name) : undefined);
    if (!key) return `"${part}" isn't a key Hermod knows. Use a single character, or a name like Enter, Escape, Tab, Backspace, ArrowDown, PageDown, Home or F5.`;
  }
  // A shortcut's letter is the key's own (lower case) unless Shift is held, as from a real keyboard.
  if (/^[a-z]$/i.test(key!.key) && modifiers.some((m) => m !== 'Shift')) {
    const letter = modifiers.includes('Shift') ? key!.key.toUpperCase() : key!.key.toLowerCase();
    key = { ...key!, key: letter, text: letter };
  }
  const label = [...modifiers, key!.key === ' ' ? 'Space' : key!.key].join('+');
  return { label, key: key!, modifiers };
}

// On a Mac, editing shortcuts need the editor command spelled out.
const MAC_COMMANDS: Record<string, string> = {
  'Meta+a': 'selectAll', 'Meta+c': 'copy', 'Meta+x': 'cut', 'Meta+v': 'paste', 'Meta+z': 'undo', 'Meta+Shift+z': 'redo',
};

// ------------------------------------------------------------ input

export type MouseButton = 'left' | 'right' | 'middle';
const BUTTON_BITS: Record<MouseButton, number> = { left: 1, right: 2, middle: 4 };

export interface Point {
  x: number;
  y: number;
}

/** Real input in one tab. Points are CSS pixels from the top-left of the tab's visible area. */
export interface RealInput {
  click(at: Point, options?: { button?: MouseButton; count?: number }): Promise<void>;
  hover(at: Point): Promise<void>;
  drag(from: Point, to: Point): Promise<void>;
  press(keys: KeyCombo): Promise<void>;
  type(text: string): Promise<void>;
  /** Puts files in the file input marked with `data-hermod-upload="<token>"`. */
  setFiles(token: string, paths: string[]): Promise<void>;
}

/**
 * Real input for a tab, or null when it can't be had: turned off, cancelled by
 * the user lately, a hidden page (a tab that isn't the visible one in its
 * window, or a window the system reports covered; hidden pages don't answer
 * input events), or a page the debugger can't attach to.
 */
export async function realInput(tab: Tab, pageHidden = false): Promise<RealInput | null> {
  if (!enabled || Date.now() < declinedUntil || tab.id === undefined || !tab.active || pageHidden) return null;
  const tabId = tab.id;
  const session = await attach(tabId);
  if (!session) return null;

  /** Sends an input event; stops waiting when a dialog opens (the event then finishes once it's answered). */
  const dispatch = async (method: string, params: Record<string, unknown>): Promise<void> => {
    if (session.dialog) return;
    let off = () => {};
    const dialog = new Promise<void>((resolve) => {
      session.onDialog.add(resolve);
      off = () => session.onDialog.delete(resolve);
    });
    try {
      await Promise.race([command(tabId, method, params), dialog]);
    } finally {
      off();
      touch(tabId, session);
    }
  };

  const mouse = (type: string, at: Point, extra: Record<string, unknown> = {}) =>
    dispatch('Input.dispatchMouseEvent', { type, x: at.x, y: at.y, button: 'none', ...extra });

  const modifierBits = (mods: readonly Modifier[]) => mods.reduce((bits, m) => bits | MODIFIER_BITS[m], 0);

  const keyEvent = (type: 'keyDown' | 'rawKeyDown' | 'keyUp', key: KeyDef, modifiers: number, text?: string, commands?: string[]) =>
    dispatch('Input.dispatchKeyEvent', {
      type,
      modifiers,
      key: key.key,
      code: key.code,
      windowsVirtualKeyCode: key.keyCode,
      nativeVirtualKeyCode: key.keyCode,
      ...(text !== undefined ? { text, unmodifiedText: text } : {}),
      ...(key.location ? { location: key.location } : {}),
      ...(commands ? { commands } : {}),
    });

  const press = async (combo: KeyCombo): Promise<void> => {
    let bits = 0;
    for (const m of combo.modifiers) {
      bits |= MODIFIER_BITS[m];
      await keyEvent('rawKeyDown', NAMED[m]!, bits);
    }
    // A key types its text only when no Control, Alt or Meta is held.
    const typing = combo.key.text !== undefined && !(bits & (MODIFIER_BITS.Control | MODIFIER_BITS.Alt | MODIFIER_BITS.Meta));
    const command = MAC ? MAC_COMMANDS[[...combo.modifiers, combo.key.key.toLowerCase()].join('+')] : undefined;
    await keyEvent(typing ? 'keyDown' : 'rawKeyDown', combo.key, bits, typing ? combo.key.text : undefined, command ? [command] : undefined);
    await keyEvent('keyUp', combo.key, bits);
    for (const m of [...combo.modifiers].reverse()) {
      bits &= ~MODIFIER_BITS[m];
      await keyEvent('keyUp', NAMED[m]!, bits);
    }
  };

  return {
    async click(at, { button = 'left', count = 1 } = {}) {
      await mouse('mouseMoved', at);
      for (let i = 1; i <= count; i++) {
        await mouse('mousePressed', at, { button, buttons: BUTTON_BITS[button], clickCount: i });
        await mouse('mouseReleased', at, { button, buttons: 0, clickCount: i });
      }
    },

    async hover(at) {
      await mouse('mouseMoved', at);
    },

    async drag(from, to) {
      // HTML drag and drop needs the drag intercepted and dropped by hand;
      // pointer-based dragging (most sortable lists) just follows the mouse.
      const intercepting = await command(tabId, 'Input.setInterceptDrags', { enabled: true }).then(() => true, () => false);
      session.drag = undefined;
      try {
        await mouse('mouseMoved', from);
        await mouse('mousePressed', from, { button: 'left', buttons: 1, clickCount: 1 });
        const steps = 10;
        for (let i = 1; i <= steps; i++) {
          const at = { x: from.x + ((to.x - from.x) * i) / steps, y: from.y + ((to.y - from.y) * i) / steps };
          await mouse('mouseMoved', at, { button: 'left', buttons: 1 });
          if (session.drag) break;
        }
        if (intercepting && !session.drag) await new Promise((resolve) => setTimeout(resolve, 150));
        const data = session.drag;
        if (data) {
          for (const type of ['dragEnter', 'dragOver', 'drop']) await dispatch('Input.dispatchDragEvent', { type, x: to.x, y: to.y, data });
        } else {
          await mouse('mouseMoved', to, { button: 'left', buttons: 1 });
        }
        await mouse('mouseReleased', to, { button: 'left', buttons: 0, clickCount: 1 });
      } finally {
        session.drag = undefined;
        if (intercepting) await command(tabId, 'Input.setInterceptDrags', { enabled: false }).catch(() => {});
      }
    },

    press,

    async type(text) {
      if (text.length > KEY_BY_KEY_MAX) {
        await dispatch('Input.insertText', { text });
        return;
      }
      for (const char of text) {
        if (session.dialog) return;
        if (char === '\n') await press({ label: 'Enter', key: NAMED.Enter!, modifiers: [] });
        else {
          const key = charKey(char);
          if (key) {
            await keyEvent('keyDown', key, 0, char);
            await keyEvent('keyUp', key, 0);
          } else {
            await dispatch('Input.insertText', { text: char });
          }
        }
      }
    },

    async setFiles(token, paths) {
      const { root } = await command<{ root: DomNode }>(tabId, 'DOM.getDocument', { depth: -1, pierce: true });
      const node = findMarked(root, token);
      if (!node) throw new Error("Couldn't find the file field in the page's DOM. It may be inside a frame from another site.");
      await command(tabId, 'DOM.setFileInputFiles', { files: paths, nodeId: node.nodeId });
      touch(tabId, session);
    },
  };
}

interface DomNode {
  nodeId: number;
  attributes?: string[];
  children?: DomNode[];
  shadowRoots?: DomNode[];
  contentDocument?: DomNode;
}

function findMarked(node: DomNode, token: string): DomNode | undefined {
  const attrs = node.attributes ?? [];
  for (let i = 0; i < attrs.length; i += 2) if (attrs[i] === 'data-hermod-upload' && attrs[i + 1] === token) return node;
  for (const child of [...(node.shadowRoots ?? []), ...(node.contentDocument ? [node.contentDocument] : []), ...(node.children ?? [])]) {
    const found = findMarked(child, token);
    if (found) return found;
  }
  return undefined;
}
