import { deletePreference, listPreferences, type Preference } from '@/ai/tools/preferences';
import { Switch } from '@/components/ui/switch';
import { deleteFailure, listFailures, scenarioStubs, type FailureReport } from '@/lib/failures';
import { COST_LIMIT_OPTIONS } from '@/lib/budget';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Separator } from '@/components/ui/separator';
import { EFFORT_OPTIONS, MODELS } from '@/ai/models';
import type { CacheTtl, Effort } from '@/ai/runtime/definition';
import { getKeyStatus, KEY_STORAGE_KEYS, rpc, type KeyStatus } from '@/lib/rpc';
import { APPROVAL_MODE_OPTIONS, DEFAULT_SETTINGS, getSettings, onSettingsChanged, updateSettings, type Settings } from '@/lib/settings';
import type { ThreadSummary } from '@/lib/threads';
import { OPEN_COMMAND, POPUP_COMMAND } from '@/lib/detached-window';
import { CheckCircle2Icon, KeyRoundIcon, LockIcon, LockOpenIcon, XCircleIcon } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';

type Feedback = { ok: boolean; text: string } | null;

function FeedbackLine({ feedback }: { feedback: Feedback }) {
  if (!feedback) return null;
  return (
    <p className={`flex items-center gap-1.5 text-sm ${feedback.ok ? 'text-sage-ink' : 'text-bad-ink'}`}>
      {feedback.ok ? <CheckCircle2Icon className="size-3.5" /> : <XCircleIcon className="size-3.5" />}
      {feedback.text}
    </p>
  );
}

function Field({ id, label, hint, children }: { id: string; label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="grid content-start gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {hint && <p className="text-ink-3 text-xs">{hint}</p>}
    </div>
  );
}

