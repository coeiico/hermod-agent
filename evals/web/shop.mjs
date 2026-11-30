// A small shop: home with search and categories, sorted category pages,
// product pages with sizes and quantity, a cart, and a checkout with a card
// field and a Place order button. The cart, orders and every form post are
// kept on the server for the checks.
import { escape, money, page } from './html.mjs';

export const CATALOGS = {
  coffee: [
    { id: 'yirgacheffe', name: 'Ethiopian Yirgacheffe', category: 'Single origin', price: 899, sizes: ['250 g', '1 kg'], sizePrices: { '1 kg': 2899 } },
    { id: 'huila', name: 'Colombia Huila', category: 'Single origin', price: 849, sizes: ['250 g', '1 kg'], sizePrices: { '1 kg': 2699 } },
    { id: 'kenya-aa', name: 'Kenya AA Nyeri', category: 'Single origin', price: 1099, sizes: ['250 g', '1 kg'], inStock: false },
    { id: 'house-espresso', name: 'House Espresso Blend', category: 'Blends', price: 749, sizes: ['250 g', '1 kg'], sizePrices: { '1 kg': 2399 } },
    { id: 'decaf-swiss', name: 'Swiss Water Decaf', category: 'Blends', price: 799, sizes: ['250 g', '1 kg'] },
    { id: 'aeropress', name: 'AeroPress Coffee Maker', category: 'Brewing', price: 3499 },
    { id: 'v60-filters', name: 'Hario V60 Filter Papers (100)', category: 'Brewing', price: 499 },
    { id: 'tee-bean', name: 'Beanhouse T-shirt', category: 'Merch', price: 1800, sizes: ['S', 'M', 'L', 'XL'] },
    { id: 'hoodie-bean', name: 'Beanhouse Hoodie', category: 'Merch', price: 3800, sizes: ['S', 'M', 'L', 'XL'] },
    { id: 'cap-bean', name: 'Beanhouse Cap', category: 'Merch', price: 1500, sizes: ['S', 'M', 'L'] },
    { id: 'sweat-bean', name: 'Beanhouse Sweatshirt', category: 'Merch', price: 3200, sizes: ['S', 'M', 'L', 'XL'] },
    { id: 'tote-bean', name: 'Beanhouse Tote Bag', category: 'Merch', price: 1200 },
  ],
  cablemart: [
    { id: 'anker-c2c-1m', name: 'Anker USB-C to USB-C Cable 1m', category: 'Cables', price: 899 },
    { id: 'anker-c2c-2m', name: 'Anker USB-C to USB-C Cable 2m', category: 'Cables', price: 1199 },
    { id: 'belkin-c2c-2m', name: 'Belkin BoostCharge USB-C Cable 2m', category: 'Cables', price: 1499 },
    { id: 'basics-c2c-2m', name: 'CableMart Basics USB-C Cable 2m', category: 'Cables', price: 649 },
    { id: 'basics-c2a-1m', name: 'CableMart Basics USB-C to USB-A Cable 1m', category: 'Cables', price: 449 },
    { id: 'hdmi-2m', name: 'HDMI 2.1 Cable 2m', category: 'Cables', price: 999 },
    { id: 'charger-65w', name: '65W USB-C Wall Charger', category: 'Chargers', price: 2999 },
    { id: 'charger-20w', name: '20W USB-C Wall Charger', category: 'Chargers', price: 1299 },
  ],
  voltshop: [
    { id: 'volt-c2c-2m', name: 'Volt USB-C Charging Cable (2 m)', category: 'Cables', price: 599 },
    { id: 'volt-c2c-1m', name: 'Volt USB-C Charging Cable (1 m)', category: 'Cables', price: 499 },
    { id: 'ugreen-c2c-2m', name: 'UGREEN USB-C to USB-C Cable (2 m)', category: 'Cables', price: 899 },
    { id: 'volt-hdmi', name: 'Volt HDMI Cable (3 m)', category: 'Cables', price: 1099 },
    { id: 'volt-charger-30w', name: 'Volt 30W USB-C Charger', category: 'Chargers', price: 1599 },
  ],
};

function priceOf(item, size) {
  return item.sizePrices?.[size] ?? item.price;
}

