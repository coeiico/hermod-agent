import { beforeEach, describe, expect, it } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import * as keystore from './keystore';
import { WrongPassphraseError } from './vault';

describe('keystore', () => {
  beforeEach(() => fakeBrowser.reset());

  it('stores a key without a passphrase unlocked by default, usable with nothing to unlock', async () => {
    await keystore.saveKey(' sk-ant-1 ');
    expect(await keystore.keyState()).toEqual({ saved: true, locking: false, unlocked: true });
    expect(await keystore.getUnlockedKey()).toBe('sk-ant-1');
    await expect(keystore.lock()).rejects.toThrow(/not locked/);
  });

  it('locks a key with a passphrase, forgets it on lock and gets it back on unlock', async () => {
    await keystore.saveKey('sk-ant-2', 'pass');
    expect(await keystore.keyState()).toEqual({ saved: true, locking: true, unlocked: true });
    await keystore.lock();
    expect(await keystore.keyState()).toEqual({ saved: true, locking: true, unlocked: false });
    expect(await keystore.getUnlockedKey()).toBeUndefined();
    await expect(keystore.unlock('wrong')).rejects.toBeInstanceOf(WrongPassphraseError);
    await keystore.unlock('pass');
    expect(await keystore.getUnlockedKey()).toBe('sk-ant-2');
  });

  it('turns locking on with a new passphrase, and off with the old one while locked', async () => {
    await keystore.saveKey('sk-ant-3');
    await expect(keystore.setLocking(true)).rejects.toThrow(/Choose a passphrase/);
    await keystore.setLocking(true, 'pass');
    await keystore.lock();
    expect((await keystore.keyState()).locking).toBe(true);
    await expect(keystore.setLocking(false)).rejects.toThrow(/Enter your passphrase/);
    await keystore.setLocking(false, 'pass');
    expect(await keystore.keyState()).toEqual({ saved: true, locking: false, unlocked: true });
    expect(await keystore.getUnlockedKey()).toBe('sk-ant-3');
  });

  it('turns locking off without a passphrase while the key is unlocked', async () => {
    await keystore.saveKey('sk-ant-4', 'pass');
    await keystore.setLocking(false);
    expect(await keystore.keyState()).toEqual({ saved: true, locking: false, unlocked: true });
  });

  it('removes the key either way', async () => {
    await keystore.saveKey('sk-ant-5');
    await keystore.removeKey();
    expect(await keystore.keyState()).toEqual({ saved: false, locking: false, unlocked: false });
  });
});
