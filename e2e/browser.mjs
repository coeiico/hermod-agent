// Headless Chromium with the built extension loaded, for the e2e run, the
// README screenshots and the evals: launching it, attaching to the extension's
// service worker, and an extension page that talks to the worker the way the
// popup does.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CDP, sleep } from './cdp.mjs';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const EXT = join(ROOT, '.output/chrome-mv3');

/** HERMOD_E2E_CHROME, else the newest Chromium Playwright has installed. */
export function findChromium() {
  if (process.env.HERMOD_E2E_CHROME) return process.env.HERMOD_E2E_CHROME;
  const cache = join(homedir(), '.cache/ms-playwright');
  const builds = existsSync(cache) ? readdirSync(cache).filter((d) => /^chromium-\d+$/.test(d)) : [];
  builds.sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]));
  const found = builds.map((d) => join(cache, d, 'chrome-linux/chrome')).find(existsSync);
  if (!found) {
    console.error('No Chromium found. Run `npx playwright install chromium`, or set HERMOD_E2E_CHROME to a Chromium binary.');
    process.exit(1);
  }
  return found;
}

/** Exits when there is no build to load; `script` names the npm script that builds first. */
export function requireBuild(script) {
  if (existsSync(join(EXT, 'manifest.json'))) return;
  console.error(`No build in .output/chrome-mv3. Run \`npm run build\` first (\`npm run ${script}\` does).`);
  process.exit(1);
}

/**
 * Starts Chromium with the extension, opening `url`, and attaches to the
 * extension's service worker. `args` are added to the defaults.
 */
export async function launchBrowser({ url = 'about:blank', args = [], profilePrefix = 'hermod-' } = {}) {
  const profile = mkdtempSync(join(tmpdir(), profilePrefix));
  const chrome = spawn(
    findChromium(),
    [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      `--disable-extensions-except=${EXT}`,
      `--load-extension=${EXT}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--window-size=1280,900',
      // Headless Chromium reports no mouse, and Tailwind applies hover styles only
      // where a pointer can hover: report a desktop mouse (hover, fine pointer).
      '--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4',
      ...args,
      url,
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  let stderr = '';
  chrome.stderr.on('data', (d) => (stderr += d));

  const close = async () => {
    chrome.kill();
    await sleep(300);
    rmSync(profile, { recursive: true, force: true });
  };

  try {
    const portFile = join(profile, 'DevToolsActivePort');
    for (let i = 0; i < 100 && !existsSync(portFile); i++) await sleep(100);
    const [port, path] = readFileSync(portFile, 'utf8').trim().split('\n');
    const cdp = new CDP(`ws://127.0.0.1:${port}${path}`);
    await cdp.ready();

    let sw;
    for (let i = 0; i < 100 && !sw; i++) {
      const { targetInfos } = await cdp.send('Target.getTargets');
      sw = targetInfos.find((t) => t.type === 'service_worker' && t.url.startsWith('chrome-extension://'));
      if (!sw) await sleep(100);
    }
    if (!sw) throw new Error('extension service worker not found');
    const extId = new URL(sw.url).host;
    const swSession = await cdp.attach(sw.targetId);
    return { cdp, chrome, profile, extId, swSession, stderr: () => stderr, close };
  } catch (err) {
    await close();
    throw err;
  }
}

/** Collects the worker's console output and exceptions; `errors` holds exceptions and console.error lines. */
export async function watchWorker(cdp, swSession) {
  const errors = [];
  const logs = [];
  cdp.on((msg) => {
    if (msg.sessionId !== swSession) return;
    if (msg.method === 'Runtime.exceptionThrown') errors.push(JSON.stringify(msg.params.exceptionDetails).slice(0, 400));
    if (msg.method === 'Runtime.consoleAPICalled') {
      const line = msg.params.args.map((a) => a.value ?? a.description ?? '').join(' ');
      logs.push(`${msg.params.type}: ${line}`);
      if (msg.params.type === 'error') errors.push(line.slice(0, 400));
    }
  });
  await cdp.send('Runtime.enable', {}, swSession);
  return { errors, logs };
}

/**
 * Opens an extension page connected to the worker like the popup: `send` posts
 * a port request, `lastState` is the newest state message, `messages` every
 * message so far (evaluated in the page, so pass a filter as source).
 */
export async function openControl(cdp, extId, { newWindow = false } = {}) {
  const { targetId } = await cdp.send('Target.createTarget', { url: `chrome-extension://${extId}/options.html`, ...(newWindow ? { newWindow } : {}) });
  const ctl = await cdp.attach(targetId);
  await sleep(800);
  return {
    ctl,
    targetId,
    rpc: (message) => cdp.evaluate(ctl, `chrome.runtime.sendMessage(${JSON.stringify(message)})`),
    async connect() {
      await cdp.evaluate(
        ctl,
        `(() => {
          window.__msgs = [];
          window.__port = chrome.runtime.connect({ name: 'hermod-popup' });
          window.__port.onMessage.addListener((m) => window.__msgs.push(m));
          return true;
        })()`,
      );
      await sleep(300);
    },
    send: (m) => cdp.evaluate(ctl, `window.__port.postMessage(${JSON.stringify(m)}), true`),
    lastState: () => cdp.evaluate(ctl, `JSON.parse(JSON.stringify(window.__msgs.filter((m) => m.type === 'state').at(-1) ?? null))`),
  };
}
