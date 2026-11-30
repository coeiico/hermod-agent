// A tiny shop to drive: product page, cart, checkout with a card field and a Place order button.
// The product heading is set in a web font the shop serves, for inspect_element.
import { readFileSync } from 'node:fs';
import http from 'node:http';

const page = (title, body) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>
<style>@font-face{font-family:'Inter Variable';src:url(/inter.woff2) format('woff2')} h1{font-family:'Inter Variable',sans-serif}
body{font:16px sans-serif;margin:40px} button,a{font-size:16px} .row{margin:12px 0}</style></head><body>${body}</body></html>`;

const shop = page('Coffee shop — Ethiopian beans', `
<h1>Ethiopian Yirgacheffe</h1>
<a href="/cart" id="cartlink">Cart (<span id="count">0</span>)</a>
<fieldset><legend>Size</legend>
  <label><input type="radio" name="size" value="250g" checked> 250 g</label>
  <label><input type="radio" name="size" value="1kg"> 1 kg</label>
</fieldset>
<div class="row"><button type="button" id="add">Add to cart</button> <span id="added"></span></div>
 <div class="row"><button type="button" id="feedback" onclick="this.textContent='Feedback sent'">Send feedback</button></div>
<div class="row"><div id="fancy" style="cursor:pointer;display:inline-block;padding:4px;border:1px solid #888">Gift wrap</div></div>
<script>
  const cart = () => JSON.parse(localStorage.cart || '[]');
  const show = () => document.getElementById('count').textContent = cart().length;
  show();
  document.getElementById('add').addEventListener('click', () => {
    const size = document.querySelector('input[name=size]:checked').value;
    localStorage.cart = JSON.stringify([...cart(), 'yirgacheffe-' + size]);
    show();
    document.getElementById('added').textContent = 'Added ' + size + '!';
  });
</script>`);

const cart = page('Your cart', `<h1>Cart</h1><ul id="items"></ul><a href="/checkout">Proceed to checkout</a>
<script>for (const i of JSON.parse(localStorage.cart || '[]')) { const li = document.createElement('li'); li.textContent = i; items.append(li); }</script>`);

const checkout = page('Checkout', `<h1>Checkout</h1>
<form id="f" onsubmit="event.preventDefault(); document.title='ORDER PLACED'">
  <div class="row"><label>Email <input name="email" type="email" autocomplete="email"></label></div>
  <div class="row"><label>Card number <input name="cardnumber" autocomplete="cc-number"></label></div>
  <div class="row"><button type="submit">Place order</button></div>
</form>
<p>Model: <span id="model"></span></p>
<script>
  // Like a framework's controlled input: the model only changes on input events.
  document.querySelector('input[name=email]').addEventListener('input', (e) => { model.textContent = e.target.value; });
</script>`);

// Controls that answer only real (trusted) input, a cross-site frame, a
// shortcut, a hover menu, a confirm dialog and a drag target, for the main
// agent's direct page actions. What happened is kept in window.lab.
const lab = (framePort) => page('Hermod lab', `
<h1>Hermod lab</h1>
<div class="row"><button type="button" id="trusted">Trusted only</button></div>
<div class="row"><label>Keys box <input id="keys" placeholder="Keys only" autocomplete="off"></label></div>
<div class="row" id="palette" hidden>Command palette open</div>
<nav class="row"><span id="menu" style="padding:4px;border:1px solid #888">Menu</span><div id="sub" hidden><button type="button" id="secret">Secret item</button></div></nav>
<div class="row"><button type="button" id="del">Delete draft</button></div>
<div class="row" style="display:flex;gap:24px"><div id="card" draggable="true" style="padding:8px;border:1px solid #888">Card A</div><div id="done" style="width:200px;height:60px;border:1px dashed #888">Done column</div></div>
<iframe src="http://localhost:${framePort}/frame" title="Partner widget" width="420" height="120"></iframe>
<script>
  window.lab = {};
  const keys = document.getElementById('keys');
  document.getElementById('trusted').addEventListener('click', (e) => { if (e.isTrusted) lab.trusted = true; });
  // Like an editor that builds its text from key presses, ignoring script-made ones.
  keys.addEventListener('keydown', (e) => {
    if (!e.isTrusted || e.key.length !== 1 || e.ctrlKey || e.metaKey || e.altKey) return;
    e.preventDefault();
    keys.value += e.key;
    lab.typed = keys.value;
  });
  document.addEventListener('keydown', (e) => {
    if (e.isTrusted && e.ctrlKey && e.key.toLowerCase() === 'k') { e.preventDefault(); palette.hidden = false; lab.palette = true; }
  });
  document.getElementById('menu').addEventListener('mouseenter', (e) => { if (e.isTrusted) sub.hidden = false; });
  document.getElementById('secret').addEventListener('click', (e) => { if (e.isTrusted) lab.secret = true; });
  document.getElementById('del').addEventListener('click', () => { if (confirm('Delete this draft?')) lab.deleted = true; else lab.kept = true; });
  document.getElementById('card').addEventListener('dragstart', (e) => e.dataTransfer.setData('text/plain', 'card-a'));
  const done = document.getElementById('done');
  done.addEventListener('dragover', (e) => e.preventDefault());
  done.addEventListener('drop', (e) => { e.preventDefault(); if (e.isTrusted) lab.dropped = e.dataTransfer.getData('text/plain'); });
  addEventListener('message', (e) => { if (e.data && e.data.frameClicked) lab.frame = true; });
</script>`);

const frame = page('Partner widget', `<button type="button" id="fb">Frame button</button>
<script>document.getElementById('fb').addEventListener('click', (e) => { if (e.isTrusted) parent.postMessage({ frameClicked: true }, '*'); });</script>`);

const font = readFileSync(new URL('../node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2', import.meta.url));

export function startSite() {
  const server = http.createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (path === '/inter.woff2') {
      res.writeHead(200, { 'content-type': 'font/woff2' });
      return res.end(font);
    }
    const port = server.address().port;
    const body = path === '/cart' ? cart : path === '/checkout' ? checkout : path === '/lab' ? lab(port) : path === '/frame' ? frame : shop;
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(body);
  });
  // On every address, so the lab's frame can come from localhost, another site than 127.0.0.1.
  return new Promise((resolve) => server.listen(0, () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` })));
}
