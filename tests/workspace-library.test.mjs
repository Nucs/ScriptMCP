/** Folder/shared-dependency integration against isolated disk libraries and real local Git. */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { FileLibrary } from '../server/library.mjs';
import { digest } from '../server/library-files.mjs';
import { validateWorkspacePackage } from '../extension/lib/workspace-package.js';

/** @param {string} name Identity. @param {string} [headers] Extra declarations. @param {string} [body] Source body. @returns {string} Exact source. */
function source(name, headers = '', body = 'void 1;') { return `// ==UserScript==\r\n// @name ${name}\r\n// @namespace workspace-library-test\r\n// @match https://example.invalid/*\r\n// @grant GM_getResourceText\r\n${headers}// ==/UserScript==\r\n${body}\r\n`; }
/** @param {object} t Test context. @returns {Promise<object>} Private library and helpers. */
async function fixture(t) {
  const base = await fs.mkdtemp(join(tmpdir(), 'scriptmcp-workspace-library-')), home = join(base, 'home'), instances = [];
  const open = async () => { const library = new FileLibrary({ home, scanIntervalMs: 10000 }); instances.push(library); await library.start(); return library; };
  const library = await open();
  t.after(async () => { for (const instance of instances) await instance.close(); assert.equal(dirname(resolve(base)), resolve(tmpdir())); assert.ok(base.includes('scriptmcp-workspace-library-')); await fs.rm(base, { recursive: true, force: true }); });
  const write = async (path, bytes) => { const absolute = join(library.scriptsDirectory, path); await fs.mkdir(dirname(absolute), { recursive: true }); await fs.writeFile(absolute, bytes); return absolute; };
  return { library, open, write };
}

test('shared helper and resource edits refresh every dependent without installing headerless helpers', { timeout: 20000 }, async t => {
  const { library, write } = await fixture(t);
  await write('shared/framework.js', 'const framework = 1;'); await write('shared/theme.css', 'body{color:red}');
  await write('.git/ignored.js', source('Git ignored')); await write('node_modules/ignored.js', source('Package ignored'));
  const one = (await library.request('scripts.create', { filename: 'one/main.js', source: source('One', '// @require ../shared/framework.js\r\n// @resource theme ../shared/theme.css\r\n') })).script;
  const two = (await library.request('scripts.create', { filename: 'two/main.js', source: source('Two', '// @require /shared/framework.js\r\n'), enabled: false })).script;
  await library.request('scripts.values.set', { id: one.id, values: { retained: true }, expectedRevision: 0 });
  const first = await library.snapshot(), capability = library.store.record(one.id).capability;
  assert.equal(first.scripts.length, 2);
  for (const entry of first.scripts) await validateWorkspacePackage(entry.source, entry);
  assert.equal(first.scripts.find(entry => entry.id === one.id).resources.theme.text, 'body{color:red}');
  await write('shared/framework.js', 'const framework = 2;'); await library.scan();
  const changed = await library.snapshot();
  for (const entry of changed.scripts) {
    assert.equal(entry.revision, first.scripts.find(previous => previous.id === entry.id).revision + 1);
    assert.equal(entry.requires[0].text, 'const framework = 2;');
  }
  assert.equal(changed.scripts.find(entry => entry.id === one.id).source, one.source);
  assert.deepEqual(changed.scripts.find(entry => entry.id === one.id).values, { retained: true });
  assert.notEqual(library.store.record(one.id).capability, capability);
  assert.equal(changed.scripts.find(entry => entry.id === two.id).enabled, false);
  await write('shared/theme.css', 'body{color:blue}'); await library.scan();
  const resourceChanged = await library.snapshot();
  assert.equal(resourceChanged.scripts.find(entry => entry.id === one.id).revision, changed.scripts.find(entry => entry.id === one.id).revision + 1);
  assert.equal(resourceChanged.scripts.find(entry => entry.id === two.id).revision, changed.scripts.find(entry => entry.id === two.id).revision);
});