function KeyCard({ status, refresh }: { status: KeyStatus; refresh: () => void }) {
  const [apiKey, setApiKey] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [repeat, setRepeat] = useState('');
  // Before a key is saved, the switch picks how it will be stored; after, it follows the saved key.
  const [lockNew, setLockNew] = useState(false);
  // Switching locking on asks for a new passphrase; switching it off while locked asks for the current one.
  const [switching, setSwitching] = useState<'on' | 'off' | null>(null);
  const [saveFeedback, setSaveFeedback] = useState<Feedback>(null);
  const [testFeedback, setTestFeedback] = useState<Feedback>(null);
  const [lockFeedback, setLockFeedback] = useState<Feedback>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const locking = status.saved ? status.locking : lockNew;
  const mismatch = locking && !status.saved && repeat !== '' && repeat !== passphrase;

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (locking && !status.saved && passphrase !== repeat) return setSaveFeedback({ ok: false, text: "The passphrases don't match." });
    setBusy('save');
    const res = await rpc({ type: 'save-key', apiKey, passphrase: locking ? passphrase : undefined });
    setBusy(null);
    setSaveFeedback(res.ok ? { ok: true, text: locking ? 'Saved, locked with your passphrase and unlocked for now.' : 'Saved.' } : { ok: false, text: res.error });
    if (res.ok) {
      setApiKey('');
      setRepeat('');
    }
    refresh();
  };

  const test = async () => {
    setBusy('test');
    setTestFeedback(null);
    const res = await rpc({ type: 'test-key', passphrase: status.unlocked ? undefined : passphrase });
    setBusy(null);
    setTestFeedback(
      res.ok
        ? { ok: true, text: `OK. The key works (${res.models?.length ?? 0} models visible).` }
        : { ok: false, text: res.error },
    );
  };

  const toggleLock = async () => {
    if (status.unlocked) {
      await rpc({ type: 'lock' });
      setTestFeedback(null);
    } else {
      setBusy('unlock');
      const res = await rpc({ type: 'unlock', passphrase });
      setBusy(null);
      setTestFeedback(res.ok ? { ok: true, text: 'Unlocked.' } : { ok: false, text: res.error });
    }
    refresh();
  };

  const setLock = async (on: boolean, pass?: string) => {
    setBusy('lock');
    const res = await rpc({ type: 'set-key-lock', on, passphrase: pass });
    setBusy(null);
    setLockFeedback(res.ok ? { ok: true, text: on ? 'The key is now locked with your passphrase.' : 'Locking is off. The key works without a passphrase.' } : { ok: false, text: res.error });
    if (res.ok) {
      setSwitching(null);
      setPassphrase('');
      setRepeat('');
    }
    refresh();
  };

  const onLockSwitch = (on: boolean) => {
    setLockFeedback(null);
    if (!status.saved) return setLockNew(on);
    if (on === status.locking) return setSwitching(null);
    // A key unlocked this session can stop locking straight away; anything else needs a passphrase first.
    if (!on && status.unlocked) return void setLock(false);
    setSwitching(on ? 'on' : 'off');
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <KeyRoundIcon className="size-3.5 text-ink-3" /> API key
          {!status.saved ? (
            <Badge variant="outline">Not set</Badge>
          ) : status.locking ? (
            <Badge variant={status.unlocked ? 'success' : 'secondary'}>
              {status.unlocked ? <LockOpenIcon /> : <LockIcon />}
              {status.unlocked ? 'Saved · unlocked' : 'Saved · locked'}
            </Badge>
          ) : (
            <Badge variant="success">Saved</Badge>
          )}
        </CardTitle>
        <CardDescription>
          A Claude Console API key (pay-as-you-go, separate from a Claude Pro or Max subscription), stored only in this browser.{' '}
          {locking
            ? "It's encrypted with your passphrase (PBKDF2 + AES-GCM). The unlocked key is kept in memory until the browser closes or you lock it."
            : 'It works straight away after the browser restarts, with nothing to unlock. Turn on locking to encrypt it with a passphrase.'}
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-5">
        <div className="grid gap-3">
          <Field
            id="key-lock"
            label="Lock with a passphrase"
            hint="Encrypts the key with a passphrase you choose. You then unlock it once after each browser restart, and can lock it from the popup."
          >
            <span className="flex h-[var(--control-h)] items-center">
              <Switch id="key-lock" checked={switching ? switching === 'on' : locking} onCheckedChange={onLockSwitch} disabled={busy !== null} />
            </span>
          </Field>
          {switching === 'on' && (
            <form
              className="grid gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (passphrase !== repeat) return setLockFeedback({ ok: false, text: "The passphrases don't match." });
                void setLock(true, passphrase);
              }}
            >
              <div className="grid gap-2 sm:grid-cols-2">
                <Input type="password" placeholder="New passphrase" aria-label="New passphrase" value={passphrase} onChange={(e) => setPassphrase(e.target.value)} />
                <Input type="password" placeholder="Repeat passphrase" aria-label="Repeat passphrase" value={repeat} onChange={(e) => setRepeat(e.target.value)} />
              </div>
              <div className="flex gap-2">
                <Button type="submit" disabled={!passphrase || busy !== null}>
                  {busy === 'lock' ? 'Encrypting…' : 'Lock the key'}
                </Button>
                <Button type="button" variant="outline" onClick={() => setSwitching(null)}>
                  Cancel
                </Button>
              </div>
            </form>
          )}
          {switching === 'off' && (
            <form
              className="grid gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                void setLock(false, passphrase);
              }}
            >
              <Input type="password" placeholder="Current passphrase" aria-label="Current passphrase" value={passphrase} onChange={(e) => setPassphrase(e.target.value)} />
              <div className="flex gap-2">
                <Button type="submit" disabled={!passphrase || busy !== null}>
                  {busy === 'lock' ? 'Unlocking…' : 'Stop locking the key'}
                </Button>
                <Button type="button" variant="outline" onClick={() => setSwitching(null)}>
                  Cancel
                </Button>
              </div>
            </form>
          )}
          <FeedbackLine feedback={lockFeedback} />
        </div>

        <form onSubmit={save} className="grid gap-3">
          <Field id="api-key" label={status.saved ? 'Replace API key' : 'API key'}>
            <Input
              id="api-key"
              type="password"
              autoComplete="off"
              spellCheck={false}
              placeholder="sk-ant-…"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
            />
          </Field>
          {locking && !switching && (
            <Field
              id="passphrase"
              label="Passphrase"
              hint={
                status.saved
                  ? 'Your passphrase. It encrypts a replacement key, and unlocks or tests the key while it is locked.'
                  : "Choose your own. It encrypts the key when you save it, and you'll need it to unlock the key after the browser restarts."
              }
            >
              <Input id="passphrase" type="password" value={passphrase} onChange={(e) => setPassphrase(e.target.value)} />
            </Field>
          )}
          {locking && !status.saved && (
            <Field id="repeat-passphrase" label="Repeat passphrase">
              <Input id="repeat-passphrase" type="password" value={repeat} onChange={(e) => setRepeat(e.target.value)} />
            </Field>
          )}
          {mismatch && <p className="text-bad-ink text-xs">The passphrases don't match.</p>}
          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" disabled={!apiKey.trim() || (locking && !passphrase) || mismatch || busy !== null}>
              {busy === 'save' ? (locking ? 'Encrypting…' : 'Saving…') : 'Save key'}
            </Button>
            <Button type="button" variant="outline" onClick={test} disabled={!status.saved || busy !== null}>
              {busy === 'test' ? 'Testing…' : 'Test key'}
            </Button>
            {status.saved && status.locking && (
              <Button type="button" variant="outline" onClick={toggleLock} disabled={busy !== null}>
                {status.unlocked ? <LockIcon /> : <LockOpenIcon />}
                {status.unlocked ? 'Lock' : busy === 'unlock' ? 'Unlocking…' : 'Unlock'}
              </Button>
            )}
          </div>
          <FeedbackLine feedback={saveFeedback} />
          <FeedbackLine feedback={testFeedback} />
        </form>
      </CardContent>
      {status.saved && (
        <CardFooter className="flex flex-col items-stretch gap-5 border-t pt-6">
          {status.locking && (
            <>
              <ChangePassphrase refresh={refresh} />
              <Separator />
            </>
          )}
          <RemoveKey refresh={refresh} />
        </CardFooter>
      )}
    </Card>
  );
}

