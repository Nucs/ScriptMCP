/** Automatic host discovery; global MCP access is independent of replica and GM transport. */
import { VERSION, MAX_BRIDGE_BYTES, fault, requireValid, errorData, setBudgets, budgets } from './common.js';
import { PART_CHARS, PART_TYPE, Reassembler, partEnvelopes } from './transfer.js';
import { DISCOVERY_URL } from './host-config.js';
import { boundedBody, reserveHostPort } from './network.js';
import { extensionApi, isFirefoxApi, NATIVE_HOST_NAME } from './platform.js';

export const HOST_STATE_KEY = 'scriptmcp-host';
const ALARM = 'scriptmcp-host-reconnect';
/** Host actions this extension serves; anything else from the host is refused. */
export const HOST_ACTIONS = Object.freeze(['library.snapshot', 'status', 'logs.list', 'executions.list', 'browser.tabs', 'browser.evaluate',
  'browser.job', 'browser.navigate', 'browser.activate', 'browser.screenshot', 'browser.network']);

/** Recognize a JSON object. @param {unknown} value Candidate. @returns {boolean} Whether an object record. */
function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }

/** One authenticated duplex host connection, with bounded calls and automatic recovery. */
export class BridgeHub {
  /** Install synchronous wake-up listeners. @param {Function} dispatch Host-to-extension dispatcher. @param {object} api Chrome namespace. @param {object} options Isolated-test dependency/timing overrides. @throws {Error} Invalid discovery endpoint. */
  constructor(dispatch, api = extensionApi, options = {}) {
    this.dispatch = dispatch; this.api = api;
    this.canSynchronize = options.canSynchronize || (() => true);
    this.nativeDiscovery = isFirefoxApi(api); this.nativeHost = options.nativeHost || NATIVE_HOST_NAME;
    this.fetch = options.fetch || globalThis.fetch.bind(globalThis); this.Socket = options.WebSocket || globalThis.WebSocket;
    this.discoveryUrl = options.discoveryUrl || DISCOVERY_URL;
    const discovery = new URL(this.discoveryUrl);
    requireValid(discovery.protocol === 'http:' && discovery.hostname === '127.0.0.1' && discovery.port && discovery.pathname === '/discovery' && !discovery.search && !discovery.hash && !discovery.username && !discovery.password, 'Invalid local discovery endpoint.');
    this.port = Number(discovery.port);
    this.requestTimeout = options.requestTimeoutMs || 30000; this.discoveryTimeout = options.discoveryTimeoutMs || (this.nativeDiscovery ? 25000 : 5000);
    this.handshakeTimeout = options.handshakeTimeoutMs || 8000;
    this.retryMinimum = options.retryDelayMs || 1000; this.retryMaximum = options.maxRetryDelayMs || 30000; this.delay = this.retryMinimum;
    this.enabled = true; this.accessEpoch = 0; this.directory = null; this.profileId = null; this.errors = []; this.warnings = [];
    this.connected = false; this.synchronized = false; this.state = 'connecting'; this.error = null;
    this.socket = null; this.pending = new Map(); this.inFlight = new Set();
    /** Host features from its ready message ([] for a 0.9 host, which also means: never send parts). */
    this.features = []; this.claims = []; this.onClaims = options.onClaims || (() => {});
    this.closed = false; this.epoch = 0; this.attempt = null; this.initPromise = null; this.persistTail = Promise.resolve();
    this.onAlarm = alarm => { if (alarm.name === ALARM && !this.closed) this.init().then(() => this.open()).catch(error => { this.error = error.message; }); };
    api.alarms.onAlarm.addListener(this.onAlarm);
  }

