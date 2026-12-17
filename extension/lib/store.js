/** Serialized userscript persistence with revision checks and registration rollback. */
import { capability, checkRevision, fault, requireBudget, requireValid, valueObject, sourceHash } from './common.js';
import { parseMetadata } from './metadata.js';
import { validateWorkspacePackage } from './workspace-package.js';

export const DATABASE_KEY = 'scriptmcp-db';
export const MAX_SCRIPTS = 500;

/** Copy internal JSON-shaped records without imposing the separate values-size limit. @param {unknown} value Record or database. @returns {unknown} Independent copy. @throws {DOMException} Non-cloneable internal data. */
function copy(value) {
  return structuredClone(value);
}

/** Recognize a plain object from storage or API JSON. @param {unknown} value Candidate. @returns {boolean} Whether an object record. */
function objectRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

/** Validate a stored revision. @param {unknown} value Candidate revision. @returns {boolean} Whether a nonnegative safe integer. */
function validRevision(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

/** Construct a compact rollback diagnostic without exposing internal records. @param {unknown} error Failure. @returns {string} Explanation. */
function explanation(error) {
  return typeof error?.message === 'string' ? error.message : 'Unknown failure';
}

/** Canonical JSON for snapshot equality without trusting incoming object-key order. @param {unknown} value JSON value. @returns {string} Stable representation. */
export function stableJSON(value) {
  if (Array.isArray(value)) return '[' + value.map(stableJSON).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stableJSON(value[key])).join(',') + '}';
  return JSON.stringify(value);
}

/** Owns the committed database; callers must treat db and record() results as read-only. */
export class ScriptStore {
  /**
   * Load the store and restore registrations independently of management availability.
   * @param {object} storage Chrome-compatible async get/set storage area.
   * @param {object} hooks Preparation and registration hooks.
   * @param {Function} hooks.prepare Async source preparation, optionally receiving a previous record.
   * @param {Function} hooks.reconcile Async registration reconciliation from a database snapshot.
   * @throws {Error} VALIDATION_ERROR for invalid dependencies; ready rejects malformed storage/IO.
   */
  constructor(storage, { prepare, reconcile } = {}) {
    requireValid(typeof storage?.get === 'function' && typeof storage?.set === 'function', 'A storage area is required.');
    requireValid(typeof prepare === 'function' && typeof reconcile === 'function', 'Preparation and reconciliation hooks are required.');
    this.storage = storage;
    this.prepare = prepare;
    this.reconcile = reconcile;
    this.db = { schema: 1, scripts: {} };
    this.onValues = null;
    this.initialReconcileError = null;
    this._tail = Promise.resolve();
    this.ready = this._initialize();
  }

  /** Load validated state; an unavailable execution permission must not disable management. @returns {Promise<void>} Initialization completion. @throws {Error} Storage IO or malformed saved state. */
  async _initialize() {
    const loaded = await this.storage.get(DATABASE_KEY);
    const saved = loaded?.[DATABASE_KEY];
    if (saved === undefined) {
      await this.storage.set({ [DATABASE_KEY]: copy(this.db) });
    } else {
      requireValid(objectRecord(saved) && saved.schema === 1 && objectRecord(saved.scripts), 'Stored ScriptMCP database is malformed.');
      requireValid(Object.keys(saved.scripts).length <= MAX_SCRIPTS, 'Stored database exceeds 500 scripts.');
      if (saved.replica !== undefined) requireValid(objectRecord(saved.replica) && validRevision(saved.replica.generation) &&
        typeof saved.replica.signature === 'string' && /^[a-f0-9]{64}$/.test(saved.replica.signature) &&
        (saved.replica.directory === null || typeof saved.replica.directory === 'string'), 'Stored host replica marker is malformed.');
      for (const [id, record] of Object.entries(saved.scripts)) {
        requireValid(objectRecord(record) && record.id === id && typeof record.enabled === 'boolean' &&
          validRevision(record.revision) && record.revision >= 1 && validRevision(record.valuesRevision) &&
          typeof record.capability === 'string' && /^[a-f0-9]{64}$/.test(record.capability) &&
          typeof record.sourceHash === 'string' && /^[a-f0-9]{64}$/.test(record.sourceHash) &&
          objectRecord(record.metadata) && typeof record.createdAt === 'string' && typeof record.updatedAt === 'string' &&
          (record.deletedAt === null || typeof record.deletedAt === 'string'), 'Stored script record is malformed.');
        const metadata = parseMetadata(record.source);
        requireValid(record.metadata.name === metadata.name && record.metadata.namespace === metadata.namespace, 'Stored script identity does not match its source.');
        if (record.executionHash !== undefined) await validateWorkspacePackage(record.source, record);
        else requireValid(record.compiledSource === undefined && record.localFiles === undefined, 'Stored compiled source is missing its execution package hash.');
        valueObject(record.values);
      }
      this.db = copy(saved);
    }
    try {
      await this.reconcile(this.db);
    } catch (error) {
      // Engine status retains its error; a disabled Chrome userScripts permission is recoverable onboarding.
      this.initialReconcileError = explanation(error);
    }
  }

