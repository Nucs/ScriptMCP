/** Browser services for explicitly granted userscripts. No source code or generic browser commands cross this boundary. */
import { fault, requireValid, jsonValue } from './common.js';
import { connectedUrl } from './metadata.js';
import { assertNotHostEndpoint, scriptRequest } from './network.js';
import { extensionApi, isFirefoxApi } from './platform.js';
import { writeClipboardDocument } from './clipboard.js';

const TAB_DATA_KEY = 'scriptmcp-tab-data';
const MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024;
const grants = {
  'menu.register': ['GM_registerMenuCommand', 'GM.registerMenuCommand'],
  'menu.unregister': ['GM_unregisterMenuCommand', 'GM.unregisterMenuCommand'],
  'tabs.open': ['GM_openInTab', 'GM.openInTab'], 'tabs.close': ['GM_openInTab', 'GM.openInTab'],
  'tabs.get': ['GM_getTab', 'GM.getTab'], 'tabs.save': ['GM_saveTab', 'GM.saveTab'], 'tabs.getAll': ['GM_getTabs', 'GM.getTabs'],
  'tabs.discard': ['GM_discardTab', 'GM.discardTab'],
  'clipboard.write': ['GM_setClipboard', 'GM.setClipboard'],
  'download.start': ['GM_download', 'GM.download'], 'download.abort': ['GM_download', 'GM.download'],
  'notification.show': ['GM_notification', 'GM.notification'], 'notification.remove': ['GM_notification', 'GM.notification'],
  'cookies.list': ['GM_cookie', 'GM.cookie', 'GM_cookie.list', 'GM.cookie.list'],
  'cookies.set': ['GM_cookie', 'GM.cookie', 'GM_cookie.set', 'GM.cookie.set'],
  'cookies.delete': ['GM_cookie', 'GM.cookie', 'GM_cookie.delete', 'GM.cookie.delete'],
};

/** Accept a bounded local handle, never a caller-provided native browser ID. @param {unknown} value Candidate. @returns {string} Handle. @throws {Error} Invalid handle. */
function handle(value) { requireValid(typeof value === 'string' && value.length > 0 && value.length <= 128, 'A bounded service handle is required.'); return value; }
/** Check a plain options dictionary. @param {unknown} value Candidate. @returns {object} Dictionary. @throws {Error} Invalid shape. */
function options(value = {}) { requireValid(value !== null && typeof value === 'object' && !Array.isArray(value), 'Service options must be an object.'); return value; }
/** Copy bounded JSON tab data without dropping special keys. @param {unknown} value Data. @returns {object} Independent dictionary. @throws {Error} Unsupported or excessive data. */
function tabData(value) { options(value); const copy = jsonValue(value); requireValid(new TextEncoder().encode(JSON.stringify(copy)).length <= 256 * 1024, 'Tab data exceeds 256 KiB.'); return copy; }
/** Validate a relative browser Downloads filename. @param {unknown} value Filename. @returns {string|undefined} Safe relative name. @throws {Error} Absolute/traversal/device path. */
function downloadName(value) {
  if (value === undefined || value === '') return undefined;
  requireValid(typeof value === 'string' && value.length <= 240 && !/[\x00-\x1f:]/.test(value) && !/^[\\/]/.test(value), 'Download names must be relative filenames.');
  const parts = value.replace(/\\/g, '/').split('/');
  requireValid(parts.every(part => part && !['.', '..'].includes(part) && !/[. ]$/.test(part) && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)), 'Unsafe download filename.');
  return parts.join('/');
}

/** Explicitly scoped Chrome API adapter. Root authorization is rechecked before side effects and event delivery. */
export class PrivilegedServices {
  /** @param {object} [settings] Browser API, authorization, event and diagnostic hooks. @throws {Error} Invalid hooks. */
  constructor({ api = extensionApi, authorize, emit, report = () => {}, request = scriptRequest, clipboardDocument = globalThis.document, objectUrls = globalThis.URL } = {}) {
    requireValid(typeof authorize === 'function' && typeof emit === 'function', 'Service authorization and event hooks are required.');
    this.api = api; this.authorize = authorize; this.emit = emit; this.report = report; this.request = request;
    this.clipboardDocument = clipboardDocument; this.objectUrls = objectUrls;
    this.menus = new Map(); this.tabs = new Map(); this.downloads = new Map(); this.notifications = new Map(); this.pendingImages = new Map();
    this.detached = new WeakSet();
    this.tabTail = Promise.resolve(); this.clipboardTail = Promise.resolve(); this.offscreenCreating = null; this.closed = false;
    this.onTabRemoved = id => { void this.tabRemoved(id).catch(error => this.report(error)); };
    this.onDownloadChanged = delta => { void this.downloadChanged(delta).catch(error => this.report(error)); };
    this.onNotificationClicked = id => { const job = this.notifications.get(id); if (job) this.event(job.client, 'notification', job.id, 'click', {}); };
    this.onNotificationClosed = (id, byUser) => { const job = this.notifications.get(id); if (job) this.finishNotification(job, Boolean(byUser)); };
    api.tabs?.onRemoved?.addListener(this.onTabRemoved);
    api.downloads?.onChanged?.addListener(this.onDownloadChanged);
    api.notifications?.onClicked?.addListener(this.onNotificationClicked);
    api.notifications?.onClosed?.addListener(this.onNotificationClosed);
  }

