/** Human filenames and transactional rename regressions, using disposable homes only. */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { FileLibrary } from '../server/library.mjs';
import { TOOL_DEFINITIONS } from '../server/tools.mjs';

/** @param {string} name Script name. @param {string} [namespace] Identity namespace. @param {string} [body] Source body. @returns {string} Exact script. */
function source(name, namespace = 'filename-tests', body = 'void 1;') { return `// ==UserScript==\r\n// @name ${name}\r\n// @namespace ${namespace}\r\n// @match https://example.invalid/*\r\n// @grant none\r\n// ==/UserScript==\r\n${body}\r\n`; }
/** @param {object} t Test context. @param {object} [options] Library options. @returns {Promise<object>} Owned fixture and restart helper. */
async function fixture(t, options = {}) {
  const base = await fs.mkdtemp(join(tmpdir(), 'scriptmcp-filenames-')), home = join(base, 'home'), instances = [];
  const open = async () => { const library = new FileLibrary({ home, scanIntervalMs: 10000, ...options }); instances.push(library); await library.start(); return library; };
  t.after(async () => { for (const library of instances) await library.close(); assert.equal(dirname(resolve(base)), resolve(tmpdir())); assert.ok(base.includes('scriptmcp-filenames-')); await fs.rm(base, { recursive: true, force: true }); });
  return { base, home, library: await open(), open };
}

test('default filenames preserve human spaces and Unicode, using readable suffixes for reserved or unmanaged collisions', { timeout: 15000 }, async t => {
  const { library } = await fixture(t);
  const text = '\uFEFF' + source('My Script שלום');
  const first = (await library.request('scripts.create', { source: text })).script;
  assert.equal(first.filename, 'My Script שלום.js');
  assert.equal(await fs.readFile(first.filePath, 'utf8'), text);
  const second = (await library.request('scripts.create', { source: source('My Script שלום', 'another-namespace') })).script;
  assert.equal(second.filename, 'My Script שלום (2).js');
  await fs.writeFile(join(library.scriptsDirectory, 'Utility.js'), 'const unmanaged = true;');
  const third = (await library.request('scripts.create', { source: source('Utility') })).script;
  assert.equal(third.filename, 'Utility (2).js');
  assert.equal(await fs.readFile(join(library.scriptsDirectory, 'Utility.js'), 'utf8'), 'const unmanaged = true;');
  const reserved = (await library.request('scripts.create', { source: source('CON') })).script;
  assert.equal(reserved.filename, 'Userscript CON.js');
  assert.equal((await library.request('scripts.list')).scripts[0].filename, first.filename);
});

test('chosen nested names and external names stay exact; rename preserves ID, bytes, values and local Git history', { timeout: 15000 }, async t => {
  const { library, open } = await fixture(t);
  const text = source('Kept name');
  const original = (await library.request('scripts.create', { source: text, filename: 'Personal scripts/משלי.js' })).script;
  await library.request('scripts.values.set', { id: original.id, values: { kept: 9 }, expectedRevision: 0 });
  const initialCommit = library.history.head, capability = library.store.record(original.id).capability;
  const renamed = (await library.request('scripts.rename', { id: original.id, filename: 'Renamed source.user.js', expectedRevision: original.revision })).script;
  assert.equal(renamed.id, original.id); assert.equal(renamed.source, original.source); assert.equal(renamed.sourceHash, original.sourceHash);
  assert.deepEqual(renamed.values, { kept: 9 }); assert.equal(renamed.valuesRevision, 1); assert.equal(renamed.revision, original.revision + 1);
  assert.equal(library.store.record(original.id).capability, capability);
  assert.equal(await fs.readFile(renamed.filePath, 'utf8'), text); await assert.rejects(fs.readFile(original.filePath), { code: 'ENOENT' });
  assert.notEqual(library.history.head, initialCommit);
  assert.equal((await library.request('history.get', { id: original.id, commit: initialCommit })).path, original.filename);
  assert.equal((await library.request('history.get', { id: original.id, commit: library.history.head })).path, renamed.filename);
  await library.scan(); assert.equal((await library.snapshot()).scripts.length, 1);
  await fs.writeFile(renamed.filePath, source('Kept name', 'filename-tests', 'void 7;')); await library.scan();
  const changed = (await library.request('scripts.get', { id: original.id })).script;
  assert.equal(changed.filename, renamed.filename); assert.equal(changed.revision, renamed.revision + 1);
  const external = 'External exact name.user.js'; await fs.writeFile(join(library.scriptsDirectory, external), source('External source')); await library.scan();
  assert.equal((await library.snapshot()).scripts.find(script => script.name === 'External source').filename, external);
  const snapshot = await library.snapshot(); await library.close();
  assert.deepEqual(await (await open()).snapshot(), snapshot);
});

