/** File-backed authoritative ScriptMCP library. It parses userscripts but never evaluates them. */
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs/promises';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ScriptStore, DATABASE_KEY, MAX_SCRIPTS } from '../extension/lib/store.js';
import { budgets, capability, checkRevision, fault, requireBudget, requireValid, valueObject, MAX_SOURCE_BYTES } from '../extension/lib/common.js';
import { parseMetadata } from '../extension/lib/metadata.js';
import { FileTransactions, atomicWrite, digest, directory, noLinks, ownedPath, readBytes, stat } from './library-files.mjs';
import { GitHistory } from './history.mjs';
import { prepareWorkspace, workspacePath } from './workspace.mjs';
import { installWorkspaceInstructions } from './workspace-instructions.mjs';

/** Decode valid UTF-8 without removing a BOM or normalizing CRLF. @param {Buffer} bytes File bytes. @returns {string} Exact reversible text. @throws {Error} Invalid UTF-8. */
function decode(bytes) {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    requireValid(Buffer.from(text).equals(bytes), 'Source is not losslessly representable as UTF-8.');
    return text;
  } catch { throw fault('INVALID_UTF8', 'Userscript files must contain valid UTF-8.'); }
}

/** Compare source paths according to the local filesystem's Windows case behavior. @param {string} path Relative path. @returns {string} Comparison key. */
function pathKey(path) { return process.platform === 'win32' ? path.toLowerCase() : path; }

/** Check a dictionary shape without interpreting inherited keys. @param {unknown} value Candidate. @returns {boolean} Object record. */
function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }

/** One shared authoritative directory, with polling and serialized durable transactions. */
export class FileLibrary extends EventEmitter {
  /**
   * @param {object} [options] Location and watcher interval.
   * @param {string} [options.home] Defaults to the current user's .scriptmcp directory.
   * @param {number} [options.scanIntervalMs=500] Poll cadence; timers are unref'ed.
   * @param {string} [options.historyExecutable='git'] Git executable; isolated tests can simulate a missing install.
   * @param {string} [options.instructionsSource] Trusted isolated-test source override; never accepted over MCP.
   * @throws {Error} Invalid interval or home.
   */
  constructor({ home = resolve(homedir(), '.scriptmcp'), scanIntervalMs = 500, historyExecutable = 'git', instructionsSource } = {}) {
    super();
    requireValid(typeof home === 'string' && home.length > 0 && Number.isSafeInteger(scanIntervalMs) && scanIntervalMs >= 10, 'Invalid library options.');
    this.home = resolve(home); this.scriptsDirectory = resolve(this.home, 'scripts');
    this.instructionsSource = instructionsSource;
    this.scanIntervalMs = scanIntervalMs; this.transactions = new FileTransactions(this.home, this.scriptsDirectory);
    this.state = null; this.store = null; this.errors = []; this.warnings = [];
    this.tail = Promise.resolve(); this.startPromise = null; this.closed = false; this.timer = null; this.scanQueued = false;
    this.context = null; this.lockHandle = null; this.lockToken = randomUUID(); this.lockPath = resolve(this.home, '.library-lock.json');
    this.persistenceError = null; this.recoveryError = null;
    this.history = new GitHistory(this.home, { executable: historyExecutable });
  }

  /** Serialize filesystem operations without poisoning subsequent work after failure. @param {Function} operation Work. @returns {Promise<unknown>} Result. @throws {Error} Operation failure. */
  enqueue(operation) { const work = this.tail.then(operation); this.tail = work.catch(() => {}); return work; }

  /** Start once, recover interrupted writes, load state, then adopt existing files. @returns {Promise<FileLibrary>} Ready library. @throws {Error} Unsafe/locked/corrupt/unrecoverable library. */
  async start() {
    if (this.closed) throw fault('CLOSED', 'The file library is closed.');
    if (this.startPromise) return this.startPromise;
    this.startPromise = (async () => {
      try {
        await directory(this.home); await this.acquireLock(); await directory(this.scriptsDirectory);
        this.warnings.push(...await this.transactions.recover());
        // The state file holds the whole database plus envelope fields; its read bound follows the database budget.
        let bytes = await readBytes(this.transactions.statePath, budgets().databaseBytes + 16 * 1024 * 1024);
        if (!bytes) {
          const empty = { schema: 1, generation: 0, db: { schema: 1, scripts: {} }, files: {} };
          const file = await fs.open(this.transactions.statePath, 'wx', 0o600);
          try { await file.writeFile(JSON.stringify(empty)); await file.sync(); } finally { await file.close(); }
          bytes = Buffer.from(JSON.stringify(empty));
        }
        this.state = JSON.parse(bytes.toString('utf8'));
        this.validateState(this.state);
        const storage = {
          get: async () => ({ [DATABASE_KEY]: structuredClone(this.state.db) }),
          set: async update => {
            try { await this.persist(update[DATABASE_KEY]); }
            catch (error) { this.persistenceError = error; if (error.code === 'RECOVERY_REQUIRED') this.recoveryError = error; throw error; }
          }
        };
        this.store = new ScriptStore(storage, { prepare: (source, previous) => this.prepareEntry(source, previous), reconcile: async () => {} });
        await this.store.ready;
        await this.scanInternal();
        this.timer = setInterval(() => {
          if (this.closed || this.scanQueued || this.recoveryError) return;
          this.scanQueued = true;
          this.enqueue(() => this.scanInternal()).catch(error => this.recordSystemError(error)).finally(() => { this.scanQueued = false; });
        }, this.scanIntervalMs);
        this.timer.unref();
        return this;
      } catch (error) { await this.releaseLock(); throw error; }
    })();
    return this.startPromise;
  }