  /** Test the explicit operation allowlist. @param {string} operation Operation. @returns {boolean} Handled. */
  handles(operation) { return Object.hasOwn(grants, operation); }
  /** Construct a context-owned key. @param {object} client Authenticated caller. @param {string} id Local handle. @returns {string} Opaque lookup key. */
  key(client, id) { return JSON.stringify([client.scriptId, client.contextId, handle(id)]); }
  /** Recheck current record and declared API family. @param {object} client Caller. @param {string} operation Operation. @returns {object} Current record. @throws {Error} Revoked/missing grant. */
  check(client, operation) {
    requireValid(!this.closed && !this.detached.has(client) && this.handles(operation), 'Browser service unavailable for this disconnected document.');
    const record = this.authorize(client);
    requireValid(grants[operation].some(name => record.metadata.grants.includes(name)), 'The required @grant is not declared.');
    return record;
  }
  /** Authorize HTTP destinations, including host endpoints, before browser networking. @param {object} record Script. @param {object} client Caller. @param {string} address URL. @returns {URL} Validated URL. @throws {Error} Scope/URL failure. */
  url(record, client, address) { requireValid(typeof address === 'string' && address.length > 0 && address.length <= 8192, 'A bounded URL is required.'); const url = connectedUrl(record.metadata, address, client.effectiveUrl || client.sender.url); assertNotHostEndpoint(url); return url; }
  /** Deliver only to the current originating document. @param {object} client Caller. @param {string} channel Family. @param {string} id Local handle. @param {string} kind Event. @param {object} data JSON payload. @returns {boolean} Delivered. */
  event(client, channel, id, kind, data) { try { if (!client || this.detached.has(client)) return false; this.authorize(client); this.emit(client, { type: 'event', channel, id, kind, data }); return true; } catch { return false; } }

  /** Execute one granted operation. @param {object} _record Previously authorized record; rechecked here. @param {object} client Caller. @param {string} operation Operation. @param {object} args Arguments. @returns {Promise<object>} JSON-safe result. @throws {Error} Invalid/grant/browser failures. */
  async dispatch(_record, client, operation, args = {}) {
    args = options(args); const record = this.check(client, operation);
    if (operation === 'menu.register') {
      const key = this.key(client, args.id), config = options(args.options);
      requireValid(typeof args.name === 'string' && args.name.trim().length > 0 && args.name.length <= 256, 'Menu command needs a name of at most 256 characters.');
      requireValid(this.menus.has(key) || [...this.menus.values()].filter(item => item.client.contextId === client.contextId).length < 100, 'Too many menu commands in this document.');
      requireValid(config.accessKey === undefined || typeof config.accessKey === 'string' && config.accessKey.length <= 8, 'Invalid menu access key.');
      const previous = this.menus.get(key);
      this.menus.set(key, { client, id: args.id, commandId: previous?.commandId || crypto.randomUUID(), name: args.name,
        accessKey: config.accessKey || '', title: typeof config.title === 'string' ? config.title.slice(0, 512) : '', autoClose: config.autoClose !== false });
      return { id: args.id };
    }
    if (operation === 'menu.unregister') return { removed: this.menus.delete(this.key(client, args.id)) };
    if (operation === 'tabs.open') return this.openTab(record, client, args);
    if (operation === 'tabs.close') {
      const key = this.key(client, args.id), job = this.tabs.get(key);
      requireValid(Boolean(job), 'This tab handle does not belong to this document.');
      job.client = client; await this.api.tabs.remove(job.tabId); return { closed: true };
    }
    if (['tabs.get', 'tabs.save', 'tabs.getAll'].includes(operation)) return this.tabOperation(client, operation, args);
    if (operation === 'tabs.discard') return this.discardTab(client);
    if (operation === 'clipboard.write') return this.clipboard(record, client, args);
    if (operation === 'download.start') return this.startDownload(record, client, args);
    if (operation === 'download.abort') {
      const job = this.downloads.get(this.key(client, args.id));
      if (job) await this.abortDownload(job, 'abort'); return { aborted: Boolean(job) };
    }
    if (operation === 'notification.show') return this.showNotification(record, client, args);
    if (operation === 'notification.remove') {
      const job = [...this.notifications.values()].find(item => item.key === this.key(client, args.id));
      if (!job) return { removed: false };
      await this.api.notifications.clear(job.browserId); this.finishNotification(job, false); return { removed: true };
    }
    if (operation.startsWith('cookies.')) return this.cookieOperation(record, client, operation, options(args.details));
    throw fault('FORBIDDEN', 'Unknown browser service.');
  }

