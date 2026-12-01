// Files the user attaches to a command: pasted or dropped images and
// screenshots, PDFs, text files, and long pasted text. The popup reads each
// into an AttachmentInput (images scaled down to what the model reads); the
// worker stores it in storage.local and passes only its AttachmentMeta around
// (queue, run state, threads), loading the content again when the command
// runs. Content is deleted with the thread it belongs to.

export type AttachmentKind = 'image' | 'pdf' | 'text';

/** What the popup sends with a command: the content, not yet stored. */
export interface AttachmentInput {
  kind: AttachmentKind;
  name: string;
  mediaType: string;
  /** Base64 for images and PDFs; the text itself for text. */
  data: string;
  /** Bytes of the content as sent. */
  size: number;
  /** Lines, for text. */
  lines?: number;
  /** Long text pasted into the prompt, rather than a file. */
  pasted?: boolean;
}

/** An attachment as the queue, run state and threads keep it: everything but the content. */
export type AttachmentMeta = Omit<AttachmentInput, 'data'> & { id: string };

/** An attachment with its content, for the agent. */
export type Attachment = AttachmentMeta & { data: string };

export const MAX_ATTACHMENTS = 10;
const MAX_TOTAL_BYTES = 30 * 1024 * 1024;
const MAX_PDF_BYTES = 25 * 1024 * 1024;
const MAX_TEXT_CHARS = 200_000;
// The model reads images at up to about this many pixels on the long edge;
// larger ones only cost more to send.
const IMAGE_LONG_EDGE = 1568;
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const TEXT_TYPES = /^(text\/|application\/(json|xml|javascript|x-javascript|typescript|x-typescript|x-yaml|yaml|x-sh|sql|graphql|ld\+json|x-ndjson|csv))/;
const TEXT_EXTENSIONS = /\.(txt|md|markdown|csv|tsv|json|jsonl|ya?ml|xml|html?|css|scss|js|mjs|cjs|jsx|ts|tsx|py|rb|go|rs|java|kt|swift|c|h|cpp|hpp|cs|php|sh|bash|zsh|sql|toml|ini|cfg|conf|log|env\.example|svg|tex|rst|org)$/i;

/** Long text pasted into the prompt becomes an attachment, as in coding assistants. */
export const PASTE_AS_ATTACHMENT = { chars: 1_500, lines: 15 };
/** The file name long pasted text gets; `pasted` marks it once read. */
export const PASTED_NAME = /^Pasted text( \d+)?\.txt$/;

export function isLongPaste(text: string): boolean {
  return text.length > PASTE_AS_ATTACHMENT.chars || text.split('\n').length > PASTE_AS_ATTACHMENT.lines;
}

