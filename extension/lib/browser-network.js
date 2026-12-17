/**
 * Network watches for ScriptMCP's browser tools: a session starts
 * a watch on one tab, reads completed requests (method, URL, status, type, duration, size, cache, error) with an
 * optional long-poll, and stops it. Nothing is recorded while no watch exists: the webRequest listeners are added with
 * the first watch and removed with the last, so an idle browser pays nothing.
 * No headers, bodies or cookies are kept; a watch survives reloads of its tab and ends 30 minutes after its last read.
 */
import { fault, requireValid } from './common.js';
import { patternMatches } from './browser-nav.js';

/** A watch nobody read for this long is dropped. */
export const WATCH_IDLE_MS = 30 * 60 * 1000;
/** Events kept per watch (oldest dropped first, counted in "dropped"). */
const MAX_EVENTS = 2000;
/** In-flight requests remembered for their start time (oldest forgotten first). */
const MAX_PENDING = 5000;
/** @param {unknown} value Candidate. @returns {boolean} A plain object. */
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/** All watches of one browser profile. */
export class NetworkWatches {
  /**
   * @param {object} api Browser namespace (webRequest is only touched while a watch exists).
   * @param {object} [options] {clock: time source for expiry}.
   */
  constructor(api, { clock = () => Date.now() } = {}) {
    this.api = api; this.clock = clock; this.watches = new Map(); this.pending = new Map(); this.listening = false;
    this.handlers = {
      onBeforeRequest: details => this.started(details),
      onBeforeRedirect: details => this.finished(details, { status: details.statusCode, redirectUrl: String(details.redirectUrl || '').slice(0, 2048) }, false),
      onCompleted: details => this.finished(details, { status: details.statusCode, fromCache: Boolean(details.fromCache), bytes: contentLength(details.responseHeaders) }, true),
      onErrorOccurred: details => this.finished(details, { error: String(details.error || 'error').slice(0, 200) }, true)
    };
  }

  /**
   * Route one browser.network request.
   * @param {object} params {action:'start'|'read'|'stop'|'list', ...}. @param {Function} gate Access check.
   * @returns {Promise<object>} The action's reply.
   * @throws {Error} VALIDATION_ERROR, WATCH_NOT_FOUND or UNSUPPORTED (no webRequest API).
   */
  async dispatch(params, gate) {
    requireValid(object(params) && typeof params.action === 'string', 'network needs an action: start, read, stop or list.');
    this.expire(); gate();
    if (params.action === 'start') return this.start(params);
    if (params.action === 'read') return this.read(params, gate);
    if (params.action === 'stop') return this.stop(params);
    if (params.action === 'list') { requireValid(Object.keys(params).every(key => key === 'action'), 'list takes no other parameters.'); return { ok: true, watches: [...this.watches.values()].map(watch => ({ watchId: watch.id, tabId: watch.tabId, urls: watch.urls, events: watch.events.length, lastSeq: watch.seq, dropped: watch.dropped })) }; }
    throw fault('VALIDATION_ERROR', 'network action must be start, read, stop or list.');
  }

