/**
 * Preserve a verified ScriptMCP build at a stable unpacked-Chrome installation path.
 * Usage: npm run stage:chrome (run npm run build first). No arguments; SCRIPTMCP_HOME selects the instructions destination.
 * Input: dist/extension. Output: deployed/chrome and deployed/chrome-state.json; one JSON result on stdout.
 * An identical extension snapshot is left untouched; every successful stage synchronizes workspace AGENTS.md.
 * This command never installs/reloads Chrome or starts a watcher.
 * Exit 1 on invalid/stale builds, unsafe paths, concurrent staging, failed replacement/rollback or instructions sync failure.
 */
import { cp, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { editorArtifacts } from './editor-build.mjs';
import { primerArtifacts } from './primer-build.mjs';
import { syncInstructions } from './sync-instructions.mjs';
import { isEntryPoint } from '../server/entry-point.mjs';

const PROJECT = await realpath(fileURLToPath(new URL('../', import.meta.url)));
const DEPLOYED = resolve(PROJECT, 'deployed');
const SOURCE = resolve(PROJECT, 'dist/extension');
const TARGET = resolve(DEPLOYED, 'chrome');
const RECEIPT = resolve(DEPLOYED, 'chrome-state.json');
const LOCK = resolve(DEPLOYED, '.stage-chrome.lock');
const EXPECTED_ID = 'jgdoecbcfcfieabipokambnkmeaolfhi';
const EXPECTED_KEY_HASH = '963e421252584018fea0c1dac40eb57850c75c7fa8e1c1c2c5aaa20a2c9ff725';
const REQUIRED = ['manifest.json', 'background.js', 'lib/bridge.js', 'lib/common.js', 'lib/engine.js',
  'lib/metadata.js', 'lib/network.js', 'lib/runtime.js', 'lib/store.js', 'ui/popup.html',
  'ui/dashboard.html', 'ui/popup.js', 'ui/dashboard.js', 'ui/styles.css', 'vendor/acorn.mjs', 'vendor/ACORN-LICENSE'];
const EDITOR_REQUIRED = ['ui/code-editor.js', 'vendor/code-editor.js', 'vendor/EDITOR-LICENSES.txt', 'vendor/editor-build.json'];
const BADGE_REQUIRED = ['lib/badge.js'];
const SAFETY_REQUIRED = ['lib/diagnostics.js', 'lib/frames.js', 'lib/page-bridge.js', 'lib/privileged.js', 'lib/browser-tools.js',
  'page-diagnostics.js', 'ui/drafts.js', 'ui/backup-review.js', 'ui/popup-services.css', 'offscreen/clipboard.html', 'offscreen/clipboard.js', 'lib/workspace-package.js'];
const PRIMER_REQUIRED = ['vendor/primer.css', 'vendor/primer.css.map', 'vendor/primer-dark.css', 'vendor/PRIMER-LICENSES.txt', 'vendor/primer-build.json'];

/** Normalize canonical paths for equality on Windows. @param {string} path Path. @returns {string} Comparison form. */
function normalized(path) { return process.platform === 'win32' ? path.toLowerCase() : path; }

/** Check a strict descendant boundary before filesystem operations. @param {string} path Absolute candidate. @param {string} root Owned root. @returns {void} @throws {Error} Outside/equal root. */
function inside(path, root) {
  const part = relative(root, path);
  if (!part || isAbsolute(part) || part === '..' || part.startsWith('..' + sep)) throw new Error(`Path is outside its owned directory: ${path}`);
}

/** Return metadata without treating other IO failures as absence. @param {string} path Path. @returns {Promise<object|undefined>} lstat result or undefined. @throws {Error} Non-ENOENT IO error. */
async function stat(path) {
  try { return await lstat(path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
}

/** Reject symlinks/junctions in every existing path component below the project root. @param {string} path Candidate. @param {boolean} [missing=false] Allow missing suffix. @returns {Promise<void>} Safe path confirmation. @throws {Error} Unsafe path, links or IO failure. */
async function safePath(path, missing = false) {
  inside(path, PROJECT);
  let current = PROJECT;
  for (const part of relative(PROJECT, path).split(sep)) {
    current = resolve(current, part);
    const item = await stat(current);
    if (!item) { if (missing) return; throw new Error(`Required path is missing: ${current}`); }
    if (item.isSymbolicLink() || normalized(await realpath(current)) !== normalized(current)) throw new Error(`Refusing a symlink or junction: ${current}`);
  }
}

/** Hash exact bytes. @param {Buffer|string} data Bytes/text. @returns {string} SHA-256 hex. */
function hash(data) { return createHash('sha256').update(data).digest('hex'); }

/** Inventory only ordinary files/directories in stable order; reject all links. @param {string} root Directory. @returns {Promise<object>} All file hashes/sizes plus aggregate digest. @throws {Error} Links, unexpected types or IO failure. */
async function inventory(root) {
  await safePath(root);
  if (!(await lstat(root)).isDirectory()) throw new Error(`Expected a directory: ${root}`);
  const entries = [];
  let manifestText;
  /** Read one owned subtree. @param {string} directory Current directory. @param {string} [prefix=''] POSIX prefix. @returns {Promise<void>} Inventory additions. @throws {Error} Unsafe entry or IO failure. */
  async function walk(directory, prefix = '') {
    for (const name of (await readdir(directory)).sort()) {
      const path = resolve(directory, name), key = prefix + name;
      await safePath(path);
      const item = await lstat(path);
      if (item.isDirectory()) await walk(path, key + '/');
      else if (item.isFile()) {
        const bytes = await readFile(path);
        entries.push([key, bytes.length, hash(bytes)]);
        if (key === 'manifest.json') manifestText = bytes.toString('utf8');
      } else throw new Error(`Unexpected filesystem entry: ${path}`);
    }
  }
  await walk(root);
  return { sourceHash: hash(JSON.stringify(entries)), fileHashes: Object.fromEntries(entries.map(([name, , digest]) => [name, digest])),
    fileCount: entries.length, bytes: entries.reduce((sum, [, length]) => sum + length, 0), manifestText };
}

/** Verify extension identity and completeness, allowing an intact older deployment during upgrade. @param {object} snapshot Inventory. @param {boolean} [current=true] Require the current editor assets. @returns {object} Manifest. @throws {Error} Wrong identity, missing files or invalid manifest. */
function validate(snapshot, current = true) {
  const manifest = JSON.parse(snapshot.manifestText || 'null');
  if (!manifest || manifest.name !== 'ScriptMCP' || manifest.manifest_version !== 3 || typeof manifest.key !== 'string' ||
      hash(Buffer.from(manifest.key, 'base64')) !== EXPECTED_KEY_HASH || !/^\d+(?:\.\d+){0,3}$/.test(manifest.version) ||
      manifest.background?.service_worker !== 'background.js' || manifest.background?.type !== 'module' ||
      manifest.action?.default_popup !== 'ui/popup.html' || manifest.options_ui?.page !== 'ui/dashboard.html') {
    throw new Error('Build manifest does not have the expected ScriptMCP identity or entrypoints.');
  }
  const extensionId = EXPECTED_KEY_HASH.slice(0, 32).split('').map(digit => String.fromCharCode(97 + parseInt(digit, 16))).join('');
  if (extensionId !== EXPECTED_ID) throw new Error('Expected extension identity constants disagree.');
  for (const name of [...REQUIRED, ...(current ? [...EDITOR_REQUIRED, ...PRIMER_REQUIRED, ...BADGE_REQUIRED, ...SAFETY_REQUIRED] : []), ...Object.values(manifest.icons || {})]) {
    if (typeof name !== 'string' || !Object.hasOwn(snapshot.fileHashes, name)) throw new Error(`Incomplete extension build: ${name}`);
  }
  return manifest;
}

/** Reject a build that no longer matches source, parser, regenerated editor, or exact pinned Primer assets. @param {object} snapshot Built inventory. @returns {Promise<void>} Current build confirmation. @throws {Error} Stale or partial build. */
async function currentBuild(snapshot) {
  const source = await inventory(resolve(PROJECT, 'extension'));
  for (const [name, digest] of Object.entries(source.fileHashes)) {
    if (snapshot.fileHashes[name] !== digest) throw new Error(`Build is stale at ${name}; run npm run build first.`);
  }
  for (const [from, to] of [['dist/acorn.mjs', 'vendor/acorn.mjs'], ['LICENSE', 'vendor/ACORN-LICENSE']]) {
    const parser = resolve(PROJECT, 'node_modules/acorn', from);
    await safePath(parser);
    if (hash(await readFile(parser)) !== snapshot.fileHashes[to]) throw new Error('Build does not contain the current pinned parser; run npm run build first.');
  }
  for (const [name, bytes] of await editorArtifacts(PROJECT)) {
    if (hash(bytes) !== snapshot.fileHashes[name]) throw new Error(`Build has stale or modified editor assets at ${name}; run npm run build first.`);
  }
  for (const [name, bytes] of await primerArtifacts(PROJECT)) {
    if (hash(bytes) !== snapshot.fileHashes[name]) throw new Error(`Build has stale or modified Primer assets at ${name}; run npm run build first.`);
  }
}

/** Rename an owned direct child only after checking both paths and all source descendants. @param {string} from Existing directory. @param {string} to Absent sibling. @returns {Promise<void>} Rename completion. @throws {Error} Unsafe paths, occupied target or rename failure. */
async function moveOwned(from, to) {
  inside(from, DEPLOYED); inside(to, DEPLOYED);
  if (dirname(from) !== DEPLOYED || dirname(to) !== DEPLOYED) throw new Error('Deployment renames must stay within the deployment root.');
  await inventory(from); await safePath(to, true);
  if (await stat(to)) throw new Error(`Refusing to replace an occupied rename destination: ${to}`);
  await rename(from, to);
}

/** Remove only a generated directory whose bytes still match this invocation's snapshot. @param {string} path Generated stage/backup directory. @param {string} digest Previously verified aggregate hash. @returns {Promise<void>} Removal completion. @throws {Error} Ownership, link, hash or IO failure. */
async function removeOwned(path, digest) {
  inside(path, DEPLOYED);
  if (dirname(path) !== DEPLOYED || !/^\.chrome-(?:stage|backup)-[a-f0-9-]+$/.test(relative(DEPLOYED, path))) throw new Error('Refusing an unowned cleanup path.');
  if (!await stat(path)) return;
  if ((await inventory(path)).sourceHash !== digest) throw new Error(`Cleanup directory changed; preserved for inspection: ${path}`);
  await safePath(path);
  await rm(path, { recursive: true, force: false });
}

/** Read an adjacent receipt without following a substituted link. @returns {Promise<object|null>} Existing receipt. @throws {Error} Unsafe path or invalid JSON/IO. */
async function readReceipt() {
  if (!await stat(RECEIPT)) return null;
  await safePath(RECEIPT);
  const receipt = JSON.parse(await readFile(RECEIPT, 'utf8'));
  // Receipts can name the same deployment through different directory junctions. Resolve both paths.
  // An unresolved or different destination still fails the identity check below.
  if (receipt && typeof receipt.target === 'string' && receipt.target !== TARGET) {
    const real = await realpath(receipt.target).catch(() => null);
    if (real && resolve(real).toLowerCase() === TARGET.toLowerCase()) receipt.target = TARGET;
  }
  return receipt;
}

/** Atomically publish a verified receipt without modifying the extension directory. @param {object} value Receipt. @returns {Promise<void>} Receipt committed. @throws {Error} Unsafe target or IO failure. */
async function writeReceipt(value) {
  const temporary = resolve(DEPLOYED, `.chrome-state-${randomUUID()}.json`);
  inside(temporary, DEPLOYED); await safePath(temporary, true); await safePath(RECEIPT, true);
  try {
    await writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
    await rename(temporary, RECEIPT);
  } finally {
    if (await stat(temporary)) { await safePath(temporary); await unlink(temporary); }
  }
}

/** Stage one complete build, preserving the last installation if promotion fails. @returns {Promise<object>} Snapshot/receipt/action result. @throws {Error} Validation, concurrent run, filesystem or rollback failure. */
async function main() {
  if (process.argv.length !== 2) throw new Error('Usage: npm run stage:chrome (no arguments).');
  const snapshot = await inventory(SOURCE), manifest = validate(snapshot);
  await currentBuild(snapshot);
  await safePath(DEPLOYED, true);
  await mkdir(DEPLOYED).catch(error => { if (error.code !== 'EEXIST') throw error; });
  await safePath(DEPLOYED);
  const lock = await open(LOCK, 'wx').catch(error => {
    if (error.code === 'EEXIST') throw new Error('Another stage:chrome invocation owns the deployment lock.');
    throw error;
  });
  const staging = resolve(DEPLOYED, `.chrome-stage-${randomUUID()}`), backup = resolve(DEPLOYED, `.chrome-backup-${randomUUID()}`);
  let stagedHash, previous;
  try {
    await lock.writeFile(JSON.stringify({ pid: process.pid, target: TARGET, startedAt: new Date().toISOString() }));
    const receipt = await readReceipt();
    if (await stat(TARGET)) { previous = await inventory(TARGET); validate(previous, false); }
    const record = { schema: 1, extensionId: EXPECTED_ID, version: manifest.version, target: TARGET, source: SOURCE,
      sourceHash: snapshot.sourceHash, snapshotHash: snapshot.sourceHash, fileHashes: snapshot.fileHashes,
      fileCount: snapshot.fileCount, bytes: snapshot.bytes, stagedAt: new Date().toISOString() };
    const result = { target: TARGET, receipt: RECEIPT, extensionId: EXPECTED_ID, version: manifest.version,
      sourceHash: snapshot.sourceHash, snapshotHash: snapshot.sourceHash, fileCount: snapshot.fileCount, bytes: snapshot.bytes };
    if (previous?.sourceHash === snapshot.sourceHash) {
      if (!receipt || receipt.sourceHash !== snapshot.sourceHash || receipt.target !== TARGET) await writeReceipt(record);
      return { status: 'unchanged', ...result };
    }
    if (previous && (!receipt || receipt.target !== TARGET || receipt.extensionId !== EXPECTED_ID || receipt.sourceHash !== previous.sourceHash)) {
      throw new Error('Existing deployment differs from its receipt; preserved without replacement.');
    }
    await safePath(staging, true); await mkdir(staging);
    await cp(SOURCE, staging, { recursive: true, dereference: false, force: false, errorOnExist: true });
    const copied = await inventory(staging); stagedHash = copied.sourceHash;
    validate(copied);
    if (copied.sourceHash !== snapshot.sourceHash || (await inventory(SOURCE)).sourceHash !== snapshot.sourceHash) throw new Error('Build changed while staging; no deployment was replaced.');
    await currentBuild(snapshot);
    let backedUp = false, promoted = false;
    try {
      if (previous) { await moveOwned(TARGET, backup); backedUp = true; }
      await moveOwned(staging, TARGET); promoted = true;
      if ((await inventory(TARGET)).sourceHash !== snapshot.sourceHash) throw new Error('Promoted snapshot verification failed.');
      await writeReceipt(record);
    } catch (error) {
      try {
        if (promoted) await moveOwned(TARGET, staging);
        if (backedUp) await moveOwned(backup, TARGET);
      } catch (rollbackError) { throw new Error(`Promotion failed and rollback needs inspection: ${error.message}; ${rollbackError.message}`); }
      throw error;
    }
    const cleanupWarnings = [];
    if (previous) try { await removeOwned(backup, previous.sourceHash); } catch (error) { cleanupWarnings.push(error.message); }
    return { status: previous ? 'updated' : 'created', ...result, ...(cleanupWarnings.length ? { cleanupWarnings } : {}) };
  } finally {
    try {
      if (stagedHash && await stat(staging)) await removeOwned(staging, stagedHash);
    } finally {
      // A cleanup refusal must not leave our live lock behind and block the next safe retry.
      await lock.close();
      await safePath(LOCK); await unlink(LOCK);
    }
  }
}

/** Synchronize guidance after any successful validated stage, including unchanged extension bytes.
 * @param {object} [dependencies] Trusted JavaScript test seams; CLI callers cannot supply them.
 * @param {Function} [dependencies.stage] Validated extension staging operation.
 * @param {Function} [dependencies.sync] Shared instructions synchronization operation.
 * @returns {Promise<object>} Stage result plus instructions path/hash/update result.
 * @throws {Error} Stage failure, or an explicit partial-success error when instruction sync fails.
 */
export async function stageRelease({ stage = main, sync = syncInstructions } = {}) {
  const result = await stage();
  try { return { ...result, instructions: await sync() }; }
  catch (error) {
    throw Object.assign(new Error(`Extension staging completed (${result.status}), but workspace instructions synchronization failed: ${error.message}`, { cause: error }),
      { code: error.code || 'INSTRUCTIONS_SYNC_FAILED', stageResult: result });
  }
}

// Real paths on both sides: `npm run stage:chrome` started from a linked checkout folder passes a linked argv[1],
// and a plain path comparison would then skip staging yet exit 0, leaving the old deployment in place unnoticed.
if (isEntryPoint(import.meta.url)) {
  stageRelease().then(result => console.log(JSON.stringify(result)), error => {
    console.error(`ScriptMCP staging failed: ${error.message}`);
    process.exitCode = 1;
  });
}
