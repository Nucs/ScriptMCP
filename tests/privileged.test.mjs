/** Capability/lifecycle tests for exact browser-service code, with synthetic Chrome APIs and no OS/network side effects. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PrivilegedServices } from '../extension/lib/privileged.js';

/** Make a Chrome-style event for explicit lifecycle stimulation. @returns {object} Event API. */
function event() { const listeners = new Set(); return { addListener(fn) { listeners.add(fn); }, removeListener(fn) { listeners.delete(fn); }, emit(...args) { for (const fn of listeners) fn(...args); } }; }
/** Flush pending asynchronous event handlers. @returns {Promise<void>} Next event-loop turn. */
const settle = () => new Promise(resolve => setImmediate(resolve));
/** Build isolated browser APIs; all downloads, clipboard contents, cookies and notifications remain synthetic. @param {object} t Test cleanup owner. @param {object} [settings] Grants/request override. @returns {object} Service, fixtures and observations. */
function harness(t, settings = {}) {
  const emitted = [], calls = [], saved = {}, nativeDownloads = new Map(), nativeNotifications = new Map(); let nextTab = 20, nextDownload = 40;
  const record = { id: 'script-a', metadata: { name: 'Synthetic browser services', connect: ['cdn.test'], grants: settings.grants || ['GM_registerMenuCommand', 'GM_unregisterMenuCommand', 'GM_openInTab', 'GM_getTab', 'GM_saveTab', 'GM_getTabs', 'GM_setClipboard', 'GM_download', 'GM_notification', 'GM_cookie'] } };
  const client = { scriptId: record.id, contextId: 'context-a', sender: { url: 'https://site.test/page', frameId: 0, tab: { id: 1, windowId: 2, index: 3 } }, revoked: false };
  const api = {
    tabs: { onRemoved: event(), async create(args) { calls.push(['tabs.create', args]); return { id: nextTab++ }; }, async remove(id) { calls.push(['tabs.remove', id]); api.tabs.onRemoved.emit(id); }, async query() { return [{ id: 1 }, { id: 2 }]; } },
    storage: { session: { async get(key) { return { [key]: structuredClone(saved[key]) }; }, async set(update) { Object.assign(saved, structuredClone(update)); } } },
    offscreen: { present: false, async hasDocument() { return this.present; }, async createDocument(args) { calls.push(['offscreen.create', args]); this.present = true; } },
    runtime: { getURL(path) { return 'chrome-extension://synthetic/' + path; }, async sendMessage(message) { if (message.action === 'ping') return { ok: true, ready: true }; calls.push(['clipboard', message]); return { ok: true }; } },
    downloads: { onChanged: event(), async download(args) { const id = nextDownload++; nativeDownloads.set(id, { id, state: 'in_progress', bytesReceived: 3, totalBytes: 3 }); calls.push(['download', args]); return id; }, async search({ id }) { return nativeDownloads.has(id) ? [structuredClone(nativeDownloads.get(id))] : []; }, async cancel(id) { calls.push(['download.cancel', id]); if (nativeDownloads.has(id)) Object.assign(nativeDownloads.get(id), { state: 'interrupted', error: 'USER_CANCELED' }); api.downloads.onChanged.emit({ id }); } },
    notifications: { onClicked: event(), onClosed: event(), async create(id, args) { calls.push(['notification.create', args]); nativeNotifications.set(id, args); return id; }, async clear(id) { const had = nativeNotifications.delete(id); api.notifications.onClosed.emit(id, false); return had; } },
    cookies: { async getAll(args) { calls.push(['cookies.list', args]); return [{ name: 'visible', value: 'synthetic', domain: '.site.test', path: '/', secure: true }, { name: 'foreign', value: 'no', domain: '.evil.test', path: '/', secure: true }]; }, async set(args) { calls.push(['cookies.set', args]); return args; }, async remove(args) { calls.push(['cookies.delete', args]); return args; } },
  };
  const request = settings.request || (async (_record, _caller, args, _controller, config) => { calls.push(['request', args, config.maxBytes]); config.onProgress?.({ loaded: 3, total: 3, lengthComputable: true }); return { base64: 'YWJj', responseHeaders: 'content-type: application/octet-stream', responseText: 'abc' }; });
  const service = new PrivilegedServices({ api, authorize(c) { if (!c || c.revoked) throw new Error('revoked'); return record; }, emit(c, message) { emitted.push({ contextId: c.contextId, ...structuredClone(message) }); }, request, objectUrls: settings.objectUrls });
  const dispatch = (operation, args = {}, caller = client) => service.dispatch(record, caller, operation, args);
  t.after(() => service.close()); return { service, dispatch, record, client, api, emitted, calls, saved, nativeDownloads, nativeNotifications };
}

