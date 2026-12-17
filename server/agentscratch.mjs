/**
 * The agent scratch folder (~/.scriptmcp/agentscratch, 0.10.0): the only place a ScriptMCP call may read or write a
 * file by path, besides reading the scripts folder. This limits what a session can expose to a web page
 * if it follows malicious instructions embedded in page content.
 *
 * Nothing here is versioned or synchronized: the folder is outside the library and its Git history. Files older than
 * seven days are removed by the host, so it never grows without bound. Paths are checked after resolving links:
 * a junction or symbolic link inside the folder cannot point a call at another place.
 */
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rename, rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fault, requireBudget, requireValid } from '../extension/lib/common.js';

/** Folder name inside the ScriptMCP home. */
export const SCRATCH_NAME = 'agentscratch';
/** Files untouched for this long are removed by cleanup(). */
export const SCRATCH_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Comparison key for a path: Windows paths are case-insensitive, so "C:\Users" and "c:\users" must match.
 * @param {string} value Absolute path.
 * @returns {string} Lower-cased on Windows, unchanged elsewhere.
 */
const caseKey = value => process.platform === 'win32' ? value.toLowerCase() : value;

/**
 * Whether child is root or inside it (case-insensitive on Windows).
 * @param {string} root Absolute folder. @param {string} child Absolute path.
 * @returns {boolean} True when child does not escape root.
 */
