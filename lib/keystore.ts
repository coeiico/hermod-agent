// Background-worker only. The key is stored one of two ways, and the way it is
// stored is the lock setting:
//
// - Unlocked storage (the default): the key as-is in storage.local, like any
//   extension's settings. Nothing to unlock; it works after a restart.
// - Locked with a passphrase (opt-in in Settings): an encrypted vault in
//   storage.local, and the decrypted key only in storage.session (memory,
//   cleared when the browser closes or the user locks it).
//
// The key is never logged and never sent to content scripts or pages.
import { decryptVault, encryptSecret, type Vault } from './vault';

const VAULT_KEY = 'apiKeyVault';
const PLAIN_KEY = 'apiKey';
const SESSION_KEY = 'unlockedApiKey';

export async function initKeystore(): Promise<void> {
  // Default is already TRUSTED_CONTEXTS (extension pages only, no content
  // scripts); set it explicitly so a future change can't widen it by accident.
  await browser.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
}

async function stored(): Promise<{ vault?: Vault; plain?: string }> {
  const got = await browser.storage.local.get([VAULT_KEY, PLAIN_KEY]);
  return { vault: got[VAULT_KEY] as Vault | undefined, plain: got[PLAIN_KEY] as string | undefined };
}

export interface KeyState {
  /** A key is saved, either way. */
  saved: boolean;
  /** It is locked with a passphrase. */
  locking: boolean;
  /** It can be used now: stored unlocked, or unlocked this session. */
  unlocked: boolean;
}

export async function keyState(): Promise<KeyState> {
  const { vault, plain } = await stored();
  return { saved: !!(vault || plain), locking: !!vault, unlocked: (await getUnlockedKey()) !== undefined };
}

export async function getUnlockedKey(): Promise<string | undefined> {
  const session = (await browser.storage.session.get(SESSION_KEY))[SESSION_KEY] as string | undefined;
  return session ?? (await stored()).plain;
}

/** Saves the key: locked with `passphrase` when given, else stored unlocked. */
export async function saveKey(apiKey: string, passphrase?: string): Promise<void> {
  const trimmed = apiKey.trim();
  if (!trimmed) throw new Error('Paste an API key first.');
  if (passphrase !== undefined) {
    if (!passphrase) throw new Error('Passphrase cannot be empty.');
    await browser.storage.local.set({ [VAULT_KEY]: await encryptSecret(trimmed, passphrase) });
    await browser.storage.local.remove(PLAIN_KEY);
    await browser.storage.session.set({ [SESSION_KEY]: trimmed });
  } else {
    await browser.storage.local.set({ [PLAIN_KEY]: trimmed });
    await browser.storage.local.remove(VAULT_KEY);
    await browser.storage.session.remove(SESSION_KEY);
  }
}

/** Decrypts with the passphrase. Throws WrongPassphraseError on a bad passphrase. */
export async function decryptWith(passphrase: string): Promise<string> {
  const { vault } = await stored();
  if (!vault) throw new Error('The key is not locked with a passphrase.');
  return decryptVault(vault, passphrase);
}

export async function unlock(passphrase: string): Promise<void> {
  const apiKey = await decryptWith(passphrase);
  await browser.storage.session.set({ [SESSION_KEY]: apiKey });
}

export async function lock(): Promise<void> {
  if (!(await stored()).vault) throw new Error('The key is not locked with a passphrase. Turn on locking in Settings first.');
  await browser.storage.session.remove(SESSION_KEY);
}

/**
 * Turns locking on (encrypting the saved key with `passphrase`) or off
 * (storing it unlocked; a locked key needs its passphrase, unless it is
 * unlocked this session).
 */
export async function setLocking(on: boolean, passphrase?: string): Promise<void> {
  const { vault, plain } = await stored();
  if (!vault && !plain) throw new Error('No API key saved yet.');
  if (on) {
    if (vault) return;
    if (!passphrase) throw new Error('Choose a passphrase to lock the key with.');
    await saveKey(plain!, passphrase);
    return;
  }
  if (!vault) return;
  const apiKey = (await getUnlockedKey()) ?? (passphrase ? await decryptWith(passphrase) : undefined);
  if (!apiKey) throw new Error('Enter your passphrase to stop locking the key.');
  await saveKey(apiKey);
}

export async function changePassphrase(oldPassphrase: string, newPassphrase: string): Promise<void> {
  if (!newPassphrase) throw new Error('New passphrase cannot be empty.');
  const apiKey = await decryptWith(oldPassphrase);
  await saveKey(apiKey, newPassphrase);
}

export async function removeKey(): Promise<void> {
  await browser.storage.local.remove([VAULT_KEY, PLAIN_KEY]);
  await browser.storage.session.remove(SESSION_KEY);
}