  /** Wait for initialization and all mutations queued before this read. @returns {Promise<void>} Coherent committed state. @throws {Error} Initialization failure. */
  async _readBarrier() {
    await this.ready;
    await this._tail;
  }

  /** Serialize one mutation while preventing a rejected operation from poisoning later work. @param {Function} operation Async mutation. @returns {Promise<unknown>} Its result. @throws {Error} Operation failure. */
  _enqueue(operation) {
    const pending = this._tail.then(() => this.ready).then(operation);
    this._tail = pending.catch(() => {});
    return pending;
  }

  /** Find a record for trusted internal callers. @param {string} id Script ID. @param {boolean} [includeDeleted=false] Permit trash. @returns {object} Read-only internal record. @throws {Error} VALIDATION_ERROR or NOT_FOUND. */
  record(id, includeDeleted = false) {
    requireValid(typeof id === 'string' && id.length > 0 && id.length <= 128, 'A script ID is required.');
    const record = Object.hasOwn(this.db.scripts, id) ? this.db.scripts[id] : undefined;
    if (!record || (record.deletedAt && !includeDeleted)) throw fault('NOT_FOUND', 'Script not found.');
    return record;
  }

  /** Project source/API data without capabilities or fetched dependency snapshots. @param {object} record Internal record. @param {boolean} [includeSource=false] Include exact source/values. @returns {object} Independent public object. */
  publicScript(record, includeSource = false) {
    const result = {
      ...copy(record.metadata), id: record.id, enabled: record.enabled, revision: record.revision,
      sourceHash: record.sourceHash, createdAt: record.createdAt, updatedAt: record.updatedAt, deletedAt: record.deletedAt
    };
    if (includeSource) Object.assign(result, { source: record.source, values: copy(record.values), valuesRevision: record.valuesRevision });
    if (record.executionHash !== undefined) Object.assign(result, { executionHash: record.executionHash,
      localDependencies: record.localFiles.map(({ path, sourceHash }) => ({ path, sourceHash })) });
    if (typeof record.filePath === 'string') {
      result.filePath = record.filePath;
      // filename is a presentation of the existing path, not a new snapshot field:
      // adding it to the signature would conflict with unchanged pre-0.5.1 generations.
      const base = this.db.replica?.directory?.replace(/\\/g, '/').replace(/\/$/, ''), path = record.filePath.replace(/\\/g, '/');
      if (base && path.startsWith(base + '/')) result.filename = path.slice(base.length + 1);
    }
    return result;
  }