  /** List live commands for one tab without exposing callbacks/capabilities. @param {number} tabId Tab. @returns {Promise<object>} Visible commands. */
  async menusForTab(tabId) {
    requireValid(Number.isInteger(tabId) && tabId >= 0, 'A tab ID is required.');
    const commands = [];
    for (const [key, item] of this.menus) {
      try {
        const record = this.authorize(item.client); if (item.client.sender.tab.id !== tabId) continue;
        commands.push({ commandId: item.commandId, scriptId: record.id, scriptName: record.metadata.name, name: item.name,
          accessKey: item.accessKey, title: item.title, frameId: item.client.sender.frameId || 0, autoClose: item.autoClose });
      } catch { this.menus.delete(key); }
    }
    return { tabId, commands };
  }
  /** Run a command selected by our own popup, after tab/context authorization. @param {object} args tabId/commandId. @returns {Promise<object>} Invocation acknowledgment. @throws {Error} Stale or mismatched command. */
  async invokeMenu({ tabId, commandId } = {}) {
    requireValid(Number.isInteger(tabId) && typeof commandId === 'string', 'A tab and command are required.');
    const item = [...this.menus.values()].find(value => value.commandId === commandId && value.client.sender.tab?.id === tabId);
    requireValid(Boolean(item), 'This menu command is no longer available. Reload the page.');
    this.check(item.client, 'menu.register');
    requireValid(this.event(item.client, 'menu', item.id, 'click', { button: 0, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false }), 'The script document is no longer connected.');
    return { invoked: true, autoClose: item.autoClose };
  }

