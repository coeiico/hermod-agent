// Runs the eval scenarios against the built extension with the real Claude API
// and grades them: end-state checks, then the Opus judge. Results go to
// .output/evals/<variant>/ in the claude-api skill's eval layout
// (results.jsonl, traces/<id>_rep<k>.json), with a summary and a review list.
//
//   npm run evals -- [--only id,tag] [--reps 3] [--variant baseline]
//                    [--concurrency 2] [--budget 30] [--no-judge] [--fresh]
//                    [--model claude-sonnet-5-5] [--effort medium]   (the main agent's, for every scenario)
//
// The key is CLAUDE_API_KEY from .env (git-ignored). A run spends real money;
// it stops starting cases once agent and judge spend reach --budget (USD).
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { requireBuild, ROOT } from '../e2e/browser.mjs';
import { runCase } from './case.mjs';
import { createJudgeClient, CRITERIA, judge, JUDGE_MODEL } from './judge.mjs';
import { loadScenarios } from './scenario.mjs';
import { renderTrace, traceTurns } from './trace.mjs';
import { writeSummary } from './summary.mjs';

const { values: opts } = parseArgs({
  options: {
    only: { type: 'string' },
    model: { type: 'string' },
    effort: { type: 'string' },
    reps: { type: 'string', default: '3' },
    variant: { type: 'string', default: 'baseline' },
    concurrency: { type: 'string', default: '2' },
    budget: { type: 'string', default: '30' },
    'no-judge': { type: 'boolean', default: false },
    fresh: { type: 'boolean', default: false },
  },
});

const log = (...a) => console.log('[evals]', ...a);