  /** Claim the library exclusively, reclaiming only a demonstrably dead PID's unchanged lock. @returns {Promise<void>} Lock. @throws {Error} LIBRARY_LOCKED or IO/unsafe path. */
  async acquireLock() {
    await noLinks(this.lockPath, true);
    try { this.lockHandle = await fs.open(this.lockPath, 'wx', 0o600); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const bytes = await readBytes(this.lockPath, 4096);
      let saved;
      try { saved = JSON.parse(bytes.toString('utf8')); } catch { throw fault('LIBRARY_LOCKED', 'An unreadable library lock must be inspected before starting.'); }
      requireValid(Number.isSafeInteger(saved.pid) && saved.pid > 0, 'Invalid library lock PID.');
      let dead = false;
      try { process.kill(saved.pid, 0); } catch (failure) { dead = failure.code === 'ESRCH'; }
      if (!dead) throw fault('LIBRARY_LOCKED', 'Another process owns this ScriptMCP library.');
      const current = await readBytes(this.lockPath, 4096);
      if (!current || digest(current) !== digest(bytes)) throw fault('LIBRARY_LOCKED', 'The library lock changed.');
      await fs.unlink(this.lockPath);
      this.lockHandle = await fs.open(this.lockPath, 'wx', 0o600);
    }
    await this.lockHandle.writeFile(JSON.stringify({ pid: process.pid, token: this.lockToken, startedAt: new Date().toISOString() }));
    await this.lockHandle.sync();
  }

  /** Release only this instance's unchanged lock. @returns {Promise<void>} Completion. @throws {Error} Unsafe path/IO. */
  async releaseLock() {
    if (!this.lockHandle) return;
    await this.lockHandle.close(); this.lockHandle = null;
    const bytes = await readBytes(this.lockPath, 4096);
    if (bytes && JSON.parse(bytes.toString('utf8')).token === this.lockToken) await fs.unlink(this.lockPath);
  }

  /** Validate path ownership and one-to-one record mapping before touching sources. @param {object} state Saved state. @returns {void} @throws {Error} Malformed state. */
  validateState(state) {
    requireValid(state?.schema === 1 && Number.isSafeInteger(state.generation) && state.generation >= 0 && object(state.db?.scripts) && object(state.files), 'Malformed file-library state.');
    const paths = new Set();
    for (const [id, entry] of Object.entries(state.files)) {
      requireValid(Object.hasOwn(state.db.scripts, id) && object(entry), 'File mapping has no script record.');
      ownedPath(this.scriptsDirectory, entry.path);
      requireValid(/\.js$/i.test(entry.path) && !paths.has(pathKey(entry.path)) && (entry.diskHash === null || /^[a-f0-9]{64}$/.test(entry.diskHash)), 'Invalid or duplicate source mapping.');
      paths.add(pathKey(entry.path));
    }
    requireValid(Object.keys(state.files).length === Object.keys(state.db.scripts).length, 'Every stored script requires a stable file mapping.');
  }

  /** Validate an explicit relative source filename without changing its spelling. @param {string} name Filename. @returns {string} Validated filename. @throws {Error} Unsafe name. */
  validateFilename(name) {
    ownedPath(this.scriptsDirectory, name);
    requireValid(name.length <= 1024 && /\.js$/i.test(name), 'Filename must be a relative .js path of at most 1024 characters.');
    return name;
  }

  /** Reserve source paths including Trash and unmanaged files; never replace another owner's file.
   * @param {string} name Relative filename. @param {object} [files] Pending mappings. @param {string} [exceptId] Script being renamed.
   * @returns {Promise<void>} Available destination. @throws {Error} Collision, unsafe path or IO.
   */
  async availableFilename(name, files = this.state.files, exceptId) {
    this.validateFilename(name);
    const key = name.toLowerCase(), previous = exceptId && files[exceptId]?.path;
    for (const [id, entry] of Object.entries(files)) {
      if (id === exceptId) continue;
      const other = entry.path.toLowerCase();
      if (key === other || key.startsWith(other + '/') || other.startsWith(key + '/')) throw fault('CONFLICT', `Filename is reserved by another script: ${name}`);
    }
    await noLinks(ownedPath(this.scriptsDirectory, name), true);
    const parts = name.split('/'); let directoryPath = this.scriptsDirectory;
    for (let index = 0; index < parts.length; index++) {
      const names = await fs.readdir(directoryPath), matches = names.filter(value => value.toLowerCase() === parts[index].toLowerCase());
      if (!matches.length) return;
      const last = index === parts.length - 1;
      if (last) {
        if (previous && previous.toLowerCase() === key && matches.length === 1) return;
        throw fault('CONFLICT', `A file or directory already uses this filename: ${name}`);
      }
      if (matches.length !== 1 || matches[0] !== parts[index]) throw fault('CONFLICT', `Use the existing directory spelling: ${[...parts.slice(0, index), matches[0]].join('/')}`);
      directoryPath = resolve(directoryPath, matches[0]);
      await noLinks(directoryPath);
      requireValid((await stat(directoryPath)).isDirectory(), 'A filename parent must be a directory.');
    }
  }