test('all browser services require their explicit grant before touching APIs', async t => {
  const h = harness(t, { grants: [] });
  for (const operation of ['menu.register', 'tabs.open', 'tabs.get', 'tabs.save', 'tabs.getAll', 'tabs.discard', 'clipboard.write', 'download.start', 'notification.show', 'cookies.list', 'cookies.set', 'cookies.delete']) await assert.rejects(h.dispatch(operation, { id: 'x' }), /required @grant/);
  assert.equal(h.calls.length, 0);
});

test('menu commands remain scoped to their tab/document and unregister by local handle', async t => {
  const h = harness(t);
  await h.dispatch('menu.register', { id: 'one', name: '<b>literal command</b>', options: { accessKey: 'x', autoClose: false } });
  assert.deepEqual((await h.service.menusForTab(2)).commands, []);
  const [command] = (await h.service.menusForTab(1)).commands;
  assert.equal(command.name, '<b>literal command</b>'); assert.equal(command.autoClose, false);
  await assert.rejects(h.service.invokeMenu({ tabId: 2, commandId: command.commandId }), /no longer available/);
  await h.service.invokeMenu({ tabId: 1, commandId: command.commandId });
  assert.equal(h.emitted[0].channel, 'menu'); assert.equal(h.emitted[0].kind, 'click'); assert.equal(h.emitted[0].id, 'one');
  await h.dispatch('menu.unregister', { id: 'one' }); assert.equal((await h.service.menusForTab(1)).commands.length, 0);
});

test('menu reconnection replaces stale callbacks and revoked commands cannot execute', async t => {
  const h = harness(t); await h.dispatch('menu.register', { id: 'one', name: 'First' });
  await h.service.disconnect(h.client); assert.equal((await h.service.menusForTab(1)).commands.length, 0);
  const next = { ...h.client }; await h.dispatch('menu.register', { id: 'one', name: 'Updated' }, next);
  next.revoked = true; assert.equal((await h.service.menusForTab(1)).commands.length, 0);
});

test('tab creation authorizes URLs and local handles cannot close unrelated tabs', async t => {
  const h = harness(t);
  await assert.rejects(h.dispatch('tabs.open', { id: 'bad', url: 'https://evil.test/' }), /@connect/);
  await assert.rejects(h.dispatch('tabs.open', { id: 'bad' }), /URL/);
  await assert.rejects(h.dispatch('tabs.open', { id: 'bad', url: 'chrome://settings/' }), /HTTP/);
  await h.dispatch('tabs.open', { id: 'own', url: 'https://cdn.test/file', options: { active: false, insert: true } });
  assert.deepEqual(h.calls.find(([kind]) => kind === 'tabs.create')[1], { url: 'https://cdn.test/file', active: false, windowId: 2, openerTabId: 1, index: 4 });
  await assert.rejects(h.dispatch('tabs.close', { id: 'own' }, { ...h.client, contextId: 'another-document' }), /does not belong/);
  await h.dispatch('tabs.close', { id: 'own' }); await settle(); assert.equal(h.emitted.at(-1).kind, 'close');
});

test('tab data is session-local, script-owned, preserves special JSON keys and clears on close', async t => {
  const h = harness(t); const data = JSON.parse('{"__proto__":{"safe":true},"counter":7}');
  await h.dispatch('tabs.save', { data }); assert.deepEqual((await h.dispatch('tabs.get')).data, data);
  assert.deepEqual((await h.dispatch('tabs.getAll')).tabs['1'], data);
  const other = { ...h.client, scriptId: 'script-b' }; assert.deepEqual((await h.dispatch('tabs.get', {}, other)).data, {});
  h.api.tabs.onRemoved.emit(1); await settle(); assert.deepEqual((await h.dispatch('tabs.get')).data, {});
});