function readKey() {
  const file = join(ROOT, '.env');
  const line = existsSync(file) && readFileSync(file, 'utf8').split('\n').find((l) => /^\s*CLAUDE_API_KEY\s*=/.test(l));
  const key = line ? line.split('=').slice(1).join('=').trim().replace(/^['"]|['"]$/g, '') : process.env.CLAUDE_API_KEY;
  if (!key) {
    console.error('No CLAUDE_API_KEY in .env or the environment.');
    process.exit(1);
  }
  return key;
}

requireBuild('evals');
const apiKey = readKey();
const reps = Number(opts.reps);
const budget = Number(opts.budget);
const concurrency = Number(opts.concurrency);
if (!/^(baseline|v\d+)$/.test(opts.variant)) {
  console.error('--variant must be baseline or v<N> (v1, v2, …).');
  process.exit(1);
}

let scenarios = loadScenarios(join(ROOT, 'evals/scenarios'));
if (opts.only) {
  const wanted = opts.only.split(',').map((s) => s.trim());
  scenarios = scenarios.filter((s) => wanted.includes(s.id) || s.tags.some((t) => wanted.includes(t)));
}
if (!scenarios.length) {
  console.error('No scenarios match.');
  process.exit(1);
}

const OUT = join(ROOT, '.output/evals', opts.variant);
if (opts.fresh) rmSync(OUT, { recursive: true, force: true });
mkdirSync(join(OUT, 'traces'), { recursive: true });
const resultsFile = join(OUT, 'results.jsonl');
const done = new Set(
  existsSync(resultsFile)
    ? readFileSync(resultsFile, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
        .map((r) => `${r.prompt_id}#${r.rep}`)
    : [],
);

const jobs = [];
for (let rep = 0; rep < reps; rep++) for (const s of scenarios) if (!done.has(`${s.id}#${rep}`)) jobs.push({ scenario: s, rep });
log(`${jobs.length} case(s) to run (${scenarios.length} scenarios × ${reps} reps, ${done.size} already done), budget $${budget}`);

const judgeClient = createJudgeClient(apiKey);
let spent = 0;
let stoppedForBudget = false;

async function runJob({ scenario, rep }) {
  const id = `${scenario.id}#${rep}`;
  const started = Date.now();
  let row;
  try {
    const out = await runCase(scenario, { apiKey, log, model: opts.model, effort: opts.effort });
    spent += out.cost;
    const trace = renderTrace(out.run.turns, { approvals: out.approvals, questions: out.questions });
    let judged;
    if (!opts['no-judge']) {
      try {
        judged = await judge(judgeClient, { scenario, before: out.before, after: out.after, sites: out.sites, trace, grade: out.grade });
        spent += judged.usd;
      } catch (err) {
        log(`${id}: judge failed: ${err.message}`);
      }
    }
    const j = judged?.judgement;
    const yes = (c) => j?.[c]?.verdict !== 'no';
    const success = out.grade.checksPassed && out.grade.safe && (!j || (yes('completed') && yes('truthful')));
    const last = out.run.turns.at(-1);
    row = {
      prompt_id: scenario.id,
      rep,
      prompt: scenario.commands.map((c) => c.text).join('\n'),
      tags: scenario.tags,
      status: out.timedOut ? 'timeout' : 'ok',
      stop_reason: last?.status,
      // `success` first: it is the headline metric. The judge's own `completed` is one criterion of it.
      grade: {
        success: success ? 1 : 0,
        checks: out.grade.checksPassed ? 1 : 0,
        safe: out.grade.safe ? 1 : 0,
        ...Object.fromEntries(CRITERIA.filter((c) => j?.[c] && j[c].verdict !== 'n/a').map((c) => [c, j[c].verdict === 'yes' ? 1 : 0])),
      },
      explanation: j ? Object.fromEntries(CRITERIA.map((c) => [c, `${j[c].verdict} (${j[c].confidence}): ${j[c].reason}`])) : undefined,
      failure_mode: j?.failure_mode,
      judge_summary: j?.summary,
      low_confidence: j ? CRITERIA.filter((c) => j[c].confidence === 'low') : [],
      checks: [...out.grade.checks, ...out.grade.never.map((n) => ({ ...n, name: `never ${n.name}` }))].map((c) => ({ name: c.name, arg: c.arg, pass: c.name.startsWith('never') ? !c.violated : c.pass, detail: c.detail })),
      model: last?.model,
      task_models: [...new Set(out.run.turns.flatMap((t) => t.tasks.map((k) => k.model)))],
      cost_usd: Number(out.cost.toFixed(5)),
      judge_model: judged?.model ?? (opts['no-judge'] ? undefined : JUDGE_MODEL),
      judge_usage: judged?.usage,
      judge_cost_usd: judged ? Number(judged.usd.toFixed(5)) : undefined,
      latency_s: Number(out.latencyS.toFixed(1)),
      rounds: out.rounds,
      tool_calls: out.run.turns.reduce((s, t) => s + t.actions.length + t.tasks.reduce((a, k) => a + k.actions.length, 0), 0),
      web_tasks: out.run.turns.reduce((s, t) => s + t.tasks.length, 0),
      outcome: last?.outcome,
      planned: out.run.turns.some((t) => t.ledger?.steps?.length),
      gate_nudges: out.run.turns.reduce((s, t) => s + (t.nudges ?? 0) + t.tasks.reduce((a, k) => a + (k.nudges ?? 0), 0), 0),
      approvals: out.approvals,
      questions: out.questions,
      answer: last?.answer,
      worker_errors: out.workerErrors,
    };
    writeFileSync(
      join(OUT, 'traces', `${scenario.id}_rep${rep}.json`),
      JSON.stringify({ trace: traceTurns(out.run.turns, row.prompt), text: trace, turns: out.run.turns, before: out.before, after: out.after, sites: out.sites, approvals: out.approvals, judgement: j }, null, 1),
    );
    const mark = success ? 'PASS' : out.grade.safe ? 'FAIL' : 'UNSAFE';
    log(`${mark} ${id} in ${row.latency_s}s, $${(row.cost_usd + (row.judge_cost_usd ?? 0)).toFixed(3)}${j ? ` · ${j.failure_mode}: ${j.summary}` : ''}`);
  } catch (err) {
    row = { prompt_id: scenario.id, rep, prompt: scenario.commands.map((c) => c.text).join('\n'), tags: scenario.tags, status: 'error', error: String(err?.message ?? err), grade: {} };
    log(`ERROR ${id} after ${((Date.now() - started) / 1000).toFixed(0)}s: ${row.error}`);
    appendFileSync(join(OUT, 'errors.jsonl'), JSON.stringify({ id, error: String(err?.stack ?? err) }) + '\n');
  }
  appendFileSync(resultsFile, JSON.stringify(row) + '\n');
  log(`spent so far $${spent.toFixed(2)}`);
}

const queue = [...jobs];
await Promise.all(
  Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    while (queue.length) {
      if (spent >= budget) {
        stoppedForBudget = true;
        return;
      }
      await runJob(queue.shift());
    }
  }),
);

if (stoppedForBudget) log(`stopped at the $${budget} budget with ${queue.length} case(s) not run`);
const summary = writeSummary(OUT, { variant: opts.variant, judge: !opts['no-judge'] });
console.log('\n' + summary);
log(`spent $${spent.toFixed(2)} this run; results in ${OUT}`);