test('missing or invalid helpers stop future injection and repair restores each prior enabled preference', { timeout: 20000 }, async t => {
  const { library, write } = await fixture(t);
  const helper = await write('shared.js', 'const shared = 1;');
  const one = (await library.request('scripts.create', { source: source('Enabled', '// @require ./shared.js\r\n') })).script;
  const two = (await library.request('scripts.create', { source: source('Disabled', '// @require ./shared.js\r\n'), enabled: false })).script;
  await fs.unlink(helper); await library.scan();
  let scripts = (await library.snapshot()).scripts;
  assert.equal(scripts.every(entry => !entry.enabled), true); assert.ok(library.status().errors.some(error => error.code === 'DEPENDENCY_NOT_FOUND'));
  assert.equal(scripts.find(entry => entry.id === one.id).source, one.source);
  await assert.rejects(library.request('scripts.toggle', { id: one.id, enabled: true, expectedRevision: scripts.find(entry => entry.id === one.id).revision }), { code: 'CONFLICT' });
  await write('shared.js', 'const broken = ;'); await library.scan();
  assert.equal((await library.snapshot()).scripts.every(entry => !entry.enabled), true);
  assert.ok(library.status().errors.some(error => error.code === 'SYNTAX_ERROR'));
  await write('shared.js', 'const shared = 3;'); await library.scan();
  scripts = (await library.snapshot()).scripts;
  assert.equal(scripts.find(entry => entry.id === one.id).enabled, true); assert.equal(scripts.find(entry => entry.id === two.id).enabled, false);
  assert.equal(library.status().errors.length, 0);
  await fs.unlink(helper); await library.scan();
  const invalid = (await library.request('scripts.get', { id: one.id })).script;
  await assert.rejects(library.request('scripts.toggle', { id: one.id, enabled: false, expectedRevision: invalid.revision - 1 }), { code: 'CONFLICT' });
  const disabled = (await library.request('scripts.toggle', { id: one.id, enabled: false, expectedRevision: invalid.revision })).script;
  assert.equal(disabled.revision, invalid.revision + 1);
  await write('shared.js', 'const shared = 4;'); await library.scan();
  assert.equal((await library.snapshot()).scripts.every(entry => !entry.enabled), true);
});

test('module imports and transitive changes are compiled once by the host into authoritative snapshots', { timeout: 20000 }, async t => {
  const { library, write, open } = await fixture(t);
  await write('shared/value.js', 'export const value = 40;'); await write('shared/index.js', 'export { value } from "./value.js";');
  const entry = (await library.request('scripts.create', { filename: 'app/main.js', source: source('Module', '', 'import { value } from "../shared/index.js";\nglobalThis.result = value + 2;') })).script;
  const before = (await library.snapshot()).scripts[0];
  assert.equal(before.id, entry.id); assert.match(before.compiledSource, /40/); assert.deepEqual(before.localFiles.map(file => file.path), ['shared/index.js', 'shared/value.js']);
  await validateWorkspacePackage(before.source, before);
  await write('shared/value.js', 'export const value = 90;'); await library.scan();
  const after = (await library.snapshot()).scripts[0];
  assert.equal(after.revision, before.revision + 1); assert.notEqual(after.executionHash, before.executionHash); assert.match(after.compiledSource, /90/); assert.equal(after.source, before.source);
  await library.close(); const restarted = await open(); assert.deepEqual(await restarted.snapshot(), { generation: library.state.generation, scripts: [after] });
  await write('app/main.js', source('Module', '', 'void 3;')); await restarted.scan();
  const classic = (await restarted.snapshot()).scripts[0];
  assert.equal(classic.id, entry.id); assert.equal(Object.hasOwn(classic, 'executionHash'), false); assert.equal(Object.hasOwn(classic, 'compiledSource'), false);
});

