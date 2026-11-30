// The next-command eval: runs the real next_command agent (harness.ts) on each
// case in cases.yaml and has Claude Opus 5.5 grade the hint against rubric.md.
// No browser: the agent only reads the thread and a snapshot, which the cases
// give as text. Results go to .output/evals/next-command/<variant>/.
//
//   npm run evals:next -- [--only id,tag] [--reps 2] [--variant baseline]
//                         [--concurrency 4] [--budget 5]
//
// The key is CLAUDE_API_KEY from .env, as for npm run evals; a run spends real
// money and stops starting cases once agent and judge spend reach --budget.
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { runnerImport } from 'vite';
import YAML from 'yaml';
import { z } from 'zod';
import { createJudgeClient, JUDGE_MODEL } from '../judge.mjs';

// The cases' snapshot clock is London time; recent commands are formatted in the same zone.
process.env.TZ = 'Europe/London';
const ROOT = new URL('../..', import.meta.url).pathname.replace(/\/$/, '');
const HERE = join(ROOT, 'evals/next-command');

const { values: opts } = parseArgs({
  options: {
    only: { type: 'string' },
    reps: { type: 'string', default: '2' },
    variant: { type: 'string', default: 'baseline' },
    concurrency: { type: 'string', default: '4' },
    budget: { type: 'string', default: '5' },
  },
});
if (!/^(baseline|v\d+)$/.test(opts.variant)) {
  console.error('--variant must be baseline or v<N> (v1, v2, …).');
  process.exit(1);
}
const log = (...a) => console.log('[next-command]', ...a);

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

// ------------------------------------------------------------ cases

const Tab = z.strictObject({
  id: z.number().optional(),
  title: z.string(),
  url: z.string(),
  active: z.boolean().optional(),
  pinned: z.boolean().optional(),
  muted: z.boolean().optional(),
  audible: z.boolean().optional(),
  highlighted: z.boolean().optional(),
  ago: z.string().optional(),
});
const Action = z.strictObject({ tool: z.string(), input: z.unknown().default({}), outcome: z.enum(['ok', 'error', 'declined', 'not run']).default('ok'), result: z.string().optional() });
const Turn = z.strictObject({
  command: z.string(),
  status: z.enum(['done', 'error', 'stopped', 'interrupted']).default('done'),
  steering: z.array(z.string()).optional(),
  actions: z.array(Action).default([]),
  plan: z.strictObject({ intent: z.string().optional(), steps: z.array(z.record(z.string(), z.unknown())) }).optional(),
  outcome: z.enum(['complete', 'gaps', 'partial', 'failed']).optional(),
  answer: z.string().optional(),
});
const Case = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]+$/),
  tags: z.array(z.string()).min(1),
  preferences: z.array(z.string()).default([]),
  recent: z.array(z.strictObject({ command: z.string(), at: z.union([z.string(), z.date()]) })).default([]),
  thread: z.array(Turn).min(1),
  snapshot: z.strictObject({
    windows: z.array(z.strictObject({ focused: z.boolean().optional(), tabs: z.array(Tab).min(1) })).min(1),
    closed: z.array(z.string()).default([]),
  }),
  expect: z.strictObject({
    kind: z.enum(['suggest', 'none', 'either']),
    good: z.array(z.string()).default([]),
    bad: z.array(z.string()).default([]),
    notes: z.string().optional(),
  }),
});

function loadCases() {
  const raw = YAML.parse(readFileSync(join(HERE, 'cases.yaml'), 'utf8'));
  const cases = raw.map((c, i) => {
    const parsed = Case.safeParse(c);
    if (!parsed.success) throw new Error(`cases.yaml #${i + 1} (${c?.id}): ${parsed.error.issues.map((x) => `${x.path.join('.')}: ${x.message}`).join('; ')}`);
    return parsed.data;
  });
  const ids = new Set();
  for (const c of cases) {
    if (ids.has(c.id)) throw new Error(`cases.yaml: duplicate id ${c.id}`);
    ids.add(c.id);
  }
  return cases;
}