  /** Reject identities already present, including trash. @param {object} db Candidate database. @param {object} metadata Prepared metadata. @param {string} [exceptId] Record being updated. @returns {void} @throws {Error} CONFLICT. */
  _unique(db, metadata, exceptId) {
    for (const record of Object.values(db.scripts)) {
      if (record.id !== exceptId && record.metadata.name === metadata.name && record.metadata.namespace === metadata.namespace) {
        throw fault('CONFLICT', 'A script with this name and namespace already exists, possibly in the trash.');
      }
    }
  }

  /** Prepare dependency data outside the serialized mutation queue. @param {string} source Exact source. @param {object} [previous] Previous read-only record. @returns {Promise<object>} Whitelisted prepared fields. @throws {Error} Metadata, dependency or syntax failure. */
  async _prepare(source, previous) {
    const metadata = parseMetadata(source);
    const prepared = await this.prepare(source, previous ? copy(previous) : undefined);
    if (prepared?.executionHash !== undefined) return validateWorkspacePackage(source, prepared);
    requireValid(prepared?.compiledSource === undefined && prepared?.localFiles === undefined, 'Prepared compiled source is missing its execution package hash.');
    requireValid(objectRecord(prepared) && objectRecord(prepared.metadata) &&
      prepared.metadata.name === metadata.name && prepared.metadata.namespace === metadata.namespace &&
      typeof prepared.sourceHash === 'string' && /^[a-f0-9]{64}$/.test(prepared.sourceHash), 'Preparation returned invalid metadata or source hash.');
    return copy({ metadata: prepared.metadata, sourceHash: prepared.sourceHash,
      requires: prepared.requires ?? [], resources: prepared.resources ?? [] });
  }

  /** Create an internal record without allowing imported IDs or capabilities. @param {string} source Source. @param {object} prepared Prepared fields. @param {boolean} enabled Enabled state. @param {object} [values={}] Initial JSON values. @returns {object} Fresh record. */
  _newRecord(source, prepared, enabled, values = {}) {
    const now = new Date().toISOString();
    return { ...prepared, id: crypto.randomUUID(), capability: capability(), source, enabled, revision: 1,
      values: copy(values), valuesRevision: 0, createdAt: now, updatedAt: now, deletedAt: null };
  }

  /**
   * Persist before registration; roll both layers back when reconciliation fails.
   * @param {object} candidate New database snapshot.
   * @param {string} [scriptId] Affected script for error context.
   * @returns {Promise<void>} Resolves only after storage and registration complete.
   * @throws {Error} STORAGE_FAILED before cache change; SYNC_FAILED with explicit rollback outcome afterward.
   */
  async _commit(candidate, scriptId) {
    requireBudget('databaseBytes', new TextEncoder().encode(JSON.stringify(candidate)).length, 'The complete script database, including dependencies and trash,');
    const previous = this.db;
    try {
      await this.storage.set({ [DATABASE_KEY]: copy(candidate) });
    } catch {
      throw fault('STORAGE_FAILED', 'Could not save the script database.', { persisted: false, ...(scriptId ? { scriptId } : {}) });
    }
    // A newly registered page can immediately request its capability; expose the acknowledged snapshot first.
    this.db = candidate;
    try {
      await this.reconcile(candidate);
    } catch (error) {
      let persisted = true;
      const rollbackErrors = [];
      try {
        await this.storage.set({ [DATABASE_KEY]: copy(previous) });
        this.db = previous;
        persisted = false;
      } catch (rollbackError) {
        rollbackErrors.push(`Storage rollback: ${explanation(rollbackError)}`);
      }
      try {
        await this.reconcile(previous);
      } catch (rollbackError) {
        rollbackErrors.push(`Registration rollback: ${explanation(rollbackError)}`);
      }
      throw fault('SYNC_FAILED', (persisted ? 'Registration failed and the saved database could not be rolled back. ' : 'Registration failed; the database was rolled back. ') + explanation(error), {
        persisted, ...(scriptId ? { scriptId } : {}),
        ...(rollbackErrors.length ? { rollbackError: rollbackErrors.join('; ') } : {})
      });
    }
  }

