import { describe, expect, it } from 'vitest';
import { applyUpdate, newRun, type RunState, type RunUpdate } from './run';

const apply = (run: RunState, updates: RunUpdate[]) => updates.reduce(applyUpdate, run);

describe('applyUpdate', () => {
  it('folds an answer the completion gate sent back into the thinking', () => {
    const run = apply(newRun('r1', 'do two things', 'claude-test'), [
      { type: 'text-start', index: 0 },
      { type: 'delta', index: 0, delta: 'Planning.' },
      { type: 'tool-input-start', toolCallId: 't1', toolName: 'close_tabs', title: 'Close tabs' },
      { type: 'tool-input-available', toolCallId: 't1', input: {} },
      { type: 'tool-output', toolCallId: 't1', output: 'Closed 2 tabs.' },
      { type: 'text-start', index: 2 },
      { type: 'delta', index: 2, delta: 'Done early.' },
      { type: 'nudge' },
    ]);
    const parts = run.messages[1]!.parts;
    expect(parts[0]).toMatchObject({ type: 'text', text: 'Planning.' });
    expect(parts[2]).toMatchObject({ type: 'reasoning', text: 'Done early.' });
    expect(run.nudges).toBe(1);
  });

  it('keeps the plan and the outcome', () => {
    const run = apply(newRun('r1', 'x', 'claude-test'), [
      { type: 'ledger', ledger: { steps: [{ id: 1, text: 'A', status: 'done', basis: [1] }] } },
      { type: 'run-end', status: 'done', outcome: 'complete' },
    ]);
    expect(run.ledger?.steps[0]?.status).toBe('done');
    expect(run.outcome).toBe('complete');
  });
});