function ChangePassphrase({ refresh }: { refresh: () => void }) {
  const [oldPass, setOldPass] = useState('');
  const [newPass, setNewPass] = useState('');
  const [confirm, setConfirm] = useState('');
  const [feedback, setFeedback] = useState<Feedback>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (newPass !== confirm) {
      setFeedback({ ok: false, text: "The new passphrases don't match." });
      return;
    }
    setBusy(true);
    const res = await rpc({ type: 'change-passphrase', oldPassphrase: oldPass, newPassphrase: newPass });
    setBusy(false);
    setFeedback(res.ok ? { ok: true, text: 'Passphrase changed.' } : { ok: false, text: res.error });
    if (res.ok) {
      setOldPass('');
      setNewPass('');
      setConfirm('');
    }
    refresh();
  };

  return (
    <form onSubmit={submit} className="grid gap-3">
      <h3 className="font-medium text-base">Change passphrase</h3>
      <div className="grid gap-2 sm:grid-cols-3">
        <Input type="password" placeholder="Current passphrase" value={oldPass} onChange={(e) => setOldPass(e.target.value)} />
        <Input type="password" placeholder="New passphrase" value={newPass} onChange={(e) => setNewPass(e.target.value)} />
        <Input type="password" placeholder="Repeat new passphrase" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
      </div>
      <div className="flex items-center gap-3">
        <Button type="submit" variant="outline" disabled={!oldPass || !newPass || busy}>
          {busy ? 'Re-encrypting…' : 'Change passphrase'}
        </Button>
        <FeedbackLine feedback={feedback} />
      </div>
    </form>
  );
}