test('rename resolves dependencies from its new folder and Trash restore reads current helpers', { timeout: 20000 }, async t => {
  const { library, write } = await fixture(t);
  await write('first/helper.js', 'const helper = 1;'); await write('second/helper.js', 'const helper = 2;');
  const entry = (await library.request('scripts.create', { filename: 'first/main.js', source: source('Rename local', '// @require ./helper.js\r\n') })).script;
  const renamed = (await library.request('scripts.rename', { id: entry.id, filename: 'second/main.js', expectedRevision: entry.revision })).script;
  assert.equal((await library.snapshot()).scripts[0].requires[0].text, 'const helper = 2;');
  await assert.rejects(library.request('scripts.rename', { id: entry.id, filename: 'missing/main.js', expectedRevision: renamed.revision }), { code: 'DEPENDENCY_NOT_FOUND' });
  const removed = (await library.request('scripts.delete', { id: entry.id, expectedRevision: renamed.revision })).script;
  await write('second/helper.js', 'const helper = 8;');
  await library.request('scripts.restore', { id: entry.id, expectedRevision: removed.revision });
  assert.equal((await library.snapshot()).scripts[0].requires[0].text, 'const helper = 8;');
});

test('flat classic scripts retain their generation and snapshots across scans and restart', { timeout: 15000 }, async t => {
  const { library, open } = await fixture(t);
  await library.request('scripts.create', { source: source('Classic') });
  const before = await library.snapshot(); assert.equal(Object.hasOwn(before.scripts[0], 'executionHash'), false);
  await library.scan(); await library.scan(); assert.deepEqual(await library.snapshot(), before);
  await library.close(); assert.deepEqual(await (await open()).snapshot(), before);
});

test('Git archives helper and binary resource bytes; source rollback deliberately uses current shared files', { timeout: 20000 }, async t => {
  const { library, write } = await fixture(t);
  const image = Buffer.from([0, 255, 195, 40, 10, 0, 127]);
  await write('shared.js', 'const shared = 1;'); await write('image.png', image);
  const initial = source('History package', '// @require ./shared.js\r\n// @resource image ./image.png\r\n');
  const entry = (await library.request('scripts.create', { source: initial })).script, firstCommit = library.history.head;
  await write('shared.js', 'const shared = 2;'); await library.scan();
  const revised = (await library.request('scripts.get', { id: entry.id })).script;
  const changed = (await library.request('scripts.update', { id: entry.id, source: initial.replace('void 1;', 'void 2;'), expectedRevision: revised.revision })).script;
  const historical = await library.request('history.get', { id: entry.id, commit: firstCommit });
  assert.equal(historical.restoreScope, 'entry-source');
  assert.equal(Buffer.from(historical.localFiles.find(file => file.path === 'shared.js').base64, 'base64').toString(), 'const shared = 1;');
  assert.deepEqual(Buffer.from(historical.localFiles.find(file => file.path === 'image.png').base64, 'base64'), image);
  assert.equal((await library.request('history.list', { id: entry.id })).entries.length, 3);
  const result = await library.request('history.restore', { id: entry.id, commit: firstCommit, expectedRevision: changed.revision });
  assert.equal(result.script.source, initial); assert.equal(result.dependencies, 'current-workspace');
  assert.equal(await fs.readFile(join(library.scriptsDirectory, 'shared.js'), 'utf8'), 'const shared = 2;');
  assert.equal((await library.snapshot()).scripts[0].requires[0].text, 'const shared = 2;');
});

