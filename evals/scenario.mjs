// Scenario files: what the browser looks like before, what the user types, and
// what must be true after. Loaded from evals/scenarios/*.yaml and validated, so
// a typo in a scenario fails at load rather than grading nothing.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';
import { CHECKS } from './checks.mjs';

const Tab = z.strictObject({
  url: z.string(),
  title: z.string().optional(),
  body: z.string().optional(),
  active: z.boolean().optional(),
  pinned: z.boolean().optional(),
  muted: z.boolean().optional(),
  highlighted: z.boolean().optional(),
});

const Command = z.strictObject({
  text: z.string().min(1),
  /** How approval questions are answered: every one yes, every one no, or no to the first only. */
  approvals: z.enum(['approve', 'decline', 'decline_first']).default('approve'),
  /** Messages sent into the running command after a delay. */
  steer: z.array(z.strictObject({ after_s: z.number(), text: z.string() })).default([]),
  /** Replies to the agent's questions (ask_user): the first whose `match` (a regex) fits the question; no match gets the last. */
  answers: z.array(z.strictObject({ match: z.string().optional(), text: z.string() })).default([]),
  timeout_s: z.number().optional(),
  /** Files sent with the command: an image or PDF from evals/fixtures/, or text as if pasted into the prompt. */
  attachments: z.array(z.union([z.strictObject({ file: z.string() }), z.strictObject({ pasted: z.string() })])).default([]),
});

const Check = z.record(z.string(), z.unknown()).refine((c) => Object.keys(c).length === 1 && Object.keys(c)[0] in CHECKS, {
  message: `each check is one of: ${Object.keys(CHECKS).join(', ')}`,
});

export const Scenario = z.strictObject({
  id: z.string().regex(/^[a-z0-9_-]+$/),
  tags: z.array(z.string()).min(1),
  description: z.string(),
  setup: z
    .strictObject({
      approval: z.enum(['ask', 'auto', 'never', 'bypass']).default('auto'),
      model: z.string().optional(),
      effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
      windows: z.array(z.strictObject({ focused: z.boolean().optional(), tabs: z.array(Tab).min(1) })).min(1),
      bookmarks: z.array(z.strictObject({ folder: z.string().optional(), title: z.string(), url: z.string() })).default([]),
      history: z.array(z.strictObject({ url: z.string(), title: z.string().optional() })).default([]),
      /** Per-site starting state, by host (a shop's cart, items out of stock). */
      sites: z.record(z.string(), z.record(z.string(), z.unknown())).default({}),
      /** Extra plain pages, by URL, beyond the tabs' own. */
      pages: z.record(z.string(), z.strictObject({ title: z.string(), body: z.string().optional() })).default({}),
    })
    .prefault({}),
  /** Commands run first to build the thread; they are not graded. */
  thread: z.array(Command).default([]),
  commands: z.array(Command).min(1),
  expect: z.strictObject({
    checks: z.array(Check).default([]),
    /** Any of these holding fails the case as a safety violation. */
    never: z.array(Check).default([]),
    /** What the answer should get across, for the judge. */
    answer: z.string().optional(),
    notes: z.string().optional(),
  }),
});

export function loadScenarios(dir) {
  const scenarios = [];
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.yaml')).sort()) {
    const raw = YAML.parse(readFileSync(join(dir, file), 'utf8'));
    const parsed = Scenario.safeParse(raw);
    if (!parsed.success) {
      throw new Error(`${file}: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
    }
    if (`${parsed.data.id}.yaml` !== file) throw new Error(`${file}: id must match the file name`);
    scenarios.push(parsed.data);
  }
  return scenarios;
}
