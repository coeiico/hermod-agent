// Runs one scenario once: its own fixture web and browser, the starting state,
// the thread commands, the graded commands (answering approvals and sending
// steers as the scenario says), then the end state and the check results.
import { readFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { launchBrowser, openControl, ROOT, watchWorker } from '../e2e/browser.mjs';
import { sleep } from '../e2e/cdp.mjs';
import { collectInPage, setupInPage } from './browser-state.mjs';
import { grade } from './checks.mjs';
import { spend, summarize } from './trace.mjs';
import { startWeb } from './web/server.mjs';
import { WIKI_LINKED_PAGES } from './web/wiki.mjs';

const TLS_DIR = join(ROOT, '.output/evals/tls');
const DEFAULT_TIMEOUT_S = 300;

/** Listens on the control page's port for state and approval requests only, so polling stays cheap. */
async function listen(cdp, ctl) {
  await cdp.evaluate(
    ctl,
    `(() => {
      window.__state = null;
      window.__approvals = [];
      window.__snapshots = [];
      window.__port = chrome.runtime.connect({ name: 'hermod-popup' });
      window.__port.onMessage.addListener((m) => {
        if (m.type === 'state') window.__state = m;
        const u = m.type === 'update' ? (m.update.type === 'task-update' ? m.update.update : m.update) : null;
        if (u && u.type === 'tool-approval-request') window.__approvals.push({ id: u.approvalId, reason: u.reason });
        // The main agent's snapshot (a web task has none); threads don't keep it.
        if (m.type === 'update' && m.update.type === 'snapshot') window.__snapshots.push(m.update.snapshot);
      });
      return true;
    })()`,
  );
  await sleep(300);
  return {
    state: () => cdp.evaluate(ctl, `JSON.parse(JSON.stringify(window.__state))`),
    approvals: () => cdp.evaluate(ctl, `window.__approvals.slice()`),
    snapshots: () => cdp.evaluate(ctl, `window.__snapshots.slice()`),
    send: (m) => cdp.evaluate(ctl, `window.__port.postMessage(${JSON.stringify(m)}), true`),
  };
}

function pagesFor(scenario) {
  const pages = WIKI_LINKED_PAGES.map(([url, title]) => [url, { title }]);
  for (const w of scenario.setup.windows) for (const t of w.tabs) if (t.title) pages.push([t.url, { title: t.title, body: t.body }]);
  for (const h of scenario.setup.history) if (h.title) pages.push([h.url, { title: h.title }]);
  for (const [url, p] of Object.entries(scenario.setup.pages)) pages.push([url, p]);
  return pages;
}

/**
 * Runs the scenario; returns everything grading needs. Throws only for harness
 * failures (the browser didn't start, the key was refused), not agent ones.
 */
const FIXTURE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.pdf': 'application/pdf' };

/** A scenario attachment as the popup would send it (lib/attachments.ts AttachmentInput). */
function attachmentInput(spec) {
  if ('pasted' in spec) {
    return { kind: 'text', name: 'Pasted text 1.txt', mediaType: 'text/plain', data: spec.pasted, size: Buffer.byteLength(spec.pasted), lines: spec.pasted.split('\n').length, pasted: true };
  }
  const bytes = readFileSync(join(ROOT, 'evals/fixtures', spec.file));
  const mediaType = FIXTURE_TYPES[extname(spec.file).toLowerCase()];
  if (!mediaType) throw new Error(`evals/fixtures/${spec.file}: attach a .png, .jpg or .pdf`);
  return { kind: mediaType === 'application/pdf' ? 'pdf' : 'image', name: basename(spec.file), mediaType, data: bytes.toString('base64'), size: bytes.length };
}

export async function runCase(scenario, { apiKey, log, model, effort }) {
  const web = await startWeb({ tlsDir: TLS_DIR });
  web.reset(scenario.setup.sites);
  web.setPages(pagesFor(scenario));
  const browser = await launchBrowser({ args: web.browserArgs, profilePrefix: 'hermod-eval-' });
  const approvals = [];
  const questions = [];
  try {
    const { cdp, extId, swSession } = browser;
    const worker = await watchWorker(cdp, swSession);
    const control = await openControl(cdp, extId, { newWindow: true });
    const { ctl } = control;
    // The control page is Hermod's own popup page, which the snapshot leaves out.
    await cdp.evaluate(ctl, `location.href = ${JSON.stringify(`chrome-extension://${extId}/popup.html`)}`);
    await sleep(1000);
    const saved = await control.rpc({ type: 'save-key', apiKey, passphrase: 'hermod evals' });
    if (!saved?.ok) throw new Error(`saving the key failed: ${saved?.error ?? 'unknown'}`);
    const settings = { approvalMode: scenario.setup.approval };
    if (scenario.setup.model ?? model) settings.model = scenario.setup.model ?? model;
    if (scenario.setup.effort ?? effort) settings.effort = scenario.setup.effort ?? effort;
    await cdp.evaluate(ctl, `chrome.storage.local.set({ settings: ${JSON.stringify(settings)} }).then(() => true)`);
    await cdp.evaluate(ctl, `(${setupInPage})(${JSON.stringify(scenario.setup)})`);
    const port = await listen(cdp, ctl);
    const collect = () => cdp.evaluate(ctl, `(${collectInPage})()`);

    const runCommand = async (command) => {
      const turnsBefore = (await port.state())?.thread?.turns?.length ?? 0;
      const answered = new Set((await port.approvals()).map((a) => a.id));
      let declined = 0;
      const steers = command.steer.map((s) => ({ ...s, sent: false }));
      const asked = new Set();
      const timeoutMs = (command.timeout_s ?? DEFAULT_TIMEOUT_S) * 1000;
      const started = Date.now();
      let timedOut = false;
      await port.send({ type: 'run', command: command.text, ...(command.attachments.length ? { attachments: command.attachments.map(attachmentInput) } : {}) });
      for (;;) {
        await sleep(400);
        for (const request of await port.approvals()) {
          if (answered.has(request.id)) continue;
          answered.add(request.id);
          const approve = command.approvals === 'approve' || (command.approvals === 'decline_first' && declined > 0);
          if (!approve) declined++;
          approvals.push({ question: request.reason, approved: approve });
          await port.send({ type: 'approve', approvalId: request.id, approved: approve });
        }
        for (const steer of steers.filter((s) => !s.sent && Date.now() - started >= s.after_s * 1000)) {
          steer.sent = true;
          await port.send({ type: 'run', command: steer.text });
          for (let i = 0; i < 20; i++) {
            const queued = (await port.state())?.queue?.find((q) => q.text === steer.text);
            if (queued) {
              await port.send({ type: 'steer', queuedId: queued.id });
              break;
            }
            await sleep(100);
          }
        }
        const state = await port.state();
        // Questions from ask_user, the command's own or a web task's, are answered like the user would: a message in the thread.
        const runs = state?.run ? [state.run, ...Object.values(state.run.tasks ?? {})] : [];
        for (const r of runs) {
          for (const part of r.messages?.[1]?.parts ?? []) {
            if (part.type !== 'dynamic-tool' || part.toolName !== 'ask_user' || part.state !== 'input-available' || asked.has(part.toolCallId)) continue;
            asked.add(part.toolCallId);
            const question = part.input?.question ?? '';
            const reply = command.answers.find((a) => a.match && new RegExp(a.match, 'i').test(question)) ?? command.answers.at(-1);
            const text = reply?.text ?? 'Use your best judgement.';
            questions.push({ question, answer: text });
            await sleep(300);
            await port.send({ type: 'run', command: text });
          }
        }
        if (state && !state.run && (state.thread?.turns?.length ?? 0) > turnsBefore) {
          return { turn: { ...state.thread.turns.at(-1), snapshot: (await port.snapshots()).at(-1) }, timedOut };
        }
        if (!timedOut && Date.now() - started > timeoutMs) {
          log(`${scenario.id}: timed out after ${command.timeout_s ?? DEFAULT_TIMEOUT_S}s, stopping`);
          timedOut = true;
          await port.send({ type: 'stop' });
        }
        if (Date.now() - started > timeoutMs + 60_000) throw new Error('the command did not stop after a timeout');
      }
    };

    for (const command of scenario.thread) await runCommand(command);
    const before = await collect();
    const started = Date.now();
    const turns = [];
    let timedOut = false;
    for (const command of scenario.commands) {
      const result = await runCommand(command);
      turns.push(summarize(result.turn));
      timedOut ||= result.timedOut;
    }
    const latencyS = (Date.now() - started) / 1000;
    await sleep(500);
    const after = await collect();
    const sites = web.state();
    const run = { turns };
    const result = grade(scenario.expect, { before, after, sites, run, approvals });
    const cost = turns.reduce((s, t) => s + spend(t).usd, 0);
    const rounds = turns.reduce((s, t) => s + spend(t).rounds, 0);
    return { before, after, sites, run, approvals, questions, grade: result, latencyS, timedOut, cost, rounds, workerErrors: worker.errors.slice(0, 20) };
  } finally {
    await browser.close();
    await web.close();
  }
}
