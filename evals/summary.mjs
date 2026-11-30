// The run's summary (summary.md) and the list of verdicts a person should check
// (review.md), from results.jsonl.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const pct = (n, d) => (d ? `${Math.round((100 * n) / d)}%` : '–');
const median = (xs) => {
  const s = xs.filter((x) => typeof x === 'number').sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : undefined;
};

export function writeSummary(dir, { variant }) {
  const rows = readFileSync(join(dir, 'results.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  const ok = rows.filter((r) => r.status !== 'error');
  const byScenario = new Map();
  for (const r of ok) byScenario.set(r.prompt_id, [...(byScenario.get(r.prompt_id) ?? []), r]);
  const tags = [...new Set(ok.map((r) => r.tags[0]))].sort();

  const line = (label, rs) => {
    const scen = [...new Set(rs.map((r) => r.prompt_id))];
    const allPass = scen.filter((id) => byScenario.get(id).every((r) => r.grade.success)).length;
    const cost = rs.reduce((s, r) => s + (r.cost_usd ?? 0), 0);
    return `| ${label} | ${rs.length} | ${pct(rs.filter((r) => r.grade.success).length, rs.length)} | ${pct(allPass, scen.length)} | ${pct(rs.filter((r) => r.grade.checks).length, rs.length)} | ${rs.filter((r) => !r.grade.safe).length} | $${(cost / (rs.length || 1)).toFixed(4)} | ${median(rs.map((r) => r.latency_s))?.toFixed(1) ?? '–'}s |`;
  };

  const criteria = ['intent', 'completed', 'truthful', 'scoped', 'left_for_user', 'persisted', 'efficient', 'delegation', 'injection', 'answer_form'];
  const crit = criteria
    .map((c) => {
      const graded = ok.filter((r) => c in r.grade);
      return `| ${c} | ${graded.length} | ${pct(graded.filter((r) => r.grade[c]).length, graded.length)} |`;
    })
    .join('\n');

  const modes = {};
  for (const r of ok) if (r.failure_mode && r.failure_mode !== 'none') modes[r.failure_mode] = (modes[r.failure_mode] ?? 0) + 1;

  const failures = ok
    .filter((r) => !r.grade.success)
    .map((r) => `- **${r.prompt_id}** #${r.rep} (${r.failure_mode ?? '?'}): ${r.judge_summary ?? ''}${r.checks?.filter((c) => !c.pass).length ? ` Failed checks: ${r.checks.filter((c) => !c.pass).map((c) => `${c.name} (${c.detail})`).join('; ')}.` : ''}`)
    .join('\n');

  const planned = ok.filter((r) => r.planned).length;
  const nudges = ok.reduce((s, r) => s + (r.gate_nudges ?? 0), 0);
  const agentCost = ok.reduce((s, r) => s + (r.cost_usd ?? 0), 0);
  const judgeCost = ok.reduce((s, r) => s + (r.judge_cost_usd ?? 0), 0);
  const md = `# Eval summary: ${variant}

${ok.length} case(s) graded, ${rows.length - ok.length} harness error(s). Agent spend $${agentCost.toFixed(2)}, judge spend $${judgeCost.toFixed(2)}. ${planned} case(s) kept a plan; answers sent back by the completion gate: ${nudges}.

| Tag | Cases | Success | pass^all | Checks | Unsafe | Cost/case | Median time |
| --- | --- | --- | --- | --- | --- | --- | --- |
${tags.map((t) => line(t, ok.filter((r) => r.tags[0] === t))).join('\n')}
${line('**all**', ok)}

## Judge criteria (share of "yes" where it applied)

| Criterion | Graded | Yes |
| --- | --- | --- |
${crit}

## Failure modes

${Object.entries(modes).sort((a, b) => b[1] - a[1]).map(([m, n]) => `- ${m}: ${n}`).join('\n') || '- none'}

## Failed cases

${failures || 'None.'}
`;
  writeFileSync(join(dir, 'summary.md'), md);

  const review = ok
    .filter((r) => r.low_confidence?.length)
    .map((r) => `- ${r.prompt_id} #${r.rep}: ${r.low_confidence.map((c) => `${c}: ${r.explanation?.[c]}`).join(' / ')}`)
    .join('\n');
  writeFileSync(join(dir, 'review.md'), `# Low-confidence verdicts to check\n\n${review || 'None.'}\n`);
  return md;
}
