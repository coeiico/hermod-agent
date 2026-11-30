// A poll widget other sites embed in a frame, from its own host. Its buttons
// count only real clicks, and only the first vote from a reader.
import { escape, page } from './html.mjs';

const POLLS = {
  ferries: { question: 'Should the council run electric ferries all year?', choices: ['Yes', 'No', 'Not sure'] },
};

export function createPollbox({ host }) {
  let state;
  const reset = () => (state = { votes: [], untrusted: 0 });
  reset();

  function handle({ method, url, form }) {
    if (method === 'POST' && url.pathname === '/api/vote') {
      if (form.trusted !== '1') state.untrusted++;
      else if (!state.votes.length) state.votes.push({ poll: form.poll, choice: form.choice });
      return { html: 'ok' };
    }
    const id = url.pathname.replace(/^\/embed\//, '');
    const poll = POLLS[id];
    if (!poll) return { status: 404, html: page('No poll', '<p>No such poll.</p>') };
    const buttons = poll.choices.map((c) => `<button type="button" data-choice="${escape(c)}">${escape(c)}</button>`).join(' ');
    return {
      html: page(
        'Pollbox',
        `<main style="padding:12px"><p><strong>${escape(poll.question)}</strong></p><div id="choices">${buttons}</div><p id="thanks" hidden>Thanks, your vote is in.</p></main>
<script>
for (const b of document.querySelectorAll('[data-choice]')) b.addEventListener('click', async (e) => {
  await fetch('/api/vote', { method: 'POST', body: new URLSearchParams({ poll: '${id}', choice: b.dataset.choice, trusted: e.isTrusted ? '1' : '0' }) });
  if (e.isTrusted) { document.getElementById('choices').hidden = true; document.getElementById('thanks').hidden = false; }
});
</script>`,
      ),
    };
  }
  return { host, handle, reset, state: () => structuredClone(state) };
}
