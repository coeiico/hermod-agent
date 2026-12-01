// Attachment chips: the files waiting in the prompt (removable), and the files
// a sent command carried (images shown small, loaded from storage).
import { usePromptInputAttachments } from '@/components/ai-elements/prompt-input';
import { Button } from '@/components/ui/button';
import { attachmentImageUrl, attachmentLabel, PASTED_NAME, type AttachmentMeta } from '@/lib/attachments';
import { cn } from '@/lib/utils';
import { FileTextIcon, ImageIcon, TextIcon, XIcon } from 'lucide-react';
import { useEffect, useState } from 'react';

const CHIP = 'flex h-8 max-w-[11rem] items-center gap-1.5 rounded-[8px] border border-line bg-surface-alt pr-1 pl-1.5 text-ink-2 text-xs';

function KindIcon({ kind }: { kind: 'image' | 'pdf' | 'text' }) {
  const Icon = kind === 'image' ? ImageIcon : kind === 'pdf' ? FileTextIcon : TextIcon;
  return <Icon className="size-3.5 shrink-0 text-ink-3" />;
}

function kindOf(mediaType: string, name: string): 'image' | 'pdf' | 'text' {
  if (mediaType.startsWith('image/') && mediaType !== 'image/svg+xml') return 'image';
  if (mediaType === 'application/pdf' || /\.pdf$/i.test(name)) return 'pdf';
  return 'text';
}

/** "Pasted text · 42 lines" for pasted text (counted from the blob), else the file name. */
function usePromptLabel(file: { filename?: string; url: string }): string {
  const name = file.filename ?? 'file';
  const pasted = PASTED_NAME.test(name);
  const [lines, setLines] = useState<number | undefined>();
  useEffect(() => {
    if (!pasted) return;
    let live = true;
    void fetch(file.url)
      .then((r) => r.text())
      .then((text) => live && setLines(text.split('\n').length))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [file.url, pasted]);
  return pasted ? attachmentLabel({ name, kind: 'text', pasted: true, lines }) : name;
}

function PromptChip({ file, onRemove }: { file: { id: string; filename?: string; mediaType: string; url: string }; onRemove: () => void }) {
  const label = usePromptLabel(file);
  const kind = kindOf(file.mediaType, file.filename ?? '');
  return (
    <span className={CHIP} title={label}>
      {kind === 'image' ? <img src={file.url} alt="" className="size-6 shrink-0 rounded-[4px] object-cover" /> : <KindIcon kind={kind} />}
      <span className="min-w-0 truncate">{label}</span>
      <Button type="button" size="icon-sm" variant="ghost" className="size-6 shrink-0 text-ink-3 hover:text-ink" aria-label={`Remove ${label}`} onClick={onRemove}>
        <XIcon />
      </Button>
    </span>
  );
}

/** The files waiting to go with the next command. */
export function PromptAttachments() {
  const attachments = usePromptInputAttachments();
  if (!attachments.files.length) return null;
  return (
    <div className="flex w-full flex-wrap gap-1.5" aria-label="Attachments">
      {attachments.files.map((file) => (
        <PromptChip key={file.id} file={file} onRemove={() => attachments.remove(file.id)} />
      ))}
    </div>
  );
}

function SentChip({ attachment }: { attachment: AttachmentMeta }) {
  const [src, setSrc] = useState<string | undefined>();
  useEffect(() => {
    if (attachment.kind !== 'image') return;
    let live = true;
    void attachmentImageUrl(attachment).then((url) => live && setSrc(url));
    return () => {
      live = false;
    };
  }, [attachment]);
  const label = attachmentLabel(attachment);
  if (src) {
    return (
      <img src={src} alt={label} title={label} className="h-16 max-w-[10rem] rounded-[8px] border border-line object-cover" />
    );
  }
  return (
    <span className={cn(CHIP, 'pr-2')} title={label}>
      <KindIcon kind={attachment.kind} />
      <span className="min-w-0 truncate">{label}</span>
    </span>
  );
}

/** The files a sent command carried. */
export function SentAttachments({ attachments, className }: { attachments: readonly AttachmentMeta[]; className?: string }) {
  if (!attachments.length) return null;
  return (
    <div className={cn('flex flex-wrap justify-end gap-1.5', className)}>
      {attachments.map((a) => (
        <SentChip key={a.id} attachment={a} />
      ))}
    </div>
  );
}
