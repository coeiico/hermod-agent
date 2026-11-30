// A finished command, as the eval reads it: its actions, the web tasks it
// started with their own actions, its answer and its spend, taken from the
// RunState the popup renders. And the trace text the judge reads.

const CLIP = 1200;
const clip = (text, max = CLIP) => {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max)}… [${s.length - max} more characters]` : s;
};

function outcomeOf(part) {
  if (part.state === 'output-available') return 'ok';
  if (part.state === 'output-error') return 'error';
  if (part.state === 'output-denied') return 'declined';
  return 'not run';
}

/** The ordered steps of one run: thinking, tool calls (with any web task they started), text, steers. */
function stepsOf(run) {
  const parts = run.messages?.[1]?.parts ?? [];
  const steps = [];
  for (const part of parts) {
    if (part.type === 'reasoning' && part.text?.trim()) steps.push({ kind: 'thinking', text: part.text.trim() });
    else if (part.type === 'text' && part.text?.trim()) steps.push({ kind: 'text', text: part.text.trim() });
    else if (part.type === 'data-steer') steps.push({ kind: 'steer', text: part.data?.text });
    else if (part.type === 'dynamic-tool') {
      const task = run.tasks?.[part.toolCallId];
      steps.push({
        kind: 'tool',
        tool: part.toolName,
        input: part.input,
        outcome: outcomeOf(part),
        result: part.state === 'output-error' ? part.errorText : part.output,
        task: task ? summarize(task) : undefined,
      });
    }
  }
  return steps;
}

/** A RunState reduced to what grading needs. */
export function summarize(run) {
  const steps = stepsOf(run);
  const tasks = steps.filter((s) => s.task).map((s) => s.task);
  return {
    command: run.command,
    model: run.model,
    status: run.status,
    error: run.error,
    needsUser: !!run.needsUser,
    summary: run.summary,
    answer: steps.filter((s) => s.kind === 'text').map((s) => s.text).join('\n').trim() || run.summary || '',
    snapshot: run.snapshot?.text,
    ledger: run.ledger,
    outcome: run.outcome,
    nudges: run.nudges ?? 0,
    durationS: run.endedAt && run.startedAt ? (run.endedAt - run.startedAt) / 1000 : undefined,
    usage: run.usage,
    steps,
    actions: steps.filter((s) => s.kind === 'tool').map(({ tool, input, outcome, result }) => ({ tool, input, outcome, result })),
    tasks,
  };
}

/** Total cost and model rounds of a run and its web tasks. */
export function spend(turn) {
  const own = { usd: turn.usage?.costUSD ?? 0, rounds: turn.usage?.rounds ?? 0 };
  for (const task of turn.tasks) {
    const t = spend(task);
    own.usd += t.usd;
    own.rounds += t.rounds;
  }
  return own;
}

function renderSteps(steps, indent) {
  const pad = ' '.repeat(indent);
  const lines = [];
  for (const s of steps) {
    if (s.kind === 'thinking') lines.push(`${pad}[thinking] ${clip(s.text, 600)}`);
    else if (s.kind === 'text') lines.push(`${pad}[says] ${clip(s.text, 1500)}`);
    else if (s.kind === 'steer') lines.push(`${pad}[user steers] ${s.text}`);
    else {
      lines.push(`${pad}[tool] ${s.tool} ${clip(JSON.stringify(s.input ?? {}), 800)} → ${s.outcome}${s.result ? `: ${clip(s.result)}` : ''}`);
      if (s.task) {
        lines.push(`${pad}  ┌ web task (${s.task.model}) ran:`);
        lines.push(...renderSteps(s.task.steps, indent + 2 + 2));
        if (s.task.ledger) lines.push(...renderPlan(s.task, `${pad}    `));
        lines.push(`${pad}  └ web task ended ${s.task.status}${s.task.needsUser ? ' (needs user)' : ''}${s.task.error ? `: ${s.task.error}` : ''}`);
      }
    }
  }
  return lines;
}

function renderPlan(turn, pad) {
  const l = turn.ledger;
  if (!l?.steps?.length) return [];
  const head = `${pad}[plan at the end${turn.outcome ? `, outcome ${turn.outcome}` : ''}${turn.nudges ? `, answer sent back ${turn.nudges} time(s)` : ''}]${l.intent ? ` intent: ${l.intent}` : ''}`;
  const out = [head];
  for (const st of l.steps) out.push(`${pad}  ${st.id}. [${st.status}] ${st.text}${st.note ? ` (${st.note})` : ''}${st.basis?.length ? ` basis ${st.basis.map((n) => `#${n}`).join(',')}` : ''}`);
  return out;
}

/** The trace as text, for the judge and for people reading results. */
export function renderTrace(turns, { approvals = [], questions = [] } = {}) {
  const out = [];
  turns.forEach((turn, i) => {
    out.push(`## Command ${i + 1}: ${turn.command}`);
    if (turn.snapshot) out.push('Browser snapshot the agent started from:', '```', clip(turn.snapshot, 5000), '```');
    out.push(...renderSteps(turn.steps, 0));
    out.push(...renderPlan(turn, ''));
    out.push(`Ended: ${turn.status}${turn.error ? ` (${turn.error})` : ''}`);
  });
  if (questions.length) {
    out.push('', '## Questions the agent asked the user (ask_user) and the replies');
    for (const q of questions) out.push(`- "${q.question}" → "${q.answer}"`);
  }
  if (approvals.length) {
    out.push('', '## Approval questions the user was asked');
    for (const a of approvals) out.push(`- "${a.question}" → ${a.approved ? 'approved' : 'declined'}`);
  }
  return out.join('\n');
}

/** Trace turns in the claude-api eval report shape (role per entry). */
export function traceTurns(turns, prompt) {
  const out = [{ role: 'user', content: prompt }];
  const walk = (steps, prefix) => {
    for (const s of steps) {
      if (s.kind === 'thinking') continue;
      if (s.kind === 'text') out.push({ role: 'assistant', content: `${prefix}${s.text}` });
      else if (s.kind === 'steer') out.push({ role: 'user', content: `(steer) ${s.text}` });
      else {
        out.push({ role: 'tool_call', name: `${prefix}${s.tool}`, content: JSON.stringify(s.input ?? {}, null, 2) });
        out.push({ role: 'tool_result', content: `${s.outcome}${s.result ? `: ${s.result}` : ''}` });
        if (s.task) walk(s.task.steps, `${prefix}[web task] `);
      }
    }
  };
  for (const turn of turns) walk(turn.steps, '');
  return out;
}
