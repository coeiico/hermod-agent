// The agent's plan for a command: what it understood the user wants, and each
// step with how it stands. Open while the run works, so the user can see what
// the agent thinks it was asked and how far it has got. The running command's
// plan is pinned above the prompt; a finished one sits at the end of its turn.
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import type { LedgerView, RunOutcome, StepStatus } from '@/ai/runtime/ledger';
import { cn } from '@/lib/utils';
import { ChevronDownIcon, CircleCheckIcon, CircleDotIcon, CircleIcon, CircleMinusIcon, CircleSlashIcon, ListChecksIcon } from 'lucide-react';
import { useState } from 'react';

const STEP_ICONS: Record<StepStatus, { icon: typeof CircleIcon; className: string; label: string }> = {
  pending: { icon: CircleIcon, className: 'text-ink-3', label: 'To do' },
  in_progress: { icon: CircleDotIcon, className: 'text-ink-2 animate-pulse', label: 'In progress' },
  done: { icon: CircleCheckIcon, className: 'text-sage-ink', label: 'Done' },
  blocked: { icon: CircleSlashIcon, className: 'text-amber-ink', label: 'Blocked' },
  skipped: { icon: CircleMinusIcon, className: 'text-ink-3', label: 'Skipped' },
};

const OUTCOMES: Record<RunOutcome, string> = {
  complete: 'all done',
  gaps: 'done, with gaps',
  partial: 'not finished',
  failed: 'not done',
};

export function PlanCard({
  ledger,
  outcome,
  running,
  className,
}: {
  ledger: LedgerView;
  outcome?: RunOutcome;
  running: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState(running);
  const done = ledger.steps.filter((s) => s.status === 'done').length;
  return (
    <Collapsible open={open} onOpenChange={setOpen} className={cn('rounded-[10px] border border-line bg-surface-alt/40', className)}>
      <CollapsibleTrigger className="group flex w-full items-center gap-2 px-3 py-2 text-left">
        <ListChecksIcon className="size-4 shrink-0 text-ink-3" />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-ink text-sm">{ledger.intent ?? 'Plan'}</span>
          <span className="text-ink-3 text-xs">
            {done} of {ledger.steps.length} step{ledger.steps.length === 1 ? '' : 's'} done{outcome && !running ? ` · ${OUTCOMES[outcome]}` : ''}
          </span>
        </span>
        <ChevronDownIcon className="size-4 shrink-0 text-ink-3 transition-transform group-data-[state=open]:rotate-180" />
      </CollapsibleTrigger>
      <CollapsibleContent className="max-h-44 overflow-y-auto border-line border-t px-3 py-2">
        <ol className="flex flex-col gap-1.5">
          {ledger.steps.map((step) => {
            const { icon: Icon, className, label } = STEP_ICONS[step.status];
            return (
              <li key={step.id} className="flex gap-2 text-sm">
                <Icon className={cn('mt-0.5 size-4 shrink-0', className)} aria-label={label} />
                <span className="min-w-0">
                  <span className={cn('text-ink', step.status === 'skipped' && 'text-ink-3 line-through')}>{step.text}</span>
                  {step.note && <span className="block text-ink-3 text-xs">{step.note}</span>}
                  {step.attempts?.map((a, i) => (
                    <span key={i} className="block text-ink-3 text-xs">
                      Tried: {a.approach} ({a.outcome}
                      {a.detail ? `: ${a.detail}` : ''})
                    </span>
                  ))}
                </span>
              </li>
            );
          })}
        </ol>
      </CollapsibleContent>
    </Collapsible>
  );
}