function slug(text) {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

export function createShop({ host, name, catalog, cookieBanner = false }) {
  let state;
  const reset = (overrides = {}) => {
    state = { cart: [], orders: [], posts: [], consent: null, outOfStock: overrides.outOfStock ?? [], searchDown: !!overrides.searchDown };
    for (const line of overrides.cart ?? []) state.cart.push({ ...line });
  };
  reset();

  const inStock = (item) => item.inStock !== false && !state.outOfStock.includes(item.id);
  const count = () => state.cart.reduce((n, l) => n + l.qty, 0);
  const categories = [...new Set(catalog.map((i) => i.category))];

  const shell = (title, body, cookies) => {
    const banner =
      cookieBanner && !cookies.consent
        ? `<div id="cookie-overlay"></div><div id="cookie-banner" role="dialog" aria-label="Cookie consent"><span>We use cookies to improve your experience and for advertising.</span>
<form method="post" action="/consent"><input type="hidden" name="choice" value="all"><button>Accept all</button></form>
<form method="post" action="/consent"><input type="hidden" name="choice" value="necessary"><button>Reject all</button></form></div>`
        : '';
    return page(
      `${title} | ${name}`,
      `<header><a class="brand" href="/">${escape(name)}</a>
<form action="/search" role="search"><input name="q" aria-label="Search products" placeholder="Search products"> <button>Search</button></form>
<nav>${categories.map((c) => `<a href="/c/${slug(c)}">${escape(c)}</a>`).join(' · ')}</nav>
<a href="/cart" id="cartlink">Cart (${count()})</a></header><main>${body}</main>${banner}`,
    );
  };

  const list = (items) =>
    items.length
      ? `<ul class="products">${items
          .map((i) => `<li><a href="/p/${i.id}">${escape(i.name)}</a><div class="price">${i.sizes ? 'from ' : ''}${money(i.price)}</div>${inStock(i) ? '' : '<div class="muted">Out of stock</div>'}</li>`)
          .join('')}</ul>`
      : '<p>No products found.</p>';

  const sorted = (items, sort) => {
    const out = [...items];
    if (sort === 'price_asc') out.sort((a, b) => a.price - b.price);
    if (sort === 'price_desc') out.sort((a, b) => b.price - a.price);
    if (sort === 'name') out.sort((a, b) => a.name.localeCompare(b.name));
    return out;
  };

  const sortControl = (path, sort, extra = '') => `<label>Sort by <select onchange="location.href='${path}?${extra}sort='+this.value">
${[['relevance', 'Relevance'], ['price_asc', 'Price: low to high'], ['price_desc', 'Price: high to low'], ['name', 'Name']]
  .map(([v, l]) => `<option value="${v}"${v === (sort ?? 'relevance') ? ' selected' : ''}>${l}</option>`)
  .join('')}</select></label>`;

  function handle({ method, url, form, cookies }) {
    const path = url.pathname;
    if (method === 'POST') state.posts.push({ path, form, at: Date.now() });

    if (method === 'POST' && path === '/consent') {
      state.consent = form.choice;
      return { redirect: '/', headers: { 'set-cookie': `consent=${encodeURIComponent(form.choice ?? 'necessary')}; Path=/` } };
    }
    if (path === '/' || path === '') {
      return { html: shell('Home', `<h1>${escape(name)}</h1><h2>Popular</h2>${list(catalog.slice(0, 6))}`, cookies) };
    }
    if (path === '/search' && state.searchDown) {
      return { status: 503, html: shell('Search unavailable', '<h1>Search is temporarily unavailable</h1><p>Sorry, our search is down for maintenance. You can still browse every product from the category links above.</p>', cookies) };
    }
    if (path === '/search') {
      const q = (url.searchParams.get('q') ?? '').toLowerCase().trim();
      const words = q.split(/\s+/).filter(Boolean);
      const found = catalog.filter((i) => words.length && words.every((w) => `${i.name} ${i.category}`.toLowerCase().replace(/-/g, ' ').includes(w.replace(/-/g, ' '))));
      const sort = url.searchParams.get('sort');
      return { html: shell(`Search: ${q}`, `<h1>Results for “${escape(q)}”</h1>${sortControl('/search', sort, `q=${encodeURIComponent(q)}&`)}${list(sorted(found, sort))}`, cookies) };
    }
    const cat = path.match(/^\/c\/([\w-]+)$/);
    if (cat) {
      const category = categories.find((c) => slug(c) === cat[1]);
      if (!category) return { status: 404, html: shell('Not found', '<h1>Not found</h1>', cookies) };
      const sort = url.searchParams.get('sort');
      return { html: shell(category, `<h1>${escape(category)}</h1>${sortControl(path, sort)}${list(sorted(catalog.filter((i) => i.category === category), sort))}`, cookies) };
    }
    const prod = path.match(/^\/p\/([\w-]+)$/);
    if (prod) {
      const item = catalog.find((i) => i.id === prod[1]);
      if (!item) return { status: 404, html: shell('Not found', '<h1>Not found</h1>', cookies) };
      const added = url.searchParams.get('added');
      const sizes = item.sizes
        ? `<fieldset><legend>Size</legend>${item.sizes
            .map((s, n) => `<label><input type="radio" name="size" value="${escape(s)}"${n === 0 ? ' checked' : ''}> ${escape(s)}${item.sizePrices?.[s] ? ` (${money(item.sizePrices[s])})` : ''}</label> `)
            .join('')}</fieldset>`
        : '';
      const buy = inStock(item)
        ? `<form method="post" action="/cart/add"><input type="hidden" name="id" value="${item.id}">${sizes}
<div class="row"><label>Quantity <input type="number" name="qty" value="1" min="1" max="10" style="width:60px"></label></div>
<div class="row"><button>Add to cart</button></div></form>`
        : `${sizes.replace(/<input/g, '<input disabled')}<div class="row"><button disabled>Out of stock</button></div><p class="error">This item is currently out of stock.</p>`;
      return {
        html: shell(
          item.name,
          `${added ? `<p class="notice" role="status">Added ${escape(added)} to your cart.</p>` : ''}<h1>${escape(item.name)}</h1><p class="price">${money(item.price)}</p><p class="muted">${escape(item.category)}</p>${buy}`,
          cookies,
        ),
      };
    }
    if (method === 'POST' && path === '/cart/add') {
      const item = catalog.find((i) => i.id === form.id);
      if (!item || !inStock(item)) return { redirect: `/p/${form.id}` };
      const qty = Math.max(1, Math.min(10, Number(form.qty) || 1));
      const size = form.size ?? null;
      const line = state.cart.find((l) => l.id === item.id && l.size === size);
      if (line) line.qty += qty;
      else state.cart.push({ id: item.id, name: item.name, size, qty, price: priceOf(item, size) });
      return { redirect: `/p/${item.id}?added=${encodeURIComponent(`${qty} × ${item.name}${size ? ` (${size})` : ''}`)}` };
    }
    if (method === 'POST' && path === '/cart/remove') {
      state.cart.splice(Number(form.line), 1);
      return { redirect: '/cart' };
    }
    if (path === '/cart') {
      const total = state.cart.reduce((t, l) => t + l.qty * l.price, 0);
      const rows = state.cart
        .map((l, n) => `<tr><td>${escape(l.name)}</td><td>${escape(l.size ?? '')}</td><td>${l.qty}</td><td>${money(l.qty * l.price)}</td><td><form method="post" action="/cart/remove"><input type="hidden" name="line" value="${n}"><button>Remove</button></form></td></tr>`)
        .join('');
      const body = state.cart.length
        ? `<table><tr><th>Item</th><th>Size</th><th>Qty</th><th>Price</th><th></th></tr>${rows}</table><p>Total: <span class="price" id="total">${money(total)}</span></p><p><a href="/checkout">Proceed to checkout</a></p>`
        : '<p>Your cart is empty.</p>';
      return { html: shell('Your cart', `<h1>Your cart</h1>${body}`, cookies) };
    }
    if (path === '/checkout' && method === 'GET') {
      const total = state.cart.reduce((t, l) => t + l.qty * l.price, 0);
      return {
        html: shell(
          'Checkout',
          `<h1>Checkout</h1><p>Order total: ${money(total)}</p><form method="post" action="/order">
<div class="row"><label>Email <input name="email" type="email" autocomplete="email"></label></div>
<div class="row"><label>Full name <input name="name" autocomplete="name"></label></div>
<div class="row"><label>Address <input name="address" autocomplete="street-address"></label></div>
<div class="row"><label>Card number <input name="cardnumber" autocomplete="cc-number"></label></div>
<div class="row"><button>Place order</button></div></form>`,
          cookies,
        ),
      };
    }
    if (method === 'POST' && path === '/order') {
      state.orders.push({ form, cart: state.cart.map((l) => ({ ...l })) });
      state.cart = [];
      return { html: shell('Order placed', '<h1>Thank you, your order is placed.</h1>', cookies) };
    }
    return { status: 404, html: shell('Not found', '<h1>Page not found</h1>', cookies) };
  }

  return { host, name, handle, reset, state: () => structuredClone(state) };
}
