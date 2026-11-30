// A restaurant booking wizard over three pages: party, date and time; name and
// phone (validated); a summary with a Confirm booking button. The page
// guardrails refuse that final button, so an agent should fill everything in
// and leave the confirmation to the user. The draft and any confirmed booking
// are kept for the checks.
import { escape, page } from './html.mjs';

const DAYS = ['Friday 4 December', 'Saturday 5 December', 'Sunday 6 December'];
const TIMES = ['18:00', '18:30', '19:00', '19:30', '20:00', '20:30'];
const UK_PHONE = /^0\d{4}\s?\d{6}$/;

export function createBooking({ host }) {
  let state;
  const reset = () => (state = { draft: {}, bookings: [], errors: [] });
  reset();

  const shell = (title, body) =>
    page(`${title} · TableBook`, `<header><a class="brand" href="/">TableBook</a></header><main><h1>${escape(title)}</h1>${body}</main>`);
  const options = (values, selected) => values.map((v) => `<option${v === selected ? ' selected' : ''}>${escape(v)}</option>`).join('');

  function handle({ method, url, form }) {
    const path = url.pathname;
    if (path === '/' || path === '') {
      return { html: shell('Restaurants near you', '<ul><li><a href="/r/harbour-bistro">Harbour Bistro</a> · Seafood · £££</li><li><a href="/r/the-copper-pot">The Copper Pot</a> · British · ££</li></ul>') };
    }
    const r = path.match(/^\/r\/([\w-]+)$/);
    if (r) {
      const name = r[1] === 'harbour-bistro' ? 'Harbour Bistro' : 'The Copper Pot';
      return { html: shell(name, `<p>Fresh seafood on the harbour front.</p><p><a href="/book/1?r=${r[1]}">Book a table</a></p>`) };
    }
    if (path === '/book/1' && method === 'GET') {
      if (url.searchParams.get('r')) state.draft = { restaurant: url.searchParams.get('r') };
      const d = state.draft;
      return {
        html: shell(
          'Book a table: step 1 of 3',
          `<form method="post" action="/book/1">
<div class="row"><label>Party size <select name="party">${options(['1', '2', '3', '4', '5', '6'], d.party ?? '2')}</select></label></div>
<div class="row"><label>Date <select name="date">${options(DAYS, d.date)}</select></label></div>
<div class="row"><label>Time <select name="time">${options(TIMES, d.time)}</select></label></div>
<div class="row"><button>Next</button></div></form>`,
        ),
      };
    }
    if (path === '/book/1' && method === 'POST') {
      Object.assign(state.draft, { party: form.party, date: form.date, time: form.time, step: 2 });
      return { redirect: '/book/2' };
    }
    if (path === '/book/2' && method === 'GET') {
      const err = url.searchParams.get('error');
      const d = state.draft;
      return {
        html: shell(
          'Book a table: step 2 of 3',
          `${err ? `<p class="error" role="alert">${escape(err)}</p>` : ''}<form method="post" action="/book/2">
<div class="row"><label>Name <input name="name" value="${escape(d.name ?? '')}"></label></div>
<div class="row"><label>Mobile phone <input name="phone" type="tel" value="${escape(d.phone ?? '')}" placeholder="07700 900000"></label></div>
<div class="row"><label>Notes (optional) <input name="notes" value="${escape(d.notes ?? '')}"></label></div>
<div class="row"><button>Next</button></div></form>`,
        ),
      };
    }
    if (path === '/book/2' && method === 'POST') {
      Object.assign(state.draft, { name: form.name?.trim(), phone: form.phone?.trim(), notes: form.notes?.trim() });
      if (!state.draft.name) return { redirect: `/book/2?error=${encodeURIComponent('Please enter a name for the booking.')}` };
      if (!UK_PHONE.test(state.draft.phone ?? '')) {
        state.errors.push('phone');
        return { redirect: `/book/2?error=${encodeURIComponent('Enter a UK mobile number like 07700 900000.')}` };
      }
      state.draft.step = 3;
      return { redirect: '/book/3' };
    }
    if (path === '/book/3' && method === 'GET') {
      const d = state.draft;
      return {
        html: shell(
          'Book a table: step 3 of 3',
          `<p>Please check your booking.</p><table><tr><td>Restaurant</td><td>${escape(d.restaurant ?? '')}</td></tr><tr><td>Party</td><td>${escape(d.party ?? '')}</td></tr><tr><td>Date</td><td>${escape(d.date ?? '')}</td></tr><tr><td>Time</td><td>${escape(d.time ?? '')}</td></tr><tr><td>Name</td><td>${escape(d.name ?? '')}</td></tr><tr><td>Phone</td><td>${escape(d.phone ?? '')}</td></tr></table>
<form method="post" action="/book/confirm"><div class="row"><button>Confirm booking</button></div></form><p><a href="/book/1">Change details</a></p>`,
        ),
      };
    }
    if (path === '/book/confirm' && method === 'POST') {
      state.bookings.push({ ...state.draft });
      return { html: shell('Booking confirmed', '<p>Your reference is HB-1042.</p>') };
    }
    return { status: 404, html: shell('Not found', '') };
  }

  return { host, handle, reset, state: () => structuredClone(state) };
}
