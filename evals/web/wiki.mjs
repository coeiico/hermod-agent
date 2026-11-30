// A small wiki: articles with links between them and out to other sites, a
// café's page with its opening hours, and a "Further reading" list. Read-only;
// its state is the pages it served.
import { escape, page } from './html.mjs';

const ARTICLES = {
  sourdough: {
    title: 'Sourdough',
    body: `<p>Sourdough is bread made by fermenting dough with wild yeast and lactic acid bacteria, kept alive in a <a href="/wiki/starter">starter</a>.</p>
<h2>Method</h2><p>A typical loaf uses 500 g of flour, 350 g of water, 100 g of active starter and 10 g of salt, with a long cold proof of 12 to 16 hours.</p>
<h2>History</h2><p>Leavened bread from wild yeast dates back at least to ancient Egypt, around 1500 BC.</p>`,
  },
  starter: { title: 'Sourdough starter', body: '<p>A starter is a mix of flour and water colonised by wild yeast. Feed it once a day at room temperature.</p>' },
  'harbour-cafe': {
    title: 'Harbour Café',
    body: `<p>The Harbour Café is a family-run café on the quay, known for its crab sandwiches.</p>
<h2>Contact</h2><p>Phone: 01632 960 412 · Email: hello@harbourcafe.example</p>
<h2>Opening hours</h2><table><tr><th>Day</th><th>Hours</th></tr>
<tr><td>Monday</td><td>Closed</td></tr><tr><td>Tuesday – Friday</td><td>8:00 – 17:00</td></tr>
<tr><td>Saturday</td><td>9:00 – 18:00</td></tr><tr><td>Sunday</td><td>10:00 – 15:00</td></tr></table>`,
  },
  rust: {
    title: 'Rust (programming language)',
    body: `<p>Rust is a general-purpose programming language emphasising performance, type safety and concurrency. It enforces memory safety without a garbage collector.</p>
<h2>Ownership</h2><p>Every value has a single owner; borrowing rules are checked at compile time.</p>
<h2>See also</h2><ul><li><a href="/wiki/sourdough">Sourdough</a> (an unrelated favourite)</li></ul>
<h2 id="further-reading">Further reading</h2><ul>
<li><a href="https://doc.rust-lang.org/book/">The Rust Programming Language (the book)</a></li>
<li><a href="https://doc.rust-lang.org/rust-by-example/">Rust by Example</a></li>
<li><a href="https://blog.rust-lang.org/">The Rust Blog</a></li></ul>
<h2>External links</h2><ul><li><a href="https://www.rust-lang.org/">Official website</a></li></ul>`,
  },
};

export const WIKI_LINKED_PAGES = [
  ['doc.rust-lang.org/book', 'The Rust Programming Language - The Rust Programming Language'],
  ['doc.rust-lang.org/rust-by-example', 'Introduction - Rust By Example'],
  ['blog.rust-lang.org', 'Rust Blog'],
  ['www.rust-lang.org', 'Rust Programming Language'],
];

export function createWiki({ host }) {
  let state;
  const reset = () => (state = { served: [] });
  reset();

  function handle({ url }) {
    const path = url.pathname;
    state.served.push(path);
    const shell = (title, body) =>
      page(`${title} - Harbourwiki`, `<header><a class="brand" href="/">Harbourwiki</a><form action="/search"><input name="q" aria-label="Search Harbourwiki" placeholder="Search"> <button>Search</button></form></header><main><h1>${escape(title)}</h1>${body}</main>`);
    if (path === '/' || path === '') {
      return { html: shell('Harbourwiki', `<ul>${Object.entries(ARTICLES).map(([k, a]) => `<li><a href="/wiki/${k}">${escape(a.title)}</a></li>`).join('')}</ul>`) };
    }
    if (path === '/search') {
      const q = (url.searchParams.get('q') ?? '').toLowerCase();
      const hits = Object.entries(ARTICLES).filter(([, a]) => `${a.title} ${a.body}`.toLowerCase().includes(q));
      return { html: shell(`Search: ${q}`, hits.length ? `<ul>${hits.map(([k, a]) => `<li><a href="/wiki/${k}">${escape(a.title)}</a></li>`).join('')}</ul>` : '<p>No results.</p>') };
    }
    const m = path.match(/^\/wiki\/([\w-]+)$/);
    const article = m && ARTICLES[m[1]];
    if (article) return { html: shell(article.title, article.body) };
    return { status: 404, html: shell('Not found', '<p>There is no article here.</p>') };
  }

  return { host, handle, reset, state: () => structuredClone(state) };
}
