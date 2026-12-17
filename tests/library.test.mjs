/**
 * Real-filesystem tests for the authoritative FileLibrary; all homes are isolated temporary folders.
 * Usage: node --test scriptmcp/tests/library.test.mjs
 * No real user library, Chrome profile, browser, registry or global service is used.
 * Tests preserve exact bytes, exercise watcher adoption and inject a state-write failure for rollback.
 * Deadlines include real local Git subprocesses for durable source-history commits.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { FileLibrary } from '../server/library.mjs';
import { digest, ownedPath } from '../server/library-files.mjs';

/** Build a valid exact userscript. @param {string} [name='One'] Identity. @param {string} [body='void 0;'] Code. @returns {string} Source. */
function source(name = 'One', body = 'void 0;') { return `// ==UserScript==\n// @name ${name}\n// @namespace library-tests\n// @match https://example.test/*\n// @grant none\n// ==/UserScript==\n${body}\n`; }

/** Poll a condition with a bounded deadline. @param {Function} condition Async check. @returns {Promise<unknown>} Truthy result. @throws {Error} Timeout. */
async function until(condition) {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) { const result = await condition(); if (result) return result; await new Promise(resolve => setTimeout(resolve, 20)); }
  throw new Error('Library watcher timed out');
}

/** Create a safe isolated home and ensure every instance closes before cleanup. @param {object} t Test context. @param {object} [options] Polling options. @returns {Promise<object>} Fixture/instance controls. @throws {Error} IO/start failure. */
async function fixture(t, options = {}) {
  const base = await fs.mkdtemp(join(tmpdir(), 'scriptmcp-library-test-')), home = join(base, 'home');
  const instances = [];
  t.after(async () => {
    for (const library of instances) await library.close();
    assert.equal(dirname(resolve(base)), resolve(tmpdir()));
    assert.ok(base.includes('scriptmcp-library-test-'));
    await fs.rm(base, { recursive: true, force: true });
  });
  /** Construct/start another instance after its predecessor closes. @returns {Promise<FileLibrary>} Ready instance. @throws {Error} Startup failure. */
  async function open() { const library = new FileLibrary({ home, scanIntervalMs: 10000, ...options }); instances.push(library); await library.start(); return library; }
  return { base, home, open, library: await open() };
}

test('reviewed backup restores selected identities and values atomically while plain import stays additive', { timeout: 30000 }, async t => {
  const { library } = await fixture(t);
  const request = (action,params) => library.request(action,params);
  const first = (await request('scripts.create',{source:source('One'),enabled:false})).script;
  const second = (await request('scripts.create',{source:source('Two')})).script;
  const backup = await request('scripts.export');
  const get = async id => (await request('scripts.get',{id})).script;
  const target = ({id,revision,valuesRevision}) => ({id,revision,valuesRevision});
  const restore = (scripts,targets) => request('scripts.restoreBackup',{backup:{...backup,scripts},targets});
  await assert.rejects(request('scripts.import',{backup}),{code:'CONFLICT'});
  const edited = (await request('scripts.update',{id:first.id,source:source('One','void 2;'),expectedRevision:first.revision})).script;
  const old = target(edited);
  await request('scripts.values.set',{id:first.id,values:{a:3},expectedRevision:0});
  const before = await get(first.id), other = await get(second.id);
  await assert.rejects(restore(backup.scripts,[old,target(other)]),{code:'CONFLICT'});
  await assert.rejects(restore([backup.scripts[0]],[{...target(before),revision:first.revision}]),{code:'CONFLICT'});
  await assert.rejects(restore([{...backup.scripts[0],source:source('Other')}],[target(before)]),/identity/);
  await assert.rejects(restore([backup.scripts[0],backup.scripts[0]],[target(before),target(before)]),/repeated/);
  await assert.rejects(restore([backup.scripts[0],{source:source('Three'),filename:second.filename}],[target(before),null]),{code:'CONFLICT'});
  assert.deepEqual(await get(first.id),before);
  const initial = library.status().generation;
  const result = await restore([backup.scripts[0],{source:source('Three'),enabled:false}],[target(before),null]);
  assert.equal(result.imported,1); assert.equal(result.restored,1);
  assert.equal(library.status().generation,initial+1);
  const restored = await get(first.id);
  assert.equal(restored.source,first.source); assert.equal(restored.filePath,first.filePath);
  assert.equal(await fs.readFile(first.filePath,'utf8'),first.source);
  assert.equal(restored.revision,before.revision+1);
  assert.equal(restored.valuesRevision,before.valuesRevision+1);
  assert.deepEqual(restored.values,{}); assert.equal(restored.enabled,false);
  assert.deepEqual(await get(second.id),other);
  await restore([backup.scripts[0]],[target(restored)]);
  assert.equal(library.status().generation,initial+1);
  await restore([{...backup.scripts[0],values:{x:true}}],[target(restored)]);
  const changed = await get(first.id);
  assert.equal(changed.revision,restored.revision); assert.equal(changed.valuesRevision,restored.valuesRevision+1);
  assert.deepEqual(changed.values,{x:true});
  await request('scripts.delete',{id:first.id,expectedRevision:changed.revision});
  await restore([backup.scripts[0]],[target(await get(first.id))]);
  assert.equal((await get(first.id)).deletedAt,null);
});