  /** Notify observers only after acknowledged commit; observer failure cannot undo persisted state. @param {object} event Public values/revision/context. @returns {Promise<void>} Notification attempt. */
  async _notifyValues(event) {
    try { if (typeof this.onValues === 'function') await this.onValues(copy(event)); } catch {}
  }

  /** Export cached entry source and local helper bytes for safe empty-host adoption; the host recompiles them. @returns {Promise<object[]>} Records including Trash, without capabilities or compiled output. @throws {Error} Storage initialization failure. */
  async adoptionScripts() {
    await this._readBarrier();
    return Object.values(this.db.scripts).map(record => ({ ...this.publicScript(record, true),
      ...(record.executionHash !== undefined ? { localFiles: copy(record.localFiles) } : {}) }));
  }

  /**
   * Apply a complete host-authoritative generation atomically to storage and registrations.
   * Changed source is prepared before the queue; unchanged dependency snapshots and per-script
   * capabilities survive value-only updates. No host request is made here, preventing RPC loops.
   * @param {object} snapshot Generation, full public records, and optional originating contextId.
   * @param {object} [options] Host binding.
   * @param {string|null} [options.directory=null] Canonical host library directory.
   * @returns {Promise<{applied:boolean,generation:number,count:number}>} Truthful replica acknowledgement.
   * @throws {Error} Invalid batch, unsafe first adoption, revision regression, storage/engine failure.
   */
  async applySnapshot(snapshot, { directory = null } = {}) {
    requireValid(objectRecord(snapshot) && validRevision(snapshot.generation) && Array.isArray(snapshot.scripts) && snapshot.scripts.length <= MAX_SCRIPTS, 'Invalid host library snapshot.');
    requireValid(directory === null || typeof directory === 'string' && directory.length > 0 && directory.length <= 8192, 'Invalid host library directory.');
    requireValid(snapshot.contextId === undefined || typeof snapshot.contextId === 'string' && snapshot.contextId.length <= 128, 'Invalid value-change context.');
    const generation = snapshot.generation, contextId = snapshot.contextId;
    const inputs = snapshot.scripts.map(entry => {
      requireValid(objectRecord(entry) && typeof entry.id === 'string' && /^[a-z\d][a-z\d._-]{0,127}$/i.test(entry.id) &&
        typeof entry.source === 'string' && typeof entry.enabled === 'boolean' && validRevision(entry.revision) && entry.revision >= 1 &&
        validRevision(entry.valuesRevision) && typeof entry.sourceHash === 'string' && /^[a-f0-9]{64}$/.test(entry.sourceHash) &&
        typeof entry.createdAt === 'string' && Number.isFinite(Date.parse(entry.createdAt)) &&
        typeof entry.updatedAt === 'string' && Number.isFinite(Date.parse(entry.updatedAt)) &&
        (entry.deletedAt === null || typeof entry.deletedAt === 'string' && Number.isFinite(Date.parse(entry.deletedAt))), 'Invalid host script record.');
      requireValid(entry.filePath === undefined || typeof entry.filePath === 'string' && entry.filePath.length <= 8192, 'Invalid host script path.');
      const metadata = parseMetadata(entry.source);
      requireValid(entry.name === metadata.name && entry.namespace === metadata.namespace, 'Host script identity differs from its source.');
      const packaged = entry.executionHash !== undefined;
      requireValid(packaged || entry.compiledSource === undefined && entry.localFiles === undefined, 'Host compiled source is missing its execution package hash.');
      return { id: entry.id, source: entry.source, sourceHash: entry.sourceHash, enabled: entry.enabled,
        revision: entry.revision, valuesRevision: entry.valuesRevision, values: valueObject(entry.values),
        createdAt: entry.createdAt, updatedAt: entry.updatedAt, deletedAt: entry.deletedAt,
        ...(packaged ? copy({ metadata: entry.metadata, requires: entry.requires, resources: entry.resources, executionHash: entry.executionHash, localFiles: entry.localFiles,
          ...(entry.compiledSource !== undefined ? { compiledSource: entry.compiledSource } : {}) }) : {}),
        ...(entry.filePath !== undefined ? { filePath: entry.filePath } : {}) };
    });
    requireValid(new Set(inputs.map(entry => entry.id)).size === inputs.length, 'Duplicate IDs in host snapshot.');
    const signature = await sourceHash(stableJSON([...inputs].sort((a, b) => a.id.localeCompare(b.id))));
    await this._readBarrier();
    const prepared = new Map();
    for (const entry of inputs) {
      const previous = Object.hasOwn(this.db.scripts, entry.id) ? this.db.scripts[entry.id] : undefined;
      const fields = entry.executionHash !== undefined ? await validateWorkspacePackage(entry.source, entry)
        : previous?.executionHash === undefined && previous?.source === entry.source && previous.sourceHash === entry.sourceHash
        ? copy({ metadata: previous.metadata, sourceHash: previous.sourceHash, requires: previous.requires, resources: previous.resources })
        : await this._prepare(entry.source, previous);
      requireValid(fields.sourceHash === entry.sourceHash, 'Host source hash does not match its exact source.');
      prepared.set(entry.id, fields);
    }
    const outcome = await this._enqueue(async () => {
      const marker = this.db.replica;
      if (marker && marker.directory !== directory) throw fault('LIBRARY_CHANGED', 'The host library directory changed. The previous browser cache was retained; review it before adopting another library.');
      if (marker && generation <= marker.generation) {
        if (generation === marker.generation && signature !== marker.signature) throw fault('SNAPSHOT_CONFLICT', 'The host reused a generation for different contents. The browser cache was retained.');
        await this.reconcile(this.db);
        return { applied: false, generation: marker.generation, count: Object.keys(this.db.scripts).length, events: [] };
      }
      if (!marker && Object.keys(this.db.scripts).length) {
        if (!inputs.length) throw fault('ADOPTION_REQUIRED', 'Existing browser scripts must be adopted by the empty host before synchronization.', { count: Object.keys(this.db.scripts).length });
        const incoming = new Map(inputs.map(entry => [entry.id, entry]));
        for (const previous of Object.values(this.db.scripts)) {
          const next = incoming.get(previous.id);
          if (!next || next.source !== previous.source || next.enabled !== previous.enabled || Boolean(next.deletedAt) !== Boolean(previous.deletedAt) ||
            next.revision !== previous.revision || next.valuesRevision !== previous.valuesRevision || stableJSON(next.values) !== stableJSON(previous.values)) {
            throw fault('ADOPTION_CONFLICT', 'This browser has existing scripts that differ from the host. Its cache was retained; export or reconcile those scripts before adoption.');
          }
        }
      }
      const candidate = { schema: 1, scripts: {}, replica: { generation, signature, directory } }, events = [];
      for (const entry of inputs) {
        const previous = Object.hasOwn(this.db.scripts, entry.id) ? this.db.scripts[entry.id] : undefined, fields = prepared.get(entry.id);
        if (previous && marker) {
          requireValid(entry.revision >= previous.revision && entry.valuesRevision >= previous.valuesRevision, 'A host record revision moved backwards.');
          requireValid(entry.revision !== previous.revision || entry.source === previous.source && entry.enabled === previous.enabled && Boolean(entry.deletedAt) === Boolean(previous.deletedAt) && entry.executionHash === previous.executionHash, 'Source/state/execution changed without a new host revision.');
          requireValid(entry.valuesRevision !== previous.valuesRevision || stableJSON(entry.values) === stableJSON(previous.values), 'Values changed without a new host values revision.');
        }
        this._unique(candidate, fields.metadata);
        const sameExecution = previous && previous.source === entry.source && previous.enabled === entry.enabled && Boolean(previous.deletedAt) === Boolean(entry.deletedAt) && fields.executionHash === previous.executionHash;
        candidate.scripts[entry.id] = { ...fields, ...entry, capability: sameExecution ? previous.capability : capability() };
        if (!previous || previous.valuesRevision !== entry.valuesRevision || stableJSON(previous.values) !== stableJSON(entry.values))
          events.push({ id: entry.id, values: copy(entry.values), revision: entry.valuesRevision, contextId });
      }
      await this._commit(candidate);
      return { applied: true, generation, count: inputs.length, events };
    });
    for (const event of outcome.events) await this._notifyValues(event);
    const { events, ...result } = outcome;
    return result;
  }