function RemoveKey({ refresh }: { refresh: () => void }) {
  return (
    <div className="flex items-center justify-between gap-4">
      <div>
        <h3 className="font-medium text-base">Remove key</h3>
        <p className="text-ink-3 text-xs">Deletes the saved key from this browser.</p>
      </div>
      <Dialog>
        <DialogTrigger asChild>
          <Button variant="destructive">Remove key</Button>
        </DialogTrigger>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Remove the API key?</DialogTitle>
            <DialogDescription>Hermod won't work until you add a key again.</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="outline">Cancel</Button>
            </DialogClose>
            <DialogClose asChild>
              <Button
                variant="destructive"
                onClick={async () => {
                  await rpc({ type: 'remove-key' });
                  refresh();
                }}
              >
                Remove
              </Button>
            </DialogClose>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function ModeCard({ settings }: { settings: Settings }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Mode</CardTitle>
        <CardDescription>When Hermod asks before acting. The same choice as the mode below the prompt.</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-3 sm:grid-cols-2">
        <Field id="mode" label="Mode" hint={APPROVAL_MODE_OPTIONS.find((o) => o.value === settings.approvalMode)?.description}>
          <Select value={settings.approvalMode} onValueChange={(v) => void updateSettings({ approvalMode: v as Settings['approvalMode'] })}>
            <SelectTrigger id="mode" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {APPROVAL_MODE_OPTIONS.map((o) => (
                <SelectItem key={o.value} value={o.value} className={o.danger ? 'text-bad-ink' : undefined}>
                  {o.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <Field id="auto-resume" label="Resume interrupted commands" hint="When the browser or Hermod restarts mid-command, carry on with the steps left, by itself.">
          <span className="flex h-[var(--control-h)] items-center">
            <Switch id="auto-resume" checked={settings.autoResume} onCheckedChange={(autoResume) => void updateSettings({ autoResume })} />
          </span>
        </Field>
        <Field
          id="real-input"
          label="Real mouse and keyboard"
          hint="Acts in pages through Chrome's debugger, so sites see real clicks, key presses and shortcuts, and Hermod can answer their pop-up dialogs. Chrome shows a “started debugging this browser” bar while Hermod acts. Off: Hermod simulates input, which some sites ignore."
        >
          <span className="flex h-[var(--control-h)] items-center">
            <Switch id="real-input" checked={settings.realInput} onCheckedChange={(realInput) => void updateSettings({ realInput })} />
          </span>
        </Field>
      </CardContent>
    </Card>
  );
}

function ModelCard({ settings }: { settings: Settings }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Model</CardTitle>
        <CardDescription>Haiku is fast and cheap and handles clear commands. Switch to Sonnet for fuzzier requests.</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-3 sm:grid-cols-2">
        <Field id="model" label="Model">
          <Select value={settings.model} onValueChange={(model) => void updateSettings({ model })}>
            <SelectTrigger id="model" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {MODELS.map((m) => (
                <SelectItem key={m.id} value={m.id}>
                  {m.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <Field id="effort" label="Thinking effort" hint={EFFORT_OPTIONS.find((o) => o.value === settings.effort)?.description}>
          <Select value={settings.effort} onValueChange={(effort) => void updateSettings({ effort: effort as Effort })}>
            <SelectTrigger id="effort" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {EFFORT_OPTIONS.map((o) => (
                <SelectItem key={o.value} value={o.value}>
                  {o.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <Field
          id="cache"
          label="Prompt cache lifetime"
          hint={
            settings.cacheTtl === '1h'
              ? 'Cache survives an hour between commands. Writing it costs 2× instead of 1.25×.'
              : 'Cheapest when you send commands within 5 minutes of each other.'
          }
        >
          <Select value={settings.cacheTtl} onValueChange={(cacheTtl) => void updateSettings({ cacheTtl: cacheTtl as CacheTtl })}>
            <SelectTrigger id="cache" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="5m">5 minutes</SelectItem>
              <SelectItem value="1h">1 hour</SelectItem>
            </SelectContent>
          </Select>
        </Field>
        <Field id="max-cost" label="Spend limit per command" hint="Web tasks included. Near the limit, Hermod stops and says what is left.">
          <Select value={String(settings.maxCostUsd)} onValueChange={(v) => void updateSettings({ maxCostUsd: Number(v) })}>
            <SelectTrigger id="max-cost" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {COST_LIMIT_OPTIONS.map((usd) => (
                <SelectItem key={usd} value={String(usd)}>
                  ${usd.toFixed(2)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
      </CardContent>
    </Card>
  );
}

function Key({ shortcut }: { shortcut: string | undefined }) {
  if (!shortcut) return <span className="text-ink-3">not set</span>;
  return <kbd className="rounded-[6px] border border-line bg-surface-alt px-1.5 py-0.5 font-mono text-xs">{shortcut}</kbd>;
}

function ShortcutCard() {
  const [shortcuts, setShortcuts] = useState<Record<string, string>>({});
  useEffect(() => {
    void browser.commands.getAll().then((cmds) => setShortcuts(Object.fromEntries(cmds.map((c) => [c.name ?? '', c.shortcut ?? '']))));
  }, []);
  return (
    <Card>
      <CardHeader>
        <CardTitle>Keyboard shortcuts</CardTitle>
        <CardDescription>Two ways to open Hermod from the keyboard; keep whichever suits your browser. Change them on the extension shortcuts page.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h3 className="font-medium text-base">Popup</h3>
            <p className="text-ink-3 text-xs">The toolbar popup, opened by the browser. In Vivaldi it can open in another window.</p>
          </div>
          <Key shortcut={shortcuts[POPUP_COMMAND]} />
        </div>
        <Separator />
        <div className="flex items-start justify-between gap-4">
          <div>
            <h3 className="font-medium text-base">Over the window in use</h3>
            <p className="text-ink-3 text-xs">
              A Hermod window at the top right of the window you're in, closing when you click into another one, like the popup.
            </p>
          </div>
          <Key shortcut={shortcuts[OPEN_COMMAND]} />
        </div>
        <Button variant="outline" className="self-start" onClick={() => void browser.tabs.create({ url: 'chrome://extensions/shortcuts' })}>
          Open extension shortcuts
        </Button>
      </CardContent>
    </Card>
  );
}

function ClearThreads({
  which,
  count,
  onCleared,
}: {
  which: 'all' | 'stale';
  /** How many threads this would clear. */
  count: number;
  onCleared: (feedback: Feedback) => void;
}) {
  const all = which === 'all';
  const title = all ? 'Clear all threads' : 'Clear stale threads';
  const what = `${count} thread${count === 1 ? '' : 's'}`;
  return (
    <div className="flex items-center justify-between gap-4">
      <div>
        <h3 className="font-medium text-base">{title}</h3>
        <p className="text-ink-3 text-xs">
          {all ? 'Deletes every saved thread.' : "Deletes every thread not started today, so only today's are kept."}
        </p>
      </div>
      <Dialog>
        <DialogTrigger asChild>
          <Button variant={all ? 'destructive' : 'outline'} disabled={count === 0}>
            {title}
          </Button>
        </DialogTrigger>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete {what}?</DialogTitle>
            <DialogDescription>
              {all ? 'Every saved thread' : "Every thread from before today"} is deleted for good. A thread with a command still running is kept.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="outline">Cancel</Button>
            </DialogClose>
            <DialogClose asChild>
              <Button
                variant="destructive"
                onClick={async () => {
                  const res = await rpc({ type: 'clear-threads', which }).catch((err: unknown) => ({ ok: false as const, error: String(err) }));
                  if (!res.ok) return onCleared({ ok: false, text: `Couldn't clear threads: ${res.error}` });
                  const cleared = res.cleared ?? 0;
                  const kept = res.keptRunning ? ` Kept ${res.keptRunning} with a command running.` : '';
                  onCleared({ ok: true, text: `Deleted ${cleared} thread${cleared === 1 ? '' : 's'}.${kept}` });
                }}
              >
                Delete
              </Button>
            </DialogClose>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function ThreadsCard() {
  const [threads, setThreads] = useState<ThreadSummary[] | null>(null);
  const [feedback, setFeedback] = useState<Feedback>(null);

  const load = useCallback(() => {
    void rpc({ type: 'list-threads' }).then((res) => setThreads(res.ok ? (res.threads ?? []) : []));
  }, []);
  useEffect(load, [load]);

  const startOfToday = new Date().setHours(0, 0, 0, 0);
  const stale = threads?.filter((t) => t.createdAt < startOfToday).length ?? 0;
  const onCleared = (result: Feedback) => {
    setFeedback(result);
    load();
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Threads</CardTitle>
        <CardDescription>
          Threads are saved in this browser.{' '}
          {threads && `You have ${threads.length} thread${threads.length === 1 ? '' : 's'}, ${stale} from before today.`}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-5">
        <ClearThreads which="stale" count={stale} onCleared={onCleared} />
        <Separator />
        <ClearThreads which="all" count={threads?.length ?? 0} onCleared={onCleared} />
        <FeedbackLine feedback={feedback} />
      </CardContent>
    </Card>
  );
}

function MemoryCard() {
  const [preferences, setPreferences] = useState<Preference[] | null>(null);
  const load = useCallback(() => void listPreferences().then(setPreferences), []);
  useEffect(load, [load]);
  return (
    <Card>
      <CardHeader>
        <CardTitle>What Hermod remembers</CardTitle>
        <CardDescription>
          Things you asked Hermod to remember ("remember that…"). Each is saved only after you approve it, and goes with every command.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-2">
        {preferences?.length ? (
          preferences.map((p) => (
            <div key={p.id} className="flex items-start justify-between gap-3 text-sm">
              <span className="text-ink">{p.text}</span>
              <Button size="sm" variant="ghost" onClick={() => void deletePreference(p.id).then(load)}>
                Forget
              </Button>
            </div>
          ))
        ) : (
          <p className="text-ink-3 text-sm">Nothing yet.</p>
        )}
      </CardContent>
    </Card>
  );
}

function ReportsCard() {
  const [reports, setReports] = useState<FailureReport[] | null>(null);
  const load = useCallback(() => void listFailures().then(setReports), []);
  useEffect(load, [load]);
  const exportAll = () => {
    const stubs = scenarioStubs(reports ?? []);
    const text = stubs.map((s) => `# ---- ${s.file}\n${s.yaml}`).join('\n');
    const url = URL.createObjectURL(new Blob([text], { type: 'text/yaml' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'hermod-scenarios.yaml';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };
  return (
    <Card>
      <CardHeader>
        <CardTitle>Reported commands</CardTitle>
        <CardDescription>
          Commands you marked "didn't do what I asked". Export them as test scenarios for Hermod's eval suite; each file goes in evals/scenarios/ once its checks are filled in.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-2">
        {reports?.length ? (
          reports.map((r) => (
            <div key={r.id} className="flex items-start justify-between gap-3 text-sm">
              <span className="min-w-0">
                <span className="block truncate text-ink">{r.turn.command}</span>
                {r.note && <span className="block text-ink-3 text-xs">{r.note}</span>}
              </span>
              <Button size="sm" variant="ghost" onClick={() => void deleteFailure(r.id).then(load)}>
                Delete
              </Button>
            </div>
          ))
        ) : (
          <p className="text-ink-3 text-sm">None yet.</p>
        )}
      </CardContent>
      {!!reports?.length && (
        <CardFooter>
          <Button size="sm" variant="outline" onClick={exportAll}>
            Export as scenarios
          </Button>
        </CardFooter>
      )}
    </Card>
  );
}

function PageAccessCard() {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Page access</CardTitle>
        <CardDescription>
          Hermod has access to all sites so it can read a page's text or links when you ask (for example "which of these tabs
          mentions pricing?"). It only reads a page when a command needs it, never in the background, and page content is sent
          to Claude only for that command. Browser-internal pages (chrome://, vivaldi://, edge://) and extension stores can't be read.
        </CardDescription>
      </CardHeader>
    </Card>
  );
}

export default function App() {
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS);
  const [status, setStatus] = useState<KeyStatus | null>(null);

  const refresh = useCallback(() => {
    void getKeyStatus().then(setStatus);
    void getSettings().then(setSettings);
  }, []);

  useEffect(() => {
    refresh();
    const off = onSettingsChanged(setSettings);
    // Follow the key's status changed elsewhere: unlocked this session (session), or saved, locked or removed (local).
    const onSession = (changes: Record<string, unknown>, area: string) =>
      (area === 'session' || (area === 'local' && KEY_STORAGE_KEYS.some((k) => k in changes))) && void getKeyStatus().then(setStatus);
    browser.storage.onChanged.addListener(onSession);
    return () => {
      off();
      browser.storage.onChanged.removeListener(onSession);
    };
  }, [refresh]);

  return (
    <div className="min-h-screen bg-ground">
      <main className="mx-auto flex max-w-3xl flex-col gap-3 px-4 py-10">
        <header className="mb-2 flex items-center gap-3">
          <img src="/icon/128.png" alt="" width={56} height={56} className="size-14 shrink-0 rounded-xl" />
          <div>
            <h1 className="font-display font-semibold text-4xl text-ink tracking-tight">Hermod Agent</h1>
            <p className="mt-1 max-w-2xl text-[12px] text-ink-3 leading-4">Settings and API keys for the Hermod browser agent.</p>
          </div>
        </header>

        {status && <KeyCard status={status} refresh={refresh} />}
        <ModeCard settings={settings} />
        <ModelCard settings={settings} />
        <ShortcutCard />
        <ThreadsCard />
        <MemoryCard />
        <ReportsCard />
        <PageAccessCard />
      </main>
    </div>
  );
}