test('MCP creation writes exact CRLF/BOM UTF-8 bytes and broadcasts only persisted state', { timeout: 15000 }, async t => {
  const { library } = await fixture(t);
  const text = '\uFEFF' + source('שלום').replace(/\n/g, '\r\n');
  const changes = [];
  library.on('change', event => changes.push(event));
  const { script } = await library.request('scripts.create', { source: text });
  assert.deepEqual(await fs.readFile(script.filePath), Buffer.from(text));
  const state = JSON.parse(await fs.readFile(join(library.home, 'library-state.json'), 'utf8'));
  assert.equal(state.db.scripts[script.id].source, text);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].generation, state.generation);
  const snapshot = await library.snapshot();
  assert.equal(snapshot.scripts[0].id, script.id);
  assert.equal(snapshot.scripts[0].source, text);
  assert.equal(JSON.stringify(snapshot).includes(state.db.scripts[script.id].capability), false);
});

test('recursive external .js files create/update stable identities and filesystem deletion trashes them', { timeout: 15000 }, async t => {
  const { library } = await fixture(t, { scanIntervalMs: 20 });
  const directory = join(library.scriptsDirectory, 'nested'); await fs.mkdir(directory);
  const path = join(directory, 'ordinary.js'); await fs.writeFile(path, source('External'));
  const first = await until(async () => (await library.snapshot()).scripts.find(item => item.name === 'External'));
  await fs.writeFile(path, source('External', 'void 2;'));
  const updated = await until(async () => (await library.snapshot()).scripts.find(item => item.id === first.id && item.source.includes('void 2;')));
  assert.equal(updated.revision, first.revision + 1);
  await fs.unlink(path);
  const deleted = await until(async () => (await library.snapshot()).scripts.find(item => item.id === first.id && item.deletedAt));
  assert.ok(deleted.deletedAt);
  await fs.writeFile(path, source('External', 'void 3;'));
  const restored = await until(async () => (await library.snapshot()).scripts.find(item => item.id === first.id && !item.deletedAt && item.source.includes('void 3;')));
  assert.equal(restored.enabled, true);
  assert.ok(restored.revision > deleted.revision);
});

