import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import { scenarioStubs, windowsFromSnapshot } from './failures';

const SNAPSHOT = `Now: Mon 30 Nov 2026, 14:02
Focus: window W12, active tab T301, highlighted tabs none
W12 focused normal 1920x1040@0,0 (2 tabs)
  T301 #0 active "Fix flaky test · Pull Request #88" github.com/acme/api/pull/88 just now
  T302 #1 pinned "Inbox (3)" mail.google.com/mail/u/0/ 1h ago
W15 normal 1280x900@1920,0 (1 tab)
  T410 #0 "acme/api: Issues" github.com/acme/api/issues 20m ago`;

describe('failure reports', () => {
  it('reads the windows and tabs out of a snapshot', () => {
    expect(windowsFromSnapshot(SNAPSHOT)).toEqual([
      {
        focused: true,
        tabs: [
          { url: 'https://github.com/acme/api/pull/88', title: 'Fix flaky test · Pull Request #88', active: true },
          { url: 'https://mail.google.com/mail/u/0/', title: 'Inbox (3)' },
        ],
      },
      { tabs: [{ url: 'https://github.com/acme/api/issues', title: 'acme/api: Issues' }] },
    ]);
  });

  it('exports a scenario stub the eval loader can read', () => {
    const [stub] = scenarioStubs([
      {
        id: 'r1',
        savedAt: 0,
        note: 'It only closed one of the tabs.',
        snapshot: SNAPSHOT,
        turn: { command: 'Close the GitHub tabs!', startedAt: 0, status: 'done', actions: [{ tool: 'close_tabs', input: { tabIds: [301] }, outcome: 'ok' }], answer: 'Closed it.' },
      },
    ]);
    expect(stub!.file).toBe('real-close-the-github-tabs-1.yaml');
    const scenario = parse(stub!.yaml);
    expect(scenario).toMatchObject({ id: 'real-close-the-github-tabs-1', tags: ['from_real_use'], commands: [{ text: 'Close the GitHub tabs!' }], expect: { checks: [] } });
    expect(scenario.setup.windows).toHaveLength(2);
    expect(scenario.expect.notes).toContain('close_tabs → ok');
  });
});
