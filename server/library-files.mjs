/** Filesystem boundary and recoverable transactions for the authoritative ScriptMCP library. */
import * as fs from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, isAbsolute, parse, relative, resolve, sep } from 'node:path';
import { BUDGET_CEILINGS, fault, requireValid } from '../extension/lib/common.js';

/** Hash exact bytes. @param {Buffer|string} bytes Input. @returns {string} SHA-256 hex. */
export function digest(bytes) { return createHash('sha256').update(bytes).digest('hex'); }

/** Read lstat without following links; absence is explicit. @param {string} path Path. @param {object} [options] Native stat options; bigint preserves exact file identity. @returns {Promise<object|null>} Metadata. @throws {Error} Other IO errors. */
export async function stat(path, options) { try { return await fs.lstat(path, options); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } }

/**
 * How many times noLinks resolves one component whose resolution failed for another reason than absence (EPERM,
 * EBADF) or led elsewhere, before it trusts that answer. A name that another process is deleting at that moment
 * resolves wrongly for a few milliseconds only.
 */
const RESOLVE_ATTEMPTS = 3;

/**
 * Whether a resolved path is NTFS's holding folder for deleted files. A file deleted with POSIX semantics (Node's
 * unlink on Windows) while some handle to it is still open moves to `<volume>\$Extend\$Deleted\<id>` until that
 * handle closes, and realpath's own handle is such a handle; measured 2026-12-16 on Windows 11 with another process
 * creating and deleting one name in a tight loop: 1,448 resolutions answered `C:\$Extend\$Deleted\<hex>` and no other
 * diverging path. No link, junction or mount point can resolve into that internal folder, so it only ever means
 * "deleted while being resolved".
 * @param {string} real A path returned by fs.realpath.
 * @returns {boolean} True on Windows when the path lies in its volume's `$Extend\$Deleted` folder.
 */
function deletedInPassing(real) {
  if (process.platform !== 'win32') return false;
  return real.toLowerCase().startsWith((parse(real).root + '$Extend\\$Deleted\\').toLowerCase());
}

/**
 * Refuse links/junctions in every existing component, including the supplied home.
 * A component that another process deletes while this check resolves it (a lock owner releasing its lock file) counts
 * as absent, exactly as if lstat had not found it: a vanished file is not a link, and the caller's next exclusive
 * create or read decides what happens. On Windows such a deletion shows up as realpath answering ENOENT or a path in
 * `$Extend\$Deleted` (both mean absent at once), or EPERM (delete pending) and EBADF, which are looked at again up to
 * RESOLVE_ATTEMPTS times together with any other diverging resolution: a name that is gone by then is absent, and only
 * a name that keeps failing or resolving elsewhere gets the verdict. Before this, "two processes re-read after
 * contention" failed in up to half of its runs. The check stays a snapshot; callers that create files rely on `wx`
 * opens, not on it.
 * @param {string} path Absolute path.
 * @param {boolean} [allowMissing=false] Permit an absent suffix (the function then returns at the first absent component).
 * @returns {Promise<void>} Resolves when every existing component is an ordinary, non-linked entry.
 * @throws {Error} UNSAFE_PATH for a symbolic link, junction or a component that keeps resolving elsewhere; NOT_FOUND
 * for an absent component when allowMissing is false; the last realpath error (with its `path`) when resolving a
 * present name keeps failing; any other filesystem error unchanged.
 */