function inside(root, child) {
  const rel = relative(caseKey(root), caseKey(child));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * Turn a caller path into an absolute, normalized path with no tricks: absolute local paths only, no UNC, no device
 * namespace, no NUL. Forward slashes are accepted on Windows.
 * @param {unknown} path Caller-supplied path.
 * @returns {string} Resolved absolute path.
 * @throws {Error} PATH_NOT_ALLOWED for relative, UNC, device or malformed paths.
 */
function normalizeCallerPath(path) {
  if (typeof path !== 'string' || !path.length || path.length > 4096 || path.includes('\0')) throw fault('PATH_NOT_ALLOWED', 'A file path must be a nonempty absolute path.');
  if (/^[\\/]{2}/.test(path) || /^\\\\[?.]\\/.test(path)) throw fault('PATH_NOT_ALLOWED', 'Network (UNC) and device paths are not allowed.');
  if (!isAbsolute(path)) throw fault('PATH_NOT_ALLOWED', `Use an absolute path inside the agent scratch folder: ${path}`);
  return resolve(path);
}

/** Paths and housekeeping for one host home. */
export class AgentScratch {
  /**
   * @param {object} options Locations and clock.
   * @param {string} options.home ScriptMCP home (the folder holding config.json).
   * @param {() => string|null} options.scriptsDirectory Current scripts folder (read-only access), or null.
   * @param {() => number} [options.clock=Date.now] Time source for cleanup.
   */
  constructor({ home, scriptsDirectory, clock = () => Date.now() }) {
    this.root = join(resolve(home), SCRATCH_NAME); this.scriptsDirectory = scriptsDirectory; this.clock = clock; this.timer = null;
  }

  /**
   * Create the folder and start the periodic cleanup (first run now, then every six hours).
   * @returns {Promise<void>} Resolves once the folder exists.
   * @throws {Error} When the folder cannot be created.
   */
  async start() {
    await mkdir(this.root, { recursive: true });
    void this.cleanup().catch(() => {});
    this.timer = setInterval(() => { void this.cleanup().catch(() => {}); }, 6 * 60 * 60 * 1000); this.timer.unref?.();
  }

  /** Stop the cleanup timer. @returns {void} */
  stop() { clearInterval(this.timer); this.timer = null; }

  /**
   * Check that a resolved path, after following links, still lies inside root.
   * @param {string} root Allowed folder. @param {string} path Resolved path that exists.
   * @returns {Promise<string>} The real path.
   * @throws {Error} PATH_NOT_ALLOWED when a link leads outside root.
   */
  async realInside(root, path) {
    const [realRoot, real] = await Promise.all([realpath(root), realpath(path)]);
    if (!inside(realRoot, real)) throw fault('PATH_NOT_ALLOWED', `A link inside the folder points outside it: ${path}`);
    return real;
  }

  /**
   * Resolve a path a call may read: a file inside agentscratch, or inside the scripts folder.
   * @param {unknown} path Caller path.
   * @returns {Promise<{path: string, size: number, area: 'agentscratch'|'scripts'}>} The checked file.
   * @throws {Error} PATH_NOT_ALLOWED outside both folders or through a link; NOT_FOUND when missing or not a file.
   */
  async readable(path) {
    const resolved = normalizeCallerPath(path), scripts = this.scriptsDirectory?.();
    const area = inside(this.root, resolved) ? 'agentscratch' : scripts && inside(scripts, resolved) ? 'scripts' : null;
    if (!area) throw fault('PATH_NOT_ALLOWED', `Only files inside ${this.root} (or the scripts folder, read-only) may be used by path; copy the file there first: ${path}`);
    let info;
    try { info = await stat(resolved); } catch { throw fault('NOT_FOUND', `File not found: ${path}`); }
    if (!info.isFile()) throw fault('NOT_FOUND', `Not a file: ${path}`);
    const real = await this.realInside(area === 'agentscratch' ? this.root : scripts, resolved);
    return { path: real, size: info.size, area };
  }

  /**
   * Resolve a path a call may write (agentscratch only) and create its parent folders.
   * @param {unknown} path Caller path.
   * @returns {Promise<string>} The checked absolute path (the file may not exist yet).
   * @throws {Error} PATH_NOT_ALLOWED outside agentscratch, through a link, or onto a folder.
   */
  async writable(path) {
    const resolved = normalizeCallerPath(path);
    if (!inside(this.root, resolved) || caseKey(resolved) === caseKey(this.root)) throw fault('PATH_NOT_ALLOWED', `Results can only be written inside ${this.root}: ${path}`);
    await mkdir(dirname(resolved), { recursive: true });
    await this.realInside(this.root, dirname(resolved));
    try {
      const info = await lstat(resolved);
      if (info.isSymbolicLink() || !info.isFile()) throw fault('PATH_NOT_ALLOWED', `Refusing to replace a link or folder: ${path}`);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    return resolved;
  }

  /**
   * Read a checked file as bytes within a budget.
   * @param {unknown} path Caller path.
   * @param {string} [budget='fileBytes'] Budget name that bounds the size.
   * @param {string} [what='The file'] Message subject.
   * @returns {Promise<{bytes: Buffer, path: string, size: number}>} Exact bytes.
   * @throws {Error} PATH_NOT_ALLOWED, NOT_FOUND or BUDGET_EXCEEDED.
   */
  async readBytes(path, budget = 'fileBytes', what = 'The file') {
    const file = await this.readable(path);
    requireBudget(budget, file.size, `${what} ${path}`);
    const handle = await open(file.path, 'r');
    try {
      const bytes = Buffer.alloc(file.size); let offset = 0;
      // A file that grows while being read is cut at its checked size; one that shrinks fails the exact-size check.
      while (offset < file.size) { const { bytesRead } = await handle.read(bytes, offset, file.size - offset, offset); if (!bytesRead) break; offset += bytesRead; }
      requireValid(offset === file.size, `The file changed while it was read: ${path}`);
      return { bytes, path: file.path, size: file.size };
    } finally { await handle.close(); }
  }

  /**
   * Read a checked file as strict UTF-8 text (a byte-order mark is kept as U+FEFF, line endings are untouched).
   * @param {unknown} path Caller path. @param {string} [budget='fileBytes'] Budget name. @param {string} [what='The file'] Subject.
   * @returns {Promise<string>} Exact text.
   * @throws {Error} PATH_NOT_ALLOWED, NOT_FOUND, BUDGET_EXCEEDED, or VALIDATION_ERROR for invalid UTF-8.
   */
  async readText(path, budget = 'fileBytes', what = 'The file') {
    const { bytes } = await this.readBytes(path, budget, what);
    try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
    catch { throw fault('VALIDATION_ERROR', `${what} is not valid UTF-8: ${path}`); }
  }

  /**
   * Describe a file for transfer in parts: size, SHA-256 (streamed, never fully buffered) and a content type.
   * @param {unknown} path Caller path. @param {string} [budget='fileBytes'] Budget name.
   * @returns {Promise<{path: string, size: number, sha256: string, type: string}>} File facts.
   * @throws {Error} PATH_NOT_ALLOWED, NOT_FOUND or BUDGET_EXCEEDED.
   */
  async describe(path, budget = 'fileBytes') {
    const file = await this.readable(path);
    requireBudget(budget, file.size, `The file ${path}`);
    const hash = createHash('sha256');
    await new Promise((ok, bad) => createReadStream(file.path).on('data', chunk => hash.update(chunk)).once('end', ok).once('error', bad));
    return { path: file.path, size: file.size, sha256: hash.digest('hex'), type: contentType(file.path) };
  }

  /**
   * Write bytes atomically (temporary file, then rename) to a checked path.
   * @param {unknown} path Caller path inside agentscratch. @param {Buffer|string} data Content.
   * @returns {Promise<{path: string, bytes: number, sha256: string}>} What was written.
   * @throws {Error} PATH_NOT_ALLOWED, BUDGET_EXCEEDED or IO failure.
   */
  async write(path, data) {
    const target = await this.writable(path), bytes = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    requireBudget('fileBytes', bytes.length, `The result for ${path}`);
    const temporary = target + '.' + randomBytes(6).toString('hex') + '.tmp';
    try { await writeFile(temporary, bytes, { flag: 'wx' }); await rename(temporary, target); }
    catch (error) { await unlink(temporary).catch(() => {}); throw error; }
    return { path: target, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  }

  /**
   * A fresh path inside a subfolder, named by time and purpose (results/, shots/).
   * @param {string} folder Subfolder name. @param {string} stem Readable part. @param {string} extension Without dot.
   * @returns {string} Absolute path (not created).
   */
  newPath(folder, stem, extension) {
    const time = new Date(this.clock()).toISOString().replace(/[:.]/g, '-').replace('Z', '');
    return join(this.root, folder, `${time}-${String(stem).replace(/[^A-Za-z0-9_-]+/g, '-').slice(0, 60)}-${randomBytes(3).toString('hex')}.${extension}`);
  }

  /**
   * Remove files untouched for SCRATCH_MAX_AGE_MS and then empty folders. Links are removed as links and never followed.
   * @returns {Promise<{removed: number}>} How many entries were removed.
   */
  async cleanup() {
    const cutoff = this.clock() - SCRATCH_MAX_AGE_MS; let removed = 0;
    /**
     * Visit one folder depth-first, removing old files first so the folder itself can then be judged empty.
     * @param {string} folder Absolute folder inside the scratch root.
     * @returns {Promise<void>} Resolves when the subtree was visited; unreadable entries are skipped, never thrown.
     */
    const walk = async folder => {
      let entries; try { entries = await readdir(folder, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        const path = join(folder, entry.name);
        try {
          const info = await lstat(path);
          if (info.isSymbolicLink()) { if (info.mtimeMs < cutoff) { await unlink(path).catch(() => rmdir(path)); removed++; } continue; }
          if (info.isDirectory()) {
            await walk(path);
            // A folder is removed only when empty and old, so a session's active subfolder survives.
            if ((await readdir(path)).length === 0 && info.mtimeMs < cutoff) { await rmdir(path); removed++; }
          } else if (info.mtimeMs < cutoff) { await rm(path, { force: true }); removed++; }
        } catch { /* a file in use or vanished: try again next round */ }
      }
    };
    await walk(this.root);
    return { removed };
  }
}

/**
 * Guess a content type from a file name; File/Blob objects in the page carry it.
 * @param {string} path File path.
 * @returns {string} MIME type (application/octet-stream when unknown).
 */
export function contentType(path) {
  const extension = path.split(/[\\/]/).pop().split('.').pop().toLowerCase();
  return { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', avif: 'image/avif',
    json: 'application/json', js: 'text/javascript', mjs: 'text/javascript', css: 'text/css', html: 'text/html', htm: 'text/html', txt: 'text/plain',
    md: 'text/markdown', csv: 'text/csv', xml: 'application/xml', pdf: 'application/pdf', zip: 'application/zip', mp4: 'video/mp4', webm: 'video/webm',
    mp3: 'audio/mpeg', wav: 'audio/wav', woff2: 'font/woff2', woff: 'font/woff', ttf: 'font/ttf' }[extension] || 'application/octet-stream';
}

/**
 * Summarize a large JSON value for an answer whose full form went to a file: long strings are cut, long arrays and
 * objects are shortened, deep nesting is collapsed, so the preview stays small but shows the result's shape.
 * @param {unknown} value Complete result.
 * @param {number} [depth=0] Current depth (internal).
 * @returns {unknown} A small JSON value.
 */
export function previewJson(value, depth = 0) {
  if (typeof value === 'string') return value.length > 200 ? value.slice(0, 200) + `…[${value.length} chars]` : value;
  if (!value || typeof value !== 'object') return value;
  if (depth >= 4) return Array.isArray(value) ? `[array of ${value.length}]` : `[object with ${Object.keys(value).length} keys]`;
  if (Array.isArray(value)) {
    const head = value.slice(0, 5).map(item => previewJson(item, depth + 1));
    return value.length > 5 ? [...head, `…[${value.length} items]`] : head;
  }
  const keys = Object.keys(value), result = {};
  for (const key of keys.slice(0, 30)) result[key] = previewJson(value[key], depth + 1);
  if (keys.length > 30) result['…'] = `[${keys.length} keys]`;
  return result;
}
