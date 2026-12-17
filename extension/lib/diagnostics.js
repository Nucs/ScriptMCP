/** Bounded local diagnostics and initialization receipts. Application credentials/source bodies are never added; script-provided messages may contain private data. */
export const DIAGNOSTICS_KEY = 'scriptmcp-diagnostics';

/** Convert hostile thrown values to bounded text. @param {unknown} value Text/error. @param {number} limit Character cap. @returns {string} Safe text. */
function text(value, limit) { try { return String(value ?? '').slice(0, limit); } catch { return '[unreadable diagnostic]'; } }
/** Remove URL credentials, fragments and common credential query fields from persisted page context. @param {string} value URL. @returns {string} Bounded diagnostic URL. */
function diagnosticUrl(value) {
  try {
    const url = new URL(value); url.username = ''; url.password = ''; url.hash = '';
    if (url.protocol === 'data:') return 'data:[content omitted]';
    for (const key of [...url.searchParams.keys()]) if (/(?:token|password|passwd|secret|auth|session|api[_-]?key|access[_-]?key|signature|credential|code)/i.test(key)) url.searchParams.set(key, '[redacted]');
    return text(url.href, 4096);
  } catch { return text(value, 4096); }
}
/** Clone only the browser/script context fields accepted by the journal. @param {object} value Trusted caller context. @returns {object} Bounded metadata. */
function context(value = {}) {
  const result = {};
  for (const key of ['scriptId', 'scriptName', 'scriptVersion', 'documentId', 'contextId', 'sourceHash']) if (typeof value[key] === 'string') result[key] = text(value[key], 256);
  for (const key of ['tabId', 'frameId', 'revision']) if (Number.isSafeInteger(value[key])) result[key] = value[key];
  if (typeof value.url === 'string') result.url = diagnosticUrl(value.url);
  result.trust = ['authenticated', 'page-observed', 'internal'].includes(value.trust) ? value.trust : 'internal';
  return result;
}