test('package backup restores missing dependencies atomically and rejects differing or unreferenced files', { timeout: 25000 }, async t => {
  const origin = await fixture(t);
  await origin.write('shared/Helper.js', 'const shared = 5;'); await origin.write('shared/picture.png', Buffer.from([255, 0, 7]));
  await origin.library.request('scripts.create', { filename: 'app/main.js', source: source('Backup local', '// @require ../shared/Helper.js\r\n// @resource image ../shared/picture.png\r\n') });
  const backup = await origin.library.request('scripts.export'); assert.equal(backup.scripts[0].localFiles.length, 2);
  const adoption = await fixture(t), cached = (await origin.library.snapshot()).scripts;
  await adoption.library.request('library.adopt', { scripts: cached });
  const adopted = (await adoption.library.snapshot()).scripts[0];
  assert.equal(adopted.id, cached[0].id); assert.equal(adopted.filename, cached[0].filename);
  assert.equal(adopted.executionHash, cached[0].executionHash);
  assert.equal(await fs.readFile(join(adoption.library.scriptsDirectory, 'shared/Helper.js'), 'utf8'), 'const shared = 5;');
  const mismatched = await fixture(t), differentCompilerCache = structuredClone(cached);
  differentCompilerCache[0].executionHash = '0'.repeat(64);
  await assert.rejects(mismatched.library.request('library.adopt', { scripts: differentCompilerCache }), { code: 'ADOPTION_CONFLICT' });
  assert.equal((await mismatched.library.snapshot()).scripts.length, 0);
  await assert.rejects(fs.readFile(join(mismatched.library.scriptsDirectory, 'shared/Helper.js')), { code: 'ENOENT' });
  const destination = await fixture(t); await destination.library.request('scripts.import', { backup });
  const imported = (await destination.library.snapshot()).scripts[0];
  assert.equal(imported.filename, 'app/main.js'); assert.equal(imported.requires[0].text, 'const shared = 5;');
  assert.deepEqual(await fs.readFile(join(destination.library.scriptsDirectory, 'shared/picture.png')), Buffer.from([255, 0, 7]));
  await validateWorkspacePackage(imported.source, imported);
  const conflict = await fixture(t); await conflict.write('shared/Helper.js', 'const external = 9;');
  await assert.rejects(conflict.library.request('scripts.import', { backup }), { code: 'CONFLICT' });
  assert.equal(await fs.readFile(join(conflict.library.scriptsDirectory, 'shared/Helper.js'), 'utf8'), 'const external = 9;');
  assert.equal((await conflict.library.snapshot()).scripts.length, 0);
  const rollback = await fixture(t);
  rollback.library.transactions.writeState = async () => { throw new Error('Fixture package state failure'); };
  await assert.rejects(rollback.library.request('scripts.import', { backup }), /Fixture package state failure/);
  await assert.rejects(fs.readFile(join(rollback.library.scriptsDirectory, 'app/main.js')), { code: 'ENOENT' });
  await assert.rejects(fs.readFile(join(rollback.library.scriptsDirectory, 'shared/Helper.js')), { code: 'ENOENT' });
  assert.equal((await rollback.library.snapshot()).scripts.length, 0);
  const unused = await fixture(t), modified = structuredClone(backup), bytes = Buffer.from('not referenced');
  modified.scripts[0].localFiles.push({ path: 'unrelated.txt', sourceHash: digest(bytes), base64: bytes.toString('base64') });
  await assert.rejects(unused.library.request('scripts.import', { backup: modified }), /unreferenced dependency/);
  await assert.rejects(fs.readFile(join(unused.library.scriptsDirectory, 'unrelated.txt')), { code: 'ENOENT' });
});

test('an archived dependency that is also an entry is published once during import and cache adoption', { timeout: 20000 }, async t => {
  const origin = await fixture(t);
  const helperSource = source('Shared entry', '', 'const sharedEntry = 1;');
  await origin.library.request('scripts.create', { filename: 'shared/entry.js', source: helperSource });
  await origin.library.request('scripts.create', { filename: 'app/main.js', source: source('Consumer entry', '// @require ../shared/entry.js\r\n') });
  const imported = await fixture(t), backup = await origin.library.request('scripts.export');
  await imported.library.request('scripts.import', { backup });
  await imported.library.scan();
  assert.equal((await imported.library.snapshot()).scripts.length, 2);
  assert.equal(await fs.readFile(join(imported.library.scriptsDirectory, 'shared/entry.js'), 'utf8'), helperSource);
  const adopted = await fixture(t), cached = (await origin.library.snapshot()).scripts;
  await adopted.library.request('library.adopt', { scripts: cached });
  await adopted.library.scan();
  assert.deepEqual((await adopted.library.snapshot()).scripts.map(script => script.id), cached.map(script => script.id));
  assert.equal(await fs.readFile(join(adopted.library.scriptsDirectory, 'shared/entry.js'), 'utf8'), helperSource);
});