  /** Use the human script name, adding a readable number only when occupied. @param {object} record Record. @param {object} files Pending mappings. @returns {Promise<string>} Available relative filename. */
  async filename(record, files) {
    let stem = record.metadata.name.replace(/[\\/<>:"|?*\x00-\x1f]/g, '-').slice(0, 180).replace(/[\uD800-\uDBFF]$/, '').replace(/[. ]+$/g, '') || 'Userscript';
    if (/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)$/i.test(stem.split('.')[0].trimEnd())) stem = 'Userscript ' + stem;
    for (let number = 1; number <= 10000; number++) {
      const name = stem + (number === 1 ? '' : ` (${number})`) + '.js';
      try { await this.availableFilename(name, files); return name; }
      catch (error) { if (error.code !== 'CONFLICT') throw error; }
    }
    throw fault('CONFLICT', 'No available filename; choose an explicit filename.');
  }

  /** Bind local dependencies to the entry's actual chosen filename before preparation.
   * @param {string} source Exact source. @param {object} [previous] Previous immutable record. @param {string} [filename] Explicit entry path.
   * @returns {Promise<object>} Authoritative prepared execution bytes. @throws {Error} Unsafe/missing/invalid dependency or source.
   */
  async prepareEntry(source, previous, filename) {
    if (!filename && previous?.id) filename = this.state.files[previous.id]?.path;
    if (!filename) {
      const pending = this.context ? (this.context.preparedFilenames ||= new Map()) : new Map();
      filename = pending.get(source);
      if (!filename) {
        const files = { ...this.state.files }; let index = 0;
        for (const path of pending.values()) files['preparing-' + index++] = { path };
        filename = this.context?.createFilename ?? this.context?.importFilenames?.get(source) ?? await this.filename({ metadata: parseMetadata(source) }, files);
        await this.availableFilename(filename, files);
        pending.set(source, filename);
      }
    }
    return prepareWorkspace(source, previous, { scriptsDirectory: this.scriptsDirectory, filename,
      ...(this.context?.workspaceOverlays ? { overlays: this.context.workspaceOverlays } : {}) });
  }

  /** Refuse a source commit if a helper changed after compilation. @param {object} record Prepared record. @returns {Promise<void>} Stable closure. @throws {Error} Concurrent dependency edit. */
  async verifyLocalFiles(record) {
    for (const file of record.localFiles || []) {
      const bytes = this.context?.workspaceOverlays?.get(file.path) ?? await readBytes(ownedPath(this.scriptsDirectory, file.path), MAX_SOURCE_BYTES);
      if (!bytes || digest(bytes) !== file.sourceHash) throw fault('CONFLICT', `Local dependency changed during preparation: ${file.path}`);
    }
  }

  /** Validate backup dependency closure into a bounded planning overlay, without writing files.
   * Existing differing files are conflicts, never replaced by an imported package.
   * @param {object[]} entries Backup script entries. @returns {Promise<Map<string,Buffer>>} Exact hypothetical bytes.
   * @throws {Error} Invalid archive, unsafe paths or conflicting shared files.
   */
  async importWorkspaceFiles(entries) {
    const overlays = new Map(), spelling = new Map(); let total = 0;
    for (const entry of entries) {
      if (entry.localFiles === undefined) continue;
      requireValid(Array.isArray(entry.localFiles) && entry.localFiles.length <= 64, 'A backup entry may contain at most 64 local dependencies.');
      let size = 0; const paths = new Set();
      for (const file of entry.localFiles) {
        requireValid(object(file) && Object.keys(file).every(key => ['path', 'sourceHash', 'base64'].includes(key)) && typeof file.path === 'string' &&
          /^[a-f0-9]{64}$/.test(file.sourceHash) && typeof file.base64 === 'string' && file.base64.length <= Math.ceil(MAX_SOURCE_BYTES / 3) * 4, 'Invalid backup dependency.');
        requireValid(workspacePath(this.scriptsDirectory, 'backup.js', '/' + file.path) === file.path, 'Backup dependency paths must be canonical workspace-relative paths.');
        const key = pathKey(file.path); requireValid(!paths.has(key), 'Duplicate backup dependency path.'); paths.add(key);
        if (spelling.has(key)) requireValid(spelling.get(key) === file.path, 'Conflicting case spelling in backup dependencies.');
        spelling.set(key, file.path);
        const bytes = Buffer.from(file.base64, 'base64'); size += bytes.length;
        requireValid(bytes.toString('base64') === file.base64 && digest(bytes) === file.sourceHash, 'Backup dependency integrity check failed.');
        requireBudget('dependencyBytes', bytes.length, 'A backup dependency'); requireBudget('dependenciesBytes', size, "One backup entry's local dependencies");
        const existing = overlays.get(file.path);
        if (existing) requireValid(existing.equals(bytes), 'Backup entries disagree about a shared dependency.');
        else { total += bytes.length; requireBudget('fileBytes', total, 'All backup local dependencies'); overlays.set(file.path, bytes); }
      }
    }
    for (const [path, bytes] of overlays) {
      const current = await readBytes(ownedPath(this.scriptsDirectory, path), MAX_SOURCE_BYTES);
      if (current && !current.equals(bytes)) throw fault('CONFLICT', `Imported dependency differs from an existing file: ${path}`);
    }
    return overlays;
  }

  /** Persist one ScriptStore candidate and its source-file consequences. @param {object} db New database. @returns {Promise<void>} Durable commit. @throws {Error} Conflict/IO/recovery errors. */
  async persist(db) {
    const previous = this.state, files = structuredClone(previous.files), operations = [], context = this.context || {};
    for (const id of Object.keys(files)) if (!Object.hasOwn(db.scripts, id)) delete files[id];
    for (const [id, record] of Object.entries(db.scripts)) {
      const old = previous.db.scripts[id];
      const override = context.external?.id === id || !old && context.external ? context.external : null;
      let entry = files[id];
      if (!entry) {
        const requested = context.preparedFilenames?.get(record.source) ?? context.createFilename ?? context.importFilenames?.get(record.source);
        const name = override?.entry.path ?? requested ?? await this.filename(record, files);
        if (!override && requested !== undefined) await this.availableFilename(name, files);
        entry = { path: name, diskHash: null, invalid: false };
      }
      if (override) {
        entry = { ...entry, ...override.entry };
        if (override.verifyHash !== undefined) {
          const current = await readBytes(ownedPath(this.scriptsDirectory, entry.path), MAX_SOURCE_BYTES);
          if (!current || digest(current) !== override.verifyHash) throw fault('CONFLICT', `File changed during validation: ${entry.path}`);
        }
      } else if (context.rename?.id === id) {
        requireValid(!entry.invalid, 'Repair the invalid source file before renaming it.');
        const name = context.rename.filename;
        await this.availableFilename(name, files, id);
        const before = await readBytes(ownedPath(this.scriptsDirectory, entry.path), MAX_SOURCE_BYTES);
        if ((before ? digest(before) : null) !== entry.diskHash) throw fault('CONFLICT', `Source file changed on disk: ${entry.path}`);
        if (before) {
          operations.push({ path: entry.path, before, after: null });
          operations.push({ path: name, before: null, after: before });
        }
        entry = { ...entry, path: name };
      } else if (!old || old.source !== record.source || Boolean(old.deletedAt) !== Boolean(record.deletedAt) || context.repairInvalidId === id) {
        requireValid(!entry.invalid || context.repairInvalidId === id && entry.diskHash === old?.sourceHash, 'Repair the invalid source file before replacing it through the manager.');
        const path = ownedPath(this.scriptsDirectory, entry.path), before = await readBytes(path, MAX_SOURCE_BYTES);
        if ((before ? digest(before) : null) !== entry.diskHash) throw fault('CONFLICT', `Source file changed on disk: ${entry.path}`);
        const after = record.deletedAt ? null : Buffer.from(record.source, 'utf8');
        if ((before === null) !== (after === null) || before && !before.equals(after)) operations.push({ path: entry.path, before, after });
        entry = { path: entry.path, diskHash: after ? digest(after) : null, invalid: false };
      }
      if (context.resumeDisabledId === id) entry = { ...entry, resumeEnabled: false };
      files[id] = entry;
      if (!entry.invalid && (!old || old.source !== record.source || old.executionHash !== record.executionHash || !old.enabled && record.enabled || old.deletedAt && !record.deletedAt || context.rename?.id === id || context.repairInvalidId === id)) await this.verifyLocalFiles(record);
    }
    const importedDependencies = new Map(Object.values(db.scripts).filter(record => !previous.db.scripts[record.id] || context.restoreIds?.has(record.id)).flatMap(record => (record.localFiles || []).map(file => [pathKey(file.path), file.sourceHash])));
    for (const [path, bytes] of context.workspaceOverlays || []) {
      requireValid(importedDependencies.get(pathKey(path)) === digest(bytes), `Backup includes an unreferenced dependency: ${path}`);
      const operation = operations.find(item => pathKey(item.path) === pathKey(path));
      if (operation) { requireValid(operation.after?.equals(bytes), `Imported entry and dependency disagree: ${path}`); continue; }
      const current = await readBytes(ownedPath(this.scriptsDirectory, path), MAX_SOURCE_BYTES);
      if (current && !current.equals(bytes)) throw fault('CONFLICT', `Imported dependency changed before saving: ${path}`);
      if (!current) {
        requireValid(!Object.values(files).some(entry => pathKey(entry.path) === pathKey(path)), `Imported dependency uses a reserved script filename: ${path}`);
        operations.push({ path, before: null, after: bytes });
      }
    }
    const next = { schema: 1, generation: previous.generation + 1, db: structuredClone(db), files };
    this.validateState(next);
    this.warnings.push(...await this.transactions.commit(previous, next, operations));
    this.state = next;
    await this.syncHistory(context.action || (context.external ? 'External source change' : 'Saved sources'));
  }

  /** Rename only a source file and its path metadata, preserving execution identity and stored values.
   * @param {object} params id/filename/expectedRevision. @returns {Promise<object>} Updated public script.
   * @throws {Error} Revision, collision, unsafe path or transactional IO failure.
   */
  async rename(params) {
    const filename = this.validateFilename(params.filename);
    return this.store._enqueue(async () => {
      const current = this.store.record(params.id, true);
      checkRevision(params.expectedRevision, current.revision);
      if (this.state.files[current.id].path === filename) return { script: this.store.publicScript(current, true) };
      requireValid(!this.state.files[current.id].invalid, 'Repair the invalid source file before renaming it.');
      await this.availableFilename(filename, this.state.files, current.id);
      const prepared = await this.prepareEntry(current.source, current, filename);
      this.context.rename = { id: current.id, filename };
      const candidate = structuredClone(this.store.db), record = candidate.scripts[current.id];
      for (const key of ['executionHash', 'compiledSource', 'localFiles']) delete record[key];
      Object.assign(record, prepared);
      if (current.executionHash !== record.executionHash) record.capability = capability();
      record.revision++; record.updatedAt = new Date().toISOString();
      await this.store._commit(candidate, current.id);
      return { script: this.store.publicScript(record, true) };
    });
  }

  /** Restore a trashed entry against current shared files, never its stale execution cache. @param {object} params ID/revision. @returns {Promise<object>} Restored script. @throws {Error} Missing dependency, conflict or IO. */
  async restore(params) {
    return this.store._enqueue(async () => {
      const current = this.store.record(params.id, true);
      checkRevision(params.expectedRevision, current.revision);
      if (!current.deletedAt) return { script: this.store.publicScript(current, true) };
      requireValid(!this.state.files[current.id].invalid, 'Repair the invalid source file before restoring it.');
      const prepared = await this.prepareEntry(current.source, current);
      const candidate = structuredClone(this.store.db), record = candidate.scripts[current.id];
      for (const key of ['executionHash', 'compiledSource', 'localFiles']) delete record[key];
      Object.assign(record, prepared, { deletedAt: null, revision: current.revision + 1, updatedAt: new Date().toISOString(), capability: capability() });
      await this.store._commit(candidate, current.id);
      return { script: this.store.publicScript(record, true) };
    });
  }

  /** Remember an explicit disable while an invalid dependency has already stopped execution. @param {object} params ID/expectedRevision. @returns {Promise<object>} Disabled script. @throws {Error} Conflict or IO. */
  async disableInvalid(params) {
    return this.store._enqueue(async () => {
      const current = this.store.record(params.id); checkRevision(params.expectedRevision, current.revision);
      if (this.state.files[current.id].resumeEnabled === false) return { script: this.store.publicScript(current, true) };
      this.context.resumeDisabledId = current.id;
      const candidate = structuredClone(this.store.db), record = candidate.scripts[current.id];
      Object.assign(record, { enabled: false, revision: current.revision + 1, updatedAt: new Date().toISOString(), capability: capability() });
      await this.store._commit(candidate, current.id);
      return { script: this.store.publicScript(record, true) };
    });
  }

  /** Repair broken dependencies through an editor update only when the entry file still equals its last-good source.
   * @param {object} params ID/source/expectedRevision. @returns {Promise<object>} Repaired script with prior enabled intent.
   * @throws {Error} Revision conflict, invalid replacement, changed external entry bytes or IO.
   */
  async repairDependencies(params) {
    return this.store._enqueue(async () => {
      const current = this.store.record(params.id), entry = this.state.files[current.id];
      checkRevision(params.expectedRevision, current.revision);
      requireValid(entry.invalid && entry.diskHash === current.sourceHash, 'Repair the changed invalid entry file on disk before replacing it through the manager.');
      const prepared = await this.store._prepare(params.source, current);
      this.store._unique(this.store.db, prepared.metadata, current.id);
      const candidate = structuredClone(this.store.db), record = candidate.scripts[current.id];
      for (const key of ['executionHash', 'compiledSource', 'localFiles']) delete record[key];
      Object.assign(record, prepared, { source: params.source, enabled: entry.resumeEnabled ?? current.enabled,
        revision: current.revision + 1, updatedAt: new Date().toISOString(), capability: capability() });
      this.context.repairInvalidId = current.id;
      await this.store._commit(candidate, current.id);
      return { script: this.store.publicScript(record, true) };
    });
  }

  /** Reconcile source-only Git history after durable state, including recovery after a crash or Git outage.
   * @param {string} [reason] Commit description. @param {boolean} [force] Retry immediately.
   * @returns {Promise<object>} Truthful history health. Source saves stay durable when Git is unavailable.
   */
  async syncHistory(reason = 'Recovered saved sources', force = false) {
    const result = await this.history.record(this.state, reason, force);
    this.warnings = this.warnings.filter(message => !message.startsWith('Git history:'));
    if (result.error) this.warnings.push('Git history: ' + result.error + ' Saved script files are safe; history will retry.');
    return result;
  }

  /** Emit after durable store/cache completion, isolating observer exceptions. @param {number} previousGeneration Prior generation. @param {string} [contextId] Value origin. @returns {void} */
  changed(previousGeneration, contextId) {
    if (this.state.generation === previousGeneration) return;
    const event = { generation: this.state.generation, ...(contextId ? { contextId } : {}) };
    for (const listener of this.rawListeners('change')) try { listener.call(this, event); } catch (error) { this.recordSystemError(error); }
  }

  /** Retain a bounded visible system diagnostic without emitting an unhandled error event. @param {Error} error Failure. @returns {void} */
  recordSystemError(error) {
    this.errors = [...this.errors.filter(item => item.path !== null), { path: null, code: error.code || 'IO_ERROR', message: error.message }].slice(-100);
    for (const listener of this.rawListeners('diagnostic')) try { listener.call(this, this.status()); } catch {}
  }

  /** Walk only ordinary directories; return unsafe entries as diagnostics, never follow them. @returns {Promise<object>} Files/unsafe prefixes. @throws {Error} Scan limit/IO. */
  async filesOnDisk() {
    const files = new Map(), unsafe = [], diagnostics = [];
    let count = 0;
    const rootStat = await stat(this.scriptsDirectory);
    if (!rootStat) return { files, unsafe, diagnostics };
    try { await noLinks(this.scriptsDirectory); } catch (error) { return { files, unsafe: [''], diagnostics: [{ path: '', code: error.code, message: error.message }] }; }
    /** Walk one bounded source subtree. @param {string} base Relative prefix. @returns {Promise<void>} Scan additions. @throws {Error} IO or limit. */
    const walk = async (base = '') => {
      const path = base ? ownedPath(this.scriptsDirectory, base) : this.scriptsDirectory;
      for (const name of (await fs.readdir(path)).sort()) {
        if (++count > 10000) throw fault('LIMIT_EXCEEDED', 'Source directory exceeds the 10,000-entry scan limit.');
        const key = base ? `${base}/${name}` : name;
        let absolute;
        try { absolute = ownedPath(this.scriptsDirectory, key); await noLinks(absolute); }
        catch (error) { unsafe.push(key); diagnostics.push({ path: key, code: error.code || 'UNSAFE_PATH', message: error.message }); continue; }
        const item = await stat(absolute);
        if (!item) continue;
        if (item.isDirectory()) { if (!['.git', 'node_modules'].includes(name.toLowerCase())) await walk(key); }
        else if (item.isFile() && /\.js$/i.test(name)) files.set(pathKey(key), key);
      }
    };
    await walk(); return { files, unsafe, diagnostics };
  }

  /** Commit an externally observed candidate without rewriting the owner's file. @param {object} db Candidate. @param {object} external Mapping override. @returns {Promise<void>} Durable state. @throws {Error} Conflict/IO. */
  async externalCommit(db, external) {
    const previous = this.context, generation = this.state.generation;
    this.context = { external };
    this.persistenceError = null;
    try { await this.store._enqueue(() => this.store._commit(db, external.id)); }
    catch (error) { throw this.persistenceError || error; }
    finally { this.context = previous; }
    this.changed(generation);
  }

  /** Adopt a valid file into its stable existing identity or create a new record. @param {string} path Relative file. @param {Buffer} bytes Exact source. @param {string} [id] Previous identity. @returns {Promise<void>} Adoption. @throws {Error} Validation/conflict/IO. */
  async adoptFile(path, bytes, id) {
    const text = decode(bytes), hash = digest(bytes), previous = id ? this.store.record(id, true) : null;
    const oldEntry = id ? this.state.files[id] : null;
    const prepared = await this.prepareEntry(text, previous, path);
    if (previous && !previous.deletedAt && !oldEntry.invalid && previous.sourceHash === hash && previous.executionHash === prepared.executionHash) {
      if (oldEntry.path !== path) await this.externalCommit(structuredClone(this.store.db), { id, entry: { path, diskHash: hash, invalid: false }, verifyHash: hash });
      return;
    }
    this.store._unique(this.store.db, prepared.metadata, id);
    const db = structuredClone(this.store.db);
    requireValid(previous || Object.keys(db.scripts).length < MAX_SCRIPTS, 'The library can contain at most 500 scripts including trash.');
    if (previous) for (const key of ['executionHash', 'compiledSource', 'localFiles']) delete db.scripts[id][key];
    const record = previous ? { ...db.scripts[id], ...prepared, source: text, enabled: oldEntry.invalid ? oldEntry.resumeEnabled ?? previous.enabled : previous.enabled,
      deletedAt: null, revision: previous.revision + 1, updatedAt: new Date().toISOString(), capability: capability() } : this.store._newRecord(text, prepared, true);
    id = record.id; db.scripts[id] = record;
    await this.externalCommit(db, { id, entry: { path, diskHash: hash, invalid: false }, verifyHash: hash });
  }

  /** Deactivate an invalid file while retaining last-good source/values and the intended enabled preference. @param {string} id Existing ID. @param {string} path Path. @param {string|null} hash Observed byte hash. @returns {Promise<void>} Deactivation. @throws {Error} Persistence failure. */
  async invalidateFile(id, path, hash) {
    const record = this.store.record(id, true), old = this.state.files[id];
    if (old.invalid && old.diskHash === hash && !record.enabled) return;
    const db = structuredClone(this.store.db);
    if (record.enabled) Object.assign(db.scripts[id], { enabled: false, revision: record.revision + 1, capability: capability(), updatedAt: new Date().toISOString() });
    await this.externalCommit(db, { id, entry: { path, diskHash: hash, invalid: true, resumeEnabled: old.invalid ? old.resumeEnabled : record.enabled } });
  }

  /** Poll/adopt files and mark deletion or invalid edits without overwriting disk content. @returns {Promise<void>} Reconciled state. @throws {Error} Unrecoverable scan/IO failure. */
  async scanInternal() {
    const previousErrors = JSON.stringify(this.errors);
    let instructionsError;
    try { await installWorkspaceInstructions(this.home, { sourcePath: this.instructionsSource }); }
    catch (error) { instructionsError = { path: 'AGENTS.md', code: 'INSTRUCTIONS_SYNC_FAILED', message: 'Workspace instructions: ' + error.message, cause: error.code || 'IO_ERROR' }; }
    const scan = await this.filesOnDisk(), errors = [...scan.diagnostics];
    const mappings = new Map(Object.entries(this.state.files).map(([id, entry]) => [pathKey(entry.path), id]));
    for (const [key, path] of scan.files) {
      let id = mappings.get(key);
      let bytes;
      try {
        bytes = await readBytes(ownedPath(this.scriptsDirectory, path), MAX_SOURCE_BYTES);
        if (!bytes) continue;
        const text = decode(bytes);
        if (!/\/\/\s*==UserScript==/.test(text) && !id) continue;
        if (!id) {
          const metadata = parseMetadata(text);
          // A unique metadata identity with an absent old path is a move, not a competing duplicate.
          const candidates = Object.entries(this.state.files).filter(([candidateId, entry]) => {
            const record = this.store.db.scripts[candidateId];
            const unsafe = scan.unsafe.some(prefix => !prefix || pathKey(entry.path) === pathKey(prefix) || pathKey(entry.path).startsWith(pathKey(prefix) + '/'));
            return !unsafe && !scan.files.has(pathKey(entry.path)) && record.metadata.name === metadata.name && record.metadata.namespace === metadata.namespace;
          });
          if (candidates.length === 1) id = candidates[0][0];
        }
        await this.adoptFile(path, bytes, id);
      } catch (error) {
        errors.push({ path, code: error.code || 'INVALID_FILE', message: error.message });
        if (id) try { await this.invalidateFile(id, path, bytes ? digest(bytes) : null); } catch (failure) { errors.push({ path, code: failure.code || 'IO_ERROR', message: failure.message }); }
      }
    }
    for (const [id, entry] of Object.entries(this.state.files)) {
      if (scan.files.has(pathKey(entry.path))) continue;
      const unsafe = scan.unsafe.some(prefix => !prefix || pathKey(entry.path) === pathKey(prefix) || pathKey(entry.path).startsWith(pathKey(prefix) + '/'));
      if (unsafe) { await this.invalidateFile(id, entry.path, null); continue; }
      const record = this.store.record(id, true);
      if (record.deletedAt && entry.diskHash === null) continue;
      const db = structuredClone(this.store.db), now = new Date().toISOString();
      if (!record.deletedAt) Object.assign(db.scripts[id], { deletedAt: now, revision: record.revision + 1, updatedAt: now, capability: capability() });
      await this.externalCommit(db, { id, entry: { ...entry, diskHash: null } });
    }
    if (instructionsError) errors.push(instructionsError);
    this.errors = errors.slice(-100);
    await this.syncHistory();
    if (JSON.stringify(this.errors) !== previousErrors) {
      for (const listener of this.rawListeners('diagnostic')) try { listener.call(this, this.status()); } catch {}
    }
  }

  /** Explicitly scan now, useful to local tools/tests. @returns {Promise<void>} Completed scan. @throws {Error} Closed/start/scan error. */
  async scan() { await this.start(); if (this.closed) throw fault('CLOSED', 'The file library is closed.'); return this.enqueue(() => this.scanInternal()); }

  /** Adopt a previous extension cache only into an empty library, preserving its identities/revisions. @param {object[]} scripts Full public records. @returns {Promise<object>} Adopted count. @throws {Error} Conflict or invalid records. */
  async adoptCache(scripts) {
    requireValid(Array.isArray(scripts) && scripts.length <= MAX_SCRIPTS, 'Expected at most 500 cached scripts.');
    if (Object.keys(this.store.db.scripts).length) throw fault('CONFLICT', 'The host library is not empty; the previous profile cache was not overwritten.');
    this.context.importFilenames = new Map();
    for (const script of scripts) {
      requireValid(object(script), 'Invalid cached script.');
      if (script.filename !== undefined) this.context.importFilenames.set(script.source, this.validateFilename(script.filename));
    }
    const overlays = await this.importWorkspaceFiles(scripts);
    if (overlays.size) this.context.workspaceOverlays = overlays;
    const db = { schema: 1, scripts: {} };
    for (const script of scripts) {
      requireValid(object(script) && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(script.id) && !Object.hasOwn(db.scripts, script.id) &&
        Number.isSafeInteger(script.revision) && script.revision >= 1 && Number.isSafeInteger(script.valuesRevision) && script.valuesRevision >= 0 && typeof script.enabled === 'boolean', 'Invalid cached script identity or revision.');
      const prepared = await this.prepareEntry(script.source), record = this.store._newRecord(script.source, prepared, script.enabled, valueObject(script.values));
      if (script.executionHash !== prepared.executionHash) throw fault('ADOPTION_CONFLICT', 'Cached execution bytes differ from current workspace compilation; export and import the backup explicitly instead.');
      this.store._unique(db, prepared.metadata);
      Object.assign(record, { id: script.id, revision: script.revision, valuesRevision: script.valuesRevision,
        createdAt: script.createdAt || record.createdAt, updatedAt: script.updatedAt || record.updatedAt,
        deletedAt: script.deletedAt ? String(script.deletedAt) : null });
      db.scripts[record.id] = record;
    }
    if (scripts.length) await this.store._enqueue(() => this.store._commit(db));
    return { adopted: scripts.length };
  }

  /**
   * Execute management or capability-checked value patch actions against authoritative files/state.
   * @param {string} action Existing scripts.* action, values.change or private library.adopt.
   * @param {object} [params={}] Action parameters.
   * @param {object} [options={}] Optional contextId tag for a durable change event.
   * @returns {Promise<object>} Existing ScriptStore response shape.
   * @throws {Error} Conflict, validation, filesystem or closed errors.
   */
  async request(action, params = {}, options = {}) {
    const historyFailures = this.history.failures;
    await this.start(); if (this.closed) throw fault('CLOSED', 'The file library is closed.');
    requireValid(object(params), 'Library parameters must be an object.');
    params = structuredClone(params);
    return this.enqueue(async () => {
      if (this.recoveryError) throw this.recoveryError;
      await this.scanInternal();
      const generation = this.state.generation, contextId = params.contextId || options.contextId;
      this.context = { contextId, action };
      this.persistenceError = null;
      try {
        let result;
        if (action.startsWith('history.')) {
          // The pre-request scan already tries Git. Do not turn one failed 15s
          // attempt into repeated timeouts; a later request or poll can retry.
          if (this.history.failures === historyFailures) await this.syncHistory('Recovered saved sources', true);
          if (action === 'history.status') return this.history.status();
          const current = this.store.record(params.id, true);
          if (action === 'history.list') return this.history.list(params.id, params.limit);
          if (action === 'history.get') return this.history.get(params.id, params.commit);
          if (action === 'history.diff') return { id: params.id, commit: params.commit, currentRevision: current.revision, currentSourceHash: current.sourceHash, diff: await this.history.diff(params.id, params.commit), ...this.history.status() };
          requireValid(action === 'history.restore', 'Unknown history action.');
          requireValid(!current.deletedAt, 'Restore this script from Trash before rolling back its source.');
          checkRevision(params.expectedRevision, current.revision);
          const historical = await this.history.get(params.id, params.commit);
          this.context.action = 'Restore source from ' + params.commit.slice(0, 12);
          result = await this.store.dispatch('scripts.update', { id: params.id, source: historical.source, expectedRevision: params.expectedRevision });
          if (historical.localFiles || current.localFiles) Object.assign(result, { restoreScope: 'entry-source', dependencies: 'current-workspace' });
        }
        else if (action === 'scripts.rename') result = await this.rename(params);
        else if (action === 'scripts.restore') result = await this.restore(params);
        else if (action === 'scripts.toggle' && params.enabled === false && this.state.files[params.id]?.invalid) result = await this.disableInvalid(params);
        else if (action === 'scripts.update' && this.state.files[params.id]?.invalid && this.state.files[params.id].diskHash === this.store.db.scripts[params.id]?.sourceHash) result = await this.repairDependencies(params);
        else if (action === 'scripts.import' || action === 'scripts.restoreBackup') {
          requireValid(object(params.backup) && Array.isArray(params.backup.scripts), 'Unsupported ScriptMCP backup format.');
          const targets = action === 'scripts.restoreBackup' ? params.targets : [];
          if (action === 'scripts.restoreBackup') {
            requireValid(Array.isArray(targets) && targets.length > 0 && targets.length === params.backup.scripts.length &&
              targets.length <= MAX_SCRIPTS, 'Select one restore choice per entry.');
            this.context.restoreIds = new Set();
            for (const [i, target] of targets.entries()) {
              if (target === null) continue;
              requireValid(object(target), 'Invalid backup target.');
              const current = this.store.record(target.id, true), file = this.state.files[current.id];
              checkRevision(target.revision, current.revision);
              checkRevision(target.valuesRevision, current.valuesRevision);
              const filename = params.backup.scripts[i]?.filename;
              requireValid(!file.invalid && (filename === undefined || filename === file.path),
                'The selected script is invalid or has a different filename. Review it before restoring.');
              this.context.restoreIds.add(current.id);
            }
          }
          this.context.importFilenames = new Map();
          const scripts = params.backup.scripts.map(entry => {
            requireValid(object(entry), 'Invalid backup script.');
            if (entry.filename !== undefined) this.context.importFilenames.set(entry.source, this.validateFilename(entry.filename));
            const { filename, localFiles, ...script } = entry; return script;
          });
          const overlays = await this.importWorkspaceFiles(params.backup.scripts);
          if (overlays.size) this.context.workspaceOverlays = overlays;
          result = await this.store._import({ ...params.backup, scripts }, targets);
        }
        else if (action === 'library.adopt') result = await this.adoptCache(params.scripts);
        else if (action === 'values.change') result = await this.store.changeValues(params.id, params.patch, params.remove || [], contextId, () => {
          const record = this.store.record(params.id);
          if (!record.enabled) throw fault('FORBIDDEN', 'This script is disabled.');
          if (params.expectedSourceRevision !== undefined) checkRevision(params.expectedSourceRevision, record.revision);
        });
        else {
          if (action === 'scripts.create' && params.filename !== undefined) this.context.createFilename = this.validateFilename(params.filename);
          if ((action === 'scripts.toggle' && params.enabled || action === 'scripts.restore') && this.state.files[params.id]?.invalid) throw fault('CONFLICT', 'Repair the invalid source file before enabling it.');
          result = await this.store.dispatch(action, params);
        }
        if (action === 'scripts.export') {
          const records = new Map(Object.values(this.store.db.scripts).map(record => [record.source, record]));
          result = { ...result, scripts: result.scripts.map(script => {
            const record = records.get(script.source);
            return { ...script, filename: this.state.files[record.id].path, ...(record.localFiles ? { localFiles: structuredClone(record.localFiles) } : {}) };
          }) };
        }
        this.changed(generation, contextId);
        return result.script ? { ...this.withFilePaths(result), history: this.history.status() } : this.withFilePaths(result);
      } catch (error) { const failure = this.persistenceError || error; this.recordSystemError(failure); throw failure; }
      finally { this.context = null; }
    });
  }

  /** Add file locations to script projections without touching backup entries or values. @param {object} result Public store result. @returns {object} Result with optional filePath. */
  withFilePaths(result) {
    const add = script => ({ ...script, filename: this.state.files[script.id].path, filePath: ownedPath(this.scriptsDirectory, this.state.files[script.id].path) });
    if (result.script) return { ...result, script: add(result.script) };
    if (result.scripts && !result.format) return { ...result, scripts: result.scripts.map(add) };
    return result;
  }

  /** Read a coherent, secret-free full snapshot for extension replicas. @returns {Promise<object>} Generation and full public scripts including trash. @throws {Error} Start/read failure. */
  async snapshot() {
    await this.start(); await this.tail;
    return { generation: this.state.generation, scripts: Object.values(this.store.db.scripts).map(record => ({
      ...this.store.publicScript(record, true), filename: this.state.files[record.id].path, filePath: ownedPath(this.scriptsDirectory, this.state.files[record.id].path),
      ...(record.executionHash ? { executionHash: record.executionHash, metadata: structuredClone(record.metadata), requires: structuredClone(record.requires), resources: structuredClone(record.resources),
        localFiles: structuredClone(record.localFiles || []), ...(record.compiledSource !== undefined ? { compiledSource: record.compiledSource } : {}) } : {})
    })) };
  }

  /** Read current health without filesystem effects. @returns {object} Location/generation/diagnostics. */
  status() { return { directory: this.home, scriptsDirectory: this.scriptsDirectory, generation: this.state?.generation ?? 0,
    running: Boolean(this.store) && !this.closed, errors: structuredClone(this.errors), warnings: [...this.warnings].slice(-100), history: this.history.status() }; }

  /** Stop polling, drain accepted work and release this instance's lock. @returns {Promise<void>} Closed library. @throws {Error} Lock cleanup failure. */
  async close() { if (this.closed) return; this.closed = true; clearInterval(this.timer); await this.startPromise?.catch(() => {}); clearInterval(this.timer); await this.tail; await this.releaseLock(); }
}