  /** Open only an authorized URL in the caller's window; handles cannot close unrelated tabs. @param {object} record Script. @param {object} client Caller. @param {object} args URL/options. @returns {Promise<object>} New tab ID. @throws {Error} Invalid options or browser refusal. */
  async openTab(record, client, args) {
    const key = this.key(client, args.id), config = options(args.options);
    requireValid(!this.tabs.has(key) && this.tabs.size < 256, 'Duplicate or excessive tab handles.');
    requireValid(config.active === undefined || typeof config.active === 'boolean', 'Tab active must be boolean.');
    requireValid(config.setParent === undefined || typeof config.setParent === 'boolean', 'Tab setParent must be boolean.');
    requireValid(config.insert === undefined || typeof config.insert === 'boolean' || Number.isInteger(config.insert) && config.insert >= 0, 'Tab insert must be boolean or a nonnegative index.');
    const url = args.url === 'about:blank' ? 'about:blank' : this.url(record, client, args.url).href;
    const create = { url, active: config.active !== false };
    if (Number.isInteger(client.sender.tab.windowId)) create.windowId = client.sender.tab.windowId;
    if (config.setParent !== false) create.openerTabId = client.sender.tab.id;
    if (config.insert === true && Number.isInteger(client.sender.tab.index)) create.index = client.sender.tab.index + 1;
    else if (Number.isInteger(config.insert) && config.insert >= 0) create.index = config.insert;
    this.check(client, 'tabs.open'); const tab = await this.api.tabs.create(create);
    try { this.check(client, 'tabs.open'); } catch (error) { await this.api.tabs.remove(tab.id).catch(() => {}); throw error; }
    this.tabs.set(key, { client, id: args.id, tabId: tab.id, key }); return { tabId: tab.id };
  }
  /** Serialize per-script tab data in session storage, never sharing another script's records. @param {object} client Caller. @param {string} operation Operation. @param {object} args Data. @returns {Promise<object>} Stored result. @throws {Error} Invalid/oversized state or storage failure. */
  tabOperation(client, operation, args) {
    const pending = this.tabTail.then(async () => {
      this.check(client, operation); const area = this.api.storage.session;
      const all = (await area.get(TAB_DATA_KEY))[TAB_DATA_KEY] || {}, own = Object.hasOwn(all, client.scriptId) ? all[client.scriptId] : {};
      const tabId = String(client.sender.tab.id);
      if (operation === 'tabs.get') return { data: structuredClone(Object.hasOwn(own, tabId) ? own[tabId] : {}) };
      if (operation === 'tabs.getAll') {
        const open = new Set((await this.api.tabs.query({})).map(tab => String(tab.id)));
        return { tabs: Object.fromEntries(Object.entries(own).filter(([id]) => open.has(id)).map(([id, value]) => [id, structuredClone(value)])) };
      }
      const data = tabData(args.data), next = { ...all, [client.scriptId]: { ...own, [tabId]: data } };
      requireValid(new TextEncoder().encode(JSON.stringify(next)).length <= 2 * 1024 * 1024, 'Shared tab data exceeds 2 MiB.');
      this.check(client, operation); await area.set({ [TAB_DATA_KEY]: next }); return { saved: true };
    });
    this.tabTail = pending.catch(() => {}); return pending;
  }
  /**
   * Unload the caller's own tab from memory, as the browser's own memory saver does: the tab keeps its place, title
   * and icon in the tab strip, its renderer ends, and the browser loads the tab's current address again when it is
   * selected. Session history and sessionStorage survive (measured in Chrome 156, 2026-11-21), so a script can
   * write the place to resume into the address or sessionStorage first.
   *
   * Scope is deliberately the narrowest useful one: no tab ID is accepted from the page (the sender's own tab is
   * the only target), only the top document may ask (a framed document must not unload the page that embeds it),
   * and the tab in front is refused (both browsers refuse it too; the explicit check gives one clear error instead
   * of a browser-specific one).
   *
   * @param {object} client Authenticated caller; `client.sender.tab.id` names the only tab this can unload.
   * @returns {Promise<{discarded: boolean}>} `discarded: true` only when the browser reports the tab unloaded (the
   *   calling document is then gone, so in practice only a decline reaches the script); `false` when the browser
   *   declined without an error (Firefox: a page that asks before it unloads, an open tab dialog; Chrome: no tab
   *   returned).
   * @throws {Error} VALIDATION_ERROR for a framed caller, the tab in front, a revoked grant (rechecked right before
   *   the side effect), or a tab the browser no longer knows; the browser's own error when it refuses the discard
   *   (for example the owner selected the tab between the check and the call).
   */
  async discardTab(client) {
    requireValid((client.sender.frameId || 0) === 0, 'Only the top document of a tab can unload its tab.');
    const tabId = client.sender.tab.id;
    let tab;
    try { tab = await this.api.tabs.get(tabId); } catch { requireValid(false, 'This tab no longer exists.'); }
    requireValid(!tab.active, 'The tab in front cannot be unloaded.');
    if (tab.discarded) return { discarded: true };
    // Authorization can be revoked while tabs.get was pending (script disabled, page navigated away).
    this.check(client, 'tabs.discard');
    if (isFirefoxApi(this.api)) {
      // Firefox resolves with nothing and silently keeps a tab it may not unload; read the outcome back.
      await this.api.tabs.discard(tabId);
      const after = await this.api.tabs.get(tabId).catch(() => null);
      return { discarded: Boolean(after?.discarded) };
    }
    // Chrome resolves with the unloaded tab (in Chrome 156 it carries a new ID); anything else means "not unloaded".
    const replaced = await this.api.tabs.discard(tabId);
    return { discarded: Boolean(replaced?.discarded) };
  }
  /** Drop closed-tab data and notify only its creator's live handle. @param {number} tabId Closed browser tab. @returns {Promise<void>} Cleanup. */
  async tabRemoved(tabId) {
    for (const [key, job] of this.tabs) if (job.tabId === tabId) { this.tabs.delete(key); if (job.client) this.event(job.client, 'tabs', job.id, 'close', { closed: true }); }
    const pending = this.tabTail.then(async () => {
      const all = (await this.api.storage.session.get(TAB_DATA_KEY))[TAB_DATA_KEY]; if (!all) return;
      let changed = false;
      for (const own of Object.values(all)) if (Object.hasOwn(own, String(tabId))) { delete own[String(tabId)]; changed = true; }
      if (changed) await this.api.storage.session.set({ [TAB_DATA_KEY]: all });
    });
    this.tabTail = pending.catch(() => {}); await pending;
  }