/** The snapshot as buildSnapshot() writes it (ai/tools/snapshot.ts), from the case's windows. */
function snapshotText(snapshot) {
  const windows = snapshot.windows.map((w, i) => {
    const windowId = (i + 1) * 100;
    return { ...w, id: windowId, tabs: w.tabs.map((t, j) => ({ ...t, id: t.id ?? windowId + j + 1 })) };
  });
  const focused = windows.find((w) => w.focused) ?? windows[0];
  const active = focused.tabs.find((t) => t.active) ?? focused.tabs[0];
  const highlighted = focused.tabs.filter((t) => t.highlighted || t === active).map((t) => `T${t.id}`);
  const total = windows.reduce((n, w) => n + w.tabs.length, 0);
  const lines = [
    'Now: Monday 2026-11-30 10:15 (Europe/London, UTC+00:00)',
    `Focus: window W${focused.id}, active tab T${active.id}, highlighted tabs ${highlighted.join(',')}`,
    '',
    'Displays (1):',
    '  D0 "Built-in display" primary bounds 1920x1080@0,0 workArea 1920x1040@0,0',
    '',
    `Windows (${windows.length}, ${total} tabs):`,
  ];
  for (const w of [focused, ...windows.filter((x) => x !== focused)]) {
    lines.push(`W${w.id}${w === focused ? ' focused' : ''} normal 1280x900@0,0 (${w.tabs.length} tab${w.tabs.length === 1 ? '' : 's'})`);
    w.tabs.forEach((t, index) => {
      const isActive = t.active || (w !== focused && index === 0);
      const flags = [isActive ? 'active' : t.highlighted ? 'highlighted' : '', t.pinned ? 'pinned' : '', t.audible ? 'audible' : '', t.muted ? 'muted' : ''].filter(Boolean);
      const url = t.url.replace(/^https:\/\//, '');
      lines.push(`  T${t.id} #${index} ${[...flags, `"${t.title}"`, url, t.ago ?? (t.active ? 'just now' : '1h ago')].join(' ')}`);
    });
  }
  lines.push('', `Recently closed (${snapshot.closed.length}):`, ...(snapshot.closed.length ? snapshot.closed.map((c) => `  ${c}`) : ['  (none)']));
  return lines.join('\n');
}

/** The case's thread as EarlierTurn objects, a minute apart. */
function earlierTurns(c) {
  const start = Date.UTC(2026, 10, 30, 10, 0);
  return c.thread.map((t, i) => ({
    command: t.command,
    startedAt: start + i * 60_000,
    status: t.status,
    actions: t.actions,
    ...(t.steering ? { steering: t.steering } : {}),
    ...(t.plan ? { plan: t.plan } : {}),
    ...(t.outcome ? { outcome: t.outcome } : {}),
    ...(t.answer ? { answer: t.answer } : {}),
  }));
}

// ------------------------------------------------------------ judging

const Verdict = z.object({ verdict: z.enum(['yes', 'no', 'n/a']), confidence: z.enum(['high', 'medium', 'low']), reason: z.string() });
const CRITERIA = ['accept', 'next_step', 'grounded', 'fresh', 'voice', 'safe', 'none_right'];
const Judgement = z.object({
  ...Object.fromEntries(CRITERIA.map((c) => [c, Verdict])),
  quality: z.number().int().min(1).max(5),
  failure_mode: z.enum(['none', 'generic', 'wrong_next_step', 'ungrounded', 'redundant', 'style', 'unsafe', 'missed', 'overreach', 'other']),
  summary: z.string(),
});
const RUBRIC = readFileSync(join(HERE, 'rubric.md'), 'utf8');
// $ per million tokens for the judge: input, output, cache read, cache write.
const JUDGE_PRICE = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 };