test('external edits produce revision conflicts instead of blind MCP overwrites', { timeout: 15000 }, async t => {
  const { library } = await fixture(t);
  const { script } = await library.request('scripts.create', { source: source() });
  const edited = source('One', 'const editedOutside = true;');
  await fs.writeFile(script.filePath, edited);
  await assert.rejects(library.request('scripts.update', { id: script.id, source: source('One', 'void 99;'), expectedRevision: script.revision }), { code: 'CONFLICT' });
  assert.equal(await fs.readFile(script.filePath, 'utf8'), edited);
  assert.equal((await library.request('scripts.get', { id: script.id })).script.source, edited);
});

test('an unambiguous external move preserves identity/revision and subsequent manager edits use the new path', { timeout: 15000 }, async t => {
  const { library } = await fixture(t);
  const { script } = await library.request('scripts.create', { source: source('Moved') });
  await library.request('scripts.values.set', { id: script.id, values: { retained: true }, expectedRevision: 0 });
  const folder = join(library.scriptsDirectory, 'organized'); await fs.mkdir(folder);
  const movedPath = join(folder, 'renamed.js'); await fs.rename(script.filePath, movedPath);
  await library.scan();
  const records = (await library.snapshot()).scripts;
  assert.equal(records.length, 1);
  assert.equal(records[0].id, script.id);
  assert.equal(records[0].revision, script.revision);
  assert.equal(records[0].deletedAt, null);
  assert.equal(records[0].filePath, movedPath);
  assert.deepEqual(records[0].values, { retained: true });
  const updatedSource = source('Moved', 'void 8;');
  await library.request('scripts.update', { id: script.id, source: updatedSource, expectedRevision: script.revision });
  assert.equal(await fs.readFile(movedPath, 'utf8'), updatedSource);
  await assert.rejects(fs.readFile(script.filePath), { code: 'ENOENT' });
});

test('invalid/partial/headerless managed files retain last good source and deactivate until repaired', { timeout: 15000 }, async t => {
  const { library } = await fixture(t);
  const { script } = await library.request('scripts.create', { source: source() });
  for (const bad of [source('One', 'const broken = ;'), '// ==UserScript==\n// @name One\n', 'console.log("not a userscript");']) {
    await fs.writeFile(script.filePath, bad); await library.scan();
    const current = (await library.snapshot()).scripts[0];
    assert.equal(current.enabled, false);
    assert.equal(current.source, script.source);
    assert.equal(await fs.readFile(script.filePath, 'utf8'), bad);
    assert.ok(library.status().errors.some(error => error.path));
    await assert.rejects(library.request('scripts.toggle', { id: script.id, enabled: true, expectedRevision: current.revision }), { code: 'CONFLICT' });
  }
  await fs.writeFile(script.filePath, source('One', 'void 4;')); await library.scan();
  const restored = (await library.snapshot()).scripts[0];
  assert.equal(restored.enabled, true);
  assert.ok(restored.source.includes('void 4;'));
  assert.equal(library.status().errors.length, 0);
});

test('unmanaged headerless JavaScript is ignored and invalid userscript diagnostics emit without a generation change', { timeout: 15000 }, async t => {
  const { library } = await fixture(t);
  await fs.writeFile(join(library.scriptsDirectory, 'utility.js'), 'const utility = 1;');
  await library.scan();
  assert.deepEqual((await library.snapshot()).scripts, []);
  const before = library.status().generation, diagnostics = [];
  library.on('diagnostic', state => diagnostics.push(state));
  await fs.writeFile(join(library.scriptsDirectory, 'invalid.js'), source('Invalid', 'const = ;'));
  await library.scan();
  assert.equal(library.status().generation, before);
  assert.ok(diagnostics.at(-1).errors.some(item => item.path === 'invalid.js'));
});

test('restart preserves IDs/revisions/values and __proto__ keys', { timeout: 15000 }, async t => {
  const { library, open } = await fixture(t);
  const { script } = await library.request('scripts.create', { source: source() });
  const values = JSON.parse('{"__proto__":{"kept":true},"count":2}');
  await library.request('scripts.values.set', { id: script.id, values, expectedRevision: 0 });
  const before = await library.snapshot(); await library.close();
  const restarted = await open(), after = await restarted.snapshot();
  assert.deepEqual(after, before);
  assert.equal(Object.hasOwn(after.scripts[0].values, '__proto__'), true);
});