  /** Create one bundled offscreen clipboard document, sharing concurrent setup. @returns {Promise<void>} Ready document. @throws {Error} Missing permission or Chrome refusal. */
  async ensureClipboard() {
    if (this.offscreenCreating) return this.offscreenCreating;
    const pending = (async () => {
      const present = this.api.offscreen.hasDocument ? await this.api.offscreen.hasDocument() : (await this.api.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'], documentUrls: [this.api.runtime.getURL('offscreen/clipboard.html')] })).length > 0;
      if (!present) await this.api.offscreen.createDocument({ url: 'offscreen/clipboard.html', reasons: ['CLIPBOARD'], justification: 'Write clipboard data explicitly requested by a userscript with GM_setClipboard permission.' });
      const ready = await this.api.runtime.sendMessage({ type: 'scriptmcp:offscreen', target: 'clipboard', action: 'ping' });
      requireValid(ready?.ok && ready.ready === true, 'The clipboard service document is not ready.');
    })();
    this.offscreenCreating = pending; try { await pending; } finally { if (this.offscreenCreating === pending) this.offscreenCreating = null; }
  }
  /** Write bounded text/HTML through the bundled document. @param {object} record Script. @param {object} client Caller. @param {object} args Clipboard payload. @returns {Promise<object>} Acknowledged write. @throws {Error} Invalid data or clipboard refusal. */
  clipboard(record, client, args) {
    requireValid(typeof args.data === 'string' && new TextEncoder().encode(args.data).length <= 1024 * 1024, 'Clipboard data must be text of at most 1 MiB.');
    const mimeType = args.mimeType || (args.type === 'html' ? 'text/html' : 'text/plain');
    requireValid(['text/plain', 'text/html'].includes(mimeType), 'Only plain text and HTML clipboard data are supported.');
    const pending = this.clipboardTail.then(async () => {
      if (isFirefoxApi(this.api)) { this.check(client, 'clipboard.write'); return writeClipboardDocument(this.clipboardDocument, args.data, mimeType); }
      this.check(client, 'clipboard.write'); await this.ensureClipboard(); this.check(client, 'clipboard.write');
      const result = await this.api.runtime.sendMessage({ type: 'scriptmcp:offscreen', target: 'clipboard', data: args.data, mimeType });
      requireValid(result?.ok === true, result?.error || 'Clipboard write failed.'); return { written: true };
    });
    this.clipboardTail = pending.catch(() => {}); return pending;
  }

  /** Begin a bounded authorized fetch, then save its local bytes through Chrome Downloads. @param {object} record Script. @param {object} client Caller. @param {object} args Download options. @returns {object} Local handle. @throws {Error} Invalid input or capacity. */
  startDownload(record, client, args) {
    const key = this.key(client, args.id);
    requireValid(!this.downloads.has(key) && this.downloads.size < 32, 'Duplicate or excessive downloads.');
    const name = downloadName(args.name), timeout = Math.max(1000, Math.min(Number(args.timeout) || 120000, 300000));
    const url = typeof args.url === 'string' && args.url.startsWith('data:') ? args.url : this.url(record, client, args.url).href;
    if (url.startsWith('data:')) requireValid(/^data:[^,]*;base64,[a-z\d+/=\r\n]*$/i.test(url) && url.length <= Math.ceil(MAX_DOWNLOAD_BYTES * 4 / 3) + 4096, 'Download data URLs must be bounded base64.');
    const job = { key, id: args.id, client, record, args: { ...args, url, name, timeout }, controller: new AbortController(), browserId: null, done: false, timer: null, progressTimer: null };
    this.downloads.set(key, job);
    job.timer = setTimeout(() => { void this.abortDownload(job, 'timeout'); }, timeout); job.timer.unref?.();
    void this.performDownload(job).catch(error => this.finishDownload(job, job.controller.signal.aborted ? 'abort' : 'error', { error: error.code || 'DOWNLOAD_FAILED', details: error.message }));
    return { id: args.id };
  }
  /** Fetch authorized bytes before browser saving so redirects cannot escape @connect. @param {object} job Owned download. @returns {Promise<void>} Save started. @throws {Error} Fetch/browser failure. */
  async performDownload(job) {
    let address = job.args.url, bytes = 0;
    if (!address.startsWith('data:')) {
      const result = await this.request(job.record, job.client.effectiveUrl || job.client.sender.url,
        { url: address, method: 'GET', headers: job.args.headers || {}, timeout: job.args.timeout, responseType: 'arraybuffer', anonymous: Boolean(job.args.anonymous) }, job.controller,
        { maxBytes: MAX_DOWNLOAD_BYTES, onProgress: data => this.event(job.client, 'download', job.id, 'progress', data) });
      requireValid(typeof result.base64 === 'string', 'Download response did not contain bytes.');
      const type = /(?:^|\r?\n)content-type:\s*([^;\r\n]+)/i.exec(result.responseHeaders || '')?.[1] || 'application/octet-stream';
      address = `data:${type};base64,${result.base64}`; bytes = Math.floor(result.base64.length * 3 / 4);
    }
    if (job.done || job.controller.signal.aborted) return;
    this.check(job.client, 'download.start');
    if (isFirefoxApi(this.api)) {
      // Firefox rejects data: URLs at downloads.download's schema boundary. An
      // extension-owned Blob URL keeps the already authorized snapshot local.
      const comma = address.indexOf(','), binary = atob(address.slice(comma + 1));
      requireValid(binary.length <= MAX_DOWNLOAD_BYTES, 'Download exceeds 64 MiB.');
      const data = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) data[i] = binary.charCodeAt(i);
      const type = address.slice(5, comma).split(';')[0] || 'application/octet-stream';
      address = job.objectUrl = this.objectUrls.createObjectURL(new Blob([data], { type }));
    }
    const browserId = await this.api.downloads.download({ url: address, ...(job.args.name ? { filename: job.args.name } : {}), saveAs: Boolean(job.args.saveAs), conflictAction: 'uniquify' });
    job.browserId = browserId; job.bytes = bytes;
    if (job.done || job.controller.signal.aborted) { await this.api.downloads.cancel(browserId).catch(() => {}); return; }
    job.progressTimer = setInterval(() => { void this.inspectDownload(job).catch(error => this.finishDownload(job, 'error', { error: 'DOWNLOAD_FAILED', details: error.message })); }, 500);
    job.progressTimer.unref?.(); await this.inspectDownload(job);
  }
  /** Observe only an owned browser download and relay progress/terminal state. @param {object} job Owned job. @returns {Promise<void>} Event processing. @throws {Error} Browser query failure. */
  async inspectDownload(job) {
    if (job.done || job.browserId === null) return;
    const [item] = await this.api.downloads.search({ id: job.browserId }); if (!item || job.done) return;
    if (item.state === 'complete') this.finishDownload(job, 'load', { name: job.args.name || '', loaded: item.bytesReceived, total: item.totalBytes, lengthComputable: item.totalBytes >= 0 });
    else if (item.state === 'interrupted') this.finishDownload(job, item.error === 'USER_CANCELED' ? 'abort' : 'error', { error: item.error || 'DOWNLOAD_FAILED' });
    else this.event(job.client, 'download', job.id, 'progress', { loaded: item.bytesReceived, total: item.totalBytes, lengthComputable: item.totalBytes >= 0 });
  }
  /** Process a Chrome download event only if owned by this service. @param {object} delta Chrome event. @returns {Promise<void>} Scoped processing. */
  async downloadChanged(delta) { const job = [...this.downloads.values()].find(item => item.browserId === delta.id); if (job) await this.inspectDownload(job); }
  /** Settle a download once, removing all timers before callback delivery. @param {object} job Owned job. @param {string} kind Event. @param {object} data Outcome. @returns {void} */
  finishDownload(job, kind, data) {
    if (job.done) return;
    job.done = true; clearTimeout(job.timer); clearInterval(job.progressTimer); this.downloads.delete(job.key);
    if (job.objectUrl) { const address = job.objectUrl; job.objectUrl = null; try { this.objectUrls.revokeObjectURL(address); } catch (error) { this.report(error, job.client); } }
    this.event(job.client, 'download', job.id, kind, data);
  }
  /** Abort only this document's job and native save. @param {object} job Owned job. @param {string} kind abort/timeout. @returns {Promise<void>} Settled. */
  async abortDownload(job, kind) { if (job.done) return; job.controller.abort(); this.finishDownload(job, kind, { error: kind === 'timeout' ? 'TIMEOUT' : 'ABORTED' }); if (job.browserId !== null) await this.api.downloads.cancel(job.browserId).catch(() => {}); }