  /** Load profile identity and start discovery even when MCP is Off. @returns {Promise<object>} Initial public state. @throws {Error} Storage failure. */
  init() {
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      const saved = (await this.api.storage.local.get(HOST_STATE_KEY))[HOST_STATE_KEY];
      this.profileId = typeof saved?.profileId === 'string' && /^[a-f\d-]{36}$/i.test(saved.profileId) ? saved.profileId : crypto.randomUUID();
      this.enabled = typeof saved?.enabled === 'boolean' ? saved.enabled : true;
      this.directory = typeof saved?.directory === 'string' ? saved.directory : null;
      await this.persist();
      // Firefox event pages idle after 30 seconds; its alarms permit a shorter
      // period. Leave headroom without changing Chrome's 30-second minimum.
      if (!this.closed) { await this.api.alarms.create(ALARM, { periodInMinutes: this.nativeDiscovery ? 0.25 : 0.5 }); this.open(); }
      return this.status();
    })();
    return this.initPromise;
  }

  /** Persist last observed settings and identity, never a bearer token. @returns {Promise<void>} Storage acknowledgement. @throws {Error} Storage failure. */
  persist() {
    const value = { profileId: this.profileId, enabled: this.enabled, directory: this.directory };
    const pending = this.persistTail.then(() => this.api.storage.local.set({ [HOST_STATE_KEY]: value }));
    this.persistTail = pending.catch(() => {}); return pending;
  }

  /** Return diagnostics without secrets. @returns {object} Public host/replica status. */
  status() {
    return { enabled: this.enabled, connected: this.connected, synchronized: this.synchronized,
      connections: [{ port: this.port, state: this.state, error: this.error }], directory: this.directory, error: this.error, errors: this.errors, warnings: this.warnings, profileId: this.profileId,
      features: this.features, claims: this.claims };
  }

  /** Observe authoritative settings; cached offline state is never written back to the host. @param {object} message ready/host.state/result. @returns {Promise<void>} Cache acknowledgement. @throws {Error} Invalid state or storage failure. */
  async hostState(message) {
    requireValid(typeof message.enabled === 'boolean', 'The host did not report MCP access state.');
    if (message.directory !== undefined) requireValid(typeof message.directory === 'string' && message.directory.length > 0 && message.directory.length <= 8192, 'Invalid host library directory.');
    if (this.enabled !== message.enabled) this.accessEpoch++;
    this.enabled = message.enabled;
    if (message.directory !== undefined) this.directory = message.directory;
    if (Array.isArray(message.errors)) this.errors = message.errors.slice(0, 500);
    if (Array.isArray(message.warnings)) this.warnings = message.warnings.slice(0, 500);
    await this.persist();
  }

  /** Toggle global MCP access without interrupting replicas/GM/UI. @param {boolean} enabled Desired access. @returns {Promise<object>} Host state. @throws {Error} Offline/refused/persistence failure. */
  async setEnabled(enabled) {
    requireValid(typeof enabled === 'boolean', 'MCP access must be On or Off.');
    const result = await this.request('host.setEnabled', { enabled });
    if (typeof result?.enabled === 'boolean') await this.hostState(result);
    return this.status();
  }

  /** Schedule recovery; alarms recover when a worker's timers were suspended. @returns {void} */
  schedule() {
    if (this.closed || this.retryTimer) return;
    this.retryTimer = setTimeout(() => { this.retryTimer = null; this.open(); }, this.delay);
    this.retryTimer.unref?.(); this.delay = Math.min(this.delay * 2, this.retryMaximum);
  }

  /** Fetch a fresh token at the fixed rendezvous and authenticate. @returns {Promise<void>} Attempt complete; failure is retained in status. */
  open() {
    if (this.closed || this.socket || this.attempt || !this.profileId) return this.attempt || Promise.resolve();
    clearTimeout(this.retryTimer); this.retryTimer = null;
    const epoch = ++this.epoch;
    this.state = 'connecting'; this.connected = false; this.synchronized = false;
    this.attempt = (async () => {
      const controller = new AbortController(); this.discoveryController = controller;
      const deadline = setTimeout(() => controller.abort(), this.discoveryTimeout); deadline.unref?.();
      try {
        let discovery;
        if (this.nativeDiscovery) {
          discovery = await new Promise((resolve, reject) => {
            const abort = () => reject(new Error('Firefox native host discovery timed out.'));
            controller.signal.addEventListener('abort', abort, { once: true });
            this.api.runtime.sendNativeMessage(this.nativeHost, { action: 'bootstrap', origin: this.api.runtime.getURL('').replace(/\/$/, '') })
              .then(resolve, reject).finally(() => controller.signal.removeEventListener('abort', abort));
          });
          requireValid(!discovery?.error, discovery?.error?.message || 'Native host bootstrap failed.');
        } else {
          const response = await this.fetch(this.discoveryUrl, { method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error', signal: controller.signal });
          requireValid(response.ok, 'The ScriptMCP host is unavailable.');
          discovery = JSON.parse(new TextDecoder().decode(await boundedBody(response, 16 * 1024)));
        }
        requireValid(object(discovery) && discovery.protocol === 2 && typeof discovery.token === 'string' && /^[A-Za-z\d_-]{43,128}$/.test(discovery.token), 'Invalid host discovery response.');
        const address = new URL(discovery.wsUrl);
        const loopback = address.hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(address.hostname);
        requireValid(address.protocol === 'ws:' && (this.nativeDiscovery ? loopback && Number(address.port) > 0 : address.hostname === '127.0.0.1' && Number(address.port) === this.port) && address.pathname === '/extension' && !address.username && !address.password && !address.search && !address.hash, 'Discovery returned an unexpected destination.');
        if (this.nativeDiscovery) this.port = Number(address.port);
        reserveHostPort(Number(address.port));
        if (!this.closed && epoch === this.epoch) this.attach(address.href, discovery.token, epoch);
      } catch (error) {
        if (!this.closed && epoch === this.epoch) {
          this.state = 'error'; this.error = this.nativeDiscovery ? 'Firefox could not connect to the ScriptMCP native companion. Run the host installer, then retry. ' + String(error?.message || 'Bootstrap failed.').slice(0, 512) : 'The local ScriptMCP host is unavailable. Existing scripts keep running; changes need the host.'; this.schedule();
        }
      } finally { clearTimeout(deadline); if (this.discoveryController === controller) this.discoveryController = null; }
    })().finally(() => { this.attempt = null; });
    return this.attempt;
  }

  /** Attach a single socket generation. @param {string} address Validated URL. @param {string} token Ephemeral token. @param {number} epoch Generation. @returns {void} */
  attach(address, token, epoch) {
    const socket = this.socket = new this.Socket(address);
    const inFlight = new Set(); this.inFlight = inFlight;
    // One reassembler per socket generation: parts of a closed socket can never complete a message on a new one.
    const parts = new Reassembler({ maxChars: budgets().transferBytes });
    let authenticated = false;
    const deadline = setTimeout(() => socket.close(1008, 'Authentication timed out'), this.handshakeTimeout); deadline.unref?.();
    socket.onopen = () => {
      if (this.closed || this.socket !== socket) return;
      try { this.send(socket, { type: 'hello', protocol: 2, token, extensionId: this.api.runtime.id, profileId: this.profileId, version: VERSION }); }
      catch { socket.close(); }
    };
    socket.onmessage = async event => {
      if (this.closed || this.socket !== socket || epoch !== this.epoch) return;
      let message;
      try {
        requireValid(typeof event.data === 'string' && new TextEncoder().encode(event.data).length <= MAX_BRIDGE_BYTES, 'Bridge message too large.');
        message = JSON.parse(event.data); requireValid(object(message), 'Invalid host message.');
        if (message.type === PART_TYPE) {
          requireValid(authenticated && this.features.includes('parts') && Object.keys(message).every(key => ['type', 'id', 'seq', 'total', 'data'].includes(key)), 'Invalid host message part.');
          const text = parts.add(message);
          if (text === null) return;
          message = JSON.parse(text); requireValid(object(message) && message.type !== PART_TYPE, 'Invalid reassembled host message.');
        }
        if (!authenticated) {
          requireValid(message.type === 'ready' && message.protocol === 2 && typeof message.directory === 'string', 'Invalid host handshake.');
          authenticated = true; clearTimeout(deadline);
          this.connected = true; this.state = 'connected'; this.error = null; this.delay = this.retryMinimum;
          // A 0.10 host announces features and budgets; a 0.9 host sends neither, and nothing is ever split for it.
          this.features = Array.isArray(message.features) ? message.features.filter(item => typeof item === 'string').slice(0, 32) : [];
          if (message.budgets !== undefined) { try { setBudgets(message.budgets); } catch (error) { this.error = 'Host budgets refused: ' + error.message; } }
          await this.hostState(message); return;
        }
        if (message.type === 'host.state') { await this.hostState(message); return; }
        if (message.type === 'host.claims') { requireValid(Array.isArray(message.claims), 'Invalid host claims.'); this.claims = message.claims.slice(0, 1000); this.onClaims(this.claims); return; }
        if (message.type === 'ping') { this.send(socket, { type: 'pong' }); return; }
        if (message.type === 'pong') return;
        if (message.type === 'response') { this.response(socket, message); return; }
        requireValid(message.type === 'request' && typeof message.id === 'string' && message.id.length > 0 && message.id.length <= 128 && typeof message.action === 'string' && object(message.params || {}), 'Invalid host request.');
        requireValid(!inFlight.has(message.id), 'Duplicate host request ID.');
        if (inFlight.size >= 64) { this.send(socket, { type: 'response', id: message.id, ok: false, error: { code: 'BUSY', message: 'Too many concurrent host requests.' } }); return; }
        inFlight.add(message.id);
        let reply;
        try {
          requireValid(HOST_ACTIONS.includes(message.action), 'This action is not available from the host.');
          const result = await this.dispatch(message.action, message.params || {});
          if (message.action === 'library.snapshot' && this.socket === socket && epoch === this.epoch) {
            requireValid(this.canSynchronize(), 'The userscript engine is unavailable; allow execution and retry synchronization.');
            this.synchronized = true; this.error = null;
            if (Array.isArray(message.params.errors)) this.errors = message.params.errors.slice(0, 500);
            if (Array.isArray(message.params.warnings)) this.warnings = message.params.warnings.slice(0, 500);
          }
          reply = { type: 'response', id: message.id, ok: true, result };
        } catch (error) {
          if (message.action === 'library.snapshot' && this.socket === socket && epoch === this.epoch) { this.synchronized = false; this.error = error.message; }
          reply = { type: 'response', id: message.id, ok: false, error: errorData(error) };
        } finally { inFlight.delete(message.id); }
        if (this.socket === socket && !this.closed) this.send(socket, reply);
      } catch (error) {
        if (this.socket === socket && epoch === this.epoch) this.error = 'Host protocol failed: ' + error.message;
        try { socket.close(1008, 'Invalid host message'); } catch {}
      }
    };
    socket.onerror = () => { if (this.socket === socket) this.error = 'Local ScriptMCP connection unavailable.'; };
    socket.onclose = () => {
      clearTimeout(deadline);
      if (this.socket !== socket) return;
      this.socket = null; this.connected = false; this.synchronized = false; this.inFlight.clear(); parts.clear();
      this.rejectPending(fault('HOST_DISCONNECTED', 'The host disconnected. A write may already have committed; read it back before retrying.'));
      if (!this.closed) { this.state = 'error'; this.error ||= 'Disconnected; waiting for the local ScriptMCP host.'; this.schedule(); }
    };
  }

  /** Settle only a matching request on this socket. @param {WebSocket} socket Sender. @param {object} message Response. @returns {void} @throws {Error} Invalid response. */
  response(socket, message) {
    requireValid(typeof message.id === 'string' && typeof message.ok === 'boolean' && (message.ok ? object(message.result) : object(message.error) && typeof message.error.code === 'string' && typeof message.error.message === 'string'), 'Invalid host response.');
    const pending = this.pending.get(message.id);
    if (!pending || pending.socket !== socket) return;
    clearTimeout(pending.timer); this.pending.delete(message.id);
    if (message.ok) pending.resolve(message.result);
    else pending.reject(fault(message.error.code, message.error.message, message.error.details));
  }

  /** Send a bounded envelope. @param {WebSocket} socket Socket. @param {object} message Envelope. @returns {void} @throws {Error} Socket/size/send failure. */
  send(socket, message) {
    requireValid(socket.readyState === 1, 'The host socket is not open.');
    const text = JSON.stringify(message);
    // A 0.10 host reassembles parts, so a long reply (a screenshot, a large result) has no size limit; all parts are
    // queued in this synchronous loop, so parts of two messages never interleave on the socket.
    if (text.length > PART_CHARS && this.features.includes('parts')) {
      for (const envelope of partEnvelopes(crypto.randomUUID(), text)) socket.send(JSON.stringify(envelope));
      return;
    }
    requireValid(new TextEncoder().encode(text).length <= MAX_BRIDGE_BYTES, 'The host message exceeds the transport limit.');
    socket.send(text);
  }

  /** Send a UI/GM operation without replaying ambiguous writes. @param {string} action Host action. @param {object} params Arguments. @returns {Promise<object>} Host response. @throws {Error} Offline/timeout/host failure. */
  request(action, params = {}) {
    if (!this.connected || !this.socket || this.closed) return Promise.reject(fault('HOST_UNAVAILABLE', 'The local ScriptMCP host is unavailable. Cached scripts keep running, but changes cannot be saved until it reconnects.'));
    if (this.pending.size >= 64) return Promise.reject(fault('BUSY', 'Too many host requests are pending.'));
    const socket = this.socket, id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(fault('HOST_TIMEOUT', 'The host request timed out. A write may have committed; read it back before retrying.')); }, this.requestTimeout); timer.unref?.();
      this.pending.set(id, { socket, resolve, reject, timer });
      try { this.send(socket, { type: 'request', id, action, params }); }
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
    });
  }

  /** Clean all outstanding calls. @param {Error} error Transport failure. @returns {void} */
  rejectPending(error) { for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error); } this.pending.clear(); }

  /** Stop an owned hub for tests/teardown, never for MCP Off. @returns {Promise<void>} Cleanup. */
  async close() {
    this.closed = true; this.epoch++; clearTimeout(this.retryTimer); this.retryTimer = null;
    this.discoveryController?.abort(); this.connected = false; this.synchronized = false; this.state = 'closed';
    this.rejectPending(fault('HOST_DISCONNECTED', 'The host connection was closed.'));
    const socket = this.socket; this.socket = null; try { socket?.close(); } catch {}
    this.api.alarms.onAlarm.removeListener(this.onAlarm); await this.api.alarms.clear(ALARM);
  }
}
