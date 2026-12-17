/**
 * Entry-point detection through folder links (junctions on Windows, directory symlinks elsewhere): the shared
 * helper's answers, and the real host command started through a linked checkout. Only unique TEMP folders and a
 * private SCRIPTMCP_HOME are used; the production host, its port and the owner's scripts folder are never touched.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, symlink, unlink, lstat, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isEntryPoint } from '../server/entry-point.mjs';

const run = promisify(execFile);
const root = resolve(fileURLToPath(new URL('../', import.meta.url)));
// A junction needs neither administrator rights nor Developer Mode on Windows; a directory symlink is the same thing
// elsewhere.
const LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir';

/**
 * Own a unique TEMP folder whose cleanup removes every link it made before anything is deleted recursively.
 * @param {object} t The node:test context; cleanup is registered with `t.after`.
 * @returns {Promise<{folder: string, link: function(string, string): Promise<string>}>} The folder, and `link(target,
 *   path)`, which creates a folder link at `path` to `target` and gives `path` back.
 * @throws {Error} When the TEMP folder or a link cannot be created; cleanup throws when a path is not inside TEMP.
 */
async function scratch(t) {
  const folder = await mkdtemp(join(tmpdir(), 'scriptmcp-entry-test-'));
  const links = [];
  t.after(async () => {
    // Unlink each link on its own first: the host test links the package checkout itself, and a recursive removal
    // must never get a chance to walk into a link's target.
    for (const path of links) {
      try { if ((await lstat(path)).isSymbolicLink()) await unlink(path); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    assert.ok(resolve(folder).startsWith(resolve(tmpdir()) + sep));
    await rm(folder, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });
  return { folder, link: async (target, path) => { await symlink(target, path, LINK_TYPE); links.push(path); return path; } };
}

test('a module started by its real path is the entry point', async t => {
  const { folder } = await scratch(t);
  const file = join(folder, 'main.mjs');
  await writeFile(file, '');
  assert.equal(isEntryPoint(pathToFileURL(file).href, file), true);
});

test('a module started through a linked folder is the entry point, where the plain URL comparison said no', async t => {
  const { folder, link } = await scratch(t);
  await mkdir(join(folder, 'real'));
  const file = join(folder, 'real', 'main.mjs');
  await writeFile(file, '');
  const started = join(await link(join(folder, 'real'), join(folder, 'linked')), 'main.mjs');
  // Node's loader gives the module the URL of its real path; argv[1] keeps the linked one.
  const moduleUrl = pathToFileURL(file).href;
  assert.notEqual(moduleUrl, pathToFileURL(started).href, 'the comparison the old guards made');
  assert.equal(isEntryPoint(moduleUrl, started), true);
});

test('another file, a missing argv[1] and a vanished path are handled without throwing', async t => {
  const { folder } = await scratch(t);
  const file = join(folder, 'main.mjs'), other = join(folder, 'other.mjs');
  await writeFile(file, '');
  await writeFile(other, '');
  const moduleUrl = pathToFileURL(file).href;
  assert.equal(isEntryPoint(moduleUrl, other), false);
  assert.equal(isEntryPoint(moduleUrl, undefined), false);
  assert.equal(isEntryPoint(moduleUrl, ''), false);
  assert.equal(isEntryPoint(moduleUrl, join(folder, 'gone.mjs')), false);
  // A path that no longer exists falls back to the unresolved comparison.
  const gone = join(folder, 'gone-too.mjs');
  assert.equal(isEntryPoint(pathToFileURL(gone).href, gone), true);
});

test('letter case is ignored on Windows', { skip: process.platform !== 'win32' && 'Windows-only rule' }, async t => {
  const { folder } = await scratch(t);
  const file = join(folder, 'main.mjs');
  await writeFile(file, '');
  assert.equal(isEntryPoint(pathToFileURL(file).href, file.toUpperCase()), true);
});

test('the host command runs through a linked checkout (daemon.mjs --init, private home)', async t => {
  const { folder, link } = await scratch(t);
  const home = join(folder, 'home');
  const checkout = await link(root, join(folder, 'checkout'));
  const { stdout } = await run(process.execPath, [join(checkout, 'server', 'daemon.mjs'), '--init'],
    { env: { ...process.env, SCRIPTMCP_HOME: home }, timeout: 30000, windowsHide: true });
  // With the plain URL comparison this printed nothing and exited 0: main() never ran.
  assert.notEqual(stdout.trim(), '', 'daemon.mjs --init printed nothing through the link: its entry guard skipped main()');
  const init = JSON.parse(stdout);
  assert.equal(resolve(init.home), resolve(home));
  assert.ok(existsSync(init.configPath), 'the private home received its configuration');
});