test('explicit filenames reject active, Trash, unmanaged and case collisions without changing either file', { timeout: 15000 }, async t => {
  const { library } = await fixture(t);
  const first = (await library.request('scripts.create', { source: source('First'), filename: 'Named.js' })).script;
  const second = (await library.request('scripts.create', { source: source('Second'), filename: 'Other.js' })).script;
  await assert.rejects(library.request('scripts.create', { source: source('Third'), filename: 'named.JS' }), { code: 'CONFLICT' });
  await assert.rejects(library.request('scripts.rename', { id: second.id, filename: 'NAMED.js', expectedRevision: second.revision }), { code: 'CONFLICT' });
  await library.request('scripts.delete', { id: first.id, expectedRevision: first.revision });
  await assert.rejects(library.request('scripts.rename', { id: second.id, filename: 'Named.js', expectedRevision: second.revision }), { code: 'CONFLICT' });
  await fs.writeFile(join(library.scriptsDirectory, 'untouched.js'), 'not a userscript');
  await assert.rejects(library.request('scripts.rename', { id: second.id, filename: 'untouched.js', expectedRevision: second.revision }), { code: 'CONFLICT' });
  await assert.rejects(library.request('scripts.rename', { id: second.id, filename: 'fresh.js', expectedRevision: 0 }), { code: 'CONFLICT' });
  assert.equal(await fs.readFile(second.filePath, 'utf8'), second.source);
  assert.equal(await fs.readFile(join(library.scriptsDirectory, 'untouched.js'), 'utf8'), 'not a userscript');
  const unchanged = await library.request('scripts.rename', { id: second.id, filename: second.filename, expectedRevision: second.revision });
  assert.equal(unchanged.script.revision, second.revision);
});

