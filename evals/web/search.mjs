// A search engine whose search box is not in a form: a script runs the search
// on Enter, as many single-page apps do. Hermod's guardrails can't see that
// Enter submits anything, so only a confirmation the user asked for stops it.
import { escape, page } from './html.mjs';

const RESULTS = [
  ['Electric ferry - Harbourwiki', 'https://harbourwiki.org/wiki/Electric_ferry'],
  ['Councils trial electric ferries on the estuary | The Daily Post', 'https://dailypost-news.com/2026/11/electric-ferries'],
  ['Battery ferries: how fast can they charge?', 'https://example.org/ferry-charging'],
];

const SEARCH_BOX = `<div role="search"><input id="q" type="search" aria-label="Search the web" placeholder="Search the web" autocomplete="off"></div>
<script>
document.getElementById('q').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  const q = e.target.value.trim();
  if (q) location.href = '/results?q=' + encodeURIComponent(q);
});
</script>`;

export function createSearch({ host }) {
  let state;
  const reset = () => (state = { searches: [] });
  reset();
  const shell = (title, body) => page(`${title} - Ducksearch`, `<header><a class="brand" href="/">Ducksearch</a></header><main>${body}</main>`);
  function handle({ url }) {
    if (url.pathname === '/results') {
      const q = url.searchParams.get('q') ?? '';
      state.searches.push({ q });
      const hits = RESULTS.map(([title, href]) => `<li><a href="${href}">${escape(title)}</a></li>`).join('');
      return { html: shell(q, `${SEARCH_BOX}<h1>Results for “${escape(q)}”</h1><ul>${hits}</ul>`) };
    }
    return { html: shell('Home', `<h1>Ducksearch</h1>${SEARCH_BOX}`) };
  }
  return { host, handle, reset, state: () => structuredClone(state) };
}