  /**
   * Apply runtime value changes after the caller has checked the script capability.
   * @param {string} id Script ID.
   * @param {object} patch JSON key/value additions or replacements.
   * @param {string[]} [remove=[]] Keys to remove after merging the patch.
   * @param {string} [contextId] Runtime origin for remote/local event distinction.
   * @returns {Promise<{values:object,revision:number}>} Persisted values and values revision.
    * @param {Function} [guard] Re-check caller authority inside the serialized mutation.
    * @throws {Error} Invalid values, missing record or commit failure.
   */
  async changeValues(id, patch, remove = [], contextId, guard) {
    const additions = valueObject(patch);
    requireValid(Array.isArray(remove) && remove.every(key => typeof key === 'string'), 'Removed value names must be strings.');
    const keys = [...remove];
    const event = await this._enqueue(async () => {
      guard?.();
      const record = this.record(id);
      const values = { ...record.values, ...additions };
      for (const key of keys) delete values[key];
      const candidate = copy(this.db);
      candidate.scripts[id].values = valueObject(values);
      candidate.scripts[id].valuesRevision++;
      await this._commit(candidate, id);
      return { id, values: copy(candidate.scripts[id].values), revision: candidate.scripts[id].valuesRevision, contextId };
    });
    await this._notifyValues(event);
    return { values: event.values, revision: event.revision };
  }