function base64Of(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

async function scaledImage(blob: Blob, mediaType: string): Promise<{ data: string; mediaType: string; size: number }> {
  const bitmap = await createImageBitmap(blob);
  const scale = Math.min(1, IMAGE_LONG_EDGE / Math.max(bitmap.width, bitmap.height));
  // A supported image already small enough goes as it is.
  if (scale === 1 && IMAGE_TYPES.has(mediaType) && blob.size <= 3.5 * 1024 * 1024) {
    bitmap.close();
    return { data: base64Of(new Uint8Array(await blob.arrayBuffer())), mediaType, size: blob.size };
  }
  const canvas = new OffscreenCanvas(Math.round(bitmap.width * scale), Math.round(bitmap.height * scale));
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  // PNG keeps screenshots' text crisp; JPEG keeps photos small.
  const asPng = mediaType === 'image/png' && canvas.width * canvas.height <= 1_200_000;
  const out = await canvas.convertToBlob(asPng ? { type: 'image/png' } : { type: 'image/jpeg', quality: 0.85 });
  return { data: base64Of(new Uint8Array(await out.arrayBuffer())), mediaType: out.type, size: out.size };
}

/**
 * Reads a pasted, dropped or chosen file into what goes with the command.
 * Throws with a message for the user when Hermod can't read it.
 */
export async function readAttachment(file: { name: string; mediaType: string; blob: Blob }): Promise<AttachmentInput> {
  const { name, blob } = file;
  const mediaType = file.mediaType || blob.type;
  if (mediaType.startsWith('image/') && mediaType !== 'image/svg+xml') {
    try {
      return { kind: 'image', name, ...(await scaledImage(blob, mediaType)) };
    } catch {
      throw new Error(`Couldn't read ${name} as an image.`);
    }
  }
  if (mediaType === 'application/pdf' || /\.pdf$/i.test(name)) {
    if (blob.size > MAX_PDF_BYTES) throw new Error(`${name} is larger than ${MAX_PDF_BYTES / 1024 / 1024} MB, too large to attach.`);
    return { kind: 'pdf', name, mediaType: 'application/pdf', data: base64Of(new Uint8Array(await blob.arrayBuffer())), size: blob.size };
  }
  if (TEXT_TYPES.test(mediaType) || TEXT_EXTENSIONS.test(name) || mediaType === 'image/svg+xml' || PASTED_NAME.test(name)) {
    let text = await blob.text();
    if (text.includes('\u0000')) throw new Error(`${name} doesn't look like text.`);
    if (text.length > MAX_TEXT_CHARS) text = `${text.slice(0, MAX_TEXT_CHARS)}\n…(cut: the rest of ${name} was too long to attach)`;
    return {
      kind: 'text',
      name,
      mediaType: 'text/plain',
      data: text,
      size: new TextEncoder().encode(text).length,
      lines: text.split('\n').length,
      ...(PASTED_NAME.test(name) ? { pasted: true } : {}),
    };
  }
  throw new Error(`Hermod can read images, PDFs and text files; ${name} is none of those.`);
}

/** Throws with a message for the user when the attachments are too many or too large to send together. */
export function checkAttachments(inputs: readonly { size: number }[]): void {
  if (inputs.length > MAX_ATTACHMENTS) throw new Error(`Attach up to ${MAX_ATTACHMENTS} files to one command.`);
  const total = inputs.reduce((sum, a) => sum + a.size, 0);
  if (total > MAX_TOTAL_BYTES) throw new Error(`The attachments come to ${Math.round(total / 1024 / 1024)} MB; one command can carry ${MAX_TOTAL_BYTES / 1024 / 1024} MB.`);
}

/** A short label: "screenshot.png", "Pasted text · 42 lines". */
export function attachmentLabel(a: Pick<AttachmentMeta, 'name' | 'kind' | 'lines' | 'pasted'>): string {
  if (a.pasted) return `Pasted text · ${a.lines ?? 1} line${a.lines === 1 ? '' : 's'}`;
  return a.name;
}

// ------------------------------------------------------------ storage

const key = (id: string) => `attachment:${id}`;

/** Stores the content of each attachment and returns what to keep about them. */
export async function storeAttachments(inputs: readonly AttachmentInput[]): Promise<AttachmentMeta[]> {
  checkAttachments(inputs);
  const stored = inputs.map((input) => ({ ...input, id: crypto.randomUUID() }));
  if (stored.length) await browser.storage.local.set(Object.fromEntries(stored.map((a) => [key(a.id), a.data])));
  return stored.map(({ data: _, ...meta }) => meta);
}

/** The attachments with their content; one whose content is gone is left out. */
export async function loadAttachments(metas: readonly AttachmentMeta[]): Promise<Attachment[]> {
  if (!metas.length) return [];
  const stored = await browser.storage.local.get(metas.map((m) => key(m.id)));
  return metas.flatMap((m) => {
    const data = stored[key(m.id)];
    return typeof data === 'string' ? [{ ...m, data }] : [];
  });
}

/** An image attachment as a data URL, for the popup to show; undefined when it's gone. */
export async function attachmentImageUrl(meta: AttachmentMeta): Promise<string | undefined> {
  const [loaded] = await loadAttachments([meta]);
  return loaded ? `data:${loaded.mediaType};base64,${loaded.data}` : undefined;
}

export async function deleteAttachments(ids: readonly string[]): Promise<void> {
  if (ids.length) await browser.storage.local.remove(ids.map(key));
}
