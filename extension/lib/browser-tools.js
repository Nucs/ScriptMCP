/**
 * Host-only browser tools (0.10.0): tab discovery, evaluate as automatic jobs, job reads, navigation, tab switching,
 * screenshots and network watches. No extension-context eval or GM capability is exposed to page code.
 *
 * Evaluate runs a body through ScriptMCP's page runtime (page-runtime.js), installed once per document and world:
 * a body that finishes within waitMs answers directly; one that runs longer answers {state:'running', jobId} and keeps
 * running in the page, read later with browser.job. Large inputs and files are staged into the page in parts, large
 * results are pulled back in slices, so no single injection or message carries the whole payload.
 */
import { parse } from '../vendor/acorn.mjs';
import { budgets, fault, requireValid } from './common.js';
import { extensionApi } from './platform.js';
import { pageRuntime, RUNTIME_VERSION } from './page-runtime.js';
import { navigate, activate } from './browser-nav.js';
import { screenshot } from './browser-capture.js';
import { NetworkWatches } from './browser-network.js';

const WORLD = 'scriptmcp-browser-tools';
const MAX_TARGETS = 32;
/** Arguments whose JSON is longer than this are staged into the page in parts instead of embedded in the call. */
const INLINE_ARGS_CHARS = 1024 * 1024;
/** Characters per staged text part (one userScripts.execute each; 4 Mi measured at ~35 ms in both browsers). */
const STAGE_PART_CHARS = 4 * 1024 * 1024;
/** Results up to this many characters come back with the reply; longer ones are pulled in slices of this size. */
const INLINE_RESULT_CHARS = 8 * 1024 * 1024;
/** Extra time over waitMs before the extension stops waiting for a page that does not answer (a busy or frozen page). */
const GRACE_MS = 5000;
const RUNTIME_KEY = `Symbol.for('scriptmcp.runtime.${RUNTIME_VERSION}')`;
/** @param {string} value URL. @returns {boolean} Whether evaluation may target it (http, https, file). */
const ordinary = value => /^(https?:|file:)/.test(value || '');
/** @param {string} value Frame URL. @returns {boolean} A child document that inherits its parent's origin. */
const inherited = value => /^(about:(?:blank|srcdoc)(?:[?#]|$)|data:|blob:)/.test(value || '');
/** @param {string} value Text. @returns {number} UTF-8 byte length. */
const bytes = value => new TextEncoder().encode(value).length;
/** @param {unknown} value Candidate. @returns {boolean} A plain object (not null, not an array). */
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
/** @param {unknown} value Candidate. @param {number} min Minimum. @param {number} max Maximum. @returns {boolean} A safe integer within range. */
const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
/** Reject unknown wire fields. @param {object} value Params. @param {string[]} allowed Keys. @returns {void} @throws {Error} VALIDATION_ERROR. */
function fields(value, allowed) { requireValid(object(value) && Object.keys(value).every(key => allowed.includes(key)), 'Unknown or invalid browser-tool parameters.'); }

/**
 * Encode only lossless JSON data, without invoking getters/toJSON or retaining page objects. This exact function is
 * also serialized into target documents, so it must stay self-contained.
 * @param {*} value Result. @param {number} limit UTF-8 bound.
 * @returns {string} JSON.
 * @throws {Error} SERIALIZATION_ERROR naming the first offending path (for example $.grafs[3].lang), or RESULT_TOO_LARGE.
 */
export function encodeBrowserJson(value, limit) {
  const chunks = [], active = new Set(); let length = 0, nodes = 0;
  /** @param {string} code Error code. @param {string} message Reason. @param {string} [path] Where. @returns {never} @throws {Error} Always. */
  function fail(code, message, path) { throw Object.assign(new Error(path ? message + ' (at ' + path + ')' : message), { code }); }
  /** @param {string} text JSON piece. @returns {void} @throws {Error} RESULT_TOO_LARGE past the limit. */
  function append(text) { length += new TextEncoder().encode(text).length; if (length > limit) fail('RESULT_TOO_LARGE', 'JSON data exceeds the configured byte limit.'); chunks.push(text); }
  /** @param {*} item Value. @param {number} depth Depth. @param {string} path JSON path of item. @returns {void} @throws {Error} Non-JSON value. */
  function visit(item, depth, path) {
    if (++nodes > 1000000 || depth > 128) fail('SERIALIZATION_ERROR', 'Result exceeds the supported JSON structure depth or node count.', path);
    if (item === null || typeof item === 'boolean' || typeof item === 'string') { append(JSON.stringify(item)); return; }
    if (typeof item === 'number') { if (!Number.isFinite(item)) fail('SERIALIZATION_ERROR', 'Non-finite numbers are not JSON values.', path); append(JSON.stringify(item)); return; }
    if (item === undefined) fail('SERIALIZATION_ERROR', 'Result contains undefined, which JSON cannot preserve; omit the field or use null.', path);
    if (!item || typeof item !== 'object') fail('SERIALIZATION_ERROR', 'Result contains a value JSON cannot preserve (' + typeof item + ').', path);
    const array = Array.isArray(item), prototype = Object.getPrototypeOf(item);
    if (!array && prototype !== Object.prototype && prototype !== null) fail('SERIALIZATION_ERROR', 'Result must contain only plain objects, arrays and JSON primitives (convert DOM nodes, Maps, Dates yourself).', path);
    if (active.has(item)) fail('SERIALIZATION_ERROR', 'Cyclic results are not JSON-compatible.', path);
    const keys = Reflect.ownKeys(item), descriptors = Object.getOwnPropertyDescriptors(item);
    if (keys.some(key => typeof key !== 'string')) fail('SERIALIZATION_ERROR', 'Symbol properties cannot be preserved as JSON.', path);
    if (array && (keys.length !== item.length + 1 || keys.some(key => key !== 'length' && (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= item.length)))) fail('SERIALIZATION_ERROR', 'Sparse arrays or extra array properties cannot be preserved as JSON.', path);
    const names = array ? Array.from({ length: item.length }, (_, index) => String(index)) : keys;
    active.add(item); append(array ? '[' : '{');
    names.forEach((name, index) => {
      const descriptor = descriptors[name], child = array ? path + '[' + name + ']' : /^[A-Za-z_$][\w$]*$/.test(name) ? path + '.' + name : path + '[' + JSON.stringify(name) + ']';
      if (!descriptor || !Object.hasOwn(descriptor, 'value') || !descriptor.enumerable) fail('SERIALIZATION_ERROR', 'Accessors and non-enumerable properties cannot be preserved as JSON.', child);
      if (index) append(','); if (!array) { append(JSON.stringify(name)); append(':'); } visit(descriptor.value, depth + 1, child);
    });
    append(array ? ']' : '}'); active.delete(item);
  }
  visit(value, 0, '$'); return chunks.join('');
}

/** The runtime installer as injected source text; executing it twice is harmless (it checks its own key). */
const RUNTIME_SOURCE = `(${pageRuntime.toString()})(${RUNTIME_VERSION}, ${encodeBrowserJson.toString()});\n`;

/** One request dispatcher for the authenticated host. UI and userscript message routers never call it. */
export class BrowserTools {
  /**
   * @param {object} [api] Browser namespace.
   * @param {object} [options] {audit: metadata-only callback, clock: test clock, hostRequest: (action, params) => Promise
   *   for pulling file parts from the host, isFirefox: capture differences, closedTabJobMs: how long a closed tab's jobs
   *   stay readable as TAB_CLOSED before they are forgotten (default 60000; tests shorten it)}.
   */
  constructor(api = extensionApi, { audit = () => {}, clock = () => Date.now(), hostRequest = () => Promise.reject(fault('HOST_UNAVAILABLE', 'The host is unavailable.')), isFirefox = false, closedTabJobMs = 60000 } = {}) {
    this.api = api; this.audit = audit; this.clock = clock; this.hostRequest = hostRequest; this.isFirefox = isFirefox; this.worldPromise = null;
    this.closedTabJobMs = closedTabJobMs;
    /** The vendored acorn parser, shared with browser-nav.js for waitUntil expressions. */
    this.parse = parse;
    /** `${documentId}|${world}` → true once the runtime was installed there (documents are never reused, so no stale hit). */
    this.runtimes = new Map();
    /** `${documentId}|${world}|${hash}` → true once a codeFile bundle was installed there. */
    this.moduleCache = new Map();
    /** jobId → {tabId, world, targets: [{frameId, documentId}], startedAt}: evaluate calls still running in a page. */
    this.jobs = new Map();
    /** tabId → Set of navigation listeners for calls waiting on that tab. */
    this.navWatchers = new Map();
    this.network = new NetworkWatches(api, { clock: this.clock });
    // Listeners are registered once, synchronously, so an event page or service worker wakes for them.
    api.webNavigation?.onCommitted?.addListener?.(details => this.onCommitted(details));
    api.tabs?.onRemoved?.addListener?.(tabId => this.onTabRemoved(tabId));
  }

  /**
   * Route one host request.
   * @param {string} action Exact action. @param {object} params Params. @param {Function} gate Current connection/access check.
   * @returns {Promise<object>} The action's result.
   * @throws {Error} VALIDATION_ERROR for an unknown action, or the action's own failure.
   */
  async dispatch(action, params = {}, gate = () => {}) {
    gate();
    if (action === 'browser.tabs') return this.tabs(params, gate);
    if (action === 'browser.evaluate') return this.evaluate(params, gate);
    if (action === 'browser.job') return this.job(params, gate);
    if (action === 'browser.navigate') return navigate(this, params, gate);
    if (action === 'browser.activate') return activate(this, params, gate);
    if (action === 'browser.screenshot') return screenshot(this, params, gate);
    if (action === 'browser.network') return this.network.dispatch(params, gate);
    throw fault('VALIDATION_ERROR', 'Unknown browser-tool action.');
  }

  /**
   * Await only until the local deadline; the browser may continue work after expiry.
   * @param {Promise|Function} promise Work (or a function starting it). @param {number} deadline Absolute ms. @param {Function} gate Access check.
   * @returns {Promise<unknown>} The work's value.
   * @throws {Error} TIMEOUT past the deadline (page code is not cancelled), or the gate's / work's failure.
   */
  async wait(promise, deadline, gate) {
    gate(); const remaining = deadline - this.clock(); if (remaining <= 0) throw fault('TIMEOUT', 'Browser-tool deadline exceeded; already-started page code is not cancelled.');
    let timer;
    try {
      const pending = typeof promise === 'function' ? promise() : promise;
      const value = await Promise.race([pending, new Promise((_, reject) => { timer = setTimeout(() => reject(fault('TIMEOUT', 'Browser-tool deadline exceeded; already-started page code is not cancelled.')), remaining); })]);
      if (this.clock() >= deadline) throw fault('TIMEOUT', 'Browser-tool deadline exceeded; already-started page code is not cancelled.');
      gate(); return value;
    } finally { clearTimeout(timer); }
  }

  /**
   * Return filtered native metadata, with explicit pagination and frame/string truncation.
   * @param {object} params Filters and pagination. @param {Function} gate Access check.
   * @returns {Promise<object>} {tabs, total, offset, nextOffset}.
   * @throws {Error} VALIDATION_ERROR, INVALID_FILTER, TIMEOUT or RESULT_TOO_LARGE (beyond the file budget).
   */
  async tabs(params, gate) {
    fields(params, ['windowId','tabId','active','url','title','includeFrames','offset','limit']);
    for (const key of ['windowId','tabId']) requireValid(params[key] === undefined || integer(params[key], 0, 2147483647), `${key} must be a native nonnegative integer.`);
    for (const key of ['active','includeFrames']) requireValid(params[key] === undefined || typeof params[key] === 'boolean', `${key} must be boolean.`);
    requireValid(params.title === undefined || typeof params.title === 'string' && params.title.length <= 1024, 'title must be a bounded substring.');
    if (params.url !== undefined) requireValid((typeof params.url === 'string' || Array.isArray(params.url) && params.url.length > 0 && params.url.length <= 32) && [params.url].flat().every(value => typeof value === 'string' && value.length > 0 && value.length <= 8192), 'url must be a match pattern or up to32 match patterns.');
    const offset = params.offset ?? 0, limit = params.limit ?? 100, deadline = this.clock() + 10000;
    requireValid(integer(offset, 0, 100000) && integer(limit, 1, 500), 'Invalid tab pagination.');
    const query = {}; for (const key of ['windowId','active','url']) if (params[key] !== undefined) query[key] = params[key];
    let native;
    try { native = await this.wait(() => this.api.tabs.query(query), deadline, gate); }
    catch (error) { if (error.code) throw error; throw fault('INVALID_FILTER', error.message || 'The browser refused the tab query.'); }
    const matches = native.filter(tab => Number.isInteger(tab.id) && (params.tabId === undefined || tab.id === params.tabId) && (params.title === undefined || String(tab.title || '').toLowerCase().includes(params.title.toLowerCase())))
      .sort((a, b) => a.windowId - b.windowId || a.id - b.id);
    let frameBudget = 1000;
    const tabs = []; let serializedBytes = 512;
    for (const tab of matches.slice(offset, offset + limit)) {
      const truncatedFields = [];
      /** @param {string} name Field. @param {unknown} text Value. @param {number} max Length. @returns {string} Bounded text, noting truncation. */
      const cut = (name, text, max) => { text = String(text || ''); if (text.length > max) truncatedFields.push(name); return text.slice(0, max); };
      const entry = { tabId: tab.id, windowId: tab.windowId, title: cut('title', tab.title, 4096), url: cut('url', tab.url || tab.pendingUrl, 8192), active: Boolean(tab.active), pinned: Boolean(tab.pinned), status: tab.status || 'unknown', incognito: Boolean(tab.incognito), discarded: Boolean(tab.discarded), restricted: !ordinary(tab.url || tab.pendingUrl) };
      if (params.includeFrames) {
        try {
          const frames = await this.wait(() => this.api.webNavigation.getAllFrames({ tabId: tab.id }), deadline, gate) || [];
          const selected = frames.slice(0, Math.min(256, frameBudget)); frameBudget -= selected.length;
          entry.frames = selected.map(frame => ({ frameId: frame.frameId, parentFrameId: frame.parentFrameId, ...(typeof frame.documentId === 'string' ? { documentId: frame.documentId } : {}), url: String(frame.url || '').slice(0,8192), ...(String(frame.url || '').length > 8192 ? { truncatedFields: ['url'] } : {}) }));
          entry.framesTotal = frames.length; entry.framesTruncated = selected.length !== frames.length;
        } catch (error) { gate(); if (error.code === 'TIMEOUT') throw error; entry.frames = []; entry.framesError = { code: 'FRAMES_UNAVAILABLE', message: String(error.message || error).slice(0,500) }; }
      }
      if (truncatedFields.length) entry.truncatedFields = truncatedFields;
      serializedBytes += bytes(JSON.stringify(entry)) + 1;
      if (serializedBytes > budgets().fileBytes) throw fault('RESULT_TOO_LARGE', 'Tab inventory exceeds the file budget. Request a lower limit or omit includeFrames.');
      tabs.push(entry);
    }
    gate(); return { tabs, total: matches.length, offset, nextOffset: offset + tabs.length < matches.length ? offset + tabs.length : null };
  }

  /**
   * Configure an isolated world with no runtime messaging; leave all userscript-owned worlds untouched.
   * @param {number} deadline Absolute ms. @param {Function} gate Access check.
   * @returns {Promise<void>} Resolves once ScriptMCP's own world is configured.
   * @throws {Error} EXECUTION_UNAVAILABLE without the userScripts API, or TIMEOUT.
   */
  async isolatedWorld(deadline, gate) {
    gate(); if (this.clock() >= deadline) throw fault('TIMEOUT', 'Evaluation deadline elapsed before isolated-world preparation.');
    if (!this.worldPromise) this.worldPromise = (async () => {
      const api = this.api.userScripts;
      if (!api?.execute || !api.getWorldConfigurations || !api.configureWorld) throw fault('EXECUTION_UNAVAILABLE', 'Allow user scripts to enable browser evaluation.');
      const worlds = await api.getWorldConfigurations(); gate(); if (this.clock() >= deadline) throw fault('TIMEOUT', 'Evaluation deadline elapsed before isolated-world configuration.'); const existing = worlds.find(world => world.worldId === WORLD);
      if (existing?.messaging !== false) {
        if (existing) { await api.resetWorldConfiguration(WORLD); gate(); if (this.clock() >= deadline) throw fault('TIMEOUT', 'Evaluation deadline elapsed before isolated-world configuration.'); }
        await api.configureWorld({ worldId: WORLD, messaging: false, csp: "script-src 'self' 'unsafe-eval'; object-src 'none'" }); gate();
      }
    })().finally(() => { this.worldPromise = null; });
    await this.wait(this.worldPromise, deadline, gate);
  }

  /**
   * webNavigation.onCommitted: a frame got a new document, so calls waiting on the old one end as navigated.
   * @param {object} details {tabId, frameId, documentId, url}.
   * @returns {void}
   */
  onCommitted(details) { for (const listener of this.navWatchers.get(details.tabId) || []) listener(details); }

  /**
   * tabs.onRemoved: calls waiting on a closed tab end at once; its jobs and watches are forgotten.
   * @param {number} tabId Closed tab.
   * @returns {void}
   */
  onTabRemoved(tabId) {
    for (const listener of this.navWatchers.get(tabId) || []) listener({ tabId, closed: true });
    // The closed tab's jobs stay readable for a while, so an agent's next read answers TAB_CLOSED (job() finds no frames
    // any more) instead of a misleading JOB_NOT_FOUND. Then they leave the table and storage.session: after a
    // service-worker restart the table is empty and only storage.session still lists them, which would otherwise keep
    // them until the browser exits. Tab ids are never reused within a browser session, so the delayed sweep is exact.
    const timer = setTimeout(() => {
      for (const [id, job] of this.jobs) if (job.tabId === tabId) this.jobs.delete(id);
      void Promise.resolve(this.api.storage?.session?.get?.(null)).then(items => {
        const stale = Object.keys(items || {}).filter(key => key.startsWith('scriptmcp-job:') && items[key]?.tabId === tabId);
        if (stale.length) return this.api.storage.session.remove(stale);
      }).catch(() => {});
    }, this.closedTabJobMs);
    timer?.unref?.();
    this.network.onTabRemoved(tabId);
  }

  /**
   * Watch a tab for a new document in one of the target frames (or the tab closing).
   * @param {number} tabId Tab. @param {Array<{frameId: number, documentId: string}>} targets Frames and their documents.
   * @returns {{promise: Promise<object>, dispose: Function}} promise resolves {frameId, url, documentId} or {closed: true}.
   */
  watchNavigation(tabId, targets) {
    let listener, resolve;
    const promise = new Promise(done => { resolve = done; });
    listener = details => {
      if (details.closed) return resolve({ closed: true });
      const target = targets.find(item => item.frameId === details.frameId);
      if (target && details.documentId !== target.documentId) resolve({ frameId: details.frameId, url: details.url, documentId: details.documentId ?? null });
    };
    if (!this.navWatchers.has(tabId)) this.navWatchers.set(tabId, new Set());
    this.navWatchers.get(tabId).add(listener);
    return { promise, dispose: () => { const set = this.navWatchers.get(tabId); set?.delete(listener); if (set && !set.size) this.navWatchers.delete(tabId); } };
  }

  /**
   * Execute code in one exact document and world, racing the deadline and the document's replacement.
   * @param {number} tabId Tab. @param {object} frame {frameId, documentId}. @param {string} world MAIN or USER_SCRIPT.
   * @param {string} code Source whose completion value is a string (JSON) or a promise of one.
   * @param {object} options {deadline, gate, nav: watchNavigation() result}.
   * @returns {Promise<object>} {kind:'value', value} | {kind:'timeout'} | {kind:'navigated', detail} | {kind:'error', code, message}.
   */
  async run(tabId, frame, world, code, { deadline, gate, nav }) {
    gate();
    if (this.clock() >= deadline) return { kind: 'timeout' };
    let timer;
    try {
      const native = this.api.userScripts.execute({ target: { tabId, documentIds: [frame.documentId] }, world, ...(world === 'USER_SCRIPT' ? { worldId: WORLD } : {}), injectImmediately: true, js: [{ code }] });
      const outcome = await Promise.race([
        native.then(value => ({ kind: 'native', value }), error => ({ kind: 'error', code: 'INJECTION_ERROR', message: String(error?.message || error).slice(0, 500) })),
        new Promise(done => { timer = setTimeout(() => done({ kind: 'timeout' }), Math.max(1, deadline - this.clock())); }),
        nav.promise.then(detail => ({ kind: 'navigated', detail }))
      ]);
      gate();
      if (outcome.kind !== 'native') return outcome;
      const item = outcome.value?.find(entry => entry.documentId === frame.documentId && entry.frameId === frame.frameId);
      if (!item) return { kind: 'navigated', detail: { frameId: frame.frameId, url: null, documentId: null } };
      if (item.error) return { kind: 'error', code: 'INJECTION_ERROR', message: String(item.error.message || item.error).slice(0, 500) };
      if (typeof item.result !== 'string') return { kind: 'error', code: 'SERIALIZATION_ERROR', message: 'The page returned an invalid result envelope.' };
      try { return { kind: 'value', value: JSON.parse(item.result) }; }
      catch { return { kind: 'error', code: 'SERIALIZATION_ERROR', message: 'The page returned invalid JSON.' }; }
    } finally { clearTimeout(timer); }
  }

  /**
   * Run a runtime helper expression in a document, installing the runtime first when this document lacks it.
   * @param {number} tabId Tab. @param {object} frame Target. @param {string} world World. @param {string} expression JS
   *   evaluated with R bound to the runtime; it must produce a JSON string (or a promise of one).
   * @param {object} options run() options.
   * @returns {Promise<object>} run() outcome; a page without the runtime is retried once with it installed.
   */
  async runtimeCall(tabId, frame, world, expression, options) {
    const key = frame.documentId + '|' + world;
    const wrapped = `(async () => { const R = globalThis[${RUNTIME_KEY}]; if (!R) return '{"ok":false,"missing":"runtime"}'; return ${expression}; })()`;
    for (let attempt = 0; attempt < 2; attempt++) {
      const install = !this.runtimes.has(key) || attempt > 0;
      const outcome = await this.run(tabId, frame, world, (install ? RUNTIME_SOURCE : '') + wrapped, options);
      if (outcome.kind === 'value' && outcome.value?.missing === 'runtime') { this.runtimes.delete(key); continue; }
      if (outcome.kind === 'value') { this.runtimes.set(key, true); if (this.runtimes.size > 2000) this.runtimes.delete(this.runtimes.keys().next().value); }
      return outcome;
    }
    return { kind: 'error', code: 'INJECTION_ERROR', message: 'ScriptMCP could not install its page runtime in this document.' };
  }

  /**
   * Stage text into a document in parts (large arguments).
   * @param {number} tabId Tab. @param {object} frame Target. @param {string} world World. @param {string} id Stage id.
   * @param {string} text Complete text. @param {object} options run() options.
   * @returns {Promise<object|null>} null when staged, else the failed run() outcome.
   */
  async stageText(tabId, frame, world, id, text, options) {
    const total = Math.max(1, Math.ceil(text.length / STAGE_PART_CHARS));
    for (let seq = 0; seq < total; seq++) {
      const part = { id, seq, total, kind: 'text', data: text.slice(seq * STAGE_PART_CHARS, (seq + 1) * STAGE_PART_CHARS), budget: budgets().stagedPageBytes };
      const outcome = await this.runtimeCall(tabId, frame, world, `JSON.stringify(R.stagePut(${JSON.stringify(part)}))`, options);
      if (outcome.kind !== 'value') return outcome;
    }
    return null;
  }

  /**
   * Stage a host file into a document part by part: each part is pulled from the host and parked in the page as bytes,
   * so the whole file never sits in one message.
   * @param {number} tabId Tab. @param {object} frame Target. @param {string} world World. @param {string} id Stage id.
   * @param {{id: string, total: number}} transfer Host transfer handle. @param {object} options run() options.
   * @returns {Promise<object|null>} null when staged, else the failed outcome.
   */
  async stageFile(tabId, frame, world, id, transfer, options) {
    for (let seq = 0; seq < transfer.total; seq++) {
      let piece;
      try { piece = await this.hostRequest('transfer.read', { id: transfer.id, seq }); }
      catch (error) { return { kind: 'error', code: error.code || 'TRANSFER_FAILED', message: String(error.message || error).slice(0, 500) }; }
      const part = { id, seq, total: transfer.total, kind: 'base64', data: piece.data, budget: budgets().stagedPageBytes };
      const outcome = await this.runtimeCall(tabId, frame, world, `JSON.stringify(R.stagePut(${JSON.stringify(part)}))`, options);
      if (outcome.kind !== 'value') return outcome;
    }
    return null;
  }

  /**
   * Pull a staged result out of the page in slices and drop it there.
   * @param {number} tabId Tab. @param {object} frame Target. @param {string} world World. @param {{id: string, chars: number}} stage Handle.
   * @param {object} options run() options.
   * @returns {Promise<{ok: boolean, value?: unknown, outcome?: object}>} The parsed result, or the failed outcome.
   */
  async pullResult(tabId, frame, world, stage, options) {
    const pieces = [];
    for (let start = 0; start < stage.chars; start += INLINE_RESULT_CHARS) {
      const outcome = await this.runtimeCall(tabId, frame, world, `JSON.stringify(R.slice(${JSON.stringify(stage.id)}, ${start}, ${start + INLINE_RESULT_CHARS}))`, options);
      if (outcome.kind !== 'value') return { ok: false, outcome };
      pieces.push(outcome.value);
    }
    await this.runtimeCall(tabId, frame, world, `JSON.stringify(R.stageDrop(${JSON.stringify(stage.id)}))`, options);
    return { ok: true, value: JSON.parse(pieces.join('')) };
  }

  /**
   * Turn one page envelope (start/read reply) into a frame result, pulling a staged result when needed.
   * @param {number} tabId Tab. @param {object} frame Target. @param {string} world World. @param {object} outcome run() outcome.
   * @param {object} options run() options.
   * @returns {Promise<object>} Frame result {frameId, documentId, ok, state, ...}.
   */
  async frameResult(tabId, frame, world, outcome, options) {
    const base = { frameId: frame.frameId, documentId: frame.documentId };
    if (outcome.kind === 'navigated') return { ...base, ok: false, state: 'navigated', error: outcome.detail.closed ? { code: 'TAB_CLOSED', message: 'The tab was closed.' } : { code: 'NAVIGATED', message: 'The target document was replaced (navigation or reload); its code stopped with it.', url: outcome.detail.url ?? null, documentId: outcome.detail.documentId ?? null } };
    // The page did not answer within waitMs + grace (busy or frozen page): the job may or may not have started.
    if (outcome.kind === 'timeout') return { ...base, ok: true, state: 'running', uncertain: true };
    if (outcome.kind === 'error') return { ...base, ok: false, state: 'failed', error: { code: outcome.code, message: outcome.message } };
    const value = outcome.value;
    if (!object(value) || value.ok !== true) return { ...base, ok: false, state: 'failed', error: { code: value?.missing === 'job' ? 'JOB_NOT_FOUND' : 'INJECTION_ERROR', message: value?.missing === 'job' ? 'This page no longer has the job (it was read and forgotten, or the page was replaced).' : String(value?.message || 'Invalid runtime reply.').slice(0, 1000) } };
    const result = { ...base, ok: value.state !== 'failed', state: value.state, progress: value.progress ?? null, events: Array.isArray(value.events) ? value.events : [], lastSeq: value.lastSeq ?? 0, elapsedMs: value.elapsedMs, ...(value.cancelRequested ? { cancelRequested: true } : {}) };
    if (value.state === 'failed') result.error = { code: String(value.error?.code || 'EXECUTION_ERROR').slice(0, 80), message: String(value.error?.message || '').slice(0, 1000), ...(typeof value.error?.stack === 'string' ? { stack: value.error.stack.slice(0, 4096) } : {}) };
    if (value.state === 'done') {
      result.resultType = value.resultType;
      if (value.resultStage) {
        const pulled = await this.pullResult(tabId, frame, world, value.resultStage, options);
        if (!pulled.ok) return { ...base, ok: false, state: 'failed', error: { code: pulled.outcome.code || 'RESULT_UNAVAILABLE', message: pulled.outcome.message || 'The staged result could not be read.' } };
        result.result = pulled.value;
      } else if (value.resultType === 'json') result.result = value.result;
    }
    return result;
  }

  /**
   * Combine frame results into one reply (single-frame calls also mirror progress/events at the top).
   * @param {object} head {tabId, world, jobId, startedAt}. @param {object[]} results Frame results.
   * @returns {object} {ok, tabId, world, state: running|navigated|cancelled|failed|done, jobId, results, durationMs, timedOut, executionMayContinue, ...}.
   */
  combine({ tabId, world, jobId, startedAt }, results) {
    const states = results.map(item => item.state);
    // One word for the whole call: anything still running wins, then a replaced document, a cancel, a failure.
    const state = states.includes('running') ? 'running' : states.includes('navigated') ? 'navigated' : results.some(item => item.error?.code === 'CANCELLED') ? 'cancelled' : states.includes('failed') ? 'failed' : 'done';
    const single = results.length === 1 ? results[0] : null;
    return { ok: results.every(item => item.ok), tabId, world, state, jobId, results, durationMs: Math.max(0, this.clock() - startedAt), timedOut: false, executionMayContinue: state === 'running',
      ...(single ? { progress: single.progress ?? null, events: single.events ?? [], lastSeq: single.lastSeq ?? 0 } : {}) };
  }

  /**
   * Validate/capture exact native documents, then run the body as a job in each.
   * @param {object} params {tabId, code | module:{hash, code}, args?, argsFile?, files?, world?, frameIds?|documentIds?|allFrames?,
   *   waitMs?, timeoutMs? (alias), maxResultBytes? (accepted, results go to a file instead), jobId?}.
   * @param {Function} gate Access check.
   * @returns {Promise<object>} combine() reply: state done, running (with jobId) or navigated.
   * @throws {Error} VALIDATION_ERROR, SYNTAX_ERROR, TAB_NOT_FOUND, RESTRICTED_URL, TARGET_NOT_FOUND, EXECUTION_UNAVAILABLE.
   */
  async evaluate(params, gate) {
    const startedAt = this.clock();
    fields(params, ['tabId','code','module','args','argsFile','files','world','frameIds','documentIds','allFrames','waitMs','timeoutMs','maxResultBytes','jobId']);
    requireValid(integer(params.tabId, 0, 2147483647), 'tabId must be a native nonnegative integer.');
    requireValid((params.code === undefined) !== (params.module === undefined), 'Give exactly one of code or module.');
    if (params.code !== undefined) requireValid(typeof params.code === 'string' && params.code.trim().length > 0 && params.code.length <= budgets().fileBytes, 'code must be a nonempty async function body within the file budget.');
    if (params.module !== undefined) requireValid(object(params.module) && typeof params.module.hash === 'string' && /^[a-f0-9]{64}$/.test(params.module.hash) && typeof params.module.code === 'string' && params.module.code.length > 0, 'Invalid module bundle.');
    requireValid(params.args === undefined || Array.isArray(params.args), 'args must be a JSON array.');
    requireValid(params.argsFile === undefined || params.args === undefined, 'Give args or argsFile, not both.');
    /** @param {unknown} value Host file-transfer handle. @returns {boolean} Whether it has an id, a part count and a size. */
    const transferOk = value => object(value) && typeof value.id === 'string' && integer(value.total, 1, 1000000) && integer(value.size, 0, Number.MAX_SAFE_INTEGER);
    requireValid(params.argsFile === undefined || transferOk(params.argsFile), 'Invalid argsFile transfer.');
    requireValid(params.files === undefined || Array.isArray(params.files) && params.files.length <= 64 && params.files.every(item => transferOk(item) && typeof item.name === 'string' && /^[A-Za-z_$][\w$-]{0,63}$/.test(item.name) && typeof item.type === 'string'), 'Invalid files.');
    const world = params.world ?? 'MAIN', waitMs = params.waitMs ?? params.timeoutMs ?? 10000;
    requireValid(['MAIN','USER_SCRIPT'].includes(world), 'world must be MAIN or USER_SCRIPT.');
    requireValid(integer(waitMs, 100, 300000), 'waitMs must be 100 to 300000.');
    requireValid(params.maxResultBytes === undefined || integer(params.maxResultBytes, 1024, 1048576), 'Invalid result limit.');
    requireValid(params.allFrames === undefined || params.allFrames === true, 'allFrames may only be true when specified.');
    requireValid([params.frameIds,params.documentIds,params.allFrames].filter(value => value !== undefined).length <= 1, 'Frame selectors are mutually exclusive.');
    for (const key of ['frameIds','documentIds']) if (params[key] !== undefined) {
      requireValid(Array.isArray(params[key]) && params[key].length > 0 && params[key].length <= MAX_TARGETS && new Set(params[key]).size === params[key].length, `${key} must contain1..32 unique targets.`);
      requireValid(params[key].every(value => key === 'frameIds' ? integer(value,0,Number.MAX_SAFE_INTEGER) : typeof value === 'string' && value.length > 0 && value.length <= 128), `Invalid ${key}.`);
    }
    if (params.code !== undefined) {
      try {
        const ast = parse('(async function(args){\n' + params.code + '\n})', { ecmaVersion: 'latest', sourceType: 'script' });
        requireValid(ast.body.length === 1 && ast.body[0].type === 'ExpressionStatement' && ast.body[0].expression.type === 'FunctionExpression' && ast.body[0].expression.async, 'Code must be one async function body.');
      } catch (error) { throw fault('SYNTAX_ERROR', String(error.message).slice(0,1000)); }
    }
    const jobId = typeof params.jobId === 'string' && /^j-[a-f0-9]{12,32}$/.test(params.jobId) ? params.jobId : 'j-' + crypto.randomUUID().replaceAll('-', '').slice(0, 16);
    // Target lookup gets its own short deadline; the body's wait starts after inputs are staged.
    const lookupDeadline = startedAt + 15000;
    let tab;
    try { tab = await this.wait(() => this.api.tabs.get(params.tabId), lookupDeadline, gate); }
    catch (error) { if (error.code) throw error; throw fault('TAB_NOT_FOUND', 'The requested tab is no longer available.'); }
    if (!tab || tab.id !== params.tabId) throw fault('TAB_NOT_FOUND', 'The requested tab is no longer available.');
    if (!ordinary(tab.url)) throw fault('RESTRICTED_URL', 'Evaluation is restricted to HTTP, HTTPS and file tabs.');
    if (!this.api.userScripts?.execute) throw fault('EXECUTION_UNAVAILABLE', 'Allow user scripts to enable browser evaluation.');
    const frames = await this.wait(() => this.api.webNavigation.getAllFrames({ tabId: params.tabId }), lookupDeadline, gate) || [];
    let targets;
    if (params.documentIds) targets = params.documentIds.map(id => frames.find(frame => frame.documentId === id));
    else if (params.allFrames) targets = [...frames].sort((a,b) => a.frameId-b.frameId);
    else targets = (params.frameIds ?? [0]).map(id => frames.find(frame => frame.frameId === id));
    if (!targets.length || targets.some(frame => !frame || !Number.isInteger(frame.frameId) || typeof frame.documentId !== 'string' || !frame.documentId)) throw fault('TARGET_NOT_FOUND', 'A requested frame/document is missing or has no current browser document identity.');
    requireValid(targets.length <= MAX_TARGETS, 'allFrames exceeds32 targets; choose explicit frames or documents.');
    if (world === 'USER_SCRIPT') await this.isolatedWorld(lookupDeadline, gate);
    const argsText = params.args === undefined ? '[]' : JSON.stringify(params.args);
    const nav = this.watchNavigation(params.tabId, targets);
    try {
      const results = await Promise.all(targets.map(async frame => {
        if (!ordinary(frame.url) && !(frame.frameId > 0 && inherited(frame.url))) return { frameId: frame.frameId, documentId: frame.documentId, ok: false, state: 'failed', error: { code: 'RESTRICTED_URL', message: 'The browser frame URL is restricted.' } };
        // Inputs are staged with a generous deadline of their own: a 256 MiB file takes seconds, not waitMs.
        const stagingOptions = { deadline: this.clock() + 300000, gate, nav };
        const spec = { jobId, waitMs, maxInline: INLINE_RESULT_CHARS, maxResult: budgets().fileBytes, budget: budgets().stagedPageBytes, files: [] };
        let failed = null;
        if (params.argsFile) { failed = await this.stageFile(params.tabId, frame, world, 'a-' + jobId, params.argsFile, stagingOptions); spec.argsStage = 'a-' + jobId; }
        else if (argsText.length > INLINE_ARGS_CHARS) { failed = await this.stageText(params.tabId, frame, world, 'a-' + jobId, argsText, stagingOptions); spec.argsStage = 'a-' + jobId; }
        else spec.args = params.args ?? [];
        for (let index = 0; !failed && index < (params.files || []).length; index++) {
          const item = params.files[index], stage = `f-${jobId}-${index}`;
          failed = await this.stageFile(params.tabId, frame, world, stage, item, stagingOptions);
          spec.files.push({ name: item.name, stage, type: item.type, size: item.size, ...(typeof item.fileName === 'string' ? { fileName: item.fileName } : {}) });
        }
        if (failed) return this.frameResult(params.tabId, frame, world, failed, stagingOptions);
        if (params.module) {
          const key = `${frame.documentId}|${world}|${params.module.hash}`;
          if (!this.moduleCache.has(key)) {
            const installed = await this.runtimeCall(params.tabId, frame, world, `(() => { if (!R.hasModule(${JSON.stringify(params.module.hash)})) { ${params.module.code}\n } return JSON.stringify(R.hasModule(${JSON.stringify(params.module.hash)})); })()`, stagingOptions);
            if (installed.kind !== 'value' || installed.value !== true) return this.frameResult(params.tabId, frame, world, installed.kind === 'value' ? { kind: 'error', code: 'MODULE_FAILED', message: 'The codeFile module did not define its default export.' } : installed, stagingOptions);
            this.moduleCache.set(key, true);
          }
        }
        const factory = params.module ? `R.moduleFactory(${JSON.stringify(params.module.hash)})` : `(sm, job, files) => async function (args) {\n${params.code}\n}`;
        const expression = `(() => { let factory; try { factory = ${factory}; } catch (error) { return JSON.stringify({ ok: false, missing: error && error.code === 'MODULE_MISSING' ? 'module' : 'factory', message: String(error && error.message || error) }); } return R.start(JSON.parse(${JSON.stringify(JSON.stringify(spec))}), factory); })()`;
        const options = { deadline: this.clock() + waitMs + GRACE_MS, gate, nav };
        let outcome = await this.runtimeCall(params.tabId, frame, world, expression, options);
        if (outcome.kind === 'value' && outcome.value?.missing === 'module' && params.module) {
          this.moduleCache.delete(`${frame.documentId}|${world}|${params.module.hash}`);
          await this.runtimeCall(params.tabId, frame, world, `(() => { ${params.module.code}\n return 'true'; })()`, options);
          outcome = await this.runtimeCall(params.tabId, frame, world, expression, options);
        }
        return this.frameResult(params.tabId, frame, world, outcome, options);
      }));
      const reply = this.combine({ tabId: params.tabId, world, jobId, startedAt }, results);
      // Every reply names its jobId, so every job is readable through browser.job: a running one until it ends, one that
      // already finished as long as its page keeps it (two minutes, the runtime's FORGET_RETURNED_MS), so a re-read after
      // a lost answer works. Only running jobs need storage.session (to survive a service-worker restart).
      const meta = { tabId: params.tabId, world, targets: targets.map(frame => ({ frameId: frame.frameId, documentId: frame.documentId })), startedAt };
      this.jobs.set(jobId, meta);
      if (reply.state === 'running') void this.api.storage?.session?.set?.({ ['scriptmcp-job:' + jobId]: meta })?.catch?.(() => {});
      else { const timer = setTimeout(() => { if (this.jobs.get(jobId) === meta) this.jobs.delete(jobId); }, 120000); timer?.unref?.(); }
      this.audit({ kind: 'mcp.evaluate', tabId: params.tabId, world, frameIds: targets.map(frame => frame.frameId), targetCount: targets.length, durationMs: reply.durationMs, ok: reply.ok, state: reply.state });
      return reply;
    } catch (error) {
      this.audit({ kind: 'mcp.evaluate', tabId: params.tabId, world, targetCount: targets.length, durationMs: Math.max(0, this.clock() - startedAt), ok: false, errorCode: error.code || 'INJECTION_ERROR' });
      if (error.code) throw error; throw fault('INJECTION_ERROR', String(error.message || error).slice(0, 500));
    } finally { nav.dispose(); }
  }

  /**
   * Read, wait for or cancel an evaluate job in every frame it runs in.
   * @param {object} params {jobId, since?=0, waitMs?=10000 (0-300000), cancel?=false, until?='done'|'event' (return at the next log event)}.
   * @param {Function} gate Access check.
   * @returns {Promise<object>} combine() reply with the job's state, progress, new events and, when done, its result.
   * @throws {Error} VALIDATION_ERROR or JOB_NOT_FOUND (unknown here: finished and forgotten, or this browser restarted).
   */
  async job(params, gate) {
    fields(params, ['jobId', 'since', 'waitMs', 'cancel', 'until']);
    requireValid(typeof params.jobId === 'string' && /^j-[a-f0-9]{12,32}$/.test(params.jobId), 'Invalid jobId.');
    const since = params.since ?? 0, waitMs = params.waitMs ?? 10000;
    requireValid(integer(since, 0, Number.MAX_SAFE_INTEGER) && integer(waitMs, 0, 300000) && (params.cancel === undefined || typeof params.cancel === 'boolean') && (params.until === undefined || ['done', 'event'].includes(params.until)), 'Invalid job read parameters.');
    let meta = this.jobs.get(params.jobId);
    if (!meta) { try { meta = (await this.api.storage?.session?.get?.('scriptmcp-job:' + params.jobId))?.['scriptmcp-job:' + params.jobId]; } catch { meta = undefined; } }
    if (!meta) throw fault('JOB_NOT_FOUND', 'No such job in this browser: it finished and was read, or it never ran here.');
    const startedAt = this.clock(), frames = await this.api.webNavigation.getAllFrames({ tabId: meta.tabId }).catch(() => null);
    const nav = this.watchNavigation(meta.tabId, meta.targets);
    try {
      const results = await Promise.all(meta.targets.map(async frame => {
        if (!frames?.some(item => item.frameId === frame.frameId && item.documentId === frame.documentId)) return this.frameResult(meta.tabId, frame, meta.world, { kind: 'navigated', detail: frames ? { frameId: frame.frameId, url: frames.find(item => item.frameId === frame.frameId)?.url ?? null } : { closed: true } }, null);
        const options = { deadline: this.clock() + waitMs + GRACE_MS, gate, nav };
        const request = { jobId: params.jobId, since, waitMs, cancel: Boolean(params.cancel), until: params.until ?? 'done', maxInline: INLINE_RESULT_CHARS };
        const outcome = await this.runtimeCall(meta.tabId, frame, meta.world, `R.read(JSON.parse(${JSON.stringify(JSON.stringify(request))}))`, options);
        return this.frameResult(meta.tabId, frame, meta.world, outcome, options);
      }));
      const reply = this.combine({ tabId: meta.tabId, world: meta.world, jobId: params.jobId, startedAt: meta.startedAt }, results);
      reply.durationMs = Math.max(0, this.clock() - startedAt);
      if (reply.state !== 'running') {
        // Keep the record briefly so a repeated read gets the same answer instead of JOB_NOT_FOUND.
        const timer = setTimeout(() => { this.jobs.delete(params.jobId); void this.api.storage?.session?.remove?.('scriptmcp-job:' + params.jobId)?.catch?.(() => {}); }, 60000);
        // Browsers return a number; under Node (the unit tests) the timer must not hold the process for a minute.
        timer?.unref?.();
      }
      return reply;
    } finally { nav.dispose(); }
  }
}
