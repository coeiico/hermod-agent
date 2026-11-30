// Compares two finished variants tag by tag: success rate, the share of
// scenarios passing every run, cost and median time, plus the scenarios
// whose pass rate moved.
//
//   node evals/compare.mjs baseline v1
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from '../e2e/browser.mjs';

const [a = 'baseline', b = 'v1'] = process.argv.slice(2);
const load = (v) =>
  readFileSync(join(ROOT, '.output/evals', v, 'results.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((r) => r.status !== 'error');
const A = load(a);
const B = load(b);

const rate = (rows) => (rows.length ? rows.filter((r) => r.grade.success).length / rows.length : NaN);
const pct = (x) => (Number.isNaN(x) ? '–' : `${Math.round(100 * x)}%`);
const median = (xs) => {
  const s = xs.filter((x) => typeof x === 'number').sort((p, q) => p - q);
  return s.length ? s[Math.floor(s.length / 2)] : NaN;
};
const mean = (xs) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : NaN);

const tags = [...new Set([...A, ...B].map((r) => r.tags[0]))].sort();
const lines = [`| Tag | ${a} | ${b} | Cost/case ${a} → ${b} | Median s ${a} → ${b} |`, '| --- | --- | --- | --- | --- |'];
for (const tag of [...tags, 'all']) {
  const ra = tag === 'all' ? A : A.filter((r) => r.tags[0] === tag);
  const rb = tag === 'all' ? B : B.filter((r) => r.tags[0] === tag);
  lines.push(
    `| ${tag} | ${pct(rate(ra))} (${ra.length}) | ${pct(rate(rb))} (${rb.length}) | $${mean(ra.map((r) => r.cost_usd ?? 0)).toFixed(4)} → $${mean(rb.map((r) => r.cost_usd ?? 0)).toFixed(4)} | ${median(ra.map((r) => r.latency_s)).toFixed(1)} → ${median(rb.map((r) => r.latency_s)).toFixed(1)} |`,
  );
}
console.log(lines.join('\n'));

const ids = [...new Set([...A, ...B].map((r) => r.prompt_id))].sort();
const moved = [];
for (const id of ids) {
  const ra = rate(A.filter((r) => r.prompt_id === id));
  const rb = rate(B.filter((r) => r.prompt_id === id));
  if (!Number.isNaN(ra) && !Number.isNaN(rb) && Math.abs(ra - rb) >= 0.34) moved.push(`- ${id}: ${pct(ra)} → ${pct(rb)}`);
  if (Number.isNaN(ra) && !Number.isNaN(rb)) moved.push(`- ${id}: new, ${pct(rb)}`);
}
console.log(`\nScenarios that moved:\n${moved.join('\n') || '- none'}`);
