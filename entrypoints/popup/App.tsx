import { Conversation, ConversationContent, ConversationEmptyState, ConversationScrollButton } from '@/components/ai-elements/conversation';
import {
  PromptInput,
  PromptInputBody,
  PromptInputFooter,
  PromptInputHeader,
  PromptInputProvider,
  PromptInputSubmit,
  PromptInputTextarea,
  usePromptInputAttachments,
  usePromptInputController,
} from '@/components/ai-elements/prompt-input';
import { PromptAttachments } from '@/components/hermod/attachment-chips';
import { ActivityDot } from '@/components/hermod/activity-dot';
import { OptionMenu } from '@/components/hermod/option-menu';
import { PlanCard } from '@/components/hermod/plan-card';
import { QueuedMessages } from '@/components/hermod/queued-messages';
import { RunView } from '@/components/hermod/run-view';
import { SlashMenu } from '@/components/hermod/slash-menu';
import { ThreadList } from '@/components/hermod/thread-list';
import { UnlockDialog } from '@/components/hermod/unlock-dialog';
import { UsageMeter } from '@/components/hermod/usage-meter';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { EFFORT_OPTIONS, MODELS } from '@/ai/models';
import { isDetachedPage, isQuickPage } from '@/lib/detached-window';
import { checkAttachments, isLongPaste, MAX_ATTACHMENTS, readAttachment, type AttachmentInput } from '@/lib/attachments';
import { canResume, type RunUsage, type ThreadActivity } from '@/lib/run';
import { getKeyStatus, KEY_STORAGE_KEYS, rpc, type KeyStatus } from '@/lib/rpc';
import { APPROVAL_MODE_OPTIONS, DEFAULT_SETTINGS, getSettings, onSettingsChanged, updateSettings, type Settings } from '@/lib/settings';
import { matchSlashCommands, resolveSlashCommand } from '@/lib/slash-commands';
import { useRun } from '@/lib/use-run';
import {
  KeyRoundIcon,
  LockIcon,
  LockOpenIcon,
  MessageSquareIcon,
  MessagesSquareIcon,
  PaperclipIcon,
  SettingsIcon,
  SparklesIcon,
  SquareArrowDownLeftIcon,
  SquareArrowOutUpRightIcon,
  SquarePenIcon,
  XIcon,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';

// The popped-out window fills itself; the toolbar popup has a fixed size.
const DETACHED = isDetachedPage();
// The shortcut's window, which closes when it loses focus: it offers Pop out, like the toolbar popup.
const QUICK = isQuickPage();

const MODEL_OPTIONS = MODELS.map((m) => ({ value: m.id, label: m.name.replace('Claude ', ''), description: m.description }));
const EFFORT_MENU_OPTIONS = EFFORT_OPTIONS.map((o) => ({ ...o, label: `${o.label} effort` }));

function HeaderButton({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button size="icon" variant="ghost" className="text-ink-2 hover:text-ink" onClick={onClick} aria-label={label}>
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

/**
 * The prompt. While a command runs, sending queues the message (or steers it,
 * from the queue) and an empty prompt's button stops the command. Typing a
 * slash offers the slash commands; Tab completes the first. A guess at the
 * next command (`hint`) shows in the empty prompt, and Tab fills it in.
 */
function Composer({
  running,
  disabled,
  placeholder,
  hint,
  onSubmit,
  onStop,
  onAttachError,
}: {
  running: boolean;
  disabled: boolean;
  placeholder: string;
  hint?: string;
  onSubmit: (text: string, attachments: AttachmentInput[]) => void;
  onStop: () => void;
  /** A file that can't be attached, or attachments that can't be sent. */
  onAttachError: (message: string) => void;
}) {
  const { textInput } = usePromptInputController();
  const attachments = usePromptInputAttachments();
  const hasText = !!textInput.value.trim();
  const hasFiles = attachments.files.length > 0;
  const slashMatches = matchSlashCommands(textInput.value);
  const offered = !textInput.value && hint ? hint : undefined;
  return (
    <>
      {slashMatches.length > 0 && (
        <SlashMenu
          commands={slashMatches}
          onPick={(name) => {
            textInput.clear();
            onSubmit(`/${name}`, []);
          }}
        />
      )}
      <PromptInput
        multiple
        globalDrop
        maxFiles={MAX_ATTACHMENTS}
        onError={(err) => onAttachError(err.message)}
        onSubmit={async ({ text, files }) => {
          if (!text.trim()) return;
          let read: AttachmentInput[];
          try {
            read = await Promise.all(
              files.map(async (f) => readAttachment({ name: f.filename ?? 'file', mediaType: f.mediaType, blob: await (await fetch(f.url)).blob() })),
            );
            checkAttachments(read);
          } catch (err) {
            onAttachError(err instanceof Error ? err.message : String(err));
            // Rejecting keeps the text and files in the prompt to fix and send again.
            throw err;
          }
          onSubmit(text.trim(), read);
        }}
      >
        {hasFiles && (
          <PromptInputHeader className="px-2.5 pt-2.5">
            <PromptAttachments />
          </PromptInputHeader>
        )}
        <PromptInputBody>
          <PromptInputTextarea
            autoFocus
            disabled={disabled}
            className="min-h-12"
            placeholder={hasFiles && !hasText ? 'Say what to do with the attachments' : (offered ?? placeholder)}
            pasteAsAttachment={(text, attached) => (isLongPaste(text) ? `Pasted text ${attached + 1}.txt` : null)}
            onKeyDown={(e) => {
              if (e.key !== 'Tab' || e.shiftKey) return;
              const completion = slashMatches.length ? `/${slashMatches[0]!.name}` : offered;
              if (!completion) return;
              e.preventDefault();
              textInput.setInput(completion);
            }}
          />
        </PromptInputBody>
        <PromptInputFooter className="justify-between">
          <span className="flex items-center gap-1">
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  className="text-ink-3 hover:text-ink"
                  aria-label="Attach files"
                  disabled={disabled}
                  onClick={() => attachments.openFileDialog()}
                >
                  <PaperclipIcon />
                </Button>
              </TooltipTrigger>
              <TooltipContent>Attach images, PDFs or text files. You can also paste or drop them.</TooltipContent>
            </Tooltip>
            {offered && !hasFiles && (
              <span className="text-ink-3 text-xs">
                <kbd className="rounded-[6px] border border-line bg-surface-alt px-1.5 py-0.5 font-mono">Tab</kbd> to use the suggestion
              </span>
            )}
          </span>
          <PromptInputSubmit
            variant="ghost"
            className="text-ink hover:text-ink disabled:text-ink-3"
            status={running && !hasText ? 'streaming' : 'ready'}
            onStop={onStop}
            disabled={disabled || (!running && !hasText)}
          />
        </PromptInputFooter>
      </PromptInput>
    </>
  );
}

/** Below the prompt, as in Claude Code: the mode on the left; context, effort and model on the right. */
function ComposerBar({ settings, usage }: { settings: Settings; usage: { usage: RunUsage; modelId: string } | null }) {
  return (
    <div className="flex items-center justify-between gap-2">
      <OptionMenu
        name="Mode"
        align="start"
        value={settings.approvalMode}
        options={APPROVAL_MODE_OPTIONS}
        onChange={(approvalMode) => void updateSettings({ approvalMode })}
      />
      <div className="flex items-center gap-0.5">
        {usage && <UsageMeter usage={usage.usage} modelId={usage.modelId} />}
        <OptionMenu
          name="Thinking effort"
          value={settings.effort}
          options={EFFORT_MENU_OPTIONS}
          onChange={(effort) => void updateSettings({ effort })}
        />
        <OptionMenu name="Model" value={settings.model} options={MODEL_OPTIONS} onChange={(model) => void updateSettings({ model })} />
      </div>
    </div>
  );
}

export default function App() {
  const {
    thread,
    run,
    error,
    clearError,
    needsUnlock,
    start,
    resume,
    resumeAfterUnlock,
    cancelUnlock,
    approve,
    stop,
    steer,
    unqueue,
    runQueued,
    openThread,
    newThread,
    deleteThread,
    running,
    queue,
    activity,
  } = useRun();
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS);
  const [keyStatus, setKeyStatus] = useState<KeyStatus | null>(null);
  const [view, setView] = useState<'run' | 'threads'>('run');
  // Unlocking from the lock button, before any command needs the key.
  const [unlocking, setUnlocking] = useState(false);
  // What the last slash command did. They run in the worker without the model, so they leave nothing in the thread.
  const [notice, setNotice] = useState<{ text: string; failed: boolean } | null>(null);

  const refreshKeyStatus = useCallback(() => void getKeyStatus().then(setKeyStatus), []);

  // Escape closes the quick window, as it does the toolbar popup (unless a dialog has it).
  useEffect(() => {
    if (!QUICK) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !document.querySelector('[role="dialog"]')) window.close();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    void getSettings().then(setSettings);
    refreshKeyStatus();
    const off = onSettingsChanged(setSettings);
    // Follow the key's status changed elsewhere, like Settings: unlocked this session (session), or saved, locked or removed (local).
    const onSession = (changes: Record<string, unknown>, area: string) =>
      (area === 'session' || (area === 'local' && KEY_STORAGE_KEYS.some((k) => k in changes))) && refreshKeyStatus();
    browser.storage.onChanged.addListener(onSession);
    return () => {
      off();
      browser.storage.onChanged.removeListener(onSession);
    };
  }, [refreshKeyStatus]);

  const runSlashCommand = async (text: string) => {
    setNotice(null);
    try {
      const res = await rpc({ type: 'slash-command', name: resolveSlashCommand(text) });
      setNotice(res.ok ? { text: res.message ?? 'Done.', failed: false } : { text: res.error, failed: true });
    } catch (err) {
      setNotice({ text: err instanceof Error ? err.message : String(err), failed: true });
    }
  };

  const submit = (text: string, attachments: AttachmentInput[] = []) => {
    setView('run');
    if (text.startsWith('/')) void runSlashCommand(text);
    else start(text, attachments);
  };

  const noKey = keyStatus !== null && !keyStatus.saved;
  const turns = thread?.turns ?? [];
  const lastTurn = turns.at(-1);
  const resumable = !running && !queue.length && lastTurn && canResume(lastTurn) ? lastTurn.id : null;
  // The most urgent news from threads other than the open one, for the threads button.
  const elsewhere = (['waiting', 'running', 'failed', 'done'] as ThreadActivity[]).find((a) =>
    Object.entries(activity).some(([id, value]) => id !== thread?.id && value === a),
  );
  // The usage meter follows the command in progress, else the thread's last one.
  const latest = run ?? turns.at(-1) ?? null;

  return (
    <PromptInputProvider>
      <div className={`flex flex-col gap-2 bg-ground p-2 ${DETACHED ? 'h-screen w-screen' : 'h-[600px] w-[420px]'}`}>
        <header className="flex items-center gap-1 pl-1.5">
          <span className="font-display font-semibold text-[17px] text-ink leading-[22px] tracking-tight">Hermod</span>
          {thread && view === 'run' && <span className="min-w-0 truncate pl-1 text-ink-3 text-sm">{thread.title}</span>}
          <div className="ml-auto flex shrink-0 items-center gap-0.5">
            {(thread || view === 'threads') && (
              <HeaderButton
                label="New thread"
                onClick={() => {
                  newThread();
                  setView('run');
                }}
              >
                <SquarePenIcon />
              </HeaderButton>
            )}
            <HeaderButton label={view === 'threads' ? 'Back to the open thread' : 'Threads'} onClick={() => setView(view === 'threads' ? 'run' : 'threads')}>
              <span className="relative">
                {view === 'threads' ? <MessageSquareIcon /> : <MessagesSquareIcon />}
                {view === 'run' && <ActivityDot activity={elsewhere} className="-top-0.5 -right-0.5 absolute ring-2 ring-ground" />}
              </span>
            </HeaderButton>
            {/* Only a key locked with a passphrase has anything to lock or unlock. */}
            {keyStatus?.locking && (
              <HeaderButton
                label={keyStatus.unlocked ? 'Lock (forget the unlocked key)' : 'Unlock your API key'}
                onClick={async () => {
                  if (!keyStatus.unlocked) return setUnlocking(true);
                  await rpc({ type: 'lock' });
                  refreshKeyStatus();
                }}
              >
                {keyStatus.unlocked ? <LockOpenIcon /> : <LockIcon />}
              </HeaderButton>
            )}
            {DETACHED && !QUICK ? (
              <HeaderButton label="Reattach to the toolbar" onClick={() => void rpc({ type: 'reattach' })}>
                <SquareArrowDownLeftIcon />
              </HeaderButton>
            ) : (
              <HeaderButton
                label="Pop out into a window"
                onClick={async () => {
                  const res = await rpc({ type: 'pop-out' });
                  // The quick window becomes the popped-out one in place; the toolbar popup closes.
                  if (res.ok && !QUICK) window.close();
                }}
              >
                <SquareArrowOutUpRightIcon />
              </HeaderButton>
            )}
            <HeaderButton label="Settings" onClick={() => void browser.runtime.openOptionsPage()}>
              <SettingsIcon />
            </HeaderButton>
          </div>
        </header>

        {view === 'threads' ? (
          // The same shadcn scroll area as the chat. Radix wraps its content in a `display: table`
          // div, which would let long titles widen the pane instead of truncating; `block` stops it.
          <ScrollArea className="min-h-0 flex-1 rounded-[12px] border border-line bg-surface [&_[data-slot=scroll-area-viewport]>div]:block!">
            <ThreadList
              activeId={thread?.id ?? null}
              activity={activity}
              onOpen={(id) => {
                openThread(id);
                setView('run');
              }}
              onNew={() => {
                newThread();
                setView('run');
              }}
              onDelete={deleteThread}
            />
          </ScrollArea>
        ) : (
          <Conversation className="min-h-0 flex-1 rounded-[12px] border border-line bg-surface">
            <ConversationContent className="gap-4 p-3">
              {turns.length || run || queue.length ? (
                <>
                  {turns.map((turn) => (
                    <RunView
                      key={turn.id}
                      run={turn}
                      onApprove={approve}
                      onResume={turn.id === resumable ? resume : undefined}
                      onReport={async (note) => {
                        if (!thread) throw new Error('No thread is open.');
                        const res = await rpc({ type: 'report-failure', threadId: thread.id, turnId: turn.id, note });
                        if (!res.ok) throw new Error(res.error);
                        return res.message ?? 'Saved.';
                      }}
                    />
                  ))}
                  {run && <RunView run={run} onApprove={approve} planPinned={view === 'run'} />}
                  <QueuedMessages queue={queue} running={running} onSteer={steer} onRun={runQueued} onRemove={unqueue} />
                </>
              ) : noKey ? (
                <ConversationEmptyState className="pt-16">
                  <KeyRoundIcon className="size-6 text-ink-3" />
                  <div className="space-y-1">
                    <h3 className="font-medium text-base text-ink">Add your Claude API key</h3>
                    <p className="text-ink-3 text-sm">
                      Hermod uses a Claude Console API key (pay-as-you-go). It stays in this browser, and you can lock it with a passphrase in Settings.
                    </p>
                  </div>
                  <Button onClick={() => void browser.runtime.openOptionsPage()}>
                    Open Manage keys
                  </Button>
                </ConversationEmptyState>
              ) : (
                <ConversationEmptyState
                  className="pt-16"
                  icon={<SparklesIcon className="size-6 text-ink-3" />}
                  title="What shall I do next?"
                  description="Move, close, sort, find or reopen tabs and windows in plain words, or hand Hermod a job on a website."
                />
              )}
            </ConversationContent>
            <ConversationScrollButton />
          </Conversation>
        )}

        <div className="flex flex-col gap-2">
          {/* The running command's plan stays in view above the prompt, however far the steps scroll. */}
          {view === 'run' && run?.ledger?.steps.length ? (
            <PlanCard key={run.id} ledger={run.ledger} outcome={run.outcome} running={running} className="bg-surface" />
          ) : null}
          {error && (
            <Alert variant="destructive" className="py-2">
              <AlertDescription className="flex items-center justify-between gap-2">
                <span>{error}</span>
                <Button size="icon-sm" variant="ghost" onClick={clearError} aria-label="Dismiss">
                  <XIcon />
                </Button>
              </AlertDescription>
            </Alert>
          )}
          {notice && (
            <Alert variant={notice.failed ? 'destructive' : 'default'} className="py-2">
              <AlertDescription className="flex items-center justify-between gap-2">
                <span>{notice.text}</span>
                <Button size="icon-sm" variant="ghost" onClick={() => setNotice(null)} aria-label="Dismiss">
                  <XIcon />
                </Button>
              </AlertDescription>
            </Alert>
          )}
          <Composer
            running={running}
            disabled={noKey}
            placeholder={
              noKey
                ? 'Add an API key in Settings to start'
                : running
                  ? 'Send a follow-up: it waits its turn, or steer it in'
                  : 'Tell Hermod what’s next…'
            }
            hint={!running && !queue.length && !noKey && view === 'run' ? thread?.nextCommand : undefined}
            onSubmit={submit}
            onStop={stop}
            onAttachError={(message) => setNotice({ text: message, failed: true })}
          />
          <ComposerBar
            settings={settings}
            usage={latest && latest.usage.rounds > 0 && view === 'run' ? { usage: latest.usage, modelId: latest.model } : null}
          />
        </div>

        <UnlockDialog
          open={needsUnlock || unlocking}
          onCancel={() => {
            setUnlocking(false);
            cancelUnlock();
          }}
          onUnlocked={() => {
            setUnlocking(false);
            refreshKeyStatus();
            resumeAfterUnlock();
          }}
        />
      </div>
    </PromptInputProvider>
  );
}