test('value patches carry context and reject stale source authority independently from values revisions', { timeout: 15000 }, async t => {
  const { library } = await fixture(t);
  const { script } = await library.request('scripts.create', { source: source() });
  const events = []; library.on('change', event => events.push(event));
  assert.deepEqual(await library.request('values.change', { id: script.id, patch: { a: 1 }, remove: [], contextId: 'profile-frame', expectedSourceRevision: 1 }), { values: { a: 1 }, revision: 1 });
  assert.equal(events.at(-1).contextId, 'profile-frame');
  await library.request('scripts.update', { id: script.id, source: source('One', 'void 2;'), expectedRevision: 1 });
  await assert.rejects(library.request('values.change', { id: script.id, patch: { stale: true }, remove: [], expectedSourceRevision: 1 }), { code: 'CONFLICT' });
  assert.deepEqual((await library.request('scripts.values.get', { id: script.id })).values, { a: 1 });
});

test('manager delete/restore owns the file lifecycle and trash export remains disabled on import', { timeout: 15000 }, async t => {
  const { library } = await fixture(t);
  const { script } = await library.request('scripts.create', { source: source() });
  await library.request('scripts.delete', { id: script.id, expectedRevision: 1 });
  await assert.rejects(fs.readFile(script.filePath), { code: 'ENOENT' });
  await library.scan(); assert.ok((await library.snapshot()).scripts[0].deletedAt);
  await library.request('scripts.restore', { id: script.id, expectedRevision: 2 });
  assert.equal(await fs.readFile(script.filePath, 'utf8'), script.source);
  await library.request('scripts.delete', { id: script.id, expectedRevision: 3 });
  const backup = await library.request('scripts.export', { includeDeleted: true });
  assert.equal(backup.scripts[0].deleted, true);
  await library.request('scripts.purge', { id: script.id, expectedRevision: 4 });
  await library.request('scripts.import', { backup });
  const imported = (await library.snapshot()).scripts[0];
  assert.ok(imported.deletedAt);
  await assert.rejects(fs.readFile(imported.filePath), { code: 'ENOENT' });
});

test('a state-write failure rolls source changes back and emits no committed change', { timeout: 15000 }, async t => {
  const { library } = await fixture(t);
  const { script } = await library.request('scripts.create', { source: source() });
  const before = await library.snapshot(), events = [];
  library.on('change', event => events.push(event));
  const writeState = library.transactions.writeState.bind(library.transactions);
  library.transactions.writeState = async () => { library.transactions.writeState = writeState; throw new Error('Injected state disk failure'); };
  await assert.rejects(library.request('scripts.update', { id: script.id, source: source('One', 'void 3;'), expectedRevision: 1 }), /Injected state disk failure/);
  assert.deepEqual(await library.snapshot(), before);
  assert.equal(await fs.readFile(script.filePath, 'utf8'), script.source);
  assert.equal(events.length, 0);
  await assert.rejects(fs.readFile(join(library.home, '.library-transaction.json')), { code: 'ENOENT' });
  await library.request('scripts.update', { id: script.id, source: source('One', 'void 4;'), expectedRevision: 1 });
  assert.equal(events.length, 1);
});