export async function noLinks(path, allowMissing = false) {
  const absolute = resolve(path), root = parse(absolute).root;
  let current = root;
  for (const part of relative(root, absolute).split(sep).filter(Boolean)) {
    current = resolve(current, part);
    for (let attempt = 1; ; attempt++) {
      const item = await stat(current);
      if (!item) { if (allowMissing) return; throw fault('NOT_FOUND', `Path is missing: ${current}`); }
      if (item.isSymbolicLink()) throw fault('UNSAFE_PATH', `Symbolic links and junctions are not permitted: ${current}`);
      let real = null, failure = null;
      try { real = await fs.realpath(current); } catch (error) { failure = error; }
      if (real !== null && (process.platform === 'win32' ? real.toLowerCase() : real) === (process.platform === 'win32' ? current.toLowerCase() : current)) break;
      // Gone by the time realpath opened it, or deleted while realpath held it: absent, as when lstat finds nothing.
      if (failure?.code === 'ENOENT' || real !== null && deletedInPassing(real)) { if (allowMissing) return; throw fault('NOT_FOUND', `Path is missing: ${current}`); }
      // Any other failure or divergence: possibly a deletion still in progress. The next lstat decides: gone is absent.
      if (attempt < RESOLVE_ATTEMPTS) continue;
      if (failure) throw failure;
      throw fault('UNSAFE_PATH', `Path resolves elsewhere: ${current}`);
    }
  }
}

/** Resolve a stored relative path without allowing escape, Windows device syntax or alternate streams. @param {string} root Owned directory. @param {string} name POSIX-relative path. @returns {string} Absolute path. @throws {Error} Unsafe name. */
export function ownedPath(root, name) {
  requireValid(typeof name === 'string' && name.length > 0 && !/[\\<>:"|?*\x00-\x1f]/.test(name) &&
    !isAbsolute(name) && name.split('/').every(part => part && part.length <= 255 && part !== '.' && part !== '..' && !/[. ]$/.test(part) &&
      !/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)$/i.test(part.split('.')[0].trimEnd())), 'Unsafe library path.');
  const path = resolve(root, ...name.split('/')), part = relative(root, path);
  requireValid(part && !isAbsolute(part) && part !== '..' && !part.startsWith('..' + sep), 'Library path escapes its directory.');
  return path;
}

/**
 * Read an ordinary bounded file, preserving exact bytes.
 * A file deleted between the size check and the read (a lock released by its owner) answers null, the same as a file
 * that was never there, so lock loops retry instead of failing with a raw ENOENT.
 * @param {string} path Path.
 * @param {number} [limit=536870912] Byte limit (512 MiB; the library passes budgets().databaseBytes plus slack).
 * @returns {Promise<Buffer|null>} The bytes, or null when the file is absent.
 * @throws {Error} UNSAFE_PATH for links; VALIDATION_ERROR for a non-file or a file over the limit; other IO errors.
 */
