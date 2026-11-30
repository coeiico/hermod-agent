import { describe, expect, it } from 'vitest';
import { Ledger, LedgerRefusal, PLAN_TOOL } from './ledger';

/** A ledger with calls made: each [name, ok]. */
function withCalls(calls: [string, boolean][]): Ledger {
  const ledger = new Ledger();
  for (const [name, ok] of calls) ledger.finishCall(ledger.startCall(name), ok);
  return ledger;
}

describe('Ledger', () => {
  it('needs a basis of later, successful work calls to mark a step done', () => {
    const ledger = withCalls([[PLAN_TOOL, true]]);
    ledger.update({ intent: 'Tidy up', steps: [{ text: 'Close YouTube', status: 'pending' }] }, PLAN_TOOL);
    ledger.finishCall(ledger.startCall('close_tabs'), true); // #2
    ledger.finishCall(ledger.startCall('pin_tabs'), false); // #3

    expect(() => ledger.update({ steps: [{ id: 1, text: 'Close YouTube', status: 'done' }] }, PLAN_TOOL)).toThrow(/without a basis/);
    expect(() => ledger.update({ steps: [{ id: 1, text: 'Close YouTube', status: 'done', basis: [1] }] }, PLAN_TOOL)).toThrow(/plan update/);
    expect(() => ledger.update({ steps: [{ id: 1, text: 'Close YouTube', status: 'done', basis: [3] }] }, PLAN_TOOL)).toThrow(/failed/);
    expect(() => ledger.update({ steps: [{ id: 1, text: 'Close YouTube', status: 'done', basis: [9] }] }, PLAN_TOOL)).toThrow(/doesn't exist/);
    ledger.update({ steps: [{ id: 1, text: 'Close YouTube', status: 'done', basis: [2] }] }, PLAN_TOOL);
    expect(ledger.outcome()).toBe('complete');
    expect(ledger.intent).toBe('Tidy up');
  });

  it('accepts work done before the plan was written, and matches steps by text when the id is left out', () => {
    const ledger = withCalls([['close_tabs', true]]);
    ledger.update({ steps: [{ text: 'Close YouTube', status: 'pending' }] }, PLAN_TOOL);
    ledger.update({ steps: [{ text: 'close youtube ', status: 'done', basis: [1] }] }, PLAN_TOOL);
    expect(ledger.steps).toHaveLength(1);
    expect(ledger.steps[0]).toMatchObject({ id: 1, status: 'done', basis: [1] });
  });

  it('keeps seeded steps and asks a note for blocked or skipped', () => {
    const ledger = new Ledger();
    ledger.seed(['Reach the goal']);
    expect(() => ledger.update({ steps: [{ text: 'Something else', status: 'pending' }] }, PLAN_TOOL)).toThrow(LedgerRefusal);
    expect(() => ledger.update({ steps: [{ id: 1, text: 'Reach the goal', status: 'blocked' }] }, PLAN_TOOL)).toThrow(/without a note/);
    ledger.update({ steps: [{ id: 1, text: 'renamed', status: 'blocked', note: 'Needs a sign-in' }] }, PLAN_TOOL);
    expect(ledger.steps[0]).toMatchObject({ text: 'Reach the goal', status: 'blocked', seeded: true });
    expect(ledger.outcome()).toBe('failed');
  });

  it('records a replaced approach as a failed attempt', () => {
    const ledger = new Ledger();
    ledger.update({ steps: [{ text: 'Find the decaf', status: 'in_progress', approach: 'search "decaf coffee"' }] }, PLAN_TOOL);
    ledger.update({ steps: [{ id: 1, text: 'Find the decaf', status: 'in_progress', approach: 'browse Blends' }] }, PLAN_TOOL);
    expect(ledger.steps[0]!.attempts).toEqual([{ approach: 'search "decaf coffee"', outcome: 'failed', detail: 'replaced by a new approach' }]);
    expect(ledger.steps[0]!.approach).toBe('browse Blends');
  });

  it("won't let a step be given up after one recoverable sub-agent failure", () => {
    const ledger = new Ledger();
    ledger.update({ steps: [{ text: 'Add the decaf', status: 'in_progress' }] }, PLAN_TOOL);
    ledger.addAttempt(1, { approach: 'Search "decaf coffee"', via: 'web task K1', outcome: 'failed', failureClass: 'recoverable', detail: 'No results' });
    expect(() => ledger.update({ steps: [{ id: 1, text: 'Add the decaf', status: 'blocked', note: 'Not found' }] }, PLAN_TOOL)).toThrow(/one try[\s\S]*Try another way/);
    // Saying why no other approach exists is allowed.
    ledger.update({ steps: [{ id: 1, text: 'Add the decaf', status: 'blocked', note: 'No other approach: the shop has no decaf at all.' }] }, PLAN_TOOL);
    // A second, different try also allows it.
    const other = new Ledger();
    other.update({ steps: [{ text: 'Add it', status: 'in_progress' }] }, PLAN_TOOL);
    other.addAttempt(1, { approach: 'Search', outcome: 'failed', failureClass: 'recoverable' });
    other.addAttempt(1, { approach: 'Browse Blends', outcome: 'failed', failureClass: 'recoverable' });
    other.update({ steps: [{ id: 1, text: 'Add it', status: 'blocked', note: 'Not in the shop' }] }, PLAN_TOOL);
    // An impossible ending needs no second try.
    const sold = new Ledger();
    sold.update({ steps: [{ text: 'Add the Kenya', status: 'in_progress' }] }, PLAN_TOOL);
    sold.addAttempt(1, { approach: 'Add to cart', outcome: 'failed', failureClass: 'impossible', detail: 'Out of stock' });
    sold.update({ steps: [{ id: 1, text: 'Add the Kenya', status: 'skipped', note: 'Out of stock' }] }, PLAN_TOOL);
  });

  it('concludes by blocking the open steps', () => {
    const ledger = withCalls([['a', true]]);
    ledger.update({ steps: [{ text: 'One', status: 'pending' }, { text: 'Two', status: 'in_progress' }] }, PLAN_TOOL);
    ledger.conclude('Ran out of steps.');
    expect(ledger.open).toHaveLength(0);
    expect(ledger.steps.every((s) => s.status === 'blocked' && s.note === 'Ran out of steps.')).toBe(true);
    expect(ledger.outcome()).toBe('failed');
  });
});
