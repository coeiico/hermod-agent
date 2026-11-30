// A command's spending limit, shared by its run and its web tasks: each model
// response is priced (ai/models.ts) and charged. The runtime reads what is
// left and makes the run answer once it is nearly spent.
import { costOf } from '@/ai/models';
import type { Budget } from '@/ai/runtime/context';
import type { Usage } from '@/ai/runtime/events';

export class CommandBudget implements Budget {
  spentUsd = 0;

  constructor(readonly limitUsd: number) {}

  charge(model: string, usage: Usage): void {
    this.spentUsd += costOf(usage, model);
  }
}

/** The per-command limits offered in Settings, in USD. */
export const COST_LIMIT_OPTIONS = [0.25, 0.5, 1, 2, 5] as const;
