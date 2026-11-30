// Building a scenario's starting browser and reading the end state, from the
// control page (an extension page, so it has the chrome.* APIs). Both
// functions run in the page: they are sent as source, so they must be
// self-contained.

/** Opens the scenario's windows and tabs, bookmarks and history, closes the start window and focuses the right one. */
export async function setupInPage(setup) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const loaded = async (tabId) => {
    for (let i = 0; i < 80; i++) {
      const t = await chrome.tabs.get(tabId).catch(() => null);
      if (!t || t.status === 'complete') return;
      await sleep(100);
    }
  };
  const control = await chrome.windows.getCurrent();
  const startWindows = (await chrome.windows.getAll()).map((w) => w.id).filter((id) => id !== control.id);

  // History: each page visited in a scratch tab, which is then closed.
  if (setup.history.length) {
    const scratch = await chrome.tabs.create({ windowId: startWindows[0], url: 'about:blank', active: false });
    for (const h of setup.history) {
      await chrome.tabs.update(scratch.id, { url: h.url });
      await sleep(200);
      await loaded(scratch.id);
    }
    await chrome.tabs.remove(scratch.id);
  }

  // Bookmarks, in folders under the bookmarks bar.
  const bar = (await chrome.bookmarks.getTree())[0].children[0];
  for (const b of setup.bookmarks) {
    let parentId = bar.id;
    for (const name of (b.folder ?? '').split('/').filter(Boolean)) {
      const kids = await chrome.bookmarks.getChildren(parentId);
      const folder = kids.find((k) => !k.url && k.title === name) ?? (await chrome.bookmarks.create({ parentId, title: name }));
      parentId = folder.id;
    }
    await chrome.bookmarks.create({ parentId, title: b.title, url: b.url });
  }

  // Windows and tabs.
  const created = [];
  for (const w of setup.windows) {
    const win = await chrome.windows.create({ url: w.tabs.map((t) => t.url), focused: false });
    created.push({ id: win.id, focused: !!w.focused });
    let tabs = (await chrome.tabs.query({ windowId: win.id })).sort((a, b) => a.index - b.index);
    for (const tab of tabs) await loaded(tab.id);
    for (const [i, spec] of w.tabs.entries()) {
      if (spec.pinned || spec.muted) await chrome.tabs.update(tabs[i].id, { pinned: !!spec.pinned, muted: !!spec.muted });
    }
    // Pinning moves tabs; find each tab again by its place in the scenario.
    const byScenario = w.tabs.map((_, i) => tabs[i].id);
    const active = w.tabs.findIndex((t) => t.active);
    if (active >= 0) await chrome.tabs.update(byScenario[active], { active: true });
    const highlighted = w.tabs.map((t, i) => (t.highlighted ? i : -1)).filter((i) => i >= 0);
    if (highlighted.length) {
      tabs = await chrome.tabs.query({ windowId: win.id });
      const indices = highlighted.map((i) => tabs.find((t) => t.id === byScenario[i]).index);
      const activeIndex = active >= 0 ? tabs.find((t) => t.id === byScenario[active]).index : indices[0];
      await chrome.tabs.highlight({ windowId: win.id, tabs: [activeIndex, ...indices.filter((i) => i !== activeIndex)] });
    }
  }
  for (const id of startWindows) await chrome.windows.remove(id).catch(() => {});
  const focus = created.find((w) => w.focused) ?? created[0];
  await chrome.windows.update(focus.id, { focused: true });
  await sleep(300);
  return created.map((w) => w.id);
}

/** Every window but the control page's, with its tabs, and every bookmark with its folder path. */
export async function collectInPage() {
  const own = chrome.runtime.getURL('');
  const control = await chrome.windows.getCurrent();
  const windows = (await chrome.windows.getAll({ populate: true }))
    .filter((w) => w.id !== control.id)
    .map((w) => ({
      id: w.id,
      focused: w.focused,
      type: w.type,
      tabs: (w.tabs ?? [])
        .filter((t) => !(t.url ?? '').startsWith(own))
        .map((t) => ({ id: t.id, index: t.index, url: t.url || t.pendingUrl || '', title: t.title, pinned: t.pinned, active: t.active, muted: !!t.mutedInfo?.muted, highlighted: t.highlighted })),
    }))
    .filter((w) => w.tabs.length);
  const bookmarks = [];
  const folders = [];
  const walk = (node, path) => {
    for (const child of node.children ?? []) {
      if (child.url) bookmarks.push({ id: child.id, title: child.title, url: child.url, path });
      else {
        folders.push({ id: child.id, title: child.title, path });
        walk(child, [...path, child.title]);
      }
    }
  };
  walk((await chrome.bookmarks.getTree())[0], []);
  return { windows, bookmarks, folders };
}