/**
 * Give the synthetic browser a tab table with get/discard, as Chrome (default) or Firefox answer them.
 * @param {object} h A harness from harness().
 * @param {object} [settings] `tabs`: tab records by ID (default: tab 1 in the background); `firefox`: answer like
 *   Firefox (discard resolves with nothing; `decline` keeps the tab loaded, as Firefox does for a page that asks
 *   before unloading); `chromeReturnsNothing`: Chrome resolves without a tab.
 * @returns {Map<number, object>} The live tab table, for assertions and mid-test changes.
 */
function discardableTabs(h, settings = {}) {
  const tabs = new Map(Object.entries(settings.tabs || { 1: { id: 1, active: false, discarded: false } }).map(([id, tab]) => [Number(id), { ...tab }]));
  if (settings.firefox) h.api.runtime.getURL = path => 'moz-extension://synthetic/' + path;
  h.api.tabs.get = async id => { h.calls.push(['tabs.get', id]); if (!tabs.has(id)) throw new Error(`Invalid tab ID: ${id}`); return structuredClone(tabs.get(id)); };
  h.api.tabs.discard = async id => {
    h.calls.push(['tabs.discard', id]);
    const tab = tabs.get(id);
    if (!tab || tab.active) throw new Error(`Cannot discard tab with id: ${id}.`);
    if (settings.firefox) { if (!settings.decline) tab.discarded = true; return undefined; }
    if (settings.chromeReturnsNothing) return undefined;
    tab.discarded = true; return { ...tab, id: id + 1000 };
  };
  return tabs;
}

test('tab discard needs its grant and touches no browser API without it', async t => {
  const h = harness(t); discardableTabs(h);
  await assert.rejects(h.dispatch('tabs.discard'), /required @grant/);
  assert.equal(h.calls.length, 0);
});

test('tab discard unloads only the caller own background tab and reports Chrome success', async t => {
  const h = harness(t, { grants: ['GM.discardTab'] }), tabs = discardableTabs(h, { tabs: { 1: { id: 1, active: false, discarded: false }, 2: { id: 2, active: false, discarded: false } } });
  // A page-supplied tab ID must be ignored: the sender's own tab is the only target.
  assert.deepEqual(await h.dispatch('tabs.discard', { tabId: 2 }), { discarded: true });
  assert.deepEqual(h.calls.filter(([kind]) => kind === 'tabs.discard'), [['tabs.discard', 1]]);
  assert.equal(tabs.get(2).discarded, false);
});

test('tab discard refuses the tab in front, framed callers, gone tabs and revoked grants before any discard', async t => {
  const h = harness(t, { grants: ['GM_discardTab'] }), tabs = discardableTabs(h, { tabs: { 1: { id: 1, active: true, discarded: false } } });
  await assert.rejects(h.dispatch('tabs.discard'), /tab in front/);
  await assert.rejects(h.dispatch('tabs.discard', {}, { ...h.client, sender: { ...h.client.sender, frameId: 3 } }), /top document/);
  await assert.rejects(h.dispatch('tabs.discard', {}, { ...h.client, sender: { ...h.client.sender, tab: { id: 9 } } }), /no longer exists/);
  tabs.get(1).active = false;
  // Revocation while tabs.get is pending: the recheck right before the side effect must stop the discard.
  const caller = { ...h.client }, get = h.api.tabs.get;
  h.api.tabs.get = async id => { const tab = await get(id); caller.revoked = true; return tab; };
  await assert.rejects(h.dispatch('tabs.discard', {}, caller), /revoked/);
  assert.equal(h.calls.filter(([kind]) => kind === 'tabs.discard').length, 0);
  assert.equal(tabs.get(1).discarded, false);
});

test('tab discard reports an already unloaded tab, a Chrome answer without a tab and a browser refusal', async t => {
  const h = harness(t, { grants: ['GM.discardTab'] });
  discardableTabs(h, { tabs: { 1: { id: 1, active: false, discarded: true } } });
  assert.deepEqual(await h.dispatch('tabs.discard'), { discarded: true });
  assert.equal(h.calls.filter(([kind]) => kind === 'tabs.discard').length, 0, 'An unloaded tab is not unloaded again');
  const quiet = harness(t, { grants: ['GM.discardTab'] }); discardableTabs(quiet, { chromeReturnsNothing: true });
  assert.deepEqual(await quiet.dispatch('tabs.discard'), { discarded: false });
  // The owner selects the tab between the check and the call: the browser's own refusal reaches the script.
  const raced = harness(t, { grants: ['GM.discardTab'] }), tabs = discardableTabs(raced), get = raced.api.tabs.get;
  raced.api.tabs.get = async id => { const tab = await get(id); tabs.get(id).active = true; return tab; };
  await assert.rejects(raced.dispatch('tabs.discard'), /Cannot discard tab/);
});