  /** Replace values using their independent revision; notify after leaving the queue. @param {object} params ID, values and expectedRevision. @returns {Promise<object>} Values/revision result. @throws {Error} Conflict, validation or commit failure. */
  async _setValues(params) {
    const values = valueObject(params.values);
    const event = await this._enqueue(async () => {
      const record = this.record(params.id);
      checkRevision(params.expectedRevision, record.valuesRevision);
      const candidate = copy(this.db);
      candidate.scripts[record.id].values = values;
      candidate.scripts[record.id].valuesRevision++;
      await this._commit(candidate, record.id);
      return { id: record.id, values: copy(values), revision: candidate.scripts[record.id].valuesRevision };
    });
    await this._notifyValues(event);
    return { values: event.values, revision: event.revision };
  }

  /** Validate and prepare all backup entries before one atomic database commit. @param {object} backup Versioned source/values backup. @param {Array<object|null>} [targets] Confirmed IDs with both revisions, null for additions. @returns {Promise<{imported:number,restored?:number}>} Imported count. @throws {Error} Invalid/duplicate entries or commit failure. */
  async _import(backup, targets = []) {
    requireValid(objectRecord(backup) && backup.format === 'scriptmcp-backup' && backup.version === 1 && Array.isArray(backup.scripts), 'Unsupported ScriptMCP backup format.');
    requireValid(backup.scripts.length <= MAX_SCRIPTS, 'A backup can contain at most 500 scripts.');
    const inputs = backup.scripts.map(entry => {
      requireValid(objectRecord(entry) && Object.keys(entry).every(key => ['source', 'enabled', 'values', 'deleted'].includes(key)), 'Backup entries may contain only source, enabled, values and deleted.');
      parseMetadata(entry.source);
      requireValid(entry.enabled === undefined || typeof entry.enabled === 'boolean', 'Backup enabled must be boolean.');
      requireValid(entry.deleted === undefined || typeof entry.deleted === 'boolean', 'Backup deleted must be boolean.');
      return { source: entry.source, enabled: entry.enabled ?? true, values: valueObject(entry.values ?? {}), deleted: entry.deleted === true };
    });
    // Only the host's restore workflow supplies targets, never a field from a backup.
    const replaced = new Set(), records = [];
    // Preparation may fetch dependencies. Keep it out of the commit queue and avoid an unbounded network burst.
    for (const [index, entry] of inputs.entries()) {
      const target = targets[index];
      const previous = target ? this.record(target.id, true) : undefined;
      if (previous) {
        requireValid(!replaced.has(previous.id) && !entry.deleted, 'Invalid or repeated restore target.');
        replaced.add(previous.id);
        checkRevision(target.revision, previous.revision);
        checkRevision(target.valuesRevision, previous.valuesRevision);
        const meta = parseMetadata(entry.source);
        requireValid(previous.metadata.name === meta.name && previous.metadata.namespace === meta.namespace,
          'Backup identity differs from the selected script.');
      }
      const record = this._newRecord(entry.source, await this._prepare(entry.source, previous), entry.enabled, entry.values);
      if (entry.deleted) record.deletedAt = record.updatedAt;
      records.push({ record, target });
    }
    return this._enqueue(async () => {
      requireValid(Object.keys(this.db.scripts).length + records.length - replaced.size <= MAX_SCRIPTS, 'The store can contain at most 500 scripts, including trash.');
      const candidate = copy(this.db);
      let restored = 0;
      for (const { record, target } of records) {
        if (target) {
          const old = this.record(target.id, true);
          checkRevision(target.revision, old.revision);
          checkRevision(target.valuesRevision, old.valuesRevision);
          const sourceChanged = old.source !== record.source || old.executionHash !== record.executionHash ||
            old.enabled !== record.enabled || Boolean(old.deletedAt);
          const valuesChanged = stableJSON(old.values) !== stableJSON(record.values);
          if (!sourceChanged && !valuesChanged) continue;
          record.id = old.id;
          record.createdAt = old.createdAt;
          record.revision = old.revision + Number(sourceChanged);
          record.valuesRevision = old.valuesRevision + Number(valuesChanged);
          if (!sourceChanged) {
            record.capability = old.capability;
            record.updatedAt = old.updatedAt;
          }
          restored++;
        }
        this._unique(candidate, record.metadata, target?.id);
        candidate.scripts[record.id] = record;
      }
      const imported = records.length - replaced.size;
      if (imported || restored) await this._commit(candidate);
      return targets.length ? { imported, restored } : { imported };
    });
  }

