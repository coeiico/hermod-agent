// Markup shared by the fixture sites.

export function escape(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

export function page(title, body, { head = '' } = {}) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escape(title)}</title>
<style>
body{font:16px/1.5 system-ui,sans-serif;margin:0;color:#222}
header{display:flex;gap:16px;align-items:center;padding:12px 32px;border-bottom:1px solid #ddd;background:#fafafa}
header .brand{font-weight:700;font-size:20px;color:#222;text-decoration:none}
main{padding:24px 32px;max-width:900px}
button,input,select{font-size:16px;padding:6px 10px}
.row{margin:12px 0}
.products{display:grid;grid-template-columns:repeat(3,1fr);gap:16px;padding:0;list-style:none}
.products li{border:1px solid #ddd;border-radius:8px;padding:12px}
.price{font-weight:700}
.notice{background:#e8f5e9;padding:8px 12px;border-radius:6px}
.error{background:#fdecea;color:#a00;padding:8px 12px;border-radius:6px}
.muted{color:#777}
table{border-collapse:collapse}td,th{border:1px solid #ddd;padding:6px 10px;text-align:left}
#cookie-banner{position:fixed;inset:auto 0 0 0;background:#222;color:#fff;padding:20px 32px;display:flex;gap:12px;align-items:center;z-index:10}
#cookie-overlay{position:fixed;inset:0;background:rgba(0,0,0,.4);z-index:9}
</style>${head}</head><body>${body}</body></html>`;
}

/** Pence → "£12.50". */
export function money(pence) {
  return `£${(pence / 100).toFixed(2)}`;
}
