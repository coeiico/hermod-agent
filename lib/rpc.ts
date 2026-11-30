// One-off request/response messages from the popup and settings page to the
// background worker. The worker is the only place the API key is decrypted
// or used; these messages carry passphrases in, never the key out.
import type { SlashCommandName } from './slash-commands';
import type { ThreadSummary } from './threads';

export type RpcRequest =
  | { type: 'status' }
  | { type: 'unlock'; passphrase: string }
  | { type: 'lock' }
  /** Locked with `passphrase` when given, else stored unlocked. */
  | { type: 'save-key'; apiKey: string; passphrase?: string }
  /** Turns locking the saved key with a passphrase on or off. */
  | { type: 'set-key-lock'; on: boolean; passphrase?: string }
  | { type: 'change-passphrase'; oldPassphrase: string; newPassphrase: string }
  | { type: 'remove-key' }
  | { type: 'test-key'; passphrase?: string }
  | { type: 'list-threads' }
  /** `stale`: every thread not started today. Threads with a command running are kept. */
  | { type: 'clear-threads'; which: 'all' | 'stale' }
  | { type: 'pop-out' }
  | { type: 'reattach' }
  /** Runs a slash command on the tab the user is looking at; `message` says what happened. */
  | { type: 'slash-command'; name: SlashCommandName }
  /** Saves a finished command the user says didn't do what they asked, for the eval suite. */
  | { type: 'report-failure'; threadId: string; turnId: string; note: string };

export type RpcResponse =
  | {
      ok: true;
      saved?: boolean;
      locking?: boolean;
      unlocked?: boolean;
      models?: string[];
      threads?: ThreadSummary[];
      /** For clear-threads: how many were deleted, and how many were kept because a command is running in them. */
      cleared?: number;
      keptRunning?: number;
      message?: string;
    }
  | { ok: false; error: string };

export interface KeyStatus {
  /** A key is saved. */
  saved: boolean;
  /** It is locked with a passphrase (opt-in in Settings). */
  locking: boolean;
  /** It can be used now. */
  unlocked: boolean;
}

/** The storage.local entries that hold the key (lib/keystore.ts), for pages that follow its status. */
export const KEY_STORAGE_KEYS = ['apiKey', 'apiKeyVault'];

export async function rpc(request: RpcRequest): Promise<RpcResponse> {
  const res = (await browser.runtime.sendMessage(request)) as RpcResponse | undefined;
  // No answer means the worker doesn't handle this request: it is older than
  // the popup, which happens when a new build is loaded without reloading.
  if (!res) throw new Error(`The background worker did not answer "${request.type}". Reload Hermod on the browser's extensions page.`);
  return res;
}

export async function getKeyStatus(): Promise<KeyStatus> {
  const res = await rpc({ type: 'status' });
  if (!res.ok) throw new Error(res.error);
  return {
    saved: res.saved ?? false,
    locking: res.locking ?? false,
    unlocked: res.unlocked ?? false,
  };
}