  /** Display a basic notification with scoped callbacks and bounded image preparation. @param {object} record Script. @param {object} client Caller. @param {object} args Content. @returns {Promise<object>} Local ID. @throws {Error} Validation/browser/network failure. */
  async showNotification(record, client, args) {
    const key = this.key(client, args.id);
    const firefox = isFirefoxApi(this.api);
    requireValid(typeof args.text === 'string' && args.text.length > 0 && args.text.length <= 4096, 'Notification text is required (maximum 4096 characters).');
    requireValid(!firefox || !args.silent, 'Firefox does not support silent notifications. The notification was not shown.');
    requireValid(this.notifications.size + this.pendingImages.size < 100 && !this.pendingImages.has(key) && ![...this.notifications.values()].some(job => job.key === key), 'Duplicate or excessive notifications.');
    requireValid(args.tag === undefined || typeof args.tag === 'string' && args.tag.length <= 128, 'Notification tag must be at most 128 characters.');
    let iconUrl = this.api.runtime.getURL('icons/128.png');
    if (args.image) {
      if (typeof args.image === 'string' && /^data:image\/(?:png|jpeg|gif|webp);base64,[a-z\d+/=]+$/i.test(args.image)) {
        requireValid(args.image.length <= 3 * 1024 * 1024, 'Notification image exceeds 2 MiB.'); iconUrl = args.image;
      } else {
        const url = this.url(record, client, args.image), controller = new AbortController();
        this.pendingImages.set(key, { client, controller });
        let response;
        try { response = await this.request(record, client.effectiveUrl || client.sender.url, { url: url.href, responseType: 'arraybuffer', timeout: 15000, anonymous: true }, controller, { maxBytes: 2 * 1024 * 1024 }); }
        finally { this.pendingImages.delete(key); }
        const type = /(?:^|\r?\n)content-type:\s*(image\/(?:png|jpeg|gif|webp))/i.exec(response.responseHeaders || '')?.[1];
        requireValid(Boolean(type), 'Notification images must be PNG, JPEG, GIF or WebP.'); iconUrl = `data:${type};base64,${response.base64}`;
      }
    }
    this.check(client, 'notification.show');
    const replaced = args.tag ? [...this.notifications.values()].find(item => item.client.scriptId === client.scriptId && item.tag === args.tag) : null;
    const browserId = replaced?.browserId || 'scriptmcp-' + crypto.randomUUID(), job = { key, client, id: args.id, browserId, tag: args.tag || null, timer: null, done: false };
    if (replaced) this.finishNotification(replaced, false);
    this.notifications.set(browserId, job);
    try { await this.api.notifications.create(browserId, { type: 'basic', title: typeof args.title === 'string' ? args.title.slice(0, 256) : record.metadata.name, message: args.text, iconUrl, ...(!firefox ? { silent: Boolean(args.silent) } : {}) }); this.check(client, 'notification.show'); }
    catch (error) { this.notifications.delete(browserId); await this.api.notifications.clear(browserId).catch(() => {}); throw error; }
    if (Number(args.timeout) > 0 && !job.done) { job.timer = setTimeout(() => { void this.api.notifications.clear(browserId).catch(error => this.report(error, client)).finally(() => this.finishNotification(job, false)); }, Math.min(Number(args.timeout), 86400000)); job.timer.unref?.(); }
    return { id: args.id };
  }
  /** Deliver one notification close event. @param {object} job Owned notification. @param {boolean} byUser Chrome close reason. @returns {void} */
  finishNotification(job, byUser) { if (job.done) return; job.done = true; clearTimeout(job.timer); this.notifications.delete(job.browserId); this.event(job.client, 'notification', job.id, 'done', { byUser }); }