  /**
   * Start a watch on one tab.
   * @param {object} params {action, tabId, urls?: match patterns (max 32), methods?: ['POST', ...], types?: webRequest types}.
   * @returns {{ok: true, watchId: string, tabId: number}} The new watch.
   * @throws {Error} VALIDATION_ERROR or UNSUPPORTED.
   */
  start(params) {
    requireValid(Object.keys(params).every(key => ['action', 'tabId', 'urls', 'methods', 'types'].includes(key)) && Number.isSafeInteger(params.tabId) && params.tabId >= 0, 'start needs tabId (and optional urls, methods, types).');
    requireValid(params.urls === undefined || Array.isArray(params.urls) && params.urls.length >= 1 && params.urls.length <= 32 && params.urls.every(url => typeof url === 'string' && url.length <= 8192), 'urls must be 1 to 32 match patterns.');
    for (const url of params.urls || []) patternMatches(url, 'https://example.invalid/');
    requireValid(params.methods === undefined || Array.isArray(params.methods) && params.methods.every(method => typeof method === 'string' && /^[A-Za-z]{1,16}$/.test(method)), 'methods must be HTTP method names.');
    requireValid(params.types === undefined || Array.isArray(params.types) && params.types.every(type => typeof type === 'string' && type.length <= 32), 'types must be webRequest resource types.');
    if (!this.api.webRequest?.onCompleted) throw fault('UNSUPPORTED', 'This browser exposes no webRequest API to ScriptMCP.');
    const id = 'w-' + crypto.randomUUID().replaceAll('-', '').slice(0, 12);
    this.watches.set(id, { id, tabId: params.tabId, urls: params.urls || null, methods: params.methods ? new Set(params.methods.map(method => method.toUpperCase())) : null, types: params.types ? new Set(params.types) : null, events: [], seq: 0, dropped: 0, lastRead: this.clock(), waiters: [] });
    this.listen();
    return { ok: true, watchId: id, tabId: params.tabId };
  }

  /**
   * Read events after since, waiting up to waitMs for the first new one.
   * @param {object} params {action, watchId, since?=0, waitMs?=0 (max 300000), max?=500}. @param {Function} gate Access check.
   * @returns {Promise<object>} {ok, watchId, tabId, events, lastSeq, more, dropped}; pass lastSeq as the next since.
   * @throws {Error} VALIDATION_ERROR or WATCH_NOT_FOUND.
   */
  async read(params, gate) {
    requireValid(Object.keys(params).every(key => ['action', 'watchId', 'since', 'waitMs', 'max'].includes(key)), 'read takes watchId, since, waitMs and max.');
    const watch = this.watches.get(params.watchId);
    if (!watch) throw fault('WATCH_NOT_FOUND', 'No such watch: it was stopped, expired after 30 minutes without a read, its tab closed, or the browser restarted.');
    const since = params.since ?? 0, waitMs = params.waitMs ?? 0, max = params.max ?? 500;
    requireValid(Number.isSafeInteger(since) && since >= 0 && Number.isSafeInteger(waitMs) && waitMs >= 0 && waitMs <= 300000 && Number.isSafeInteger(max) && max >= 1 && max <= 2000, 'Invalid read parameters.');
    watch.lastRead = this.clock();
    if (waitMs && !watch.events.some(event => event.seq > since)) {
      await new Promise(resolve => { const timer = setTimeout(resolve, waitMs); watch.waiters.push(() => { clearTimeout(timer); resolve(); }); });
      gate();
    }
    watch.lastRead = this.clock();
    const fresh = watch.events.filter(event => event.seq > since), events = fresh.slice(0, max);
    return { ok: true, watchId: watch.id, tabId: watch.tabId, events, lastSeq: events.length ? events.at(-1).seq : Math.max(since, 0), more: fresh.length > events.length, dropped: watch.dropped };
  }

  /**
   * Stop a watch (the listeners go when the last watch goes).
   * @param {object} params {action, watchId}.
   * @returns {{ok: true, stopped: boolean, events: number}} Whether it existed and how many events it held.
   * @throws {Error} VALIDATION_ERROR.
   */
  stop(params) {
    requireValid(Object.keys(params).every(key => ['action', 'watchId'].includes(key)) && typeof params.watchId === 'string', 'stop needs watchId.');
    const watch = this.watches.get(params.watchId);
    this.drop(params.watchId);
    return { ok: true, stopped: Boolean(watch), events: watch ? watch.events.length : 0 };
  }

  /**
   * Remove one watch, wake its readers, and stop listening when none are left.
   * @param {string} id Watch id. @returns {void}
   */
  drop(id) {
    const watch = this.watches.get(id);
    if (!watch) return;
    this.watches.delete(id);
    for (const wake of watch.waiters.splice(0)) wake();
    if (!this.watches.size) this.unlisten();
  }