test('Firefox tab discard reads the outcome back, including a silent decline', async t => {
  const h = harness(t, { grants: ['GM.discardTab'] }); discardableTabs(h, { firefox: true });
  assert.deepEqual(await h.dispatch('tabs.discard'), { discarded: true });
  const declined = harness(t, { grants: ['GM.discardTab'] }); discardableTabs(declined, { firefox: true, decline: true });
  assert.deepEqual(await declined.dispatch('tabs.discard'), { discarded: false });
  assert.deepEqual(declined.calls.filter(([kind]) => kind.startsWith('tabs.')).map(([kind]) => kind), ['tabs.get', 'tabs.discard', 'tabs.get']);
});

test('clipboard writes use the fixed bundled document and reject excessive/unsupported data', async t => {
  const h = harness(t);
  await Promise.all([h.dispatch('clipboard.write', { data: 'alpha', type: 'text' }), h.dispatch('clipboard.write', { data: '<b>beta</b>', type: 'html' })]);
  assert.equal(h.calls.filter(([kind]) => kind === 'offscreen.create').length, 1);
  assert.equal(h.calls.find(([kind]) => kind === 'offscreen.create')[1].url, 'offscreen/clipboard.html');
  assert.equal(h.calls.filter(([kind]) => kind === 'clipboard')[1][1].mimeType, 'text/html');
  await assert.rejects(h.dispatch('clipboard.write', { data: 'x', mimeType: 'image/png' }), /plain text and HTML/);
  await assert.rejects(h.dispatch('clipboard.write', { data: 'x'.repeat(1024 * 1024 + 1) }), /1 MiB/);
});

test('download uses authorized bounded fetch before Chrome receives local bytes', async t => {
  const h = harness(t); await h.dispatch('download.start', { id: 'file', url: 'https://cdn.test/file', name: 'safe/sub.bin' });
  await settle(); const request = h.calls.find(([kind]) => kind === 'request'), download = h.calls.find(([kind]) => kind === 'download');
  assert.equal(request[2], 64 * 1024 * 1024); assert.equal(download[1].url, 'data:application/octet-stream;base64,YWJj');
  assert.equal(download[1].filename, 'safe/sub.bin');
  h.nativeDownloads.get(40).state = 'complete'; h.api.downloads.onChanged.emit({ id: 40 }); await settle();
  assert.equal(h.emitted.filter(e => e.channel === 'download' && e.kind === 'load').length, 1);
  h.api.downloads.onChanged.emit({ id: 40 }); await settle(); assert.equal(h.emitted.filter(e => e.kind === 'load').length, 1);
});

test('download rejects traversal, forbidden destinations and cross-context aborts', async t => {
  const h = harness(t);
  for (const name of ['../x', 'C:\\x', '/tmp/x', 'safe/CON.txt', 'name.']) await assert.rejects(h.dispatch('download.start', { id: 'bad', url: 'https://cdn.test/file', name }), /filename|names/);
  await assert.rejects(h.dispatch('download.start', { id: 'bad', url: 'https://evil.test/' }), /@connect/);
  await h.dispatch('download.start', { id: 'one', url: 'data:application/octet-stream;base64,YWJj' }); await settle();
  assert.deepEqual(await h.dispatch('download.abort', { id: 'one' }, { ...h.client, contextId: 'foreign' }), { aborted: false });
  await h.dispatch('download.abort', { id: 'one' }); assert.equal(h.calls.filter(([kind]) => kind === 'download.cancel').length, 1);
  assert.equal(h.emitted.filter(e => e.kind === 'abort').length, 1);
});

/** Track local snapshot ownership without native downloads or operating-system writes. */
function downloadUrls() {
  const live = new Map(), created = [], revoked = [];
  return { live, created, revoked, createObjectURL(blob) { const address = 'blob:moz-extension://synthetic/' + created.length; created.push(blob); live.set(address, blob); return address; }, revokeObjectURL(address) { assert.equal(live.delete(address), true, 'An owned URL is released exactly once'); revoked.push(address); } };
}

