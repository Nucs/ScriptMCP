/** Badge behavior tests: page scope, library changes and navigation while an update is pending. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { countForUrl, ScriptBadge } from '../extension/lib/badge.js';
import { parseMetadata } from '../extension/lib/metadata.js';

/** Create a valid script record. @param {string} id Identity. @param {string[]} tags Scope tags. @param {object} overrides State overrides. @returns {object} Record. */
function script(id, tags = ['match https://www.ynet.co.il/*'], overrides = {}) {
  const metadata = parseMetadata(['// ==UserScript==', `// @name ${id}`, ...tags.map(tag => '// @' + tag), '// ==/UserScript==', 'void 0;'].join('\n'));
  return { id, enabled: true, deletedAt: null, metadata, ...overrides };
}

/** Wait for a visible result, without depending on the update scheduler. @param {Function} read Predicate. @returns {Promise<void>} Settled result. @throws {Error} On timeout. */
async function until(read) {
  const deadline = Date.now() + 2000;
  while (!read()) {
    if (Date.now() >= deadline) throw new Error('Badge update did not settle');
    await new Promise(resolve => setTimeout(resolve, 2));
  }
}

/** Make a Chrome event with explicit delivery. @returns {object} Listener registration and emit. */
function event() {
  const listeners = new Set();
  return {
    addListener(listener) { listeners.add(listener); },
    removeListener(listener) { listeners.delete(listener); },
    emit(...args) { for (const listener of listeners) listener(...args); }
  };
}

/** Model tabs and the visible toolbar state. @param {object[]} initial Tabs. @returns {object} API and observed state. */
function chromeFixture(initial) {
  const pages = new Map(initial.map(tab => [tab.id, { ...tab }]));
  const badges = new Map(), titles = new Map(), writes = [];
  const api = {
    tabs: {
      onUpdated: event(), onActivated: event(), onRemoved: event(),
      async query() { return [...pages.values()].map(tab => ({ ...tab })); },
      async get(id) { if (!pages.has(id)) throw new Error(`No tab with id: ${id}`); return { ...pages.get(id) }; }
    },
    action: {
      async setBadgeText({ tabId, text }) { badges.set(tabId, text); writes.push({ tabId, text }); },
      async setTitle({ tabId, title }) { titles.set(tabId, title); },
      async setBadgeBackgroundColor() {},
      async setBadgeTextColor() {}
    }
  };
  return { api, pages, badges, titles, writes };
}

test('counts enabled matching scripts once each, excluding disabled and deleted records', () => {
  const records = [
    script('overlapping', ['match https://www.ynet.co.il/*', 'match https://*.ynet.co.il/*', 'include https://www.ynet.co.il/*']),
    script('second'),
    script('off', undefined, { enabled: false }),
    script('trash', undefined, { deletedAt: '2026-11-06T00:00:00.000Z' }),
    script('other', ['match https://example.com/*'])
  ];
  assert.equal(countForUrl(records, 'https://www.ynet.co.il/news/article/story'), 2);
  assert.equal(countForUrl(records, 'https://example.com/'), 1);
  assert.equal(countForUrl([], 'https://www.ynet.co.il/'), 0);
});

test('uses include union and both exclusion forms without matching a lookalike host', () => {
  const records = [script('scoped', [
    'match https://*.ynet.co.il/news/*',
    'include https://alternate.example/read/*',
    'exclude *private*',
    'exclude-match https://www.ynet.co.il/news/blocked*'
  ])];
  for (const url of ['https://www.ynet.co.il/news/a', 'https://ynet.co.il/news/a', 'https://alternate.example/read/a']) {
    assert.equal(countForUrl(records, url), 1, url);
  }
  for (const url of ['https://www.ynet.co.il/news/blocked', 'https://alternate.example/read/private',
    'https://www.ynet.co.il/sport/a', 'https://www.ynet.co.il.evil.example/news/a']) {
    assert.equal(countForUrl(records, url), 0, url);
  }
});

test('never advertises execution on browser pages or either Chrome Web Store address', () => {
  const records = [script('everywhere', ['match <all_urls>', 'include *'])];
  for (const url of ['chrome://newtab/', 'chrome://extensions/', 'chrome-extension://abcdefghijklmnop/page.html',
    'about:blank', 'data:text/html,hello', 'not a URL', '', undefined,
    'https://chromewebstore.google.com/', 'https://chromewebstore.google.com/detail/example/id',
    'https://chrome.google.com/webstore', 'https://chrome.google.com/webstore/detail/example/id']) {
    assert.equal(countForUrl(records, url), 0, String(url));
  }
  assert.equal(countForUrl(records, 'https://chrome.google.com/ordinary-page'), 1);
  assert.equal(countForUrl(records, 'https://chromewebstore.google.com.evil.example/'), 1);
});

