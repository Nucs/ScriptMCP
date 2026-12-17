/** Install the package's exact workspace instructions without discarding an existing local copy. */
import * as fs from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { fault, requireValid } from '../extension/lib/common.js';
import { atomicWrite, digest, directory, noLinks, readBytes } from './library-files.mjs';

const SOURCE = fileURLToPath(new URL('../AGENTS.md', import.meta.url));
const MAX_BYTES = 1024 * 1024;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Only an intact PID/token record with a demonstrably absent process is reclaimable. */
function deadOwner(bytes) {
  let owner;
  try { owner = bytes && JSON.parse(bytes.toString('utf8')); } catch { return false; }
  if (!Number.isSafeInteger(owner?.pid) || owner.pid <= 0 || typeof owner.token !== 'string' || !owner.token.length) return false;
  try { process.kill(owner.pid, 0); return false; } catch (error) { return error.code === 'ESRCH'; }
}

/**
 * Whether a filesystem error is another process's create or delete of a lock file in passing, not a lasting failure.
 * Shapes seen while processes poll the same lock (measured on Windows 11 with the "two processes re-read after
 * contention" test, which failed about one run in four, then one in two once only the first shape was handled):
 * the file vanished between two of our steps (ENOENT), Windows still holds it as "delete pending" and refuses to
 * open it (ERROR_ACCESS_DENIED from STATUS_DELETE_PENDING, which Node reports as EPERM; EACCES and EBUSY are its
 * neighbours), or the handle of a resolution in progress lost its file (EBADF). noLinks already looks again at a name
 * it could not resolve; this covers the steps after it (lstat, the exclusive open, the read). Only errors about the
 * lock or guard file itself qualify: the same codes on the home folder or any other path stay fatal.
 * @param {unknown} error A caught failure.
 * @param {string[]} paths The lock and guard paths, exactly as passed to the filesystem calls.
 * @returns {boolean} True when waiting and trying again is the right answer.
 */
function contended(error, paths) {
  if (!error || typeof error !== 'object' || !paths.includes(error.path)) return false;
  return error.code === 'ENOENT' || process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY', 'EBADF'].includes(error.code);
}

/**
 * Serialize host/release mutations with a bounded, per-home lock independent of the library lock.
 * A held lock, a lock file that another process creates or deletes between two of this loop's steps, and a reclaim in
 * progress all mean "wait and look again" until timeoutMs; a dead owner's intact record is reclaimed under a guard.
 * @param {string} home ScriptMCP home (absolute); the lock is `.instructions-lock.json` in it.
 * @param {number} timeoutMs How long to keep trying, in milliseconds.
 * @returns {Promise<() => Promise<void>>} The release function: it closes the handle and deletes the lock only while
 * the file still holds this owner's token.
 * @throws {Error} INSTRUCTIONS_LOCK_TIMEOUT when the deadline passes (its details name the last passing filesystem
 * error, if one was seen); UNSAFE_PATH for links; any other filesystem error at once.
 */
async function lockInstructions(home, timeoutMs) {
  await directory(home);
  const path = resolve(home, '.instructions-lock.json'), token = randomUUID(), deadline = Date.now() + timeoutMs;
  const guardPath = resolve(home, '.instructions-reclaim.json'), body = JSON.stringify({ pid: process.pid, token });
  let passing = null;
  for (;;) {
    try {
      await noLinks(path, true);
      let handle;
      try { handle = await fs.open(path, 'wx', 0o600); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      if (handle) {
        try { await handle.writeFile(body); await handle.sync(); }
        catch (error) { await handle.close(); await fs.unlink(path); throw error; }
        return async () => {
          await handle.close();
          const current = await readBytes(path, 4096);
          if (current?.toString('utf8') === body) await fs.unlink(path);
        };
      }
      const previous = await readBytes(path, 4096);
      if (deadOwner(previous)) {
        // Reclaimers must serialize their check/unlink pair; otherwise a delayed
        // unlink can remove a new live owner's lock. An orphaned guard fails closed.
        let guard;
        await noLinks(guardPath, true);
        try { guard = await fs.open(guardPath, 'wx', 0o600); }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
        if (guard) {
          let reclaimed = false;
          try {
            await guard.writeFile(body); await guard.sync();
            const current = await readBytes(path, 4096);
            if (deadOwner(current)) { await fs.unlink(path); reclaimed = true; }
          } finally {
            await guard.close();
            const current = await readBytes(guardPath, 4096);
            if (current?.toString('utf8') === body) await fs.unlink(guardPath);
          }
          if (reclaimed) continue;
        }
      }
    } catch (error) {
      // Another process creating or deleting the lock between two of our steps: the same as a held lock (wait below).
      // Our own handle is never held here: a failure after `wx` succeeded closed and deleted it before rethrowing.
      if (!contended(error, [path, guardPath])) throw error;
      passing = { code: error.code, path: error.path };
    }
    if (Date.now() >= deadline) throw fault('INSTRUCTIONS_LOCK_TIMEOUT', 'Workspace-instructions locking timed out: an owner, unreadable record or interrupted reclaim guard remains.', passing ? { lastFilesystemError: passing } : undefined);
    await pause(Math.min(25, Math.max(1, deadline - Date.now())));
  }
}

/** Read valid canonical bytes; a missing or malformed source must never replace the last good copy. */
async function sourceBytes(path) {
  const source = await readBytes(path, MAX_BYTES);
  requireValid(source && source.length > 0, 'The packaged AGENTS.md is missing or empty.');
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(source); }
  catch { throw fault('INVALID_INSTRUCTIONS', 'The packaged AGENTS.md is not valid UTF-8.'); }
  requireValid(text.trim().length > 0 && !text.includes('\0'), 'The packaged AGENTS.md must contain nonempty text without NUL bytes.');
  return source;
}