test('editor repair can remove a missing require while preserving values and restoring enabled intent', { timeout: 20000 }, async t => {
  const { library, write } = await fixture(t);
  const helper = await write('helper.js', 'const helper = 1;');
  const original = (await library.request('scripts.create', { source: source('Editor repair', '// @require ./helper.js\r\n') })).script;
  await library.request('scripts.values.set', { id: original.id, values: { retained: 4 }, expectedRevision: 0 });
  await fs.unlink(helper); await library.scan();
  const invalid = (await library.request('scripts.get', { id: original.id })).script;
  assert.equal(invalid.enabled, false);
  const replacement = source('Editor repair', '', 'void 8;');
  await assert.rejects(library.request('scripts.update', { id: original.id, source: replacement, expectedRevision: original.revision }), { code: 'CONFLICT' });
  const repaired = (await library.request('scripts.update', { id: original.id, source: replacement, expectedRevision: invalid.revision })).script;
  assert.equal(repaired.enabled, true); assert.equal(repaired.revision, invalid.revision + 1);
  assert.equal(repaired.source, replacement); assert.equal(repaired.sourceHash, digest(replacement));
  assert.deepEqual(repaired.values, { retained: 4 }); assert.equal(repaired.valuesRevision, 1);
  assert.equal(library.state.files[original.id].invalid, false);
  assert.equal(await fs.readFile(original.filePath, 'utf8'), replacement);
  assert.equal(Object.hasOwn((await library.snapshot()).scripts[0], 'executionHash'), false);
});

test('editor removal of a broken import respects an explicit disable made during invalidity', { timeout: 20000 }, async t => {
  const { library, write } = await fixture(t);
  const helper = await write('helper.js', 'export const value = 1;');
  const original = (await library.request('scripts.create', { source: source('Module repair', '', 'import { value } from "./helper.js";\nglobalThis.result = value;') })).script;
  await fs.unlink(helper); await library.scan();
  const invalid = (await library.request('scripts.get', { id: original.id })).script;
  const disabled = (await library.request('scripts.toggle', { id: original.id, enabled: false, expectedRevision: invalid.revision })).script;
  const replacement = source('Module repair', '', 'globalThis.result = 9;');
  const repaired = (await library.request('scripts.update', { id: original.id, source: replacement, expectedRevision: disabled.revision })).script;
  assert.equal(repaired.enabled, false); assert.equal(repaired.revision, disabled.revision + 1);
  assert.equal(library.state.files[original.id].invalid, false);
  const snapshot = (await library.snapshot()).scripts[0];
  assert.equal(Object.hasOwn(snapshot, 'compiledSource'), false); assert.equal(Object.hasOwn(snapshot, 'executionHash'), false);
  await library.scan(); assert.equal((await library.snapshot()).scripts[0].enabled, false);
});

test('editor repair still refuses to overwrite genuinely changed invalid entry bytes', { timeout: 20000 }, async t => {
  const { library } = await fixture(t);
  const original = (await library.request('scripts.create', { source: source('External invalid') })).script;
  const bad = source('External invalid', '', 'const broken = ;');
  await fs.writeFile(original.filePath, bad); await library.scan();
  const invalid = (await library.request('scripts.get', { id: original.id })).script;
  await assert.rejects(library.request('scripts.update', { id: original.id, source: source('External invalid', '', 'void 3;'), expectedRevision: invalid.revision }), /Repair the invalid source file/);
  assert.equal(await fs.readFile(original.filePath, 'utf8'), bad);
  assert.equal((await library.snapshot()).scripts[0].source, original.source);
  assert.equal(library.state.files[original.id].invalid, true);
});