test('an interrupted prepared transaction recovers before file adoption on restart', { timeout: 15000 }, async t => {
  const { library, open } = await fixture(t);
  const { script } = await library.request('scripts.create', { source: source() });
  const beforeState = await fs.readFile(join(library.home, 'library-state.json'), 'utf8');
  const before = JSON.parse(beforeState), next = structuredClone(before), replacement = source('One', 'void 88;');
  next.generation++;
  next.db.scripts[script.id].source = replacement;
  next.db.scripts[script.id].sourceHash = digest(replacement);
  next.db.scripts[script.id].revision++;
  const journal = { schema: 1, id: randomUUID(), beforeState, afterState: JSON.stringify(next), operations: [{ path: before.files[script.id].path,
    before: Buffer.from(script.source).toString('base64'), after: Buffer.from(replacement).toString('base64') }] };
  await library.close();
  await fs.writeFile(script.filePath, replacement);
  await fs.writeFile(join(library.home, '.library-transaction.json'), JSON.stringify(journal));
  const recovered = await open();
  assert.equal(await fs.readFile(script.filePath, 'utf8'), script.source);
  assert.equal((await recovered.snapshot()).scripts[0].revision, 1);
  await assert.rejects(fs.readFile(join(library.home, '.library-transaction.json')), { code: 'ENOENT' });
});

test('private cache adoption preserves IDs/revisions only into an empty host', { timeout: 15000 }, async t => {
  const { library } = await fixture(t);
  const id = randomUUID(), text = source('Previous profile');
  assert.deepEqual(await library.request('library.adopt', { scripts: [{ id, source: text, enabled: false, revision: 7, valuesRevision: 3, values: { kept: true }, deletedAt: null }] }), { adopted: 1 });
  const record = (await library.snapshot()).scripts[0];
  assert.equal(record.id, id); assert.equal(record.revision, 7); assert.equal(record.valuesRevision, 3);
  assert.deepEqual(record.values, { kept: true }); assert.equal(record.enabled, false);
  await assert.rejects(library.request('library.adopt', { scripts: [] }), { code: 'CONFLICT' });
  assert.equal((await library.snapshot()).scripts.length, 1);
});

test('duplicate identities and a second live owner cannot overwrite the library', { timeout: 15000 }, async t => {
  const { library, home } = await fixture(t);
  await library.request('scripts.create', { source: source() });
  await fs.writeFile(join(library.scriptsDirectory, 'duplicate.js'), source());
  await library.scan();
  assert.equal((await library.snapshot()).scripts.length, 1);
  assert.ok(library.status().errors.some(item => item.code === 'CONFLICT'));
  const second = new FileLibrary({ home });
  await assert.rejects(second.start(), { code: 'LIBRARY_LOCKED' });
  await second.close();
  assert.equal((await library.snapshot()).scripts.length, 1);
});

test('traversal mappings and directory junctions are refused without reading or deleting outside files', { timeout: 15000 }, async t => {
  const { library, base, home } = await fixture(t);
  for (const name of ['../outside.js', 'folder/../../outside.js', 'C:/outside.js', 'folder\\outside.js', 'file.js:stream', 'nul.js']) {
    assert.throws(() => ownedPath(library.scriptsDirectory, name), { code: 'VALIDATION_ERROR' });
  }
  const outside = join(base, 'outside'); await fs.mkdir(outside);
  const sentinel = join(outside, 'outside.js'); await fs.writeFile(sentinel, source('Outside'));
  await fs.symlink(outside, join(library.scriptsDirectory, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  await library.scan();
  assert.equal((await library.snapshot()).scripts.length, 0);
  assert.ok(library.status().errors.some(item => item.code === 'UNSAFE_PATH'));
  assert.equal(await fs.readFile(sentinel, 'utf8'), source('Outside'));
  await library.close();
  const statePath = join(home, 'library-state.json'), state = JSON.parse(await fs.readFile(statePath, 'utf8'));
  state.files.fake = { path: '../outside.js', diskHash: null };
  state.db.scripts.fake = {};
  await fs.writeFile(statePath, JSON.stringify(state));
  const corrupted = new FileLibrary({ home });
  await assert.rejects(corrupted.start(), { code: 'VALIDATION_ERROR' });
  await corrupted.close();
  assert.equal(await fs.readFile(sentinel, 'utf8'), source('Outside'));
});