  /** Drop watches idle longer than WATCH_IDLE_MS. @returns {void} */
  expire() { const now = this.clock(); for (const watch of [...this.watches.values()]) if (now - watch.lastRead > WATCH_IDLE_MS) this.drop(watch.id); }

  /**
   * A tab closed: its watches end.
   * @param {number} tabId Closed tab. @returns {void}
   */
  onTabRemoved(tabId) { for (const watch of [...this.watches.values()]) if (watch.tabId === tabId) this.drop(watch.id); }

  /** Add the webRequest listeners (first watch). @returns {void} */
  listen() {
    if (this.listening) return;
    const filter = { urls: ['<all_urls>'] }, web = this.api.webRequest;
    web.onBeforeRequest.addListener(this.handlers.onBeforeRequest, filter);
    web.onBeforeRedirect.addListener(this.handlers.onBeforeRedirect, filter);
    // responseHeaders is read only for Content-Length; no header is stored.
    web.onCompleted.addListener(this.handlers.onCompleted, filter, ['responseHeaders']);
    web.onErrorOccurred.addListener(this.handlers.onErrorOccurred, filter);
    this.listening = true;
  }

  /** Remove the webRequest listeners (last watch gone). @returns {void} */
  unlisten() {
    if (!this.listening) return;
    const web = this.api.webRequest;
    for (const [event, handler] of Object.entries(this.handlers)) web[event]?.removeListener?.(handler);
    this.listening = false; this.pending.clear();
  }

  /**
   * Whether any watch wants requests of this tab.
   * @param {number} tabId Tab. @returns {boolean} Watched.
   */
  watched(tabId) { for (const watch of this.watches.values()) if (watch.tabId === tabId) return true; return false; }

  /**
   * onBeforeRequest: remember when a watched tab's request started.
   * @param {object} details webRequest details. @returns {void}
   */
  started(details) {
    if (!this.watched(details.tabId)) return;
    this.pending.set(details.requestId, { start: details.timeStamp, method: details.method, url: details.url, type: details.type });
    if (this.pending.size > MAX_PENDING) this.pending.delete(this.pending.keys().next().value);
  }

  /**
   * A request ended (or redirected): append an event to every matching watch and wake its readers.
   * @param {object} details webRequest details. @param {object} extra Outcome fields. @param {boolean} final Whether the request is over.
   * @returns {void}
   */
  finished(details, extra, final) {
    if (!this.watched(details.tabId)) return;
    const begun = this.pending.get(details.requestId), method = details.method || begun?.method || 'GET';
    for (const watch of this.watches.values()) {
      if (watch.tabId !== details.tabId) continue;
      if (watch.methods && !watch.methods.has(method.toUpperCase())) continue;
      if (watch.types && !watch.types.has(details.type)) continue;
      if (watch.urls && !watch.urls.some(pattern => { try { return patternMatches(pattern, details.url); } catch { return false; } })) continue;
      const event = { seq: ++watch.seq, at: new Date(details.timeStamp || this.clock()).toISOString(), method, url: String(details.url).slice(0, 2048), type: details.type, frameId: details.frameId,
        durationMs: begun ? Math.max(0, Math.round(details.timeStamp - begun.start)) : null, ...extra };
      watch.events.push(event);
      if (watch.events.length > MAX_EVENTS) { watch.events.splice(0, watch.events.length - MAX_EVENTS); watch.dropped++; }
      for (const wake of watch.waiters.splice(0)) wake();
    }
    // A redirect keeps the same request id: its next hop is timed from now.
    if (final) this.pending.delete(details.requestId); else if (begun) begun.start = details.timeStamp;
  }
}

/**
 * The response size from its Content-Length header, when the server sent one.
 * @param {Array<{name: string, value?: string}>|undefined} headers Response headers.
 * @returns {number|null} Bytes, or null when unknown (chunked or compressed responses often omit it).
 */
function contentLength(headers) {
  const header = (headers || []).find(item => String(item.name).toLowerCase() === 'content-length');
  const value = Number(header?.value);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}