  /** Validate cookie scope before handing an explicit filter to Chrome. @param {object} record Script. @param {object} client Caller. @param {string} operation Cookie operation. @param {object} details Options. @returns {Promise<object>} JSON cookie result. @throws {Error} Grant/URL/shape/browser failures. */
  async cookieOperation(record, client, operation, details) {
    if (isFirefoxApi(this.api)) {
      requireValid(details.partitionKey?.hasCrossSiteAncestor === undefined, 'Firefox does not support the hasCrossSiteAncestor cookie partition option.');
      if (details.storeId === undefined && typeof client.sender.tab?.cookieStoreId === 'string') details = { ...details, storeId: client.sender.tab.cookieStoreId };
    }
    const caller = client.effectiveUrl || client.sender.url;
    let address = details.url || caller;
    if (!details.url && details.domain) address = `https://${String(details.domain).replace(/^\./, '')}/`;
    const url = this.url(record, client, address);
    const allowed = operation === 'cookies.list' ? ['url', 'domain', 'name', 'path', 'secure', 'session', 'storeId', 'partitionKey'] : operation === 'cookies.set' ? ['url', 'domain', 'name', 'path', 'value', 'secure', 'httpOnly', 'sameSite', 'expirationDate', 'storeId', 'partitionKey'] : ['url', 'name', 'storeId', 'partitionKey'];
    requireValid(Object.keys(details).every(key => allowed.includes(key)), 'Unsupported cookie option.');
    if (details.domain !== undefined) { requireValid(typeof details.domain === 'string' && details.domain.length <= 253, 'Invalid cookie domain.'); this.url(record, client, `${url.protocol}//${details.domain.replace(/^\./, '')}/`); }
    if (details.name !== undefined) requireValid(typeof details.name === 'string' && details.name.length <= 4096, 'Invalid cookie name.');
    if (details.path !== undefined) requireValid(typeof details.path === 'string' && details.path.startsWith('/') && details.path.length <= 2048, 'Invalid cookie path.');
    if (details.storeId !== undefined) requireValid(typeof details.storeId === 'string' && details.storeId.length <= 128, 'Invalid cookie store ID.');
    if (details.partitionKey !== undefined) {
      options(details.partitionKey);
      requireValid(Object.keys(details.partitionKey).every(key => ['topLevelSite', 'hasCrossSiteAncestor'].includes(key)), 'Unsupported partition key.');
      if (details.partitionKey.topLevelSite) this.url(record, client, details.partitionKey.topLevelSite);
    }
    if (operation === 'cookies.list') {
      const query = { ...details, ...(!details.domain || details.url ? { url: url.href } : {}) };
      this.check(client, operation); const cookies = await this.api.cookies.getAll(query);
      requireValid(cookies.length <= 2000, 'Cookie result exceeds 2000 entries.');
      return { cookies: cookies.filter(cookie => { const domain = cookie.domain.replace(/^\./, ''); if (query.url && (url.hostname === domain || url.hostname.endsWith('.' + domain))) return true; try { this.url(record, client, `${cookie.secure ? 'https:' : url.protocol}//${domain}${cookie.path || '/'}`); return true; } catch { return false; } }) };
    }
    requireValid(typeof details.name === 'string', 'A cookie name is required.');
    this.check(client, operation);
    if (operation === 'cookies.delete') return { removed: Boolean(await this.api.cookies.remove({ ...details, url: url.href })) };
    requireValid(typeof details.value === 'string' && details.value.length <= 65536, 'A bounded cookie value is required.');
    if (details.sameSite !== undefined) requireValid(['no_restriction', 'lax', 'strict', 'unspecified'].includes(details.sameSite), 'Invalid SameSite value.');
    if (details.expirationDate !== undefined) requireValid(Number.isFinite(details.expirationDate), 'Invalid cookie expiration.');
    return { cookie: await this.api.cookies.set({ ...details, url: url.href }) };
  }

