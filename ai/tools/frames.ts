// Reaching into a page's frames: running page-script.ts in one frame or in all
// of them, finding the frame a ref belongs to, and working out where a frame
// sits on screen (real input points at the top frame's visible area). Frames
// from other sites can't see each other's elements, so a parent tells its
// child frames apart by posting each a numbered probe (page-script.ts).
import { describeDialog, openDialog, type Point } from './input';
import { pageScript, type Box, type PageReply, type PageRequest } from './page-script';

const INJECTABLE_FRAME = /^(https?:|about:blank|about:srcdoc|data:|blob:)/;

/** The frame a ref belongs to: refs from frames other than the top one start with f<frameId>. */
export function frameOf(ref: string): number {
  const match = /^f(\d+)\./.exec(ref);
  return match ? Number(match[1]) : 0;
}

/** Runs one request through page-script.ts in one frame of the tab (the top one by default). */
export async function runInPage<T>(tabId: number, request: PageRequest, frameId = 0): Promise<T> {
  const dialog = openDialog(tabId);
  if (dialog) throw new Error(`The page in T${tabId} is showing ${describeDialog(dialog)}. Answer it with handle_dialog first.`);
  const [result] = await browser.scripting
    .executeScript({ target: { tabId, frameIds: [frameId] }, func: pageScript, args: [request, frameId] })
    .catch((err: unknown) => {
      throw new Error(`Couldn't reach the page in T${tabId}${frameId ? ` (frame f${frameId})` : ''} (${err instanceof Error ? err.message : String(err)}). It may be loading; try again.`);
    });
  const reply = result?.result as PageReply | undefined;
  if (!reply) throw new Error(`The page in T${tabId} didn't answer. It may be loading; try again.`);
  if (!reply.ok) throw new Error(reply.error);
  return reply.value as T;
}

type FrameInfo = { frameId: number; parentFrameId: number; url: string };

async function framesOf(tabId: number): Promise<FrameInfo[]> {
  const frames = (await browser.webNavigation.getAllFrames({ tabId }).catch(() => null)) ?? [];
  return frames.filter((f) => !f.errorOccurred && (f.frameId === 0 || INJECTABLE_FRAME.test(f.url)));
}

/** One answer per frame that gave one, the top frame first. A child frame that can't be reached is left out. */
export async function runInFrames<T>(tabId: number, request: PageRequest): Promise<{ frameId: number; url: string; value: T }[]> {
  const frames = await framesOf(tabId);
  const top = runInPage<T>(tabId, request, 0);
  const children = frames
    .filter((f) => f.frameId !== 0)
    .map((f) => runInPage<T>(tabId, request, f.frameId).then((value) => ({ frameId: f.frameId, url: f.url, value }), () => undefined));
  const [first, ...rest] = await Promise.all([top.then((value) => ({ frameId: 0, url: '', value })), ...children]);
  return [first!, ...rest.filter((r) => r !== undefined)];
}

function token(): string {
  return Math.random().toString(36).slice(2, 10);
}

/** Each child frame of `parentId` with where it sits in the parent's visible area. */
async function childFrames(tabId: number, parentId: number): Promise<Map<number, { frameId: number; box: Box }>> {
  const children = (await framesOf(tabId)).filter((f) => f.parentFrameId === parentId);
  const map = new Map<number, { frameId: number; box: Box }>();
  if (!children.length) return map;
  // Each child needs its listener before the parent posts.
  await Promise.all(children.map((f) => runInPage(tabId, { op: 'viewport' }, f.frameId).catch(() => undefined)));
  const probe = token();
  const boxes = await runInPage<Box[]>(tabId, { op: 'frame-boxes', token: probe }, parentId);
  const indexes = await Promise.all(children.map((f) => runInPage<number>(tabId, { op: 'probe-read', token: probe }, f.frameId).catch(() => -1)));
  children.forEach((f, i) => {
    const index = indexes[i]!;
    if (index >= 0 && boxes[index]) map.set(index, { frameId: f.frameId, box: boxes[index]! });
  });
  return map;
}

/** Where a frame's visible area starts, in the top frame's visible area. */
export async function frameOffset(tabId: number, frameId: number): Promise<Point> {
  if (frameId === 0) return { x: 0, y: 0 };
  const frame = (await framesOf(tabId)).find((f) => f.frameId === frameId);
  if (!frame) throw new Error(`Frame f${frameId} is gone from T${tabId}. Read the page again.`);
  const children = await childFrames(tabId, frame.parentFrameId);
  const entry = [...children.values()].find((c) => c.frameId === frameId);
  if (!entry) throw new Error(`Couldn't find where frame f${frameId} sits on the page. Read the page again.`);
  const outer = await frameOffset(tabId, frame.parentFrameId);
  return { x: outer.x + entry.box.left, y: outer.y + entry.box.top };
}

/** The frame under a point in the top frame's visible area, and the point in that frame's own visible area. */
export async function locatePoint(tabId: number, point: Point): Promise<{ frameId: number; point: Point }> {
  let frameId = 0;
  let at = point;
  for (let depth = 0; depth < 8; depth++) {
    const hit = await runInPage<{ index: number; box: Box } | null>(tabId, { op: 'frame-at', ...at }, frameId);
    if (!hit) break;
    const child = (await childFrames(tabId, frameId)).get(hit.index);
    if (!child) break;
    frameId = child.frameId;
    at = { x: at.x - hit.box.left, y: at.y - hit.box.top };
  }
  return { frameId, point: at };
}

/** A page's outline (or text) from every frame worth showing: the top frame's, then each child frame's under its own heading. */
export async function outlineFrames(tabId: number, request: PageRequest & { maxChars: number }): Promise<string> {
  const results = await runInFrames<string>(tabId, request);
  const [top, ...frames] = results;
  const parts = [top!.value];
  let used = top!.value.length;
  let left = 0;
  for (const frame of frames) {
    const text = frame.value.trim();
    if (!text || (request.op === 'text' && text.split('\n\n').slice(1).join('').trim().length < 20)) continue;
    if (used > request.maxChars * 1.5) {
      left++;
      continue;
    }
    parts.push(`--- frame f${frame.frameId} (refs in it start f${frame.frameId}.): ${frame.url.slice(0, 120)} ---\n${text}`);
    used += text.length;
  }
  if (left) parts.push(`(${left} more frame${left === 1 ? '' : 's'} not shown.)`);
  return parts.join('\n\n');
}

/** Find across every frame: the top frame's matches, then each child frame's. */
export async function findInFrames(tabId: number, query: string, limit: number): Promise<string> {
  const results = await runInFrames<string>(tabId, { op: 'find', query, limit });
  const found = results.filter((r) => !r.value.startsWith('Nothing on the page matches'));
  if (!found.length) return results[0]!.value;
  return found.map((r) => (r.frameId ? `In frame f${r.frameId} (${r.url.slice(0, 80)}):\n${r.value}` : r.value)).join('\n');
}
