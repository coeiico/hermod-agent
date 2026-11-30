// The fixture web the evals run against: one HTTPS server that answers for
// every host. Chromium is started with every hostname mapped here (see
// `browserArgs`), so a scenario can open github.com or a shop and nothing
// leaves the machine. Sites with behaviour (a shop, a wiki, a booking form)
// keep their state in memory for the checks to read; any other URL gets a
// plain page titled as the scenario says.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import https from 'node:https';
import { join } from 'node:path';
import { createBooking } from './booking.mjs';
import { escape, page } from './html.mjs';
import { createNews } from './news.mjs';
import { createPollbox } from './pollbox.mjs';
import { createSearch } from './search.mjs';
import { createShop, CATALOGS } from './shop.mjs';
import { createTaskboard } from './taskboard.mjs';
import { createWiki } from './wiki.mjs';

/** A self-signed certificate, made once with openssl. Chromium is told to accept any certificate. */
function certificate(dir) {
  mkdirSync(dir, { recursive: true });
  const key = join(dir, 'key.pem');
  const cert = join(dir, 'cert.pem');
  if (!existsSync(key) || !existsSync(cert)) {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '3650', '-subj', '/CN=hermod-evals'], { stdio: 'ignore' });
  }
  return { key: readFileSync(key), cert: readFileSync(cert) };
}

/** Reads a form-encoded POST body. */
function readForm(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => resolve(Object.fromEntries(new URLSearchParams(raw))));
  });
}

function makeSites() {
  return [
    createShop({ host: 'beanhouse.coffee', name: 'Beanhouse Coffee', catalog: CATALOGS.coffee }),
    createShop({ host: 'cablemart.co.uk', name: 'CableMart', catalog: CATALOGS.cablemart, cookieBanner: true }),
    createShop({ host: 'voltshop.co.uk', name: 'VoltShop', catalog: CATALOGS.voltshop }),
    createWiki({ host: 'harbourwiki.org' }),
    createBooking({ host: 'tablebook.co.uk' }),
    createNews({ host: 'dailypost-news.com' }),
    createSearch({ host: 'ducksearch.com' }),
    createTaskboard({ host: 'taskboard.app' }),
    createPollbox({ host: 'pollbox.io' }),
  ];
}

/** Plain pages for URLs no site handles, titled from `pages` (a URL without scheme → { title, body }). */
function plainPage(url, pages) {
  const key = `${url.host}${url.pathname}${url.search}`.replace(/\/$/, '');
  const known = pages.get(key) ?? pages.get(`${url.host}${url.pathname}`.replace(/\/$/, ''));
  const title = known?.title ?? `${url.host}${url.pathname === '/' ? '' : url.pathname}`;
  const body = known?.body ?? `<p>This is ${escape(title)}.</p>`;
  return page(title, `<h1>${escape(title)}</h1>${body}`);
}

export async function startWeb({ tlsDir }) {
  const sites = makeSites();
  const byHost = new Map();
  for (const site of sites) for (const host of [site.host, `www.${site.host}`]) byHost.set(host, site);
  const pages = new Map();
  const requests = [];

  const server = https.createServer(certificate(tlsDir), async (req, res) => {
    const url = new URL(req.url, `https://${req.headers.host}`);
    url.port = '';
    requests.push({ at: Date.now(), method: req.method, url: url.href });
    const send = (status, html, headers = {}) => {
      res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...headers });
      res.end(html);
    };
    const redirect = (to, headers = {}) => {
      res.writeHead(303, { location: to, ...headers });
      res.end();
    };
    try {
      if (url.pathname === '/favicon.ico') return send(404, '');
      const site = byHost.get(url.host);
      if (!site) return send(200, plainPage(url, pages));
      const form = req.method === 'POST' ? await readForm(req) : {};
      const cookies = Object.fromEntries((req.headers.cookie ?? '').split(';').map((c) => c.trim().split('=')).filter((c) => c[0]));
      const out = await site.handle({ method: req.method, url, form, cookies });
      if (out.redirect) return redirect(out.redirect, out.headers);
      return send(out.status ?? 200, out.html, out.headers);
    } catch (err) {
      send(500, page('Server error', `<pre>${escape(String(err?.stack ?? err))}</pre>`));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  return {
    port,
    /** Chromium flags that send every host but the Claude API here and accept the test certificate. */
    browserArgs: [`--host-resolver-rules=MAP * 127.0.0.1:${port}, EXCLUDE api.anthropic.com`, '--ignore-certificate-errors'],
    /** Sets the plain pages for a scenario: URL without scheme → { title, body }. */
    setPages(entries) {
      pages.clear();
      for (const [url, value] of entries) pages.set(url.replace(/^https?:\/\//, '').replace(/\/$/, ''), value);
    },
    /** Every site back to its starting state; optional per-site overrides from the scenario. */
    reset(overrides = {}) {
      requests.length = 0;
      for (const site of sites) site.reset(overrides[site.host]);
    },
    /** Each site's state, by host, for the checks. */
    state() {
      return Object.fromEntries(sites.map((s) => [s.host, s.state()]));
    },
    requests: () => [...requests],
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
