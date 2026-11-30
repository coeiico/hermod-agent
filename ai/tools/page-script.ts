// The code a web task runs inside a page, injected with scripting.executeScript.
// executeScript sends the function's source, not its closure: everything it
// uses must be defined inside it. Only types may come from outside.
//
// It runs in the extension's isolated world, which persists for the life of
// the document, so the refs it hands out survive between calls until the page
// changes. Each document tags its refs, so a ref from an earlier page fails
// instead of pointing at an unrelated element. It runs in one frame at a time
// (frames.ts picks it); refs from a frame other than the top one start with
// the frame's ID, like f12.k4.3, so a later call can find the frame again.
import type { ElementDescriptor } from './page-guardrails';

export type PageKey =
  | 'Enter'
  | 'Escape'
  | 'Tab'
  | 'Shift+Tab'
  | 'Space'
  | 'Backspace'
  | 'Delete'
  | 'ArrowUp'
  | 'ArrowDown'
  | 'ArrowLeft'
  | 'ArrowRight'
  | 'PageUp'
  | 'PageDown'
  | 'Home'
  | 'End';

export type PageRequest =
  | { op: 'outline'; filter: 'interactive' | 'all'; maxChars: number }
  | { op: 'text'; maxChars: number }
  | { op: 'find'; query: string; limit: number }
  | { op: 'describe'; ref: string }
  /** The element at a point in CSS pixels, given a ref. */
  | { op: 'at-point'; x: number; y: number }
  | { op: 'click'; ref: string; button?: 'left' | 'right' | 'middle'; count?: number }
  /** Where to point at an element for real input: scrolls it into view and checks nothing covers it. */
  | { op: 'point'; ref: string }
  /** Focuses a field, then selects its text (`clear`) or puts the caret at its end. */
  | { op: 'focus'; ref: string; clear: boolean }
  | { op: 'value'; ref: string }
  | { op: 'focus-element'; ref: string }
  /** The element that has focus now, as an outline line with its ref. */
  | { op: 'active' }
  | { op: 'hover'; ref: string }
  | { op: 'drag'; from: string; to: string }
  /** Marks the file input an element is or belongs to, for the debugger to find. */
  | { op: 'mark-upload'; ref: string; token: string }
  | { op: 'unmark-upload'; token: string }
  /** Posts a probe to each child frame and returns where each sits, in document order. */
  | { op: 'frame-boxes'; token: string }
  /** Which index this frame's parent gave it in the probe with this token, or -1. */
  | { op: 'probe-read'; token: string }
  /** The child frame at a point, if the point is on one. */
  | { op: 'frame-at'; x: number; y: number }
  | { op: 'type'; ref: string; text: string; clear: boolean }
  | { op: 'select'; ref: string; option: string }
  | { op: 'key'; key: PageKey; ref?: string }
  | { op: 'scroll'; direction?: 'up' | 'down' | 'top' | 'bottom'; ref?: string }
  | { op: 'has'; text?: string; ref?: string }
  | { op: 'viewport' }
  /** Resolves once the DOM has been quiet for a moment (capped). */
  | { op: 'quiet' }
  /** How elements look and are built: font, box, colours, attributes, and any extra CSS properties named. */
  | { op: 'inspect'; target: InspectTarget; properties: string[]; limit: number };

/** The elements to inspect: by ref, CSS selector, the text they hold, or the point in CSS pixels. */
export type InspectTarget = { ref: string } | { selector: string } | { text: string } | { x: number; y: number };

export type PageReply = { ok: true; value: unknown } | { ok: false; error: string };

/** A box in CSS pixels from the top-left of the frame's visible area. */
export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** What `point` returns: where to click, or what covers the element there. */
export interface ElementPoint {
  x: number;
  y: number;
  /** The element on top at every point tried, when it isn't this one or part of it. */
  covered?: string;
}

/** What `describe` and `at-point` return: the element's ref, a short label, and its descriptor. */
export interface DescribedElement {
  ref: string;
  label: string;
  descriptor: ElementDescriptor;
}