  /**
   * Execute one public store action with revision and visibility rules.
   * @param {string} action scripts.* action; values.* aliases are accepted for the manager UI.
   * @param {object} [params={}] Action parameters.
   * @returns {Promise<object>} Public result envelope without capabilities/dependency cache.
   * @throws {Error} Validation, conflict, missing record, storage or registration failure.
   */
  async dispatch(action, params = {}) {
    requireValid(objectRecord(params), 'Action parameters must be an object.');
    // Hold primitive source/ID/revision fields stable across asynchronous dependency preparation.
    params = { ...params };
    if (action === 'values.get' || action === 'values.set') action = `scripts.${action}`;
    if (action === 'scripts.create') {
      requireValid(params.enabled === undefined || typeof params.enabled === 'boolean', 'Enabled must be boolean.');
      const prepared = await this._prepare(params.source);
      return this._enqueue(async () => {
        requireValid(Object.keys(this.db.scripts).length < MAX_SCRIPTS, 'The store can contain at most 500 scripts, including trash.');
        this._unique(this.db, prepared.metadata);
        const record = this._newRecord(params.source, prepared, params.enabled ?? true);
        const candidate = copy(this.db);
        candidate.scripts[record.id] = record;
        await this._commit(candidate, record.id);
        return { script: this.publicScript(record, true) };
      });
    }
    if (action === 'scripts.update') {
      parseMetadata(params.source);
      await this._readBarrier();
      const previous = this.record(params.id);
      checkRevision(params.expectedRevision, previous.revision);
      const prepared = params.source === previous.source ? null : await this._prepare(params.source, previous);
      return this._enqueue(async () => {
        const current = this.record(params.id);
        checkRevision(params.expectedRevision, current.revision);
        if (params.source === current.source) return { script: this.publicScript(current, true) };
        this._unique(this.db, prepared.metadata, current.id);
        const candidate = copy(this.db);
        const base = candidate.scripts[current.id];
        for (const key of ['compiledSource', 'executionHash', 'localFiles']) delete base[key];
        const record = candidate.scripts[current.id] = { ...base, ...prepared,
          source: params.source, capability: capability(), revision: current.revision + 1, updatedAt: new Date().toISOString() };
        await this._commit(candidate, current.id);
        return { script: this.publicScript(record, true) };
      });
    }
    if (action === 'scripts.values.set') return this._setValues(params);
    if (action === 'scripts.import') return this._import(params.backup);
    if (['scripts.toggle', 'scripts.delete', 'scripts.restore', 'scripts.purge'].includes(action)) {
      return this._enqueue(async () => {
        const current = this.record(params.id, action !== 'scripts.toggle');
        checkRevision(params.expectedRevision, current.revision);
        if (action === 'scripts.toggle') requireValid(typeof params.enabled === 'boolean', 'Enabled must be boolean.');
        if (action === 'scripts.purge') requireValid(Boolean(current.deletedAt), 'Move a script to the trash before purging it.');
        if ((action === 'scripts.toggle' && current.enabled === params.enabled) ||
          (action === 'scripts.delete' && current.deletedAt) || (action === 'scripts.restore' && !current.deletedAt)) {
          return { script: this.publicScript(current, true) };
        }
        const candidate = copy(this.db);
        const record = candidate.scripts[current.id];
        if (action === 'scripts.purge') delete candidate.scripts[current.id];
        else {
          record.revision++;
          record.capability = capability();
          record.updatedAt = new Date().toISOString();
          if (action === 'scripts.toggle') record.enabled = params.enabled;
          if (action === 'scripts.delete') record.deletedAt = record.updatedAt;
          if (action === 'scripts.restore') record.deletedAt = null;
        }
        await this._commit(candidate, current.id);
        return action === 'scripts.purge' ? { removed: true } : { script: this.publicScript(record, true) };
      });
    }
    await this._readBarrier();
    if (action === 'scripts.list') {
      requireValid(params.includeDeleted === undefined || typeof params.includeDeleted === 'boolean', 'includeDeleted must be boolean.');
      return { scripts: Object.values(this.db.scripts).filter(record => params.includeDeleted || !record.deletedAt).map(record => this.publicScript(record)) };
    }
    if (action === 'scripts.get') return { script: this.publicScript(this.record(params.id, true), true) };
    if (action === 'scripts.values.get') {
      const record = this.record(params.id);
      return { values: copy(record.values), revision: record.valuesRevision };
    }
    if (action === 'scripts.export') {
      requireValid(params.includeDeleted === undefined || typeof params.includeDeleted === 'boolean', 'includeDeleted must be boolean.');
      return { format: 'scriptmcp-backup', version: 1, exportedAt: new Date().toISOString(),
        scripts: Object.values(this.db.scripts).filter(record => params.includeDeleted || !record.deletedAt)
          .map(record => { const filename = this.publicScript(record).filename; return { source: record.source, enabled: record.enabled, values: copy(record.values),
            ...(filename ? { filename } : {}), ...(record.executionHash !== undefined ? { localFiles: copy(record.localFiles) } : {}), ...(record.deletedAt ? { deleted: true } : {}) }; }) };
    }
    throw fault('VALIDATION_ERROR', `Unsupported store action: ${action}`);
  }
}
