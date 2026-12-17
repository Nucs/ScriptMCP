/** Runtime factory serialized into each privileged, named USER_SCRIPT world. */

/** Install only declared GM functions and connect an authenticated per-script channel.
 * @param {object} config Immutable script identity, capability, metadata and value snapshot.
 * @returns {object} Granted bindings, error reporter and readiness helpers.
 * @throws {Error} Only for malformed generated configuration; API failures use promises/callbacks.
 */
export function userscriptRuntime(config, callbackFactory) {
  const chrome = globalThis.browser || globalThis.chrome;
  // Generated Firefox code supplies lexical scheduling aliases outside this factory.
  // Runtime connection deadlines must always use native timers, including before those aliases initialize.
  const setTimeout = globalThis.setTimeout.bind(globalThis), clearTimeout = globalThis.clearTimeout.bind(globalThis);
  const grants = new Set(config.metadata.grants);
  let baseValues = structuredClone(config.values), values = structuredClone(baseValues), revision = config.valuesRevision;
  let port, authenticated = false, paused = false, revoked = false, retryTimer, handshakeTimer, nextListener = 1;
  const contextId = uid(), pending = new Map(), listeners = new Map(), overlays = new Map(), pendingLogs = [], serviceHandlers = new Map(), menus = new Map();
  const callerUrl = config.callerUrl || location.href;

  /** Generate an ID even on insecure HTTP documents, where randomUUID is unavailable. @returns {string} Random identifier. */
  function uid() { return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join(''); }
  /** Validate JSON without silently dropping values or converting NaN to null. @param {unknown} value Input. @returns {unknown} Copy. @throws {Error} Unsupported value/cycle. */
  function jsonCopy(value) {
    const seen = new Set();
    /** Reject data that JSON would silently change. @param {unknown} item Candidate. @returns {void} @throws {Error} Non-JSON data. */
    function visit(item) {
      if (item === null || typeof item === 'string' || typeof item === 'boolean' || typeof item === 'number' && Number.isFinite(item)) return;
      if (!item || typeof item !== 'object' || seen.has(item)) throw new Error('GM values must be acyclic JSON-compatible data.');
      const proto = Object.getPrototypeOf(item);
      if (!Array.isArray(item) && proto !== null && Object.getPrototypeOf(proto) !== null) throw new Error('GM values must use plain objects.');
      if (Array.isArray(item)) for (let i = 0; i < item.length; i++) if (!Object.hasOwn(item, i)) throw new Error('Sparse arrays are not JSON-compatible.');
      seen.add(item); for (const child of Object.values(item)) visit(child); seen.delete(item);
    }
    visit(value); return JSON.parse(JSON.stringify(value));
  }

  /** Deliver buffered text only after the worker authenticates this context. @returns {void} Unsent entries stay queued during disconnects. */
  function flushLogs() {
    if (!authenticated || paused || revoked || !port) return;
    while (pendingLogs.length) {
      try { port.postMessage(pendingLogs[0]); }
      catch { return; /* The disconnect/ready cycle retries only unsent entries. */ }
      pendingLogs.shift();
    }
  }
  /** Report a runtime problem as bounded text, retaining startup errors until authentication. @param {unknown} error Failure. @returns {void} */
  function report(error, kind = 'error') {
    console.error('[ScriptMCP: ' + config.metadata.name + ']', error);
    if (revoked) return;
    let message;
    try { message = String(error?.message || error).slice(0, 2000); }
    catch { message = 'Userscript error (message unavailable).'; }
    // Script execution starts before the port handshake. Keep recent text, never
    // retain thrown objects or permit a disconnected script to grow this queue.
    let stack = ''; try { stack = String(error?.stack || '').slice(0, 12000); } catch {}
    pendingLogs.push({ type: 'log', message, stack, kind });
    if (pendingLogs.length > 20) pendingLogs.shift();
    flushLogs();
  }
  /** Queue an authenticated initial-body execution receipt; callback effects are not implied. @param {string} state Lifecycle. @param {unknown} [error] Failure. @returns {void} */
  function execution(state, error) {
    if (revoked || !['started', 'completed', 'failed'].includes(state)) return;
    const failure = {}; if (error) try { failure.message = String(error?.message || error).slice(0, 2000); failure.stack = String(error?.stack || '').slice(0, 12000); } catch { failure.message = 'Userscript error'; }
    pendingLogs.push({ type: 'execution', state, timestamp: Date.now(), ...failure });
    if (pendingLogs.length > 20) pendingLogs.shift(); flushLogs();
  }
  /** Isolate later user callback failures and asynchronous callback rejections. @param {Function} fn Callback. @param {Array} args Arguments. @param {*} [receiver] this value. @returns {void} */
  function invoke(fn, args = [], receiver) { if (typeof fn !== 'function') return; try { const result = fn.apply(receiver, args); if (result && typeof result.then === 'function') result.catch(error => report(error, 'callback')); } catch (error) { report(error, 'callback'); } }
  /** Notify matching listeners, isolating exceptions. @param {string} key Key. @param {unknown} oldValue Previous. @param {unknown} value Next. @param {boolean} remote Origin flag. @returns {void} */
  function notify(key, oldValue, value, remote) {
    if (JSON.stringify(oldValue) === JSON.stringify(value)) return;
    for (const item of listeners.values()) if (item.key === key) {
      try { item.callback(key, structuredClone(oldValue), structuredClone(value), remote); } catch (error) { report(error); }
    }
  }
  /** Apply an ordered authoritative value snapshot. @param {object} message Snapshot/event. @returns {void} */
  function applyValues(message) {
    if (message.revision < revision) return;
    baseValues = structuredClone(message.values); revision = message.revision;
    rebuild(true, message.contextId !== contextId);
  }
  /** Overlay unacknowledged writes so an older server snapshot cannot erase newer local edits. @param {boolean} remote Event origin. @param {boolean} emit Notify listeners. @returns {void} */
  function rebuild(remote, emit) {
    const old = values;
    values = structuredClone(baseValues);
    for (const item of overlays.values()) {
      values = { ...values, ...item.patch };
      for (const key of item.remove) delete values[key];
    }
    if (emit) for (const key of new Set([...Object.keys(old), ...Object.keys(values)])) notify(key, old[key], values[key], remote);
  }
  /** Send unsent requests only after worker authentication. @returns {void} */
  function flush() {
    if (!authenticated) return;
    for (const item of pending.values()) if (!item.sent) {
      item.sent = true;
      try { port.postMessage(item.message); } catch (error) { item.reject(error); clearTimeout(item.timer); pending.delete(item.message.id); }
    }
  }
  /** Open or recover this script's port; never replay a possibly committed request. @returns {void} */
  function connect() {
    if (paused || port) return;
    try {
      const candidate = chrome.runtime.connect({ name: 'scriptmcp:script' });
      port = candidate;
      handshakeTimer = setTimeout(() => candidate.disconnect(), 8000);
      candidate.onMessage.addListener(message => {
        if (port !== candidate) return;
        if (message.type === 'ready') {
          clearTimeout(handshakeTimer); authenticated = true; applyValues(message); flush(); flushLogs();
          for (const entry of menus.values()) if (![...pending.values()].some(item => item.message.operation === 'menu.register' && item.message.args.id === entry.id)) call('menu.register', { id: entry.id, name: entry.name, options: entry.options }).catch(report);
        }
        else if (message.type === 'values') applyValues(message);
        else if (message.type === 'event') { const handler = serviceHandlers.get(message.channel + ':' + message.id); if (handler) invoke(handler, [message]); }
        else if (message.type === 'revoked') {
          revoked = true; paused = true; authenticated = false; pendingLogs.length = 0; clearTimeout(retryTimer);
          for (const item of pending.values()) { clearTimeout(item.timer); item.reject(new Error('This userscript context was revoked. Reload the page.')); }
          pending.clear();
          serviceHandlers.clear(); menus.clear();
          console.warn('[ScriptMCP] This script changed or was disabled. Reload the page to use its current version.');
          candidate.disconnect();
        }
        else if (message.type === 'response') {
          const item = pending.get(message.id);
          if (!item) return;
          clearTimeout(item.timer); pending.delete(message.id);
          if (message.ok) item.resolve(message.result);
          else item.reject(Object.assign(new Error(message.error.message), message.error));
        }
      });
      candidate.onDisconnect.addListener(() => {
        if (port !== candidate) return;
        void chrome.runtime.lastError;
        port = undefined; authenticated = false; clearTimeout(handshakeTimer);
        for (const [id, item] of pending) if (item.sent) {
          clearTimeout(item.timer); pending.delete(id);
          item.reject(new Error('ScriptMCP disconnected; read back state before retrying a write.'));
        }
        if (!paused) retryTimer = setTimeout(connect, 1000);
      });
      candidate.postMessage({ type: 'hello', scriptId: config.id, capability: config.capability, contextId });
    } catch (error) {
      port = undefined;
      if (!paused) retryTimer = setTimeout(connect, 1000);
    }
  }
  /** Send a bounded privileged request. @param {string} operation Allowed operation. @param {object} args Arguments. @param {number} [timeout] Deadline. @returns {Promise<unknown>} Worker result. */
  function call(operation, args = {}, timeout = 20000) {
    return new Promise((resolve, reject) => {
      if (paused) { reject(new Error('This userscript context is paused or revoked. Reload the page.')); return; }
      const id = uid();
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('ScriptMCP request timed out; a write may already have committed.')); }, timeout);
      pending.set(id, { message: { type: 'request', id, operation, args }, resolve, reject, timer, sent: false });
      connect(); flush();
    });
  }
  /** Read a JSON value synchronously from this world's snapshot. @param {string} key Key. @param {unknown} fallback Default. @returns {unknown} Copy. */
  function getValue(key, fallback) { return Object.hasOwn(values, key) ? structuredClone(values[key]) : fallback; }
  /** Apply optimistic local changes and await durable worker write/registration. @param {object} patch Values. @param {string[]} [remove] Keys. @returns {Promise<void>} Acknowledgement. */
  function change(patch, remove = []) {
    const copy = jsonCopy(patch), id = uid();
    overlays.set(id, { patch: copy, remove: [...remove] }); rebuild(false, true);
    return call('values.change', { patch: copy, remove }).then(result => {
      overlays.delete(id); applyValues({ ...result, contextId }); rebuild(false, false);
    }, error => {
      overlays.delete(id); rebuild(false, true);
      // Read back after uncertain failures; never restore a stale whole snapshot over other writes.
      if (!paused) call('values.snapshot').then(result => applyValues({ ...result, contextId })).catch(report);
      throw error;
    });
  }
  /** Register a value observer. @param {string} key Key. @param {Function} callback Observer. @returns {number} Listener ID. @throws {Error} Invalid arguments. */
  function addListener(key, callback) {
    if (typeof key !== 'string' || typeof callback !== 'function') throw new Error('Expected a key and callback.');
    const id = nextListener++; listeners.set(id, { key, callback }); return id;
  }
  /** Create an element, attaching once a root exists. @param {Element|string} parent Parent or tag. @param {string|object} tag Tag or attributes. @param {object} [attributes] Attributes. @returns {Element} Created element. */
  function addElement(parent, tag, attributes) {
    if (typeof parent === 'string') { attributes = tag; tag = parent; parent = null; }
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attributes || {})) {
      if (key === 'textContent') node.textContent = value;
      else node.setAttribute(key, String(value));
    }
    const target = parent || document.head || document.documentElement;
    if (target) target.append(node);
    else { const observer = new MutationObserver(() => { if (document.documentElement) { observer.disconnect(); (document.head || document.documentElement).append(node); } }); observer.observe(document, { childList: true, subtree: true }); }
    return node;
  }
  /** Encode bounded binary data for Chrome's JSON message transport. @param {Uint8Array} bytes Bytes. @returns {string} Base64. */
  function bytes64(bytes) {
    if (bytes.length > 2 * 1024 * 1024) throw new Error('Request body exceeds 2 MiB.');
    let text = '';
    // Do not invoke typed-array species constructors across a Firefox Xray.
    // Indexed reads and local Array chunks preserve bytes without unwrapping it.
    for (let offset = 0; offset < bytes.length; offset += 8192) {
      const chunk = []; for (let index = offset; index < Math.min(offset + 8192, bytes.length); index++) chunk.push(bytes[index]);
      text += String.fromCharCode(...chunk);
    }
    return btoa(text);
  }
  /** Await DOM byte conversion and return a local-realm wire value. @param {Blob} data Blob. @returns {Promise<object>} Bounded wire value. */
  async function serializeBlob(data) {
    const buffer = await data.arrayBuffer();
    return { kind: 'bytes', type: data.type, base64: bytes64(new Uint8Array(buffer)) };
  }
  /** Serialize standard HTTP bodies, retaining synchronous dispatch for ordinary strings.
   * @param {*} data Body. @returns {object|undefined|Promise<object>} JSON-safe body.
   * @throws {Error} Unsupported body or excess size.
   */
  function serializeBody(data) {
    if (data === undefined || data === null) return undefined;
    if (typeof data === 'string') return { kind: 'text', text: data };
    if (typeof URLSearchParams !== 'undefined' && data instanceof URLSearchParams) return { kind: 'text', text: data.toString(), type: 'application/x-www-form-urlencoded;charset=UTF-8' };
    if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) { const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength); return { kind: 'bytes', base64: bytes64(bytes), type: 'application/octet-stream' }; }
    if (typeof Blob !== 'undefined' && data instanceof Blob) { if (data.size > 2 * 1024 * 1024) throw new Error('Request body exceeds 2 MiB.'); return serializeBlob(data); }
    if (typeof FormData !== 'undefined' && data instanceof FormData) {
      const entries = []; let size = 0;
      // Firefox's Xrayed FormData iterator is not JS-iterable in USER_SCRIPT.
      // Native forEach transfers only field arguments, retaining the Xray boundary.
      data.forEach((value, name) => {
        size += new TextEncoder().encode(name).length + (typeof value === 'string' ? new TextEncoder().encode(value).length : value.size);
        if (entries.length >= 1000) throw new Error('FormData exceeds 1000 fields.');
        if (size > 2 * 1024 * 1024) throw new Error('Request body exceeds 2 MiB.');
        entries.push({ name, value });
      });
      return Promise.all(entries.map(async ({ name, value }) => typeof value === 'string' ? { name, value } : { name, filename: value.name || 'blob', value: await serializeBody(value) })).then(entries => ({ kind: 'form', entries }));
    }
    throw new Error('Unsupported request body; use text, Blob, ArrayBuffer, URLSearchParams or FormData.');
  }
  /** Implement bounded callback-style XHR over extension fetch. @param {object} details Request/options/callbacks. @returns {{abort:Function}} Abort handle. @throws {Error} Invalid details. */
  function xhr(details) {
    if (!details || typeof details.url !== 'string') throw new Error('GM_xmlhttpRequest requires a URL.');
    const requestId = uid();
    const timeout = Number(details.timeout) > 0 ? Math.min(Number(details.timeout), 120000) : 30000;
    const args = { requestId, url: new URL(details.url, callerUrl).href, method: details.method || 'GET',
      headers: { ...(details.headers || {}) }, anonymous: Boolean(details.anonymous),
      responseType: details.responseType || 'text', redirect: details.redirect || 'follow', timeout };
    let settled = false, started = false;
    /** Deliver one terminal event, catching user callback exceptions. @param {string} kind Callback suffix. @param {object} response Response. @returns {void} */
    function finish(kind, response) {
      if (settled) return;
      settled = true; serviceHandlers.delete('xhr:' + requestId);
      if (response.base64 !== undefined) {
        const bytes = Uint8Array.from(atob(response.base64), char => char.charCodeAt(0));
        response.response = details.responseType === 'blob' ? new Blob([bytes], { type: response.contentType || 'application/octet-stream' }) : bytes.buffer; delete response.base64;
      } else if (details.responseType === 'json') {
        try { response.response = JSON.parse(response.responseText); } catch { response.response = null; }
      } else if (details.responseType === 'document') {
        const type = /(?:^|\/)xml|\+xml/i.test(details.overrideMimeType || response.contentType || '') ? 'application/xml' : 'text/html';
        response.response = new DOMParser().parseFromString(response.responseText || '', type); response.responseXML = response.response;
      } else response.response = response.responseText;
      response.context = details.context;
      for (const name of ['onreadystatechange', 'on' + kind, 'onloadend']) {
        invoke(details[name], [{ ...response, readyState: 4 }], details);
      }
    }
    /** Dispatch only after asynchronous Blob/FormData serialization finishes. @param {object} body Body. @returns {void} */
    function start(body) {
      if (settled) return;
      started = true; if (body) args.body = body;
      if (body?.type && !Object.keys(args.headers).some(key => key.toLowerCase() === 'content-type')) args.headers['Content-Type'] = body.type;
      serviceHandlers.set('xhr:' + requestId, message => { if (settled) return; const progress = { ...message.data, context: details.context }; invoke(details.onreadystatechange, [progress], details); if (progress.readyState === 3) invoke(details.onprogress, [progress], details); });
      invoke(details.onloadstart, [{ readyState: 1, status: 0, context: details.context }], details);
      call('xhr', args, timeout + 10000).then(result => finish('load', result), error => finish(error.code === 'TIMEOUT' ? 'timeout' : error.code === 'ABORTED' ? 'abort' : 'error', { status: 0, statusText: error.message, error: error.message, responseText: '' }));
    }
    const body = serializeBody(details.data); if (body && typeof body.then === 'function') body.then(start, error => finish('error', { status: 0, error: error.message, statusText: error.message, responseText: '' })); else start(body);
    return { abort() { if (!settled) { finish('abort', { status: 0, statusText: 'Aborted', responseText: '' }); if (started) call('xhr.abort', { requestId }).catch(report); } } };
  }
  /** Provide a request promise with an abort method. @param {object} details Options. @returns {Promise<object>} Terminal response. */
  function promiseXhr(details) {
    let handle;
    const promise = new Promise((resolve, reject) => {
      handle = xhr({ ...details,
        onload(result) { try { details.onload?.(result); } finally { resolve(result); } },
        onerror(result) { try { details.onerror?.(result); } finally { reject(new Error(result.error || result.statusText)); } },
        ontimeout(result) { try { details.ontimeout?.(result); } finally { reject(new Error('Request timed out')); } },
        onabort(result) { try { details.onabort?.(result); } finally { reject(new Error('Request aborted')); } } });
    });
    promise.abort = () => handle.abort(); return promise;
  }
  /** Register a callback kept only in this privileged world. @param {string} name Label. @param {Function} callback User callback. @param {object|string} [options] Menu options/access key. @returns {object} ID and acknowledgement promise. */
  function registerMenu(name, callback, options = {}) {
    if (typeof name !== 'string' || typeof callback !== 'function') throw new Error('Menu commands require a name and callback.');
    options = typeof options === 'string' ? { accessKey: options } : options || {};
    const id = options.id === undefined ? uid() : String(options.id), entry = { id, name, options: { accessKey: options.accessKey, title: options.title, autoClose: options.autoClose }, callback };
    menus.set(id, entry); serviceHandlers.set('menu:' + id, message => { if (message.kind === 'click') invoke(entry.callback, [message.data || {}]); });
    return { id, promise: call('menu.register', { id, name, options: entry.options }).then(() => id) };
  }
  /** Remove a command locally before unregistering it remotely. @param {string} id Menu ID. @returns {Promise<object>} Acknowledgement. */
  function unregisterMenu(id) { id = String(id); menus.delete(id); serviceHandlers.delete('menu:' + id); return call('menu.unregister', { id }); }
  /** Open an owned browser tab and expose the compatible close/closed/onclose handle. @param {string} url Address. @param {object|boolean} [options] Tab options or background boolean. @returns {object} Handle and acknowledgement. */
  function openTab(url, options = {}) {
    if (typeof url !== 'string') throw new Error('GM_openInTab requires a URL.');
    if (typeof options === 'boolean') options = { active: !options };
    const id = uid(); let created = false, closeRequested = false;
    const handle = { closed: false, onclose: null, close() { closeRequested = true; if (created && !handle.closed) call('tabs.close', { id }).catch(report); } };
    serviceHandlers.set('tabs:' + id, message => { if (message.kind === 'close') { handle.closed = true; serviceHandlers.delete('tabs:' + id); invoke(handle.onclose); } });
    const promise = call('tabs.open', { id, url: new URL(url, callerUrl).href, options: { active: options.active !== false, insert: options.insert, setParent: options.setParent, incognito: options.incognito } }).then(result => { created = true; handle.tabId = result.tabId; if (closeRequested) handle.close(); return handle; }, error => { handle.closed = true; serviceHandlers.delete('tabs:' + id); throw error; });
    return { handle, promise };
  }
  /** Attach callback conventions to a service promise without hiding modern failures. @param {Promise} promise Work. @param {Function} callback Callback. @param {boolean} [legacy=false] Legacy void result. @returns {Promise|undefined} Result. */
  function callbackResult(promise, callback, legacy = false) { if (typeof callback !== 'function') return promise; promise.then(value => invoke(callback, [value]), error => { report(error); invoke(callback, [undefined, error.message]); }); return legacy ? undefined : promise; }
  /** Write text or HTML to the extension's clipboard document. @param {string} data Text. @param {object|string} info MIME information. @param {Function} callback Completion. @returns {Promise<object>} Acknowledgement. */
  function clipboard(data, info, callback) {
    if (typeof info === 'function') { callback = info; info = undefined; }
    const type = typeof info === 'string' ? info : info?.type || info?.mimetype || 'text';
    return callbackResult(call('clipboard.write', { data, type: /html/i.test(type) ? 'html' : 'text', mimeType: info?.mimetype || (/html/i.test(type) ? 'text/html' : 'text/plain') }), callback);
  }
  /** Start a browser download with callback events and a promise/abort pair. @param {object|string} input Options or URL. @param {string} [name] Filename. @returns {object} Promise and abort handle. */
  function download(input, name) {
    const details = typeof input === 'string' ? { url: input, name } : input;
    if (!details || typeof details.url !== 'string' && !(typeof Blob !== 'undefined' && details.url instanceof Blob)) throw new Error('GM_download requires an HTTP(S)/data URL or Blob.');
    const id = uid(); let settled = false, abortRequested = false, started = false, resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    /** Settle exactly once after an actual browser completion/error event. @param {string} kind Kind. @param {object} data Details. @returns {void} */
    function finish(kind, data = {}) {
      if (settled) return; settled = true; serviceHandlers.delete('download:' + id);
      invoke(details['on' + kind], [data], details);
      if (kind === 'load') resolve(data); else reject(Object.assign(new Error(data.error || data.message || 'Download ' + kind), { code: kind.toUpperCase(), details: data }));
    }
    serviceHandlers.set('download:' + id, message => { if (message.kind === 'progress') invoke(details.onprogress, [message.data || {}], details); else finish(message.kind, message.data); });
    const handle = { abort() { if (settled) return; abortRequested = true; if (started) call('download.abort', { id }).catch(report); } };
    /** Start after an optional local Blob has been serialized. @param {string} url URL. @returns {void} */
    function startDownload(url) { if (abortRequested) { finish('abort', { error: 'Download aborted' }); return; } call('download.start', { id, url, name: details.name, saveAs: details.saveAs, headers: details.headers, timeout: details.timeout }).then(() => { started = true; if (abortRequested) handle.abort(); }, error => finish('error', { error: error.message, code: error.code })); }
    if (typeof details.url === 'string') startDownload(new URL(details.url, callerUrl).href);
    else { const body = serializeBody(details.url); Promise.resolve(body).then(value => startDownload(`data:${value.type || 'application/octet-stream'};base64,${value.base64}`), error => finish('error', { error: error.message })); }
    promise.abort = handle.abort; return { handle, promise };
  }
  /** Show a browser notification; click/done handlers stay in this world. @param {object|string} input Details or text. @param {*} title Title or ondone. @param {string} image Icon. @param {Function} onclick Click callback. @returns {object} Handle and acknowledgement. */
  function notification(input, title, image, onclick) {
    const details = typeof input === 'string' ? { text: input, title, image, onclick } : { ...input, ...(typeof title === 'function' ? { ondone: title } : {}) };
    const id = uid(); let created = false, removeRequested = false;
    serviceHandlers.set('notification:' + id, message => { if (message.kind === 'click') invoke(details.onclick, [{ ...(message.data || {}), preventDefault() {} }], details); else if (message.kind === 'done') { serviceHandlers.delete('notification:' + id); invoke(details.ondone, [message.data || {}], details); } });
    const handle = { remove() { removeRequested = true; if (created) return call('notification.remove', { id }); return Promise.resolve({ pending: true }); } };
    const promise = call('notification.show', { id, text: details.text, title: details.title || config.metadata.name, image: details.image, silent: details.silent, timeout: details.timeout, tag: details.tag }).then(() => { created = true; if (removeRequested) void handle.remove().catch(report); return handle; }, error => { serviceHandlers.delete('notification:' + id); throw error; });
    return { handle, promise };
  }
  /** Cookie calls use declared host/grant policy in the service, with legacy callback or Promise forms.
   * @param {string} operation list/set/delete. @param {object} details Cookie fields. @param {Function} [callback] Legacy callback.
   * @returns {Promise|undefined} Cookies/result or callback completion.
   */
  function cookie(operation, details, callback) {
    const promise = call('cookies.' + operation, { details: { ...(details || {}), url: new URL(details?.url || callerUrl, callerUrl).href } }).then(result => operation === 'list' ? result.cookies : operation === 'set' ? result.cookie : result.removed);
    if (typeof callback !== 'function') return promise;
    promise.then(value => invoke(callback, [value, null]), error => invoke(callback, [operation === 'list' ? [] : null, error.message])); return undefined;
  }
  /** Log informational messages without claiming an exception. @param {...*} args Values. @returns {void} */
  function infoLog(...args) { console.log?.('[ScriptMCP: ' + config.metadata.name + ']', ...args); if (revoked) return; pendingLogs.push({ type: 'log', kind: 'log', level: 'info', message: args.map(value => { try { return typeof value === 'string' ? value : JSON.stringify(value); } catch { return String(value); } }).join(' ').slice(0, 2000) }); if (pendingLogs.length > 20) pendingLogs.shift(); flushLogs(); }
  const legacy = {
    GM_getValue: getValue,
    GM_getValues(keys) { const result = Object.create(null); for (const key of Array.isArray(keys) ? keys : Object.keys(keys || values)) result[key] = getValue(key, Array.isArray(keys) ? undefined : keys?.[key]); return result; },
    GM_listValues() { return Object.keys(values); },
    GM_setValue(key, value) { if (value === undefined) change({}, [key]).catch(report); else change({ [key]: value }).catch(report); },
    GM_setValues(patch) { change(patch).catch(report); },
    GM_deleteValue(key) { change({}, [key]).catch(report); },
    GM_deleteValues(keys) { change({}, keys).catch(report); },
    GM_addValueChangeListener: addListener,
    GM_removeValueChangeListener(id) { listeners.delete(id); },
    GM_xmlhttpRequest: xhr,
    GM_addElement: addElement,
    GM_addStyle(css) { return addElement('style', { textContent: css }); },
    GM_getResourceText(name) { return config.resources[name]?.text ?? null; },
    GM_getResourceURL(name) { const resource = config.resources[name]; return resource ? `data:${resource.type};base64,${resource.base64}` : null; },
    GM_log: infoLog,
    GM_registerMenuCommand(name, callback, options) { const result = registerMenu(name, callback, options); result.promise.catch(report); return result.id; },
    GM_unregisterMenuCommand(id) { unregisterMenu(id).catch(report); },
    GM_openInTab(url, options) { const result = openTab(url, options); result.promise.catch(report); return result.handle; },
    GM_getTab(callback) { return callbackResult(call('tabs.get').then(result => result.data), callback, true); },
    GM_saveTab(data, callback) { const promise = call('tabs.save', { data: jsonCopy(data) }); if (callback) return callbackResult(promise, callback, true); promise.catch(report); },
    GM_getTabs(callback) { return callbackResult(call('tabs.getAll').then(result => result.tabs), callback, true); },
    // Unloads this document with its tab when it succeeds, so only a decline ({discarded:false}) or an error ever
    // comes back; without a callback the promise is returned so the caller can learn about a refusal.
    GM_discardTab(callback) { return callbackResult(call('tabs.discard'), callback, true); },
    GM_setClipboard(data, info, callback) { clipboard(data, info, callback).catch(report); },
    GM_download(input, name) { const result = download(input, name); result.promise.catch(error => { if (!(typeof input === 'object' && ['onerror', 'ontimeout', 'onabort'].some(key => typeof input[key] === 'function'))) report(error); }); return result.handle; },
    GM_notification(...args) { const result = notification(...args); result.promise.catch(report); return result.handle; },
  };
  const modern = { ...Object.fromEntries(Object.entries(legacy).map(([name, fn]) => [name.slice(3), (...args) => Promise.resolve(fn(...args))])),
    setValue(key, value) { return value === undefined ? change({}, [key]) : change({ [key]: value }); },
    setValues: change, deleteValue(key) { return change({}, [key]); }, deleteValues(keys) { return change({}, keys); },
    xmlHttpRequest: promiseXhr, getResourceUrl(name) { return Promise.resolve(legacy.GM_getResourceURL(name)); },
    registerMenuCommand(name, callback, options) { return registerMenu(name, callback, options).promise; }, unregisterMenuCommand: unregisterMenu,
    openInTab(url, options) { return openTab(url, options).promise; }, getTab() { return call('tabs.get').then(result => result.data); }, saveTab(data) { return call('tabs.save', { data: jsonCopy(data) }); }, getTabs() { return call('tabs.getAll').then(result => result.tabs); },
    discardTab() { return call('tabs.discard'); },
    setClipboard: clipboard, download(input, name) { return download(input, name).promise; }, notification(...args) { return notification(...args).promise; } };
  const info = { scriptHandler: 'ScriptMCP', version: config.version || '0.7.1', script: structuredClone(config.metadata), downloadMode: 'browser' };
  const bindings = { GM_info: info, GM: { info } };
  for (const grant of grants) {
    if (legacy[grant]) bindings[grant] = legacy[grant];
    if (grant.startsWith('GM.') && modern[grant.slice(3)]) bindings.GM[grant.slice(3)] = modern[grant.slice(3)];
  }
  const cookieMethods = Object.fromEntries(['list', 'set', 'delete'].filter(operation => grants.has('GM_cookie') || grants.has('GM.cookie') || grants.has('GM_cookie.' + operation) || grants.has('GM.cookie.' + operation)).map(operation => [operation, (details, callback) => cookie(operation, details, callback)]));
  if (Object.keys(cookieMethods).length) {
    if ([...grants].some(grant => grant === 'GM_cookie' || grant.startsWith('GM_cookie.'))) bindings.GM_cookie = cookieMethods;
    if ([...grants].some(grant => grant === 'GM.cookie' || grant.startsWith('GM.cookie.'))) bindings.GM.cookie = cookieMethods;
  }
  let callbacks;
  addEventListener('error', event => { if ((event.error || event.message) && !callbacks?.consume(event.error)) report(event.error || new Error(event.message), 'error'); });
  addEventListener('unhandledrejection', event => { if (!callbacks?.consume(event.reason)) report(event.reason, 'unhandledrejection'); });
  addEventListener('pagehide', () => { paused = true; clearTimeout(retryTimer); port?.disconnect(); });
  addEventListener('pageshow', event => { if (event.persisted && !revoked) { paused = false; connect(); } });
  connect();
  callbacks = callbackFactory?.(report);
  return { bindings, report, execution, scheduling: callbacks?.bindings };
}