/** Preserve old bytes once, refusing any unrelated content at their hash-addressed backup path.
 * @param {string} path Backup path. @param {Buffer} bytes Previous instructions. @returns {Promise<void>} Flushed backup.
 * @throws {Error} Unsafe path, conflicting backup or filesystem failure.
 */
async function preserve(path, bytes) {
  await noLinks(path, true);
  let file;
  try { file = await fs.open(path, 'wx', 0o600); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  if (file) {
    try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
  }
  const saved = await readBytes(path, MAX_BYTES);
  if (!saved?.equals(bytes)) throw fault('INSTRUCTIONS_BACKUP_CONFLICT', 'The existing instruction backup differs from its content-addressed filename.');
}

/** Copy the fixed package AGENTS.md into one scripts folder; identical copies never acquire a mutation lock.
 * @param {string} home ScriptMCP home. @param {object} [options] Trusted sourcePath/lockTimeoutMs overrides for isolated tests, never MCP inputs.
 * @returns {Promise<object>} Destination, exact digest, update flag and optional backup path.
 * @throws {Error} Missing/malformed package source, unsafe paths, concurrent edits or filesystem failures.
 */
export async function installWorkspaceInstructions(home, { sourcePath = SOURCE, lockTimeoutMs = 5000 } = {}) {
  requireValid(typeof home === 'string' && home.length > 0, 'A ScriptMCP home is required for workspace instructions.');
  requireValid(typeof sourcePath === 'string' && sourcePath.length > 0 && Number.isSafeInteger(lockTimeoutMs) && lockTimeoutMs >= 1 && lockTimeoutMs <= 30000, 'Invalid trusted instructions options.');
  const scripts = resolve(home, 'scripts'), path = resolve(scripts, 'AGENTS.md');
  const preview = await sourceBytes(sourcePath), installed = await readBytes(path, MAX_BYTES);
  if (installed?.equals(preview)) return { path, sourceHash: digest(preview), updated: false };
  const release = await lockInstructions(resolve(home), lockTimeoutMs);
  try {
    const source = await sourceBytes(sourcePath), sourceHash = digest(source);
    await directory(scripts);
    const previous = await readBytes(path, MAX_BYTES);
    if (previous?.equals(source)) return { path, sourceHash, updated: false };
    let backupPath;
    if (previous !== null) {
      const backups = resolve(home, 'instruction-backups'); await directory(backups);
      backupPath = resolve(backups, `AGENTS.${digest(previous)}.md`);
      await preserve(backupPath, previous);
    }
    const current = await readBytes(path, MAX_BYTES);
    if ((current === null) !== (previous === null) || current && !current.equals(previous)) throw fault('CONFLICT', 'Workspace instructions changed during installation; the current file was preserved.');
    if (!(await sourceBytes(sourcePath)).equals(source)) throw fault('CONFLICT', 'Project instructions changed during installation; synchronization will retry.');
    await atomicWrite(path, source);
    return { path, sourceHash, updated: true, ...(backupPath ? { backupPath } : {}) };
  } finally { await release(); }
}