test('Firefox download saves the authorized local Blob snapshot and releases it after completion', async t => {
  const urls = downloadUrls(), h = harness(t, { objectUrls: urls });
  h.api.runtime.getURL = path => 'moz-extension://synthetic/' + path;
  await assert.rejects(h.dispatch('download.start', { id: 'denied', url: 'https://evil.test/file' }), /@connect/);
  assert.equal(urls.created.length, 0);
  await h.dispatch('download.start', { id: 'file', url: 'https://cdn.test/file', name: 'safe/sub.bin' }); await settle();
  const download = h.calls.find(([kind]) => kind === 'download')[1];
  assert.deepEqual(download, { url: 'blob:moz-extension://synthetic/0', filename: 'safe/sub.bin', saveAs: false, conflictAction: 'uniquify' });
  assert.equal(h.calls.find(([kind]) => kind === 'request')[2], 64 * 1024 * 1024);
  assert.equal(urls.created[0].type, 'application/octet-stream');
  assert.deepEqual([...new Uint8Array(await urls.created[0].arrayBuffer())], [97, 98, 99]);
  assert.equal(urls.live.size, 1, 'Keep snapshot alive while the browser reads it');
  h.nativeDownloads.get(40).state = 'complete'; h.api.downloads.onChanged.emit({ id: 40 }); await settle();
  assert.equal(urls.live.size, 0); assert.deepEqual(urls.revoked, [download.url]);
  assert.equal(h.emitted.filter(e => e.kind === 'load').length, 1);
  h.api.downloads.onChanged.emit({ id: 40 }); await settle(); assert.equal(urls.revoked.length, 1);
});

test('Firefox download releases its snapshot when native creation fails or saving is interrupted', async t => {
  const urls = downloadUrls(), h = harness(t, { objectUrls: urls });
  h.api.runtime.getURL = path => 'moz-extension://synthetic/' + path;
  const create = h.api.downloads.download;
  h.api.downloads.download = async () => { throw new Error('Native fixture failure'); };
  await h.dispatch('download.start', { id: 'fail', url: 'data:application/octet-stream;base64,AP9B' }); await settle();
  assert.equal(urls.live.size, 0); assert.equal(urls.revoked.length, 1);
  assert.deepEqual(h.emitted.at(-1).data, { error: 'DOWNLOAD_FAILED', details: 'Native fixture failure' });
  h.api.downloads.download = create;
  await h.dispatch('download.start', { id: 'interrupted', url: 'data:application/octet-stream;base64,AP9B' }); await settle();
  Object.assign(h.nativeDownloads.get(40), { state: 'interrupted', error: 'FILE_FAILED' }); h.api.downloads.onChanged.emit({ id: 40 }); await settle();
  assert.equal(urls.live.size, 0); assert.equal(urls.revoked.length, 2);
  assert.equal(h.emitted.at(-1).data.error, 'FILE_FAILED');
});

test('Firefox abort releases a pending snapshot and cancels a late native creation exactly once', async t => {
  const urls = downloadUrls(), h = harness(t, { objectUrls: urls }); let release;
  h.api.runtime.getURL = path => 'moz-extension://synthetic/' + path;
  h.api.downloads.download = () => new Promise(resolve => { release = resolve; });
  await h.dispatch('download.start', { id: 'late', url: 'data:application/octet-stream;base64,AP9B' }); await settle();
  assert.equal(urls.live.size, 1);
  await h.dispatch('download.abort', { id: 'late' });
  assert.equal(urls.live.size, 0); assert.equal(urls.revoked.length, 1);
  release(99); await settle();
  assert.deepEqual(h.calls.filter(([kind]) => kind === 'download.cancel'), [['download.cancel', 99]]);
  assert.equal(h.emitted.filter(e => e.kind === 'abort').length, 1); assert.equal(h.emitted.filter(e => e.kind === 'load').length, 0);
});