export function pageScript(request: PageRequest, frame = 0): PageReply | Promise<PageReply> {
  type State = {
    tag: string;
    next: number;
    refs: Map<string, WeakRef<Element>>;
    ids: WeakMap<Element, string>;
    /** The last probe this frame's parent posted to it (frames.ts). */
    probe?: { token: string; index: number };
  };
  const host = window as unknown as { __hermod?: State };
  const state: State =
    host.__hermod ??
    (host.__hermod = (() => {
      // A tag never starts with f, which marks a frame's refs (f12.k4.3).
      const tag = 'abcdeghijklmnopqrstuvwxyz'[Math.floor(Math.random() * 25)]! + Math.random().toString(36).slice(2, 3);
      const created: State = { tag, next: 1, refs: new Map(), ids: new WeakMap() };
      // Frames can't see each other's elements across sites, so a parent tells
      // its child frames apart by posting each one a numbered probe.
      addEventListener('message', (event) => {
        const data = event.data as { __hermodProbe?: unknown; index?: unknown } | null;
        if (event.source === parent && data && typeof data.__hermodProbe === 'string' && typeof data.index === 'number') {
          created.probe = { token: data.__hermodProbe, index: data.index };
        }
      });
      return created;
    })());
  const prefix = frame ? `f${frame}.` : '';

  const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
  const squash = (text: string | null | undefined) => (text ?? '').replace(/\s+/g, ' ').trim();
  const quote = (text: string) => `"${text.replace(/"/g, "'")}"`;

  function refFor(el: Element): string {
    let ref = state.ids.get(el);
    if (!ref) {
      ref = `${state.tag}.${state.next++}`;
      state.ids.set(el, ref);
      state.refs.set(ref, new WeakRef(el));
    }
    return prefix + ref;
  }

  function byRef(ref: string): HTMLElement {
    const bare = ref.replace(/^f\d+\./, '');
    if (!bare.startsWith(`${state.tag}.`)) throw new Error(`${ref} is from an earlier page. Call read_page or find to get refs for this one.`);
    const el = state.refs.get(bare)?.deref();
    if (!el || !el.isConnected) throw new Error(`${ref} is gone (the page changed). Call read_page or find again.`);
    return el as HTMLElement;
  }

  const INTERACTIVE_ROLES = new Set([
    'button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
    'option', 'combobox', 'textbox', 'searchbox', 'slider', 'spinbutton', 'listbox', 'treeitem',
  ]);
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'svg', 'HEAD', 'META', 'LINK']);

  function roleOf(el: Element): string {
    const explicit = el.getAttribute('role');
    if (explicit) return explicit.split(/\s+/)[0]!;
    const tag = el.tagName.toLowerCase();
    if (tag === 'a') return el.hasAttribute('href') ? 'link' : 'generic';
    if (tag === 'button' || tag === 'summary') return 'button';
    if (tag === 'select') return (el as HTMLSelectElement).multiple ? 'listbox' : 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'input') {
      const type = (el as HTMLInputElement).type;
      if (type === 'checkbox' || type === 'radio') return type;
      if (['button', 'submit', 'reset', 'image'].includes(type)) return 'button';
      if (type === 'range') return 'slider';
      if (type === 'number') return 'spinbutton';
      if (type === 'search') return 'searchbox';
      if (type === 'file') return 'file';
      return 'textbox';
    }
    if (/^h[1-6]$/.test(tag)) return `heading${tag[1]}`;
    if (tag === 'img') return 'img';
    if (tag === 'dialog') return 'dialog';
    if ((el as HTMLElement).isContentEditable) return 'textbox';
    return 'generic';
  }

  function isVisible(el: Element): boolean {
    const check = (el as HTMLElement).checkVisibility?.({ visibilityProperty: true } as CheckVisibilityOptions);
    if (check === false) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function isInteractive(el: Element): boolean {
    const tag = el.tagName;
    if (tag === 'INPUT') return (el as HTMLInputElement).type !== 'hidden';
    if (tag === 'BUTTON' || tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'SUMMARY') return true;
    if (tag === 'A' && el.hasAttribute('href')) return true;
    if ((el as HTMLElement).isContentEditable && !(el.parentElement as HTMLElement | null)?.isContentEditable) return true;
    if (INTERACTIVE_ROLES.has(roleOf(el))) return true;
    if (el.hasAttribute('onclick')) return true;
    // Sites build buttons from divs with click listeners, which the DOM doesn't
    // show; a pointer cursor its parent doesn't have is the best hint.
    const cursor = getComputedStyle(el).cursor;
    return cursor === 'pointer' && (!el.parentElement || getComputedStyle(el.parentElement).cursor !== 'pointer');
  }

  function labelText(el: Element): string {
    const aria = el.getAttribute('aria-label');
    if (aria) return squash(aria);
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const text = labelledBy.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? '').join(' ');
      if (squash(text)) return squash(text);
    }
    const labels = (el as HTMLInputElement).labels;
    if (labels?.length) return squash(Array.from(labels).map((l) => l.innerText).join(' '));
    return squash(el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('alt'));
  }

  function nameOf(el: Element): string {
    const label = labelText(el);
    if (label) return clip(label, 80);
    if (el instanceof HTMLInputElement && ['button', 'submit', 'reset'].includes(el.type)) return clip(squash(el.value), 80);
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) return clip(squash(el.name), 80);
    return clip(squash((el as HTMLElement).innerText), 80);
  }

  function stateOf(el: Element): string {
    const bits: string[] = [];
    if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) bits.push(el.checked ? 'checked' : 'unchecked');
    else if (el instanceof HTMLInputElement && el.type === 'password') bits.push(el.value ? 'value=(hidden)' : 'empty');
    else if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      if (!['button', 'submit', 'reset', 'image', 'file'].includes(el.type)) bits.push(el.value ? `value=${quote(clip(squash(el.value), 60))}` : 'empty');
    } else if (el instanceof HTMLSelectElement) {
      bits.push(`selected=${quote(clip(squash(el.selectedOptions[0]?.text), 60))}`);
    } else if ((el as HTMLElement).isContentEditable) {
      const text = squash((el as HTMLElement).innerText);
      bits.push(text ? `text=${quote(clip(text, 60))}` : 'empty');
    }
    const expanded = el.getAttribute('aria-expanded');
    if (expanded) bits.push(expanded === 'true' ? 'expanded' : 'collapsed');
    if (el.getAttribute('aria-checked') === 'true' || el.getAttribute('aria-selected') === 'true' || el.getAttribute('aria-pressed') === 'true') bits.push('selected');
    if ((el as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true') bits.push('disabled');
    if ((el as HTMLInputElement).required) bits.push('required');
    if (el instanceof HTMLAnchorElement && el.href) {
      const url = new URL(el.href, location.href);
      bits.push(`→ ${url.origin === location.origin ? url.pathname + url.search : `${url.host}${url.pathname}`}`.slice(0, 90));
    }
    return bits.join(' ');
  }

  function line(el: Element, withRef: boolean): string {
    const role = roleOf(el);
    const parts = [withRef ? `[${refFor(el)}]` : '', role === 'generic' ? 'clickable' : role, quote(nameOf(el)), stateOf(el)];
    return parts.filter(Boolean).join(' ');
  }

  function ownText(el: Element): string {
    let text = '';
    for (const node of Array.from(el.childNodes)) if (node.nodeType === Node.TEXT_NODE) text += node.textContent ?? '';
    return squash(text);
  }

  /**
   * A control laid out but hidden until the mouse is over it (a row's Delete
   * button with visibility: hidden): real input reveals it by moving there.
   */
  function hoverOnly(el: Element, style: CSSStyleDeclaration): boolean {
    if (style.visibility !== 'hidden' || !isInteractive(el)) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && !!el.parentElement && getComputedStyle(el.parentElement).visibility !== 'hidden';
  }

  /**
   * Visible elements in document order, open shadow roots included; hidden
   * subtrees are skipped. With `hovered`, controls that show only on hover are
   * visited too, flagged.
   */
  function walk(visit: (el: Element, depth: number, onHover: boolean) => boolean | void, hovered = false): void {
    const go = (root: Element | ShadowRoot, depth: number) => {
      for (const el of Array.from(root.children)) {
        if (SKIP.has(el.tagName) || el.getAttribute('aria-hidden') === 'true') continue;
        const style = getComputedStyle(el);
        if (style.display === 'none') continue;
        const shown = style.visibility !== 'hidden' && isVisible(el);
        const included = shown ? visit(el, depth, false) : hovered && hoverOnly(el, style) ? visit(el, depth, true) : false;
        const nextDepth = included ? depth + 1 : depth;
        if (el.shadowRoot) go(el.shadowRoot, nextDepth);
        go(el, nextDepth);
      }
    };
    if (document.body) go(document.body, 0);
  }

  function outline(filter: 'interactive' | 'all', maxChars: number): string {
    const header = [
      `${quote(clip(squash(document.title), 100))} ${location.href.slice(0, 200)}`,
      `Scrolled ${Math.round(scrollY)}px of ${document.documentElement.scrollHeight}px; viewport ${innerWidth}x${innerHeight}.`,
      '',
    ];
    const lines: string[] = [];
    let used = 0;
    let skipped = 0;
    let place: 'above' | 'in' | 'below' | undefined;
    walk((el, depth, onHover) => {
      const interactive = isInteractive(el);
      const role = roleOf(el);
      let text: string | undefined;
      if (interactive) text = line(el, true) + (onHover ? ' (shows on hover)' : '');
      else if (role.startsWith('heading') || role === 'dialog') text = `${role} ${quote(clip(squash((el as HTMLElement).innerText), 100))}`;
      else if (filter === 'all') {
        const own = ownText(el);
        if (own.length > 1) text = `text ${quote(clip(own, 200))}`;
        else if (role === 'img' && labelText(el)) text = `img ${quote(clip(labelText(el), 80))}`;
      }
      if (!text) return false;
      if (used > maxChars) {
        if (interactive) skipped++;
        return true;
      }
      const rect = el.getBoundingClientRect();
      const now = rect.bottom < 0 ? 'above' : rect.top > innerHeight ? 'below' : 'in';
      if (now !== place) {
        if (now === 'in' && place === 'above') lines.push('--- visible area ---');
        if (now === 'below' && place !== 'below') lines.push('--- below the visible area ---');
        if (now === 'above' && place === undefined) lines.push('--- above the visible area ---');
        place = now;
      }
      const entry = `${'  '.repeat(Math.min(depth, 6))}${text}`;
      lines.push(entry);
      used += entry.length + 1;
      return true;
    }, true);
    if (frame && (!lines.length || innerWidth * innerHeight < 2_500)) return '';
    if (!lines.length) lines.push('(nothing visible to show)');
    if (skipped) lines.push(`… ${skipped} more interactive elements not shown. Scroll, or use find.`);
    return [...header, ...lines].join('\n');
  }

  function find(query: string, limit: number): string {
    const needle = query.toLowerCase();
    const hits: { el: Element; interactive: boolean }[] = [];
    const onHover = new Set<Element>();
    walk((el, _depth, hidden) => {
      const interactive = isInteractive(el);
      const role = roleOf(el);
      const text = interactive ? `${role} ${nameOf(el)} ${labelText(el)}` : role.startsWith('heading') ? (el as HTMLElement).innerText : ownText(el);
      if (text.toLowerCase().includes(needle)) {
        hits.push({ el, interactive });
        if (hidden) onHover.add(el);
      }
      return interactive;
    }, true);
    if (!hits.length) return `Nothing on the page matches ${quote(query)}.`;
    hits.sort((a, b) => Number(b.interactive) - Number(a.interactive));
    const shown = hits.slice(0, limit).map(({ el, interactive }) =>
      interactive ? line(el, true) + (onHover.has(el) ? ' (shows on hover)' : '') : `[${refFor(el)}] ${roleOf(el)} ${quote(clip(squash((el as HTMLElement).innerText), 120))}`,
    );
    return shown.join('\n') + (hits.length > limit ? `\n… ${hits.length - limit} more matches.` : '');
  }

  function shallow(el: Element): ElementDescriptor {
    const input = el as HTMLInputElement;
    return {
      tag: el.tagName.toLowerCase(),
      type: typeof input.type === 'string' ? input.type : undefined,
      role: roleOf(el),
      autocomplete: el.getAttribute('autocomplete') ?? undefined,
      name: el.getAttribute('name') ?? undefined,
      id: el.id || undefined,
      inputmode: el.getAttribute('inputmode') ?? undefined,
      label: labelText(el) || undefined,
      text: clip(el instanceof HTMLInputElement ? squash(input.value) : squash((el as HTMLElement).innerText), 120) || undefined,
    };
  }

  function describe(el: Element): DescribedElement {
    const descriptor = shallow(el);
    const form = (el as HTMLInputElement).form ?? el.closest('form');
    if (form) {
      const submitter = form.querySelector('button:not([type]), button[type="submit"], input[type="submit"], input[type="image"]');
      descriptor.form = {
        fields: Array.from(form.elements).slice(0, 60).map(shallow),
        submitter: submitter ? shallow(submitter) : undefined,
      };
    }
    return { ref: refFor(el), label: line(el, false), descriptor };
  }

  const CLICKABLE = 'a[href], button, input, select, textarea, summary, label, [role], [onclick], [tabindex], [contenteditable="true"]';

  function center(el: Element) {
    const rect = el.getBoundingClientRect();
    return { clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 };
  }

  function click(el: HTMLElement, button: 'left' | 'right' | 'middle' = 'left', count = 1): void {
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const at = { bubbles: true, cancelable: true, composed: true, view: window, ...center(el) };
    const code = { left: 0, middle: 1, right: 2 }[button];
    const bits = { left: 1, middle: 4, right: 2 }[button];
    el.dispatchEvent(new PointerEvent('pointerover', at));
    for (let i = 1; i <= count; i++) {
      el.dispatchEvent(new PointerEvent('pointerdown', { ...at, button: code, buttons: bits, pointerType: 'mouse', isPrimary: true }));
      el.dispatchEvent(new MouseEvent('mousedown', { ...at, button: code, buttons: bits, detail: i }));
      if (el.matches('input, select, textarea, button, a[href], [tabindex]')) el.focus();
      el.dispatchEvent(new PointerEvent('pointerup', { ...at, button: code, pointerType: 'mouse', isPrimary: true }));
      el.dispatchEvent(new MouseEvent('mouseup', { ...at, button: code, detail: i }));
      if (button === 'left') el.click();
      else if (button === 'middle') el.dispatchEvent(new MouseEvent('auxclick', { ...at, button: code, detail: i }));
    }
    if (button === 'right') el.dispatchEvent(new MouseEvent('contextmenu', { ...at, button: code }));
    if (button === 'left' && count >= 2) el.dispatchEvent(new MouseEvent('dblclick', { ...at, button: code, detail: 2 }));
  }

  function hoverOver(el: HTMLElement): void {
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const at = { bubbles: true, cancelable: true, composed: true, view: window, ...center(el) };
    el.dispatchEvent(new PointerEvent('pointerover', { ...at, pointerType: 'mouse' }));
    el.dispatchEvent(new PointerEvent('pointerenter', { ...at, bubbles: false, pointerType: 'mouse' }));
    el.dispatchEvent(new MouseEvent('mouseover', at));
    el.dispatchEvent(new MouseEvent('mouseenter', { ...at, bubbles: false }));
    el.dispatchEvent(new PointerEvent('pointermove', { ...at, pointerType: 'mouse' }));
    el.dispatchEvent(new MouseEvent('mousemove', at));
  }

  /** HTML drag and drop with script events, for when real input isn't available. */
  function dragTo(from: HTMLElement, to: HTMLElement): void {
    from.scrollIntoView({ block: 'center' });
    const data = new DataTransfer();
    const start = { bubbles: true, cancelable: true, composed: true, view: window, ...center(from) };
    from.dispatchEvent(new PointerEvent('pointerdown', { ...start, button: 0, buttons: 1, pointerType: 'mouse', isPrimary: true }));
    from.dispatchEvent(new MouseEvent('mousedown', { ...start, button: 0, buttons: 1 }));
    from.dispatchEvent(new DragEvent('dragstart', { ...start, dataTransfer: data }));
    const end = { bubbles: true, cancelable: true, composed: true, view: window, ...center(to) };
    to.dispatchEvent(new DragEvent('dragenter', { ...end, dataTransfer: data }));
    to.dispatchEvent(new DragEvent('dragover', { ...end, dataTransfer: data }));
    to.dispatchEvent(new DragEvent('drop', { ...end, dataTransfer: data }));
    from.dispatchEvent(new DragEvent('dragend', { ...end, dataTransfer: data }));
    to.dispatchEvent(new PointerEvent('pointerup', { ...end, button: 0, pointerType: 'mouse', isPrimary: true }));
    to.dispatchEvent(new MouseEvent('mouseup', { ...end, button: 0 }));
  }

  /** Whether a click on `hit` reaches `el`: the element itself, inside it, around it, or a label for it. */
  function reaches(hit: Element | null, el: Element): boolean {
    if (!hit) return false;
    if (hit === el || el.contains(hit) || hit.contains(el)) return true;
    const label = hit.closest('label');
    return !!label && (label.control === el || label.contains(el));
  }

  /** The deepest element at a point, through open shadow roots. */
  function deepAt(x: number, y: number): Element | null {
    let hit = document.elementFromPoint(x, y);
    while (hit?.shadowRoot) {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    return hit;
  }

  function pointAt(el: HTMLElement): ElementPoint {
    let rect = el.getBoundingClientRect();
    if (rect.top < 0 || rect.left < 0 || rect.bottom > innerHeight || rect.right > innerWidth) {
      el.scrollIntoView({ block: 'center', inline: 'center' });
      rect = el.getBoundingClientRect();
    }
    // A hidden native control (a styled checkbox) is reached through its label.
    if ((rect.width < 2 || rect.height < 2) && (el as HTMLInputElement).labels?.length) {
      const label = (el as HTMLInputElement).labels![0]!;
      label.scrollIntoView({ block: 'center' });
      rect = label.getBoundingClientRect();
    }
    const inside = (x: number, y: number) => ({ x: Math.min(Math.max(x, 1), innerWidth - 1), y: Math.min(Math.max(y, 1), innerHeight - 1) });
    const tries = [
      inside(rect.left + rect.width / 2, rect.top + rect.height / 2),
      inside(rect.left + Math.min(8, rect.width / 2), rect.top + rect.height / 2),
      inside(rect.left + rect.width / 2, rect.top + Math.min(6, rect.height / 2)),
      inside(rect.right - Math.min(8, rect.width / 2), rect.bottom - Math.min(6, rect.height / 2)),
    ];
    let top: Element | null = null;
    for (const point of tries) {
      const hit = deepAt(point.x, point.y);
      if (reaches(hit, el)) return point;
      top ??= hit;
    }
    return { ...tries[0]!, covered: top ? line(top, false) : 'nothing (it is off screen)' };
  }

  /** The element focus is really on, through shadow roots. */
  function deepActive(): Element | null {
    let active = document.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    return active;
  }

  function focusField(el: HTMLElement, clear: boolean): { focused: boolean } {
    if (!isTextField(el) && !el.isContentEditable) {
      throw new Error(`${line(el, false)} is not a text field. Click it first, or find the field itself.`);
    }
    if (deepActive() !== el) el.focus();
    if (isTextField(el)) {
      try {
        if (clear) el.select();
        else el.setSelectionRange(el.value.length, el.value.length);
      } catch {
        // email and number inputs have no selection range.
        if (clear) el.select();
      }
    } else {
      const range = document.createRange();
      range.selectNodeContents(el);
      if (!clear) range.collapse(false);
      getSelection()?.removeAllRanges();
      getSelection()?.addRange(range);
    }
    return { focused: deepActive() === el && document.hasFocus() };
  }

  function valueOf(el: HTMLElement): string {
    return isTextField(el) ? el.value : squash(el.innerText);
  }

  /** The frames in this document, in order: iframes and frames, in open shadow roots too. */
  function childFrames(): HTMLIFrameElement[] {
    const found: HTMLIFrameElement[] = [];
    const look = (root: Document | ShadowRoot) => {
      for (const el of Array.from(root.querySelectorAll('*'))) {
        if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') found.push(el as HTMLIFrameElement);
        if (el.shadowRoot) look(el.shadowRoot);
      }
    };
    look(document);
    return found;
  }

  /** Where a frame's content sits: inside its border and padding. */
  function contentBox(el: Element): Box {
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    const px = (v: string) => parseFloat(v) || 0;
    const left = rect.left + px(style.borderLeftWidth) + px(style.paddingLeft);
    const top = rect.top + px(style.borderTopWidth) + px(style.paddingTop);
    return {
      left,
      top,
      width: rect.right - px(style.borderRightWidth) - px(style.paddingRight) - left,
      height: rect.bottom - px(style.borderBottomWidth) - px(style.paddingBottom) - top,
    };
  }

  function probeRead(token: string): Promise<PageReply> {
    return new Promise((resolve) => {
      const started = Date.now();
      const check = () => {
        if (state.probe?.token === token) resolve({ ok: true, value: state.probe.index });
        else if (Date.now() - started > 600) resolve({ ok: true, value: -1 });
        else setTimeout(check, 25);
      };
      check();
    });
  }

  function fileInputOf(el: HTMLElement): HTMLInputElement | null {
    if (el instanceof HTMLInputElement && el.type === 'file') return el;
    const control = el.closest('label')?.control;
    if (control instanceof HTMLInputElement && control.type === 'file') return control;
    return el.querySelector('input[type="file"]') ?? el.closest('form, section, div')?.querySelector('input[type="file"]') ?? null;
  }

  function isTextField(el: Element): el is HTMLInputElement | HTMLTextAreaElement {
    if (el instanceof HTMLTextAreaElement) return true;
    return el instanceof HTMLInputElement && !['checkbox', 'radio', 'button', 'submit', 'reset', 'image', 'file', 'range', 'color', 'hidden'].includes(el.type);
  }

  function setValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, value);
    el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: value }));
  }

  function type(el: HTMLElement, text: string, clear: boolean): string {
    el.scrollIntoView({ block: 'center' });
    el.focus();
    if (isTextField(el)) {
      const expected = clear ? text : el.value + text;
      if (clear) el.select();
      else {
        try {
          el.setSelectionRange(el.value.length, el.value.length);
        } catch {
          // email and number inputs have no selection; typing still appends.
        }
      }
      // execCommand fires the input events editors and frameworks listen for;
      // setting the value directly is the fallback when it is refused.
      let inserted = false;
      try {
        inserted = text ? document.execCommand('insertText', false, text) : clear && document.execCommand('delete');
      } catch {
        inserted = false;
      }
      if (!inserted || el.value !== expected) setValue(el, expected);
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return `The field now reads ${quote(clip(el.value, 80))}.`;
    }
    if (el.isContentEditable) {
      if (clear) document.execCommand('selectAll');
      else {
        const range = document.createRange();
        range.selectNodeContents(el);
        range.collapse(false);
        getSelection()?.removeAllRanges();
        getSelection()?.addRange(range);
      }
      if (text) document.execCommand('insertText', false, text);
      else document.execCommand('delete');
      return `The field now reads ${quote(clip(squash(el.innerText), 80))}.`;
    }
    throw new Error(`${line(el, false)} is not a text field. Click it first, or find the field itself.`);
  }

  function select(el: HTMLElement, option: string): string {
    if (!(el instanceof HTMLSelectElement)) {
      throw new Error(`${line(el, false)} is not a <select>. For a custom dropdown, click it to open it, then click the option.`);
    }
    const wanted = option.trim().toLowerCase();
    const options = Array.from(el.options);
    const match =
      options.find((o) => o.value === option) ??
      options.find((o) => squash(o.text).toLowerCase() === wanted) ??
      options.find((o) => squash(o.text).toLowerCase().includes(wanted));
    if (!match) throw new Error(`No option ${quote(option)}. The options are: ${options.slice(0, 30).map((o) => quote(squash(o.text))).join(', ')}.`);
    el.focus();
    match.selected = true;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return `Selected ${quote(squash(match.text))}.`;
  }

  function tabbables(): HTMLElement[] {
    const all = Array.from(document.querySelectorAll<HTMLElement>('a[href], button, input, select, textarea, [tabindex], [contenteditable="true"]'));
    return all.filter((el) => el.tabIndex >= 0 && !(el as HTMLButtonElement).disabled && isVisible(el));
  }

  function scrollable(): Element {
    // Many apps scroll an inner pane instead of the page.
    if (document.documentElement.scrollHeight > innerHeight + 10) return document.scrollingElement ?? document.documentElement;
    const middle = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
    for (let el = middle; el; el = el.parentElement) {
      const overflow = getComputedStyle(el).overflowY;
      if ((overflow === 'auto' || overflow === 'scroll') && el.scrollHeight > el.clientHeight + 10) return el;
    }
    return document.scrollingElement ?? document.documentElement;
  }

  function scrollBy(amount: number | 'top' | 'bottom'): string {
    const target = scrollable();
    if (amount === 'top') target.scrollTop = 0;
    else if (amount === 'bottom') target.scrollTop = target.scrollHeight;
    else target.scrollTop += amount;
    return `Scrolled to ${Math.round(target.scrollTop)}px of ${target.scrollHeight}px.`;
  }

  const KEYS: Record<string, { key: string; code: string; keyCode: number }> = {
    Enter: { key: 'Enter', code: 'Enter', keyCode: 13 },
    Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
    Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
    Space: { key: ' ', code: 'Space', keyCode: 32 },
    Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
    Delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
    ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
    ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
    ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
    ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
    PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
    PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
    Home: { key: 'Home', code: 'Home', keyCode: 36 },
    End: { key: 'End', code: 'End', keyCode: 35 },
  };

  function press(name: PageKey, target: HTMLElement): string {
    const shift = name === 'Shift+Tab';
    const spec = KEYS[shift ? 'Tab' : name]!;
    const init = { ...spec, bubbles: true, cancelable: true, composed: true, shiftKey: shift, which: spec.keyCode };
    const proceed = target.dispatchEvent(new KeyboardEvent('keydown', init));
    if (name === 'Enter') target.dispatchEvent(new KeyboardEvent('keypress', { ...init, charCode: 13 }));
    let effect = '';
    if (proceed) {
      if (name === 'Enter') {
        const form = (target as HTMLInputElement).form;
        if (target instanceof HTMLInputElement && form) {
          form.requestSubmit();
          effect = 'Submitted the form.';
        } else if (target.matches('button, a[href], summary, [role="button"], [role="link"]')) {
          target.click();
          effect = 'Activated it.';
        }
      } else if (name === 'Space' && target.matches('button, input[type="checkbox"], input[type="radio"], summary, [role="button"], [role="checkbox"]')) {
        target.click();
        effect = 'Activated it.';
      } else if (name === 'Tab' || name === 'Shift+Tab') {
        const list = tabbables();
        const next = list[(list.indexOf(target) + (shift ? -1 : 1) + list.length) % list.length];
        next?.focus();
        if (next) effect = `Focus moved to ${line(next, true)}.`;
      } else if ((name === 'ArrowDown' || name === 'ArrowUp') && target instanceof HTMLSelectElement) {
        target.selectedIndex = Math.max(0, Math.min(target.options.length - 1, target.selectedIndex + (name === 'ArrowDown' ? 1 : -1)));
        target.dispatchEvent(new Event('change', { bubbles: true }));
        effect = `Selected ${quote(squash(target.selectedOptions[0]?.text))}.`;
      } else if ((name === 'Backspace' || name === 'Delete') && (isTextField(target) || target.isContentEditable)) {
        document.execCommand(name === 'Backspace' ? 'delete' : 'forwardDelete');
      } else if (!isTextField(target) && !target.isContentEditable) {
        const page = innerHeight * 0.8;
        const scroll = { PageDown: page, PageUp: -page, Space: page, ArrowDown: 60, ArrowUp: -60 } as Record<string, number>;
        if (name === 'Home' || name === 'End') effect = scrollBy(name === 'Home' ? 'top' : 'bottom');
        else if (scroll[name] !== undefined) effect = scrollBy(scroll[name]!);
      }
    }
    target.dispatchEvent(new KeyboardEvent('keyup', init));
    return effect || `Pressed ${name}${proceed ? '' : ' (the page handled it)'}.`;
  }

  function quiet(): Promise<PageReply> {
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout>;
      const done = () => {
        observer.disconnect();
        clearTimeout(cap);
        resolve({ ok: true, value: true });
      };
      const observer = new MutationObserver(() => {
        clearTimeout(timer);
        timer = setTimeout(done, 400);
      });
      observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
      timer = setTimeout(done, 400);
      const cap = setTimeout(done, 2500);
    });
  }

  const GENERIC_FAMILIES = new Set([
    'serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui', 'ui-serif', 'ui-sans-serif', 'ui-monospace',
    'ui-rounded', 'math', 'emoji', 'fangsong',
  ]);
  const unquote = (family: string) => family.trim().replace(/^(['"])(.*)\1$/, '$2');
  let canvas: CanvasRenderingContext2D | null = null;

  /** Whether a font that isn't a web font is installed: text set in it measures differently from the fallback alone. */
  function installed(family: string, style: CSSStyleDeclaration): boolean {
    const ctx = (canvas ??= document.createElement('canvas').getContext('2d'));
    if (!ctx) return false;
    const sample = 'mmmmmmmmmmlli1WQ@';
    return ['monospace', 'serif'].some((fallback) => {
      ctx.font = `${style.fontStyle} ${style.fontWeight} 72px ${fallback}`;
      const alone = ctx.measureText(sample).width;
      ctx.font = `${style.fontStyle} ${style.fontWeight} 72px "${family.replace(/"/g, '')}", ${fallback}`;
      return ctx.measureText(sample).width !== alone;
    });
  }

  /**
   * The first family in the element's font-family list that the browser can
   * use, which is what its text renders in (bar glyphs the font lacks). CSS
   * only names the list; the page's loaded web fonts and what the system has
   * installed decide which one wins.
   */
  function renderedFont(style: CSSStyleDeclaration): string {
    const faces = Array.from(document.fonts);
    for (const family of style.fontFamily.split(',').map(unquote).filter(Boolean)) {
      const name = family.toLowerCase();
      if (GENERIC_FAMILIES.has(name)) return `the browser's default ${family} font`;
      const declared = faces.filter((f) => unquote(f.family).toLowerCase() === name);
      if (declared.some((f) => f.status === 'loaded')) return `${family} (a web font the page loads)`;
      if (declared.some((f) => f.status === 'loading')) return `${family} (a web font still loading)`;
      if (!declared.length && installed(family, style)) return `${family} (installed on this computer)`;
    }
    return "the browser's default font";
  }

  function tagOf(el: Element): string {
    const classes = Array.from(el.classList).slice(0, 3).map((c) => `.${c}`).join('');
    return clip(`${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ''}${classes}`, 80);
  }

  const transparent = (color: string) => color === 'transparent' || /^rgba\(.*,\s*0\)$/.test(color);

  /** The background colour the element's text sits on: its own, or the nearest ancestor's. */
  function backdrop(el: Element): string {
    for (let at: Element | null = el; at; at = at.parentElement) {
      const color = getComputedStyle(at).backgroundColor;
      if (!transparent(color)) return at === el ? color : `${color} (from ${tagOf(at)})`;
    }
    return "no background colour (the browser's default, usually white)";
  }

  function attributesOf(el: Element): string {
    const shown = Array.from(el.attributes)
      .filter((a) => a.name !== 'id' && a.name !== 'class')
      .slice(0, 15)
      .map((a) => {
        // Resolved, so relative links and lazy images show where they really point.
        let value = a.value;
        if (a.name === 'href' && (el instanceof HTMLAnchorElement || el instanceof HTMLAreaElement)) value = el.href;
        if (a.name === 'src' && el instanceof HTMLImageElement) value = el.currentSrc || el.src;
        return `${a.name}=${quote(clip(squash(value), 120))}`;
      });
    return shown.join(' ');
  }

  function inspectOne(el: Element, properties: string[]): string {
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    const role = roleOf(el);
    const name = nameOf(el);
    const lines = [
      `[${refFor(el)}] ${role === 'generic' ? el.tagName.toLowerCase() : role}${name ? ` ${quote(name)}` : ''} at ${Math.round(rect.left)},${Math.round(rect.top)} size ${Math.round(rect.width)}x${Math.round(rect.height)}${isVisible(el) ? '' : ' (hidden)'}`,
    ];
    const path: string[] = [];
    for (let at: Element | null = el; at && path.length < 5; at = at.parentElement) {
      path.unshift(tagOf(at));
      if (at === document.body) break;
    }
    lines.push(`  in: ${path.join(' > ')}`);
    const drawn = el instanceof HTMLImageElement || el instanceof HTMLCanvasElement || (el instanceof SVGElement && !squash(el.textContent));
    if (drawn) {
      lines.push("  an image: lettering in it is drawn, not text, so its font can't be read from the page.");
    } else {
      lines.push(`  font: renders in ${renderedFont(style)}; font-family: ${style.fontFamily}`);
      lines.push(`  text: ${style.fontSize}, weight ${style.fontWeight}, ${style.fontStyle}, line-height ${style.lineHeight}, letter-spacing ${style.letterSpacing}`);
      lines.push(`  colour: ${style.color} on ${backdrop(el)}`);
    }
    if (style.backgroundImage !== 'none') lines.push(`  background-image: ${clip(style.backgroundImage, 200)}`);
    const attributes = attributesOf(el);
    if (attributes) lines.push(`  attributes: ${attributes}`);
    lines.push(`  layout: display ${style.display}, position ${style.position}`);
    for (const property of properties) lines.push(`  ${property}: ${clip(style.getPropertyValue(property), 200) || '(not set)'}`);
    return lines.join('\n');
  }

  /** The visible elements that hold `needle` most closely: an element is dropped when one inside it matches too. */
  function holding(needle: string): Element[] {
    const hits: Element[] = [];
    walk((el) => {
      if (!`${squash(el.textContent)} ${labelText(el)}`.toLowerCase().includes(needle)) return;
      for (let i = hits.length - 1; i >= 0; i--) if (hits[i]!.contains(el)) hits.splice(i, 1);
      hits.push(el);
    });
    // textContent counts inline scripts and hidden text; keep what a reader sees.
    return hits.filter((el) => `${squash((el as HTMLElement).innerText ?? el.textContent)} ${labelText(el)}`.toLowerCase().includes(needle));
  }

  function inspect(target: InspectTarget, properties: string[], limit: number): string {
    const header = [
      `${quote(clip(squash(document.title), 100))} ${location.href.slice(0, 200)}`,
      `Viewport ${innerWidth}x${innerHeight}, scrolled ${Math.round(scrollY)}px of ${document.documentElement.scrollHeight}px. Positions are CSS pixels from the visible area's top-left corner.`,
      '',
    ];
    let found: Element[];
    let what: string;
    if ('ref' in target) {
      found = [byRef(target.ref)];
      what = target.ref;
    } else if ('selector' in target) {
      try {
        found = Array.from(document.querySelectorAll(target.selector));
      } catch {
        throw new Error(`${quote(target.selector)} is not a valid CSS selector.`);
      }
      what = `the selector ${quote(target.selector)}`;
    } else if ('text' in target) {
      found = holding(squash(target.text).toLowerCase());
      what = quote(target.text);
    } else {
      const hit = document.elementFromPoint(target.x, target.y);
      found = hit ? [hit] : [];
      what = `${Math.round(target.x)},${Math.round(target.y)}`;
    }
    if (!found.length) return [...header, `Nothing on the page matches ${what}.`].join('\n');
    const shown = found.slice(0, limit).map((el) => inspectOne(el, properties));
    if (found.length > limit) shown.push(`… ${found.length - limit} more matches.`);
    return [...header, ...shown].join('\n');
  }

  try {
    switch (request.op) {
      case 'outline':
        return { ok: true, value: outline(request.filter, request.maxChars) };
      case 'text': {
        const text = (document.body?.innerText ?? '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
        const clipped = text.length > request.maxChars ? `${text.slice(0, request.maxChars)}\n…(${text.length - request.maxChars} more characters)` : text;
        return { ok: true, value: `${quote(clip(squash(document.title), 100))} ${location.href.slice(0, 200)}\n\n${clipped || '(no readable text)'}` };
      }
      case 'find':
        return { ok: true, value: find(request.query, request.limit) };
      case 'describe':
        return { ok: true, value: describe(byRef(request.ref)) };
      case 'at-point': {
        const hit = document.elementFromPoint(request.x, request.y);
        if (!hit) throw new Error(`Nothing at ${Math.round(request.x)},${Math.round(request.y)} on the page.`);
        return { ok: true, value: describe(hit.closest(CLICKABLE) ?? hit) };
      }
      case 'click':
        click(byRef(request.ref), request.button, request.count);
        return { ok: true, value: null };
      case 'point':
        return { ok: true, value: pointAt(byRef(request.ref)) };
      case 'focus':
        return { ok: true, value: focusField(byRef(request.ref), request.clear) };
      case 'value':
        return { ok: true, value: valueOf(byRef(request.ref)) };
      case 'focus-element': {
        const el = byRef(request.ref);
        if (deepActive() !== el) el.focus();
        return { ok: true, value: deepActive() === el };
      }
      case 'active': {
        const el = deepActive();
        return { ok: true, value: el && el !== document.body && el !== document.documentElement ? line(el, true) : null };
      }
      case 'hover':
        hoverOver(byRef(request.ref));
        return { ok: true, value: null };
      case 'drag':
        dragTo(byRef(request.from), byRef(request.to));
        return { ok: true, value: null };
      case 'mark-upload': {
        const input = fileInputOf(byRef(request.ref));
        if (!input) throw new Error(`${line(byRef(request.ref), false)} is not a file field, and none belongs to it.`);
        input.setAttribute('data-hermod-upload', request.token);
        return { ok: true, value: line(input, false) };
      }
      case 'unmark-upload':
        document.querySelector(`[data-hermod-upload="${request.token}"]`)?.removeAttribute('data-hermod-upload');
        return { ok: true, value: null };
      case 'frame-boxes':
        return {
          ok: true,
          value: childFrames().map((el, index) => {
            el.contentWindow?.postMessage({ __hermodProbe: request.token, index }, '*');
            return contentBox(el);
          }),
        };
      case 'probe-read':
        return probeRead(request.token);
      case 'frame-at': {
        const hit = deepAt(request.x, request.y);
        const index = hit ? childFrames().indexOf(hit as HTMLIFrameElement) : -1;
        return { ok: true, value: index < 0 ? null : { index, box: contentBox(hit!) } };
      }
      case 'type':
        return { ok: true, value: type(byRef(request.ref), request.text, request.clear) };
      case 'select':
        return { ok: true, value: select(byRef(request.ref), request.option) };
      case 'key': {
        const target = request.ref ? byRef(request.ref) : ((document.activeElement as HTMLElement | null) ?? document.body);
        if (request.ref) target.focus();
        return { ok: true, value: press(request.key, target) };
      }
      case 'scroll': {
        if (request.ref) {
          const el = byRef(request.ref);
          el.scrollIntoView({ block: 'center' });
          return { ok: true, value: `Scrolled ${line(el, true)} into view.` };
        }
        const page = innerHeight * 0.8;
        const amounts = { up: -page, down: page, top: 'top', bottom: 'bottom' } as const;
        return { ok: true, value: scrollBy(amounts[request.direction ?? 'down']) };
      }
      case 'has': {
        if (request.ref) {
          const el = state.refs.get(request.ref.replace(/^f\d+\./, ''))?.deref();
          return { ok: true, value: !!el?.isConnected && isVisible(el) };
        }
        return { ok: true, value: (document.body?.innerText ?? '').toLowerCase().includes((request.text ?? '').toLowerCase()) };
      }
      case 'viewport':
        return { ok: true, value: { dpr: devicePixelRatio, width: innerWidth, height: innerHeight, hidden: document.visibilityState === 'hidden' } };
      case 'quiet':
        return quiet();
      case 'inspect':
        return { ok: true, value: inspect(request.target, request.properties, request.limit) };
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