  /** Detach one document; revoke active side effects without closing tabs the owner may be using. @param {object} client Caller. @param {object} [settings] revoked distinguishes permission withdrawal. @returns {Promise<void>} Scoped cleanup. */
  async disconnect(client, { revoked = false } = {}) {
    this.detached.add(client);
    const same = job => job.client?.scriptId === client.scriptId && job.client?.contextId === client.contextId;
    for (const [key, job] of this.menus) if (same(job)) this.menus.delete(key);
    for (const [key, job] of this.tabs) if (same(job)) { if (revoked) this.tabs.delete(key); else job.client = null; }
    for (const [key, job] of this.pendingImages) if (same(job)) { job.controller.abort(); this.pendingImages.delete(key); }
    await Promise.all([...this.downloads.values()].filter(same).map(job => this.abortDownload(job, 'abort')));
    await Promise.all([...this.notifications.values()].filter(same).map(async job => { await this.api.notifications.clear(job.browserId).catch(() => {}); this.finishNotification(job, false); }));
  }
  /** Release service listeners/timers for isolated tests or controlled shutdown. @returns {Promise<void>} Cleanup. */
  async close() {
    this.closed = true;
    this.api.tabs?.onRemoved?.removeListener(this.onTabRemoved); this.api.downloads?.onChanged?.removeListener(this.onDownloadChanged);
    this.api.notifications?.onClicked?.removeListener(this.onNotificationClicked); this.api.notifications?.onClosed?.removeListener(this.onNotificationClosed);
    await Promise.all([...this.downloads.values()].map(job => this.abortDownload(job, 'abort')));
    for (const job of this.pendingImages.values()) job.controller.abort(); this.pendingImages.clear();
    for (const job of this.notifications.values()) clearTimeout(job.timer);
    this.notifications.clear(); this.menus.clear(); this.tabs.clear();
  }
}