export async function readBytes(path, limit = 512 * 1024 * 1024) {
  await noLinks(path, true);
  const item = await stat(path);
  if (!item) return null;
  requireValid(item.isFile(), `Expected an ordinary file: ${path}`);
  requireValid(item.size <= limit, `File exceeds its ${limit}-byte limit: ${path}`);
  let bytes;
  // Vanished after stat: absence, as documented above.
  try { bytes = await fs.readFile(path); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  requireValid(bytes.length <= limit, `File grew beyond its byte limit: ${path}`);
  return bytes;
}

/** Write and flush a new file without replacing anything. @param {string} path Absent path. @param {Buffer|string} bytes Bytes. @returns {Promise<void>} Durable file. @throws {Error} Unsafe path/IO/collision. */
async function fresh(path, bytes) {
  await noLinks(path, true);
  const file = await fs.open(path, 'wx', 0o600);
  try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
}

/** Atomically replace a small owned state file using a flushed sibling. @param {string} path Target. @param {Buffer|string} bytes New content. @returns {Promise<void>} Replacement. @throws {Error} Unsafe path/IO. */
export async function atomicWrite(path, bytes) {
  await noLinks(path, true);
  const temporary = resolve(dirname(path), `.scriptmcp-${randomUUID()}.tmp`);
  await fresh(temporary, bytes);
  try { await noLinks(path, true); await fs.rename(temporary, path); }
  finally { if (await stat(temporary)) { await noLinks(temporary); await fs.unlink(temporary); } }
}

/** Ensure a directory chain contains no links before and after creation. @param {string} path Directory. @returns {Promise<void>} Ready directory. @throws {Error} Unsafe path/IO. */
export async function directory(path) { await noLinks(path, true); await fs.mkdir(path, { recursive: true }); await noLinks(path); }

/** Recoverable source-file/state transaction manager. */
export class FileTransactions {
  /** @param {string} home Library home. @param {string} scripts Source directory. */
  constructor(home, scripts) { this.home = home; this.scripts = scripts; this.statePath = resolve(home, 'library-state.json'); this.journalPath = resolve(home, '.library-transaction.json'); }

  /** Publish the next state atomically; separated to exercise disk failures in isolated tests. @param {string} bytes Serialized state. @returns {Promise<void>} Durable state. @throws {Error} Filesystem failure. */
  async writeState(bytes) { await atomicWrite(this.statePath, bytes); }

  /** Validate a transaction loaded from disk before using any path it contains. @param {object} journal Journal. @returns {void} @throws {Error} Malformed journal. */
  validate(journal) {
    requireValid([1, 2].includes(journal?.schema) && /^[a-f0-9-]{36}$/.test(journal.id) && Array.isArray(journal.operations) &&
      typeof journal.beforeState === 'string' && typeof journal.afterState === 'string' &&
      (journal.phase === undefined || journal.phase === 'rolled-back'), 'Malformed library recovery journal.');
    for (const operation of journal.operations) {
      ownedPath(this.scripts, operation.path);
      requireValid((operation.before === null || typeof operation.before === 'string') && (operation.after === null || typeof operation.after === 'string'), 'Malformed transaction source data.');
    }
  }

  /** Resolve one generated backup path. @param {object} journal Transaction. @param {number} index Entry index. @returns {string} Owned backup file. */
  backup(journal, index) { return ownedPath(this.home, `.transactions/${journal.id}/${index}.before`); }

  /** Resolve a retained staging link proving ownership of newly published bytes. @param {object} journal Transaction. @param {number} index Entry. @returns {string} Staging path. */
  staged(journal, index) { return ownedPath(this.home, `.transactions/${journal.id}/${index}.after`); }

  /** Restore a prepared transaction without overwriting a concurrent external file. @param {object} journal Journal. @returns {Promise<void>} Rollback. @throws {Error} RECOVERY_REQUIRED on external conflicts. */
  async rollback(journal) {
    this.validate(journal);
    const failures = [];
    for (let index = journal.operations.length - 1; index >= 0; index--) {
      try {
      const operation = journal.operations[index], path = ownedPath(this.scripts, operation.path);
      const before = operation.before === null ? null : Buffer.from(operation.before, 'base64');
      const after = operation.after === null ? null : Buffer.from(operation.after, 'base64');
      const backup = await readBytes(this.backup(journal, index));
      let current = await readBytes(path);
      const stage = journal.schema === 2 ? await stat(this.staged(journal, index), { bigint: true }) : null, target = current && await stat(path, { bigint: true });
      const owned = journal.schema === 1 || stage && target && stage.dev === target.dev && stage.ino === target.ino;
      if (current && after && owned && digest(current) === digest(after)) { await noLinks(path); await fs.unlink(path); current = null; }
      if (!current && before) {
        await directory(dirname(path));
        // The moved file may contain a concurrent editor's newer bytes; preserve those rather than the journal copy.
        if (journal.schema === 2 && backup) await fs.link(this.backup(journal, index), path);
        else {
          const bytes = backup ?? before, temporary = resolve(dirname(path), `.scriptmcp-${randomUUID()}.tmp`);
          await fresh(temporary, bytes);
          try { await fs.link(temporary, path); } finally { await fs.unlink(temporary); }
        }
      } else if (current && (!before || digest(current) !== digest(before))) {
        // Recovery may repeat after rollback restored the original but cleanup
        // was interrupted. A case-only destination aliases that restored source
        // on Windows. Its retained backup proves ownership without trusting
        // matching bytes from an independently created destination.
        let restoredAlias = false;
        if (journal.schema === 2 && !before && target) for (let prior = 0; prior < index; prior++) {
          const original = journal.operations[prior];
          if (original.before === null || original.path === operation.path || original.path.toLowerCase() !== operation.path.toLowerCase()) continue;
          const restored = await stat(ownedPath(this.scripts, original.path), { bigint: true }), retained = await stat(this.backup(journal, prior), { bigint: true });
          if (restored && retained && target.dev === restored.dev && target.ino === restored.ino && target.dev === retained.dev && target.ino === retained.ino) { restoredAlias = true; break; }
        }
        if (!restoredAlias) throw fault('RECOVERY_REQUIRED', `External changes prevent safe rollback; preserved files and journal for ${operation.path}.`);
      }
      } catch (error) { failures.push(error.message); }
    }
    if (failures.length) throw fault('RECOVERY_REQUIRED', failures.join(' '));
    await atomicWrite(this.statePath, journal.beforeState);
    // Cleanup deletes the hardlinks that prove rollback ownership. Persist its
    // completed phase first so a restart after partial cleanup never replays
    // source mutations after their witnesses have already been removed.
    if (journal.schema === 2) {
      await atomicWrite(this.journalPath, JSON.stringify({ ...journal, phase: 'rolled-back' }));
      journal.phase = 'rolled-back';
    }
  }

  /** Remove only generated files whose content is understood; preserve edited backups. @param {object} journal Journal. @returns {Promise<string[]>} Cleanup warnings. @throws {Error} Unsafe paths/IO. */
  async cleanup(journal) {
    const warnings = [];
    for (let index = 0; index < journal.operations.length; index++) {
      const backup = this.backup(journal, index), bytes = await readBytes(backup);
      const expected = journal.operations[index].before;
      if (bytes) {
        if (expected !== null && digest(bytes) === digest(Buffer.from(expected, 'base64'))) await fs.unlink(backup);
        else warnings.push(`Preserved a concurrently edited backup: ${backup}`);
      }
      if (journal.schema === 2) {
        const stage = this.staged(journal, index), staged = await readBytes(stage), after = journal.operations[index].after;
        if (staged) {
          if (after !== null && digest(staged) === digest(Buffer.from(after, 'base64'))) await fs.unlink(stage);
          else warnings.push(`Preserved a concurrently edited staging file: ${stage}`);
        }
      }
    }
    const transactionDirectory = ownedPath(this.home, `.transactions/${journal.id}`);
    if (await stat(transactionDirectory)) { await noLinks(transactionDirectory); await fs.rmdir(transactionDirectory).catch(error => { if (error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST') throw error; }); }
    await noLinks(this.journalPath);
    await fs.unlink(this.journalPath);
    return warnings;
  }

  /** Resolve an interrupted transaction before loading library state. @returns {Promise<string[]>} Preserved-backup warnings. @throws {Error} Unsafe/corrupt or conflicting recovery. */
  async recover() {
    const bytes = await readBytes(this.journalPath);
    if (!bytes) return [];
    const journal = JSON.parse(bytes.toString('utf8')); this.validate(journal);
    const current = await readBytes(this.statePath);
    if (journal.phase === 'rolled-back') {
      if (!current || digest(current) !== digest(journal.beforeState)) throw fault('RECOVERY_REQUIRED', 'Library state changed after rollback; recovery journal was preserved.');
      return this.cleanup(journal);
    }
    if (!current || digest(current) !== digest(journal.afterState)) {
      if (current && digest(current) !== digest(journal.beforeState)) throw fault('RECOVERY_REQUIRED', 'Library state changed outside an interrupted transaction; recovery journal was preserved.');
      await this.rollback(journal);
    }
    return this.cleanup(journal);
  }

  /**
   * Persist exact sources and state with compare-before-replace and crash recovery.
   * @param {object} before Previous state.
   * @param {object} after Next state.
   * @param {{path:string,before:Buffer|null,after:Buffer|null}[]} operations File changes.
   * @returns {Promise<string[]>} Non-destructive cleanup warnings.
   * @throws {Error} CONFLICT/IO; RECOVERY_REQUIRED if rollback meets external edits.
   */
  async commit(before, after, operations) {
    const beforeState = JSON.stringify(before), afterState = JSON.stringify(after);
    const actualState = await readBytes(this.statePath);
    requireValid(actualState && digest(actualState) === digest(beforeState), 'Library state changed outside this process.');
    if (await stat(this.journalPath)) throw fault('RECOVERY_REQUIRED', 'An unresolved library transaction must be recovered before writing.');
    const journal = { schema: 2, id: randomUUID(), beforeState, afterState, operations: operations.map(operation => ({
      path: operation.path, before: operation.before?.toString('base64') ?? null, after: operation.after?.toString('base64') ?? null
    })) };
    const encoded = JSON.stringify(journal);
    // Two full copies of the state live in this one string; past about 460 MiB a JavaScript engine cannot hold it.
    requireValid(Buffer.byteLength(encoded) <= 460 * 1024 * 1024, 'Transaction exceeds the recovery-journal limit: two copies of the library database must fit one JavaScript string.');
    await directory(ownedPath(this.home, `.transactions/${journal.id}`));
    await fresh(this.journalPath, encoded);
    try {
      for (let index = 0; index < operations.length; index++) {
        const operation = operations[index], path = ownedPath(this.scripts, operation.path);
        await directory(dirname(path));
        const current = await readBytes(path, Math.max(BUDGET_CEILINGS.sourceBytes, BUDGET_CEILINGS.dependencyBytes));
        if ((current === null) !== (operation.before === null) || current && digest(current) !== digest(operation.before)) throw fault('CONFLICT', `File changed before replacement: ${operation.path}`);
        if (current) {
          const backup = this.backup(journal, index);
          await noLinks(path); await fs.rename(path, backup);
          if (digest(await readBytes(backup)) !== digest(operation.before)) throw fault('CONFLICT', `File changed during replacement: ${operation.path}`);
        }
        if (operation.after) {
          const temporary = this.staged(journal, index);
          await fresh(temporary, operation.after);
          await noLinks(path, true); await fs.link(temporary, path);
        }
      }
      const key = name => process.platform === 'win32' ? name.toLowerCase() : name;
      const finalOperations = new Map(operations.map((operation, index) => [key(operation.path), index]));
      for (let index = 0; index < operations.length; index++) {
        const operation = operations[index];
        // A case-only rename removes then recreates one Windows path. Validate
        // its final operation, while still checking every moved-file backup.
        if (finalOperations.get(key(operation.path)) === index) {
          const current = await readBytes(ownedPath(this.scripts, operation.path));
          if ((current === null) !== (operation.after === null) || current && digest(current) !== digest(operation.after)) throw fault('CONFLICT', `File changed before commit: ${operation.path}`);
        }
        const backup = await readBytes(this.backup(journal, index));
        if (backup && digest(backup) !== digest(operation.before)) throw fault('CONFLICT', `An editor changed the moved file: ${operation.path}`);
      }
      await this.writeState(afterState);
    } catch (error) {
      try { await this.rollback(journal); await this.cleanup(journal); }
      catch (rollbackError) { throw fault('RECOVERY_REQUIRED', `Transaction failed and safe rollback needs inspection: ${rollbackError.message}`, { cause: error.code || 'IO_ERROR' }); }
      throw error;
    }
    // Once state is committed, cleanup failure must not be reported as an uncommitted mutation.
    try { return await this.cleanup(journal); }
    catch (error) { return [`Transaction committed; cleanup remains pending: ${error.message}`]; }
  }
}
