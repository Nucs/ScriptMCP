/**
 * Entry-point detection that still works when Node is started through a folder link (an NTFS junction or a
 * symlink), shared by every ScriptMCP file that is both an importable module and a command (`server/daemon.mjs`,
 * `server/index.mjs`, `server/native-host.mjs`, `scripts/stage-chrome.mjs`, `scripts/sync-instructions.mjs`).
 *
 * Why it exists: Node builds the main module's `import.meta.url` from the real path (its loader runs
 * `fs.realpathSync` on the started file unless `--preserve-symlinks-main` is set), while `process.argv[1]` keeps the
 * path as it was typed, only made absolute. Comparing the two directly is therefore false whenever any folder on
 * the typed path is a link, and the guarded `main()` never runs: the process exits with code 0, prints nothing and
 * reports no error. A host task, a Firefox native-host manifest or an MCP registration that names the checkout by
 * a linked path (for example a junction to a checkout on another volume) would silently stop working.
 */
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Report whether the calling module is the script this Node process was started with, comparing real paths so that
 * a start through a junction or symlink still counts. Use it as the guard around a module's command-line work
 * instead of comparing `import.meta.url` with `process.argv[1]`. An import from anywhere else (tests, other scripts)
 * still gets false, so the guarded work never runs as a side effect of an import.
 * @param {string} moduleUrl The caller's own `import.meta.url` (a `file:` URL).
 * @param {string|undefined} [invokedPath] The started script's path; defaults to `process.argv[1]`, which is
 *   undefined under `node -e`, the REPL or a script read from stdin, and then the answer is false.
 * @returns {boolean} True when both name the same file once links are resolved; false otherwise. On Windows the
 *   comparison ignores letter case, as its file systems do and as the checks this replaces did.
 * @throws {TypeError} When `moduleUrl` is not a `file:` URL (raised by `fileURLToPath`). A started path that does not
 *   exist or cannot be read never throws: it is compared unresolved.
 */
export function isEntryPoint(moduleUrl, invokedPath = process.argv[1]) {
  if (typeof invokedPath !== 'string' || invokedPath === '') return false;
  // Both sides go through the same resolution, so the answer does not depend on whether Node's loader already
  // resolved import.meta.url (the default) or kept the link (--preserve-symlinks-main).
  const self = realOrSame(fileURLToPath(moduleUrl));
  const invoked = realOrSame(resolve(invokedPath));
  return process.platform === 'win32' ? self.toLowerCase() === invoked.toLowerCase() : self === invoked;
}

/**
 * Resolve every link in an absolute path, or give the path back unchanged when it cannot be resolved.
 * @param {string} path Absolute path to resolve.
 * @returns {string} The real path; `path` itself when it does not exist or a component cannot be read.
 */
function realOrSame(path) {
  // The JavaScript realpathSync, not realpathSync.native: it is the one Node's loader uses for the main module, so
  // an unusual path (a subst drive, a network share) resolves on both sides the same way. A failure falls back to
  // the plain string comparison the old checks made, because an entry guard must never crash its importer.
  try { return realpathSync(path); } catch { return path; }
}