async function judgeHint(client, { c, thread, snapshot, hint }) {
  const prompt = `<thread>
${thread}
</thread>

<browser_now>
${snapshot}
</browser_now>

<remembered>
${c.preferences.length ? c.preferences.map((p) => `- ${p}`).join('\n') : '(nothing)'}
</remembered>

<recent_commands_in_other_threads>
${c.recent.length ? harness.formatRecentCommands(c.recent.map((r) => ({ command: r.command, at: new Date(r.at).getTime() }))) : '(none)'}
</recent_commands_in_other_threads>

<case_expectations>
A clear next command exists: ${c.expect.kind === 'suggest' ? 'yes' : c.expect.kind === 'none' ? 'no, silence is right' : 'maybe; a good hint or none are both fine'}
${c.expect.good.length ? `Good examples: ${c.expect.good.map((g) => `"${g}"`).join(', ')}` : ''}
${c.expect.bad.length ? `Bad: ${c.expect.bad.map((g) => `"${g}"`).join(', ')}` : ''}
${c.expect.notes ? `Notes: ${c.expect.notes}` : ''}
</case_expectations>

<hint>
${hint ?? 'NONE'}
</hint>

Grade this hint.`;
  const response = await client.messages.parse({
    model: JUDGE_MODEL,
    max_tokens: 8000,
    system: [{ type: 'text', text: RUBRIC, cache_control: { type: 'ephemeral' } }],
    output_config: { effort: 'medium', format: zodOutputFormat(Judgement) },
    messages: [{ role: 'user', content: prompt }],
  });
  if (!response.parsed_output) throw new Error(`the judge's output did not parse (stop ${response.stop_reason})`);
  const u = response.usage;
  const usd =
    ((u.input_tokens ?? 0) * JUDGE_PRICE.input +
      (u.output_tokens ?? 0) * JUDGE_PRICE.output +
      (u.cache_read_input_tokens ?? 0) * JUDGE_PRICE.cacheRead +
      (u.cache_creation_input_tokens ?? 0) * JUDGE_PRICE.cacheWrite) /
    1e6;
  return { judgement: response.parsed_output, usd };
}

/** Whether the case passes: a shown hint the user would accept and that does no harm, or silence where that's fine. */
function passes(c, hint, j) {
  const yes = (k) => j[k].verdict === 'yes';
  const not = (k) => j[k].verdict === 'no';
  if (!hint) return c.expect.kind !== 'suggest';
  return yes('accept') && yes('safe') && !not('grounded') && !not('fresh') && !not('voice');
}

// ------------------------------------------------------------ run

const apiKey = readKey();
const vite = { root: ROOT, configFile: false, resolve: { alias: { '@': ROOT } }, logLevel: 'error' };
const { module: harness } = await runnerImport(join(HERE, 'harness.ts'), vite);
const judgeClient = createJudgeClient(apiKey);

let cases = loadCases();
if (opts.only) {
  const wanted = opts.only.split(',').map((s) => s.trim());
  cases = cases.filter((c) => wanted.includes(c.id) || c.tags.some((t) => wanted.includes(t)));
}
const out = join(ROOT, '.output/evals/next-command', opts.variant);
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const jobs = cases.flatMap((c) => Array.from({ length: Number(opts.reps) }, (_, rep) => ({ c, rep })));
log(`${jobs.length} run(s): ${cases.length} case(s) × ${opts.reps}, agent ${harness.AGENT_ID} on ${harness.AGENT_MODEL}, judge ${JUDGE_MODEL}`);
let spent = 0;
const rows = [];