/** Persist diagnostic records separately from the authoritative script database. */
export class DiagnosticStore {
  /** @param {object} storage Promise-based get/set adapter. @param {object} [options] Caps/clock for isolated tests. */
  constructor(storage, { maxEntries = 500, maxExecutions = 500, maxBytes = 2 * 1024 * 1024, maxPendingWrites = 64, clock = () => Date.now() } = {}) {
    this.storage = storage; this.maxEntries = maxEntries; this.maxExecutions = maxExecutions; this.maxBytes = maxBytes; this.clock = clock;
    this.entries = []; this.executions = []; this.dropped = 0; this.error = null; this.rates = new Map(); this.pendingWrites = 0; this.maxPendingWrites = maxPendingWrites;
    this.ready = this.load(); this.tail = this.ready.catch(error => { this.error = text(error.message, 500); });
  }
  /** Load only the journal's own schema. @returns {Promise<void>} Restored bounded data. @throws {Error} Storage read failure. */
  async load() {
    const saved = (await this.storage.get(DIAGNOSTICS_KEY))[DIAGNOSTICS_KEY];
    if (!saved) return;
    if (saved.schema !== 1 || !Array.isArray(saved.entries) || !Array.isArray(saved.executions)) { this.error = 'Stored diagnostic history could not be read.'; return; }
    this.entries = saved.entries.filter(item => item && typeof item.id === 'string' && typeof item.timestamp === 'string').map(item => ({
      ...context(item), id: text(item.id, 128), timestamp: text(item.timestamp, 40), level: ['info', 'warning', 'error'].includes(item.level) ? item.level : 'info',
      kind: text(item.kind || 'internal', 64), phase: text(item.phase || '', 64), message: text(item.message, 2000), stack: text(item.stack, 12000)
    }));
    this.executions = saved.executions.filter(item => item && typeof item.id === 'string' && ['started', 'completed', 'failed'].includes(item.state)).map(item => ({
      ...context(item), id: text(item.id, 128), key: text(item.key, 1024), state: item.state,
      startedAt: item.startedAt ? text(item.startedAt, 40) : null, completedAt: item.completedAt ? text(item.completedAt, 40) : null,
      updatedAt: text(item.updatedAt, 40), errors: Number.isSafeInteger(item.errors) ? Math.max(0, item.errors) : 0, lastError: text(item.lastError || '', 2000)
    }));
    this.dropped = Number.isSafeInteger(saved.dropped) ? Math.max(0, saved.dropped) : 0;
    this.trim();
  }
  /** Serialize journal mutations without poisoning later writes after a storage failure. @param {Function} operation Work returning whether it changed data. @returns {Promise<void>} Persistence attempt. */
  enqueue(operation) {
    // A capped stored journal alone does not bound closures waiting for slow storage.
    if (this.pendingWrites >= this.maxPendingWrites) { this.dropped++; return Promise.resolve(); }
    this.pendingWrites++;
    const pending = this.tail.then(async () => {
      if (!operation()) return;
      this.trim();
      try { await this.storage.set({ [DIAGNOSTICS_KEY]: this.snapshot() }); this.error = null; }
      catch (error) { this.error = text(error.message || error, 500); throw error; }
    }).finally(() => { this.pendingWrites--; });
    this.tail = pending.catch(() => {}); return pending;
  }
  /** @returns {object} JSON-safe snapshot of local history. */
  snapshot() { return { schema: 1, entries: this.entries, executions: this.executions, dropped: this.dropped }; }
  /** Enforce both count and serialized-byte limits, dropping the oldest diagnostic first. @returns {void} */
  trim() {
    while (this.entries.length > this.maxEntries) { this.entries.shift(); this.dropped++; }
    while (this.executions.length > this.maxExecutions) { this.executions.shift(); this.dropped++; }
    while (new TextEncoder().encode(JSON.stringify(this.snapshot())).length > this.maxBytes && (this.entries.length || this.executions.length)) {
      if (this.entries.length && (!this.executions.length || this.entries[0].timestamp <= this.executions[0].updatedAt)) this.entries.shift(); else this.executions.shift();
      this.dropped++;
    }
  }
  /** Bound diagnostic flood before it can create an unbounded storage queue. @param {object} ctx Context. @returns {boolean} Whether to accept this event. */
  admit(ctx) {
    const now = this.clock(), key = `${ctx.scriptId || 'internal'}:${ctx.documentId || ctx.contextId || ''}:${ctx.tabId ?? ''}:${ctx.frameId ?? ''}`;
    const rate = this.rates.get(key);
    if (rate && now - rate.start < 1000) { if (++rate.count > 30) { this.dropped++; return false; } }
    else this.rates.set(key, { start: now, count: 1 });
    if (this.rates.size > 1000) for (const [id, item] of this.rates) if (now - item.start >= 1000) this.rates.delete(id);
    if (this.rates.size > 1200) this.rates.delete(this.rates.keys().next().value);
    return true;
  }
  /** Append a bounded message with caller-supplied trusted context. @param {object} detail Level/kind/message/stack. @param {object} [scope] Browser context; raw message fields cannot override it. @returns {Promise<void>} Stored or rate-limited. */
  record(detail, scope = {}) {
    const ctx = context(scope); if (!this.admit(ctx)) return Promise.resolve();
    const entry = { ...ctx, id: crypto.randomUUID(), timestamp: new Date(this.clock()).toISOString(),
      level: ['info', 'warning', 'error'].includes(detail.level) ? detail.level : 'error', kind: text(detail.kind || 'error', 64), phase: text(detail.phase || '', 64),
      message: text(detail.message, 2000), stack: text(detail.stack, 12000) };
    return this.enqueue(() => {
      this.entries.push(entry);
      if (entry.level === 'error' && ctx.scriptId) {
        const key = this.executionKey(ctx), receipt = this.executions.find(item => item.key === key);
        if (receipt) { receipt.errors++; receipt.lastError = entry.message; receipt.updatedAt = entry.timestamp; }
      }
      return true;
    });
  }
  /** @param {object} ctx Script/browser identity. @returns {string} Per-document and source-revision key. */
  executionKey(ctx) { return [ctx.scriptId, ctx.documentId || ctx.contextId, ctx.tabId, ctx.frameId, ctx.revision, ctx.trust].join(':'); }
  /** Record observed initial-body lifecycle, never claim ongoing callbacks have completed. @param {string} state started/completed/failed. @param {object} scope Trusted browser context. @param {object} [detail] Optional failure message. @returns {Promise<void>} Stored receipt. */
  execution(state, scope, detail = {}) {
    if (!['started', 'completed', 'failed'].includes(state)) return Promise.reject(new Error('Invalid execution state.'));
    const ctx = context(scope); if (!ctx.scriptId || !this.admit(ctx)) return Promise.resolve();
    const now = new Date(this.clock()).toISOString(), key = this.executionKey(ctx);
    return this.enqueue(() => {
      let receipt = this.executions.find(item => item.key === key);
      if (receipt && (receipt.state === state || receipt.state !== 'started')) return false;
      if (!receipt) { receipt = { ...ctx, id: crypto.randomUUID(), key, startedAt: state === 'started' ? now : null, errors: 0, lastError: '' }; this.executions.push(receipt); }
      receipt.state = state; receipt.updatedAt = now;
      if (state !== 'started') receipt.completedAt = now;
      if (state === 'failed') receipt.lastError = text(detail.message || 'Initial script body failed.', 2000);
      return true;
    });
  }
  /** Read recent entries after pending writes settle. @param {object} [filter] id/tabId/limit. @returns {Promise<object>} Entries and persistence health. */
  async list(filter = {}) {
    await this.tail;
    const limit = Math.min(500, Math.max(1, Number(filter.limit) || 100));
    return { entries: this.entries.filter(item => (!filter.id || item.scriptId === filter.id) && (filter.tabId === undefined || item.tabId === filter.tabId)).slice(-limit).reverse().map(item => ({ ...item })), ...this.status() };
  }
  /** Read recent initial-body receipts, including their confidence labels. @param {object} [filter] id/tabId/limit. @returns {Promise<object>} Receipts. */
  async executionList(filter = {}) {
    await this.tail;
    const limit = Math.min(500, Math.max(1, Number(filter.limit) || 100));
    return { entries: this.executions.filter(item => (!filter.id || item.scriptId === filter.id) && (filter.tabId === undefined || item.tabId === filter.tabId)).slice(-limit).reverse().map(({ key, ...item }) => ({ ...item })),
      definition: 'Initial body lifecycle only; page-observed reports are not authenticated and do not prove later callbacks succeeded.', ...this.status() };
  }
  /** @returns {object} Non-secret journal health. */
  status() { return { persistent: !this.error, error: this.error, logCount: this.entries.length, executionCount: this.executions.length, dropped: this.dropped, pendingWrites: this.pendingWrites }; }
}