test('path escapes, Windows-invalid names, alternate streams and linked parents are rejected', { timeout: 15000 }, async t => {
  const { library, base } = await fixture(t);
  for (const filename of ['../escape.js', '/absolute.js', 'C:/absolute.js', 'dir\\file.js', 'a.js:stream', 'bad?.js', 'bad*.js', 'bad<.js', 'bad|.js', 'bad".js', 'bad\u0001.js', 'NUL.js', 'COM¹.js', 'LPT9.txt.js', 'CONIN$.js', 'folder./a.js', 'folder /a.js', 'folder//a.js', 'no-extension']) {
    await assert.rejects(library.request('scripts.create', { source: source('Invalid'), filename }), { code: 'VALIDATION_ERROR' }, filename);
  }
  const outside = join(base, 'outside'); await fs.mkdir(outside);
  await fs.symlink(outside, join(library.scriptsDirectory, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(library.request('scripts.create', { source: source('Linked'), filename: 'linked/escape.js' }), { code: 'UNSAFE_PATH' });
  assert.deepEqual(await fs.readdir(outside), []); assert.deepEqual((await library.snapshot()).scripts, []);
});

test('case-only rename and failed rename rollback preserve exact path spelling, state and source', { timeout: 15000 }, async t => {
  const { library } = await fixture(t);
  const script = (await library.request('scripts.create', { source: source('Case'), filename: 'lower.js' })).script;
  const before = await library.snapshot(), head = library.history.head;
  const writeState = library.transactions.writeState.bind(library.transactions);
  library.transactions.writeState = async () => { library.transactions.writeState = writeState; throw new Error('Fixture state failure'); };
  await assert.rejects(library.request('scripts.rename', { id: script.id, filename: 'LOWER.js', expectedRevision: script.revision }), /Fixture state failure/);
  assert.deepEqual(await library.snapshot(), before); assert.equal(library.history.head, head);
  assert.deepEqual((await fs.readdir(library.scriptsDirectory)).filter(name => name.toLowerCase() === 'lower.js'), ['lower.js']);
  assert.equal(await fs.readFile(script.filePath, 'utf8'), script.source);
  const renamed = (await library.request('scripts.rename', { id: script.id, filename: 'LOWER.js', expectedRevision: script.revision })).script;
  assert.equal(renamed.filename, 'LOWER.js'); assert.deepEqual((await fs.readdir(library.scriptsDirectory)).sort(), ['AGENTS.md', 'LOWER.js']);
  await library.scan(); assert.equal((await library.snapshot()).scripts[0].revision, renamed.revision);
  await assert.rejects(fs.readFile(join(library.home, '.library-transaction.json')), { code: 'ENOENT' });
});

test('a concurrent identical destination is preserved while rollback restores the original source', { timeout: 15000 }, async t => {
  const { library } = await fixture(t);
  const script = (await library.request('scripts.create', { source: source('Race'), filename: 'original.js' })).script;
  const commit = library.transactions.commit.bind(library.transactions), target = join(library.scriptsDirectory, 'destination.js');
  library.transactions.commit = async (...args) => { library.transactions.commit = commit; await fs.writeFile(target, script.source, { flag: 'wx' }); return commit(...args); };
  await assert.rejects(library.request('scripts.rename', { id: script.id, filename: 'destination.js', expectedRevision: script.revision }), { code: 'RECOVERY_REQUIRED' });
  assert.equal(await fs.readFile(target, 'utf8'), script.source);
  assert.equal(await fs.readFile(script.filePath, 'utf8'), script.source);
  assert.equal((await library.snapshot()).scripts[0].filename, 'original.js');
  assert.ok(await fs.readFile(join(library.home, '.library-transaction.json'), 'utf8'));
});

test('case-only rollback remains recoverable when cleanup is interrupted and rollback replays', { timeout: 15000 }, async t => {
  const { library, open } = await fixture(t);
  const script = (await library.request('scripts.create', { source: source('Replay'), filename: 'Original.js' })).script;
  library.transactions.writeState = async () => { throw new Error('Fixture state failure'); };
  library.transactions.cleanup = async () => { throw new Error('Fixture cleanup interruption'); };
  await assert.rejects(library.request('scripts.rename', { id: script.id, filename: 'ORIGINAL.js', expectedRevision: script.revision }), { code: 'RECOVERY_REQUIRED' });
  assert.deepEqual((await fs.readdir(library.scriptsDirectory)).sort(), ['AGENTS.md', 'Original.js']);
  assert.equal(await fs.readFile(script.filePath, 'utf8'), script.source);
  await library.close(); const recovered = await open();
  assert.equal((await recovered.snapshot()).scripts[0].filename, 'Original.js');
  assert.equal((await recovered.snapshot()).scripts[0].revision, script.revision);
  assert.deepEqual((await fs.readdir(recovered.scriptsDirectory)).sort(), ['AGENTS.md', 'Original.js']);
  await assert.rejects(fs.readFile(join(library.home, '.library-transaction.json')), { code: 'ENOENT' });
});

test('rollback completion survives interrupted cleanup after the original backup was deleted', { timeout: 15000 }, async t => {
  const { library, open } = await fixture(t);
  const script = (await library.request('scripts.create', { source: source('Partial cleanup'), filename: 'Original.js' })).script;
  library.transactions.writeState = async () => { throw new Error('Fixture state failure'); };
  library.transactions.cleanup = async journal => {
    assert.equal(JSON.parse(await fs.readFile(library.transactions.journalPath, 'utf8')).phase, 'rolled-back');
    await fs.unlink(library.transactions.backup(journal, 0));
    throw new Error('Fixture interruption after deleting rollback witness');
  };
  await assert.rejects(library.request('scripts.rename', { id: script.id, filename: 'ORIGINAL.js', expectedRevision: script.revision }), { code: 'RECOVERY_REQUIRED' });
  assert.deepEqual((await fs.readdir(library.scriptsDirectory)).sort(), ['AGENTS.md', 'Original.js']);
  await library.close(); const recovered = await open();
  assert.equal((await recovered.snapshot()).scripts[0].filename, 'Original.js');
  assert.equal((await recovered.snapshot()).scripts[0].revision, script.revision);
  assert.deepEqual((await fs.readdir(recovered.scriptsDirectory)).sort(), ['AGENTS.md', 'Original.js']);
  assert.equal(await fs.readFile(script.filePath, 'utf8'), script.source);
  await assert.rejects(fs.readFile(library.transactions.journalPath), { code: 'ENOENT' });
});

test('an interrupted rename rolls back its owned staging links before watcher adoption', { timeout: 15000 }, async t => {
  const { library, home, open } = await fixture(t);
  const script = (await library.request('scripts.create', { source: source('Recover'), filename: 'before.js' })).script;
  const beforeState = await fs.readFile(join(home, 'library-state.json'), 'utf8'), next = JSON.parse(beforeState), id = randomUUID();
  next.generation++; next.files[script.id].path = 'after.js'; next.db.scripts[script.id].revision++;
  const bytes = Buffer.from(script.source).toString('base64');
  const journal = { schema: 2, id, beforeState, afterState: JSON.stringify(next), operations: [{ path: 'before.js', before: bytes, after: null }, { path: 'after.js', before: null, after: bytes }] };
  await library.close(); const staging = join(home, '.transactions', id); await fs.mkdir(staging, { recursive: true });
  await fs.rename(script.filePath, join(staging, '0.before'));
  await fs.writeFile(join(staging, '1.after'), script.source);
  await fs.link(join(staging, '1.after'), join(library.scriptsDirectory, 'after.js'));
  await fs.writeFile(join(home, '.library-transaction.json'), JSON.stringify(journal));
  const recovered = await open();
  assert.equal((await recovered.snapshot()).scripts[0].filename, 'before.js');
  assert.deepEqual((await fs.readdir(recovered.scriptsDirectory)).sort(), ['AGENTS.md', 'before.js']);
  assert.equal(await fs.readFile(script.filePath, 'utf8'), script.source);
});

test('backup-v1 preserves chosen filenames, accepts old backups, and rejects collisions atomically', { timeout: 15000 }, async t => {
  const { library } = await fixture(t);
  const created = (await library.request('scripts.create', { source: source('Backup'), filename: 'Chosen folder/Chosen file.js' })).script;
  await library.request('scripts.values.set', { id: created.id, values: { preserved: true }, expectedRevision: 0 });
  const backup = await library.request('scripts.export');
  assert.equal(backup.version, 1); assert.equal(backup.scripts[0].filename, created.filename);
  await library.request('scripts.delete', { id: created.id, expectedRevision: 1 });
  await library.request('scripts.purge', { id: created.id, expectedRevision: 2 });
  await library.request('scripts.import', { backup });
  const restored = (await library.snapshot()).scripts[0];
  assert.equal(restored.filename, created.filename); assert.deepEqual(restored.values, { preserved: true });
  const oldBackup = { format: 'scriptmcp-backup', version: 1, scripts: [{ source: source('Old backup') }] };
  await library.request('scripts.import', { backup: oldBackup });
  assert.equal((await library.snapshot()).scripts.find(script => script.name === 'Old backup').filename, 'Old backup.js');
  const snapshot = await library.snapshot();
  await assert.rejects(library.request('scripts.import', { backup: { format: 'scriptmcp-backup', version: 1, scripts: [{ source: source('First import'), filename: 'same.js' }, { source: source('Second import'), filename: 'SAME.js' }] } }), { code: 'CONFLICT' });
  assert.deepEqual(await library.snapshot(), snapshot);
  await assert.rejects(fs.readFile(join(library.scriptsDirectory, 'same.js')), { code: 'ENOENT' });
});

test('MCP create and rename schemas expose the filename contract without allowing unknown fields', () => {
  const create = TOOL_DEFINITIONS.find(tool => tool.action === 'scripts.create'), rename = TOOL_DEFINITIONS.find(tool => tool.action === 'scripts.rename');
  assert.equal(create.schema.safeParse({ source: source('Schema'), filename: 'folder/name.js' }).success, true);
  assert.equal(rename.schema.safeParse({ id: 'script-id', filename: 'Name.js', expectedRevision: 2 }).success, true);
  assert.equal(rename.schema.safeParse({ id: 'script-id', filename: 'Name.js' }).success, false);
  assert.equal(rename.schema.safeParse({ id: 'script-id', filename: 'Name.js', expectedRevision: 2, overwrite: true }).success, false);
});
