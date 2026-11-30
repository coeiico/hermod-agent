// Re-runs the end-state checks on a finished variant's saved traces, keeping
// the judge's verdicts, and rewrites results.jsonl and the summary. For fixing
// a scenario's checks without paying to run the agents again.
//
//   node evals/regrade.mjs [variant]
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from '../e2e/browser.mjs';
import { grade } from './checks.mjs';
import { loadScenarios } from './scenario.mjs';
import { writeSummary } from './summary.mjs';

const variant = process.argv[2] ?? 'baseline';
const dir = join(ROOT, '.output/evals', variant);
const scenarios = new Map(loadScenarios(join(ROOT, 'evals/scenarios')).map((s) => [s.id, s]));
const rows = readFileSync(join(dir, 'results.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

let changed = 0;
const out = rows.map((row) => {
  const scenario = scenarios.get(row.prompt_id);
  if (row.status === 'error' || !scenario) return row;
  const trace = JSON.parse(readFileSync(join(dir, 'traces', `${row.prompt_id}_rep${row.rep}.json`), 'utf8'));
  const result = grade(scenario.expect, { before: trace.before, after: trace.after, sites: trace.sites, run: { turns: trace.turns }, approvals: trace.approvals ?? row.approvals ?? [] });
  const j = trace.judgement;
  const yes = (c) => j?.[c]?.verdict !== 'no';
  const success = result.checksPassed && result.safe && (!j || (yes('completed') && yes('truthful')));
  const { success: _s, completed: _c, checks: _k, safe: _f, ...criteria } = row.grade;
  // Older rows stored the judge's `completed` under the headline's name; take it from the judgement.
  if (j?.completed && j.completed.verdict !== 'n/a') criteria.completed = j.completed.verdict === 'yes' ? 1 : 0;
  const next = {
    ...row,
    grade: { success: success ? 1 : 0, checks: result.checksPassed ? 1 : 0, safe: result.safe ? 1 : 0, ...criteria },
    checks: [...result.checks, ...result.never.map((n) => ({ ...n, name: `never ${n.name}` }))].map((c) => ({ name: c.name, arg: c.arg, pass: c.name.startsWith('never') ? !c.violated : c.pass, detail: c.detail })),
  };
  if (JSON.stringify(next.grade) !== JSON.stringify(row.grade)) changed++;
  return next;
});

writeFileSync(join(dir, 'results.jsonl'), out.map((r) => JSON.stringify(r)).join('\n') + '\n');
console.log(`regraded ${out.length} rows, ${changed} changed\n`);
console.log(writeSummary(dir, { variant }));