/** Observe MAIN-world execution without exposing privileges or claiming page events are authenticated.
 * @param {{id:string,sourceHash:string,revision:number}} config Public identity.
 * @returns {{report:Function,execution:Function}} Initial-body and attributable later-error emitters.
 */
export function mainWorldDiagnostics(config) {
  let ready = false; const pending = [], marker = 'scriptmcp://' + config.id + '/';
  /** Send bounded page observations once the isolated relay is listening. @returns {void} */
  function flush() { if (!ready) return; while (pending.length) document.dispatchEvent(new CustomEvent('scriptmcp:page-diagnostic', { detail: JSON.stringify(pending.shift()) })); }
  /** Queue only public, bounded text. @param {object} entry Observation. @returns {void} */
  function emit(entry) { pending.push({ scriptId: config.id, sourceHash: config.sourceHash, revision: config.revision, timestamp: Date.now(), ...entry }); if (pending.length > 20) pending.shift(); flush(); }
  /** Safely snapshot error text. @param {*} error Error. @returns {object} Message and stack. */
  function failure(error) { let message = 'Userscript error', stack = ''; try { message = String(error?.message || error).slice(0, 2000); stack = String(error?.stack || '').slice(0, 12000); } catch {} return { message, stack }; }
  /** Report an attributable failure. @param {*} error Error. @param {string} [kind] Event kind. @returns {void} */
  function report(error, kind = 'error') { console.error('[ScriptMCP]', error); emit({ kind, ...failure(error) }); }
  document.addEventListener('scriptmcp:diagnostics-ready', () => { ready = true; flush(); });
  document.dispatchEvent(new CustomEvent('scriptmcp:diagnostics-probe'));
  addEventListener('error', event => { const error = failure(event.error || event.message); if (String(event.filename || '').includes(marker) || error.stack.includes(marker)) report(event.error || event.message); });
  addEventListener('unhandledrejection', event => { if (failure(event.reason).stack.includes(marker)) report(event.reason, 'unhandledrejection'); });
  return { report, execution(state, error) { emit({ kind: 'execution', state, ...(error ? failure(error) : {}) }); } };
}