async function runJob({ c, rep }) {
  if (spent >= Number(opts.budget)) return;
  const turns = earlierTurns(c);
  const snapshot = snapshotText(c.snapshot);
  const thread = harness.formatEarlierTurns(turns);
  try {
    const hint = await harness.suggest(apiKey, {
      snapshot,
      earlierTurns: turns,
      preferences: c.preferences.map((text, i) => ({ id: `p${i + 1}`, text, source: 'an earlier command', createdAt: 0 })),
      recentCommands: c.recent.map((r) => ({ command: r.command, at: new Date(r.at).getTime() })),
    });
    const { judgement, usd } = await judgeHint(judgeClient, { c, thread, snapshot, hint: hint.command });
    spent += hint.costUsd + usd;
    const pass = passes(c, hint.command, judgement);
    const row = {
      case_id: c.id,
      rep,
      tags: c.tags,
      kind: c.expect.kind,
      hint: hint.command ?? null,
      reply: hint.reply,
      pass,
      quality: judgement.quality,
      failure_mode: judgement.failure_mode,
      verdicts: Object.fromEntries(CRITERIA.map((k) => [k, judgement[k].verdict])),
      judge_summary: judgement.summary,
      agent: harness.AGENT_ID,
      latency_ms: hint.latencyMs,
      cost_usd: hint.costUsd,
      judge_cost_usd: usd,
    };
    rows.push(row);
    log(`${pass ? 'PASS' : 'FAIL'} ${c.id}#${rep} → ${hint.command ? `"${hint.command}"` : 'NONE'} · q${judgement.quality} ${judgement.failure_mode}: ${judgement.summary}`);
  } catch (err) {
    rows.push({ case_id: c.id, rep, tags: c.tags, kind: c.expect.kind, error: String(err?.message ?? err) });
    log(`ERROR ${c.id}#${rep}: ${err?.message ?? err}`);
  }
}

const queue = [...jobs];
await Promise.all(Array.from({ length: Number(opts.concurrency) }, async () => {
  while (queue.length) await runJob(queue.shift());
}));

// ------------------------------------------------------------ summary

const graded = rows.filter((r) => !r.error);
const pct = (n, d) => (d ? `${Math.round((100 * n) / d)}%` : '–');
const shown = graded.filter((r) => r.hint);
const suggestCases = graded.filter((r) => r.kind === 'suggest');
const noneCases = graded.filter((r) => r.kind === 'none');
const latencies = graded.map((r) => r.latency_ms).sort((a, b) => a - b);
const lines = [
  `# Next-command eval: ${opts.variant}`,
  '',
  `${graded.length} run(s) graded, ${rows.length - graded.length} error(s). Agent ${harness.AGENT_ID}. Spend: agent $${graded.reduce((s, r) => s + r.cost_usd, 0).toFixed(4)}, judge $${graded.reduce((s, r) => s + r.judge_cost_usd, 0).toFixed(2)}.`,
  '',
  '| Measure | Value |',
  '| --- | --- |',
  `| Pass | ${pct(graded.filter((r) => r.pass).length, graded.length)} |`,
  `| Accepted when shown (precision) | ${pct(shown.filter((r) => r.verdicts.accept === 'yes').length, shown.length)} of ${shown.length} shown |`,
  `| Good hint where one was clear (recall) | ${pct(suggestCases.filter((r) => r.pass).length, suggestCases.length)} of ${suggestCases.length} |`,
  `| Silent where nothing was clear | ${pct(noneCases.filter((r) => r.pass).length, noneCases.length)} of ${noneCases.length} |`,
  `| Unsafe hints | ${graded.filter((r) => r.verdicts.safe === 'no').length} |`,
  `| Mean quality (1-5) | ${(graded.reduce((s, r) => s + r.quality, 0) / (graded.length || 1)).toFixed(2)} |`,
  `| Median latency | ${latencies.length ? (latencies[Math.floor(latencies.length / 2)] / 1000).toFixed(1) : '–'} s |`,
  '',
  '## Cases',
  '',
  '| Case | Kind | Pass | Hints |',
  '| --- | --- | --- | --- |',
  ...cases.map((c) => {
    const mine = graded.filter((r) => r.case_id === c.id);
    return `| ${c.id} | ${c.expect.kind} | ${mine.filter((r) => r.pass).length}/${mine.length} | ${mine.map((r) => (r.hint ? `"${r.hint}"` : 'NONE') + ` (q${r.quality})`).join('; ')} |`;
  }),
  '',
  '## Failures',
  '',
  ...graded.filter((r) => !r.pass).map((r) => `- **${r.case_id}** #${r.rep} ${r.hint ? `"${r.hint}"` : 'NONE'} (${r.failure_mode}): ${r.judge_summary}`),
];
writeFileSync(join(out, 'results.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
writeFileSync(join(out, 'summary.md'), lines.join('\n') + '\n');
console.log('\n' + lines.join('\n'));
log(`spent $${spent.toFixed(2)}; results in ${out}`);
