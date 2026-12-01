import { beforeEach, describe, expect, it } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { attachmentLabel, checkAttachments, deleteAttachments, isLongPaste, loadAttachments, readAttachment, storeAttachments } from './attachments';

const file = (name: string, mediaType: string, content: string) => ({ name, mediaType, blob: new Blob([content], { type: mediaType }) });

describe('attachments', () => {
  beforeEach(() => fakeBrowser.reset());

  it('treats long pasted text as an attachment, and a short paste as typing', () => {
    expect(isLongPaste('a short note')).toBe(false);
    expect(isLongPaste('x'.repeat(1_600))).toBe(true);
    expect(isLongPaste(Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n'))).toBe(true);
  });

  it('reads text files and pasted text, counting lines', async () => {
    const pasted = await readAttachment(file('Pasted text 1.txt', 'text/plain', 'one\ntwo\nthree'));
    expect(pasted).toMatchObject({ kind: 'text', data: 'one\ntwo\nthree', lines: 3, pasted: true });
    expect(attachmentLabel(pasted)).toBe('Pasted text · 3 lines');
    const code = await readAttachment(file('app.ts', '', 'export const x = 1;'));
    expect(code).toMatchObject({ kind: 'text', name: 'app.ts', lines: 1 });
    expect(code.pasted).toBeUndefined();
  });

  it('reads a PDF as base64', async () => {
    const pdf = await readAttachment(file('invoice.pdf', 'application/pdf', '%PDF-1.4'));
    expect(pdf).toMatchObject({ kind: 'pdf', mediaType: 'application/pdf', data: btoa('%PDF-1.4') });
  });

  it("refuses files it can't read, and too many at once", async () => {
    await expect(readAttachment(file('archive.zip', 'application/zip', 'PK'))).rejects.toThrow(/images, PDFs and text files/);
    await expect(readAttachment(file('blob.txt', 'text/plain', 'a\u0000b'))).rejects.toThrow(/doesn't look like text/);
    expect(() => checkAttachments(Array.from({ length: 11 }, () => ({ size: 1 })))).toThrow(/up to 10/);
  });

  it('stores content apart from what the queue and threads keep, and deletes it', async () => {
    const [meta] = await storeAttachments([{ kind: 'text', name: 'notes.md', mediaType: 'text/plain', data: '# Notes', size: 7, lines: 1 }]);
    expect(meta).not.toHaveProperty('data');
    expect(await loadAttachments([meta!])).toEqual([{ ...meta, data: '# Notes' }]);
    await deleteAttachments([meta!.id]);
    expect(await loadAttachments([meta!])).toEqual([]);
  });
});
