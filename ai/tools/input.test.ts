import { describe, expect, it } from 'vitest';
import { parseKeys, type KeyCombo } from './input';

const keys = (combo: string) => parseKeys(combo) as KeyCombo;

describe('parseKeys', () => {
  it('reads named keys, characters and shortcuts', () => {
    expect(keys('Enter')).toMatchObject({ label: 'Enter', modifiers: [], key: { code: 'Enter', keyCode: 13, text: '\r' } });
    expect(keys('j')).toMatchObject({ label: 'j', key: { code: 'KeyJ', keyCode: 74, text: 'j' } });
    expect(keys('/')).toMatchObject({ key: { code: 'Slash', text: '/' } });
    expect(keys('Control+Shift+K')).toMatchObject({ label: 'Control+Shift+K', modifiers: ['Control', 'Shift'], key: { code: 'KeyK' } });
    // A shortcut sends the letter as a keyboard does: lower case unless Shift is held.
    expect(keys('Control+K')).toMatchObject({ label: 'Control+k', key: { key: 'k', code: 'KeyK' } });
    expect(keys('K').key.key).toBe('K');
    expect(keys('F5')).toMatchObject({ key: { code: 'F5', keyCode: 116 } });
  });

  it('takes common aliases and any case', () => {
    expect(keys('ctrl+a').modifiers).toEqual(['Control']);
    expect(keys('Cmd+Enter')).toMatchObject({ label: 'Meta+Enter', modifiers: ['Meta'] });
    expect(keys('esc').key.code).toBe('Escape');
    expect(keys('pagedown').key.code).toBe('PageDown');
    expect(keys('Shift+Tab')).toMatchObject({ label: 'Shift+Tab', modifiers: ['Shift'] });
    expect(keys('Space').key.text).toBe(' ');
  });

  it('presses plus itself with a doubled plus', () => {
    expect(keys('Control++')).toMatchObject({ modifiers: ['Control'], key: { key: '+', code: 'Equal' } });
  });

  it('explains what it cannot read', () => {
    expect(parseKeys('')).toMatch(/Give a key/);
    expect(parseKeys('K+Control')).toMatch(/isn't a modifier/);
    expect(parseKeys('Hyper')).toMatch(/isn't a key Hermod knows/);
    expect(parseKeys('Control+')).toMatch(/empty key/);
  });
});
