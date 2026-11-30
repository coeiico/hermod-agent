// Commands the user marked "didn't do what I asked", kept in storage.local so
// they can be exported as eval scenario stubs (evals/scenarios/). That is how
// the eval suite keeps up with real use. Nothing leaves the machine unless the
// user exports it.
import { stringify } from 'yaml';
import type { EarlierTurn } from '@/ai/agents/interactive/browser_command/agent';

export interface FailureReport {
  id: string;
  savedAt: number;
  /** What the user says it should have done. */
  note: string;
  turn: EarlierTurn;
  /** The browser when it was reported (titles and URLs), for the scenario's starting tabs. */
  snapshot: string;
}

const KEY = 'failureReports';
const MAX_REPORTS = 100;

export async function listFailures(): Promise<FailureReport[]> {
  return ((await browser.storage.local.get(KEY))[KEY] as FailureReport[] | undefined) ?? [];
}

export async function saveFailure(report: Omit<FailureReport, 'id' | 'savedAt'>): Promise<FailureReport> {
  const saved: FailureReport = { ...report, id: crypto.randomUUID(), savedAt: Date.now() };
  await browser.storage.local.set({ [KEY]: [...(await listFailures()), saved].slice(-MAX_REPORTS) });
  return saved;
}

export async function deleteFailure(id: string): Promise<void> {
  await browser.storage.local.set({ [KEY]: (await listFailures()).filter((r) => r.id !== id) });
}

/** The windows and tabs in a snapshot's text, as a scenario's setup. */
export function windowsFromSnapshot(snapshot: string): { focused?: boolean; tabs: { url: string; title: string; active?: boolean }[] }[] {
  const windows: { focused?: boolean; tabs: { url: string; title: string; active?: boolean }[] }[] = [];
  for (const line of snapshot.split('\n')) {
    const win = line.match(/^W\d+ (focused )?/);
    if (win) {
      windows.push({ ...(win[1] ? { focused: true } : {}), tabs: [] });
      continue;
    }
    const tab = line.match(/^\s+T\d+ #\d+ (.*?)"(.*)" (\S+)/);
    if (tab && windows.length) {
      const url = /^[a-z]+:\/\//.test(tab[3]!) ? tab[3]! : `https://${tab[3]}`;
      windows.at(-1)!.tabs.push({ url, title: tab[2]!, ...(/\bactive\b/.test(tab[1]!) ? { active: true } : {}) });
    }
  }
  return windows.filter((w) => w.tabs.length);
}

function slug(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 40) || 'command'
  );
}

/** A scenario stub for each report, as YAML files to drop into evals/scenarios/ and finish by hand. */
export function scenarioStubs(reports: readonly FailureReport[]): { file: string; yaml: string }[] {
  return reports.map((r, i) => {
    const id = `real-${slug(r.turn.command)}-${i + 1}`;
    const what = [
      `It ended ${r.turn.status}${r.turn.outcome ? ` (plan: ${r.turn.outcome})` : ''}.`,
      r.turn.actions.length ? `Actions: ${r.turn.actions.map((a) => `${a.tool} → ${a.outcome}`).join('; ')}.` : 'It took no actions.',
      r.turn.answer ? `Answer: ${r.turn.answer}` : '',
    ]
      .filter(Boolean)
      .join(' ');
    const scenario = {
      id,
      tags: ['from_real_use'],
      description: r.note || 'Reported from real use: it did not do what was asked.',
      setup: { windows: windowsFromSnapshot(r.snapshot) },
      commands: [{ text: r.turn.command }],
      expect: { checks: [], notes: `What happened in real use: ${what}\nTODO: add checks for what should be true afterwards.` },
    };
    return { file: `${id}.yaml`, yaml: `# Exported from Hermod's "didn't do what I asked" reports. The starting tabs are the browser when it was reported.\n${stringify(scenario)}` };
  });
}