test('initial and event updates keep each tab badge and accessible title consistent', async () => {
  const fixture = chromeFixture([{ id: 7, url: 'https://www.ynet.co.il/' }, { id: 8, url: 'https://example.com/' }]);
  let records = [script('ynet')];
  const errors = [];
  const badge = new ScriptBadge({ snapshot: async () => records, api: fixture.api, onError: error => errors.push(error) });
  badge.start();
  await until(() => fixture.badges.get(7) === '1' && fixture.titles.get(8) === 'ScriptMCP');
  assert.equal(fixture.badges.get(8), '');
  assert.equal(fixture.titles.get(7), 'ScriptMCP — 1 enabled script on this page');

  fixture.pages.set(7, { id: 7, url: 'https://example.com/' });
  fixture.api.tabs.onUpdated.emit(7, { url: 'https://example.com/', status: 'loading' }, fixture.pages.get(7));
  await until(() => fixture.badges.get(7) === '' && fixture.titles.get(7) === 'ScriptMCP');

  fixture.pages.set(8, { id: 8, url: 'https://www.ynet.co.il/' });
  fixture.api.tabs.onActivated.emit({ tabId: 8, windowId: 1 });
  await until(() => fixture.badges.get(8) === '1');

  records = [script('ynet'), script('second')];
  badge.refresh();
  await until(() => fixture.badges.get(8) === '2' && fixture.titles.get(8) === 'ScriptMCP — 2 enabled scripts on this page');
  assert.equal(fixture.badges.get(7), '');
  assert.ok(fixture.writes.every(write => Number.isInteger(write.tabId)), 'counts must be per-tab, never global');
  assert.deepEqual(errors, []);
});

test('refresh requests made during an async snapshot drain to the newest library and tab URL', async () => {
  const fixture = chromeFixture([{ id: 7, url: 'https://www.ynet.co.il/' }]);
  const first = [script('ynet')];
  let records = first, calls = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  const badge = new ScriptBadge({ api: fixture.api, snapshot: async () => {
    calls++;
    if (calls === 1) { await gate; return first; }
    return records;
  } });
  badge.start();
  await until(() => calls === 1);
  records = [script('new-page', ['match https://example.com/*']), script('second-new-page', ['match https://example.com/*'])];
  fixture.pages.set(7, { id: 7, url: 'https://example.com/' });
  badge.refresh(7);
  badge.refresh();
  release();
  await until(() => calls >= 2 && fixture.badges.get(7) === '2' && fixture.titles.get(7) === 'ScriptMCP — 2 enabled scripts on this page');
});

test('file-tab badges respect the browser file-access opt-in', async () => {
  const fixture = chromeFixture([{ id: 7, url: 'file:///C:/example.html' }]);
  let allowed = false;
  fixture.api.extension = { async isAllowedFileSchemeAccess() { return allowed; } };
  const badge = new ScriptBadge({ api: fixture.api, snapshot: async () => [script('local', ['match file:///*'])] });
  badge.start();
  await until(() => fixture.titles.get(7) === 'ScriptMCP');
  assert.equal(fixture.badges.get(7), '');
  allowed = true;
  badge.refresh(7);
  await until(() => fixture.badges.get(7) === '1' && fixture.titles.get(7) === 'ScriptMCP — 1 enabled script on this page');
});

test('a tab closing during refresh does not prevent a later live-tab update', async () => {
  const fixture = chromeFixture([{ id: 7, url: 'https://www.ynet.co.il/' }, { id: 8, url: 'https://www.ynet.co.il/' }]);
  let records = [script('ynet')];
  const badge = new ScriptBadge({ api: fixture.api, snapshot: async () => records, onError: () => {} });
  badge.start();
  await until(() => fixture.badges.get(7) === '1' && fixture.badges.get(8) === '1');
  fixture.pages.delete(7);
  badge.refresh(7);
  records = [];
  badge.refresh(8);
  await until(() => fixture.badges.get(8) === '' && fixture.titles.get(8) === 'ScriptMCP');
});
