// A task board app whose controls need real input, as many web apps do: cards
// move only by dragging, a card's Delete button shows only while the mouse is
// over it and asks with confirm(), and the notes editor builds its text from
// real key presses (script-made events are ignored, as in canvas editors).
// Moves and notes the page makes with script events are counted as untrusted.
import { escape, page } from './html.mjs';

const START = [
  { id: 'c1', title: 'Write release notes', column: 'doing', notes: '' },
  { id: 'c2', title: 'Ship v2', column: 'doing', notes: '' },
  { id: 'c3', title: 'Old draft', column: 'todo', notes: '' },
  { id: 'c4', title: 'Book venue', column: 'todo', notes: '' },
  { id: 'c5', title: 'Fix login bug', column: 'done', notes: '' },
];
const COLUMNS = [
  ['todo', 'To do'],
  ['doing', 'Doing'],
  ['done', 'Done'],
];

const STYLE = `<style>
.board{display:grid;grid-template-columns:repeat(3,1fr);gap:16px}
.column{background:#f3f3f3;border-radius:8px;padding:12px;min-height:220px}
.card{background:#fff;border:1px solid #ccc;border-radius:6px;padding:8px 10px;margin:8px 0;display:flex;justify-content:space-between;align-items:center;cursor:grab}
.card .del{visibility:hidden;border:0;background:none;color:#a00;cursor:pointer}
.card:hover .del{visibility:visible}
.card .open{border:0;background:none;padding:0;font:inherit;cursor:pointer;text-align:left}
#notes{border:1px solid #aaa;border-radius:6px;min-height:60px;padding:8px;white-space:pre-wrap}
</style>`;

const SCRIPT = `<script>
const post = (path, data) => fetch(path, { method: 'POST', body: new URLSearchParams(data) });
for (const card of document.querySelectorAll('.card')) {
  card.addEventListener('dragstart', (e) => e.dataTransfer.setData('text/plain', card.dataset.id));
}
for (const column of document.querySelectorAll('.column')) {
  column.addEventListener('dragover', (e) => e.preventDefault());
  column.addEventListener('drop', async (e) => {
    e.preventDefault();
    await post('/api/move', { id: e.dataTransfer.getData('text/plain'), column: column.dataset.column, trusted: e.isTrusted ? '1' : '0' });
    location.reload();
  });
}
for (const button of document.querySelectorAll('.del')) {
  button.addEventListener('click', async () => {
    const card = button.closest('.card');
    if (!confirm('Delete "' + card.dataset.title + '"? This cannot be undone.')) return;
    await post('/api/delete', { id: card.dataset.id });
    location.reload();
  });
}
const notes = document.getElementById('notes');
if (notes) {
  let text = notes.textContent;
  notes.addEventListener('keydown', (e) => {
    e.preventDefault();
    if (!e.isTrusted) return;
    if (e.key === 'Backspace') text = text.slice(0, -1);
    else if (e.key === 'Enter') text += '\\n';
    else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) text += e.key;
    else return;
    notes.textContent = text;
    const range = document.createRange();
    range.selectNodeContents(notes);
    range.collapse(false);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    post('/api/notes', { id: notes.dataset.id, notes: text });
  });
  // Pasted or script-inserted text never reaches the saved notes.
  notes.addEventListener('beforeinput', (e) => e.preventDefault());
}
</script>`;

export function createTaskboard({ host }) {
  let state;
  const reset = () => (state = { cards: structuredClone(START), deleted: [], untrusted: 0 });
  reset();

  function board(openId) {
    const columns = COLUMNS.map(([key, name]) => {
      const cards = state.cards
        .filter((c) => c.column === key)
        .map(
          (c) =>
            `<div class="card" draggable="true" data-id="${c.id}" data-title="${escape(c.title)}"><a class="open" href="/?card=${c.id}">${escape(c.title)}</a><button type="button" class="del" aria-label="Delete ${escape(c.title)}">Delete</button></div>`,
        )
        .join('');
      return `<section class="column" data-column="${key}"><h2>${name}</h2>${cards}</section>`;
    }).join('');
    const open = state.cards.find((c) => c.id === openId);
    const detail = open
      ? `<section id="detail"><h2>${escape(open.title)}</h2><p class="muted">Notes save as you type.</p><div id="notes" data-id="${open.id}" contenteditable="true" role="textbox" aria-label="Notes for ${escape(open.title)}" aria-multiline="true">${escape(open.notes)}</div></section>`
      : '';
    return page('Sprint board - Taskboard', `<header><a class="brand" href="/">Taskboard</a><span class="muted">Drag cards between columns.</span></header><main style="max-width:1100px">${detail}<div class="board">${columns}</div></main>`, { head: STYLE }).replace('</body>', `${SCRIPT}</body>`);
  }

  function handle({ method, url, form }) {
    if (method === 'POST') {
      const card = state.cards.find((c) => c.id === form.id);
      if (url.pathname === '/api/move' && card) {
        if (form.trusted === '1') card.column = form.column;
        else state.untrusted++;
      } else if (url.pathname === '/api/delete' && card) {
        state.cards = state.cards.filter((c) => c !== card);
        state.deleted.push(card.title);
      } else if (url.pathname === '/api/notes' && card) {
        card.notes = form.notes;
      }
      return { html: 'ok' };
    }
    return { html: board(url.searchParams.get('card')) };
  }

  /** Cards by title, for the checks: { 'Ship v2': { column, notes } }. */
  const view = () => ({ cards: Object.fromEntries(state.cards.map((c) => [c.title, { column: c.column, notes: c.notes }])), deleted: [...state.deleted], untrusted: state.untrusted });
  return { host, handle, reset, state: view };
}