test('Firefox context revocation and service shutdown release owned download snapshots', async t => {
  const urls = downloadUrls(), h = harness(t, { objectUrls: urls });
  h.api.runtime.getURL = path => 'moz-extension://synthetic/' + path;
  await h.dispatch('download.start', { id: 'revoked', url: 'data:application/octet-stream;base64,AP9B' }); await settle();
  h.client.revoked = true; await h.service.disconnect(h.client, { revoked: true });
  assert.equal(urls.live.size, 0); assert.equal(urls.revoked.length, 1);
  assert.equal(h.emitted.filter(e => ['abort', 'error', 'load'].includes(e.kind)).length, 0);
  const next = { ...h.client, contextId: 'context-next', revoked: false };
  await h.dispatch('download.start', { id: 'shutdown', url: 'data:application/octet-stream;base64,AP9B' }, next); await settle();
  assert.equal(urls.live.size, 1); await h.service.close();
  assert.equal(urls.live.size, 0); assert.equal(urls.revoked.length, 2);
  assert.deepEqual(h.calls.filter(([kind]) => kind === 'download.cancel').map(([, id]) => id), [40, 41]);
});

test('revocation during download fetch prevents later native saving and callback delivery', async t => {
  let release;
  const h = harness(t, { request: () => new Promise(resolve => { release = resolve; }) });
  await h.dispatch('download.start', { id: 'one', url: 'https://cdn.test/file' });
  h.client.revoked = true; await h.service.disconnect(h.client, { revoked: true });
  release({ base64: 'YWJj', responseHeaders: '' }); await settle();
  assert.equal(h.calls.some(([kind]) => kind === 'download'), false); assert.equal(h.emitted.length, 0);
});

test('notification callbacks and tags are script-scoped and terminal events deliver once', async t => {
  const h = harness(t);
  await h.dispatch('notification.show', { id: 'one', text: 'First', tag: 'status' }); const browserId = [...h.nativeNotifications.keys()][0];
  await h.dispatch('notification.show', { id: 'two', text: 'Second', tag: 'status' });
  assert.equal(h.nativeNotifications.size, 1); assert.equal(h.emitted.filter(e => e.id === 'one' && e.kind === 'done').length, 1);
  h.api.notifications.onClicked.emit(browserId); assert.equal(h.emitted.at(-1).id, 'two'); assert.equal(h.emitted.at(-1).kind, 'click');
  await h.dispatch('notification.remove', { id: 'two' }); assert.equal(h.emitted.filter(e => e.id === 'two' && e.kind === 'done').length, 1);
  assert.equal(h.nativeNotifications.size, 0);
});

test('Firefox notifications omit unsupported silent and refuse silent requests before browser or network effects', async t => {
  const h = harness(t), create = h.api.notifications.create;
  h.api.runtime.getURL = path => 'moz-extension://synthetic/' + path;
  h.api.notifications.create = async (id, args) => {
    assert.deepEqual(Object.keys(args).sort(), ['iconUrl', 'message', 'title', 'type'], 'Strict Firefox notification options');
    return create(id, args);
  };
  await h.dispatch('notification.show', { id: 'normal', text: 'Normal', tag: 'status' });
  await h.dispatch('notification.show', { id: 'false', text: 'Explicit false', silent: false });
  const callsBefore = h.calls.length, nativeBefore = [...h.nativeNotifications], eventsBefore = h.emitted.length;
  await assert.rejects(h.dispatch('notification.show', { id: 'silent', text: 'Silent', silent: true, tag: 'status', image: 'https://cdn.test/icon.png' }), /Firefox does not support silent notifications.*not shown/);
  assert.equal(h.calls.length, callsBefore, 'No image fetch or native create for unsupported request');
  assert.deepEqual([...h.nativeNotifications], nativeBefore, 'Existing tagged notification remains intact');
  assert.equal(h.emitted.length, eventsBefore); assert.equal(h.service.pendingImages.size, 0);
});

test('Chrome notification silent option keeps its existing boolean behavior', async t => {
  const h = harness(t);
  await h.dispatch('notification.show', { id: 'normal', text: 'Normal' });
  await h.dispatch('notification.show', { id: 'silent', text: 'Silent', silent: true });
  assert.deepEqual(h.calls.filter(([kind]) => kind === 'notification.create').map(([, args]) => args.silent), [false, true]);
});

test('notification remote image obeys URL policy and is aborted when its context is revoked', async t => {
  let signal, release;
  const h = harness(t, { request: (_r, _c, _a, controller) => { signal = controller.signal; return new Promise(resolve => { release = resolve; }); } });
  await assert.rejects(h.dispatch('notification.show', { id: 'bad', text: 'Denied', image: 'https://evil.test/icon.png' }), /@connect/);
  const pending = h.dispatch('notification.show', { id: 'one', text: 'Waiting', image: 'https://cdn.test/icon.png' });
  await settle(); h.client.revoked = true; await h.service.disconnect(h.client, { revoked: true }); assert.equal(signal.aborted, true);
  release({ base64: 'YWJj', responseHeaders: 'content-type: image/png' }); await assert.rejects(pending, /revoked|disconnected/);
  assert.equal(h.nativeNotifications.size, 0);
});

test('cookie operations enforce host scope, reserved endpoints and granular grants', async t => {
  const h = harness(t, { grants: ['GM.cookie.list'] });
  assert.deepEqual((await h.dispatch('cookies.list', { details: {} })).cookies.map(c => c.name), ['visible']);
  await assert.rejects(h.dispatch('cookies.set', { details: { name: 'a', value: 'b' } }), /required @grant/);
  await assert.rejects(h.dispatch('cookies.list', { details: { url: 'https://evil.test/' } }), /@connect/);
  h.record.metadata.connect.push('*');
  await assert.rejects(h.dispatch('cookies.list', { details: { url: 'http://127.0.0.1:37373/discovery' } }), /reserved/);
});

test('cookie parent-domain writes need their own destination authorization', async t => {
  const h = harness(t); h.client.sender.url = 'https://sub.site.test/path';
  await assert.rejects(h.dispatch('cookies.set', { details: { url: 'https://sub.site.test/', domain: '.site.test', name: 'a', value: 'b' } }), /@connect/);
  h.record.metadata.connect.push('site.test');
  const set = await h.dispatch('cookies.set', { details: { url: 'https://sub.site.test/', domain: '.site.test', name: 'a', value: 'b', secure: true, sameSite: 'lax' } }); assert.equal(set.cookie.value, 'b');
  assert.equal((await h.dispatch('cookies.delete', { details: { name: 'a', url: 'https://sub.site.test/' } })).removed, true);
});

test('Firefox cookie defaults use the originating container and unsupported partition flags fail explicitly', async t => {
  const h = harness(t); h.api.runtime.getURL = path => 'moz-extension://fixture/' + path; h.client.sender.tab.cookieStoreId = 'firefox-container-3';
  await h.dispatch('cookies.list', { details: { url: 'https://site.test/' } });
  assert.equal(h.calls.find(([kind]) => kind === 'cookies.list')[1].storeId, 'firefox-container-3');
  await h.dispatch('cookies.set', { details: { url: 'https://site.test/', name: 'x', value: 'y', storeId: 'firefox-default' } });
  assert.equal(h.calls.find(([kind]) => kind === 'cookies.set')[1].storeId, 'firefox-default');
  await assert.rejects(h.dispatch('cookies.list', { details: { url: 'https://site.test/', partitionKey: { hasCrossSiteAncestor: false } } }), /does not support/);
});

test('disconnect removes menus and owned transient effects without closing opened browser tabs', async t => {
  const h = harness(t);
  await h.dispatch('menu.register', { id: 'menu', name: 'Test' }); await h.dispatch('tabs.open', { id: 'tab', url: 'about:blank' });
  await h.dispatch('notification.show', { id: 'notice', text: 'Test' }); await h.dispatch('download.start', { id: 'file', url: 'data:application/octet-stream;base64,YWJj' }); await settle();
  await h.service.disconnect(h.client);
  assert.equal((await h.service.menusForTab(1)).commands.length, 0); assert.equal(h.nativeNotifications.size, 0);
  assert.equal(h.calls.some(([kind]) => kind === 'tabs.remove'), false);
});

test('disconnect during native notification creation clears its late result', async t => {
  const h = harness(t); let release;
  h.api.notifications.create = (id, args) => new Promise(resolve => { release = () => { h.nativeNotifications.set(id, args); resolve(id); }; });
  const pending = h.dispatch('notification.show', { id: 'notice', text: 'Late result' });
  await settle(); await h.service.disconnect(h.client); release();
  await assert.rejects(pending, /disconnected/); assert.equal(h.nativeNotifications.size, 0);
  await assert.rejects(h.dispatch('clipboard.write', { data: 'late write' }), /disconnected/);
});
