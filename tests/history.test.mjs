/** Real local Git + file-library regression. All repositories/homes are disposable and have no remotes. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { FileLibrary } from '../server/library.mjs';

/** Valid exact source. @param {string} body Body. @returns {string} Userscript. */
function source(body = 'void 1;') { return `// ==UserScript==\r\n// @name Git fixture\r\n// @namespace history-test\r\n// @match https://example.invalid/*\r\n// @grant none\r\n// ==/UserScript==\r\n${body}\r\n`; }
/** Create owned temporary state and bounded cleanup. @param {object} t Test context. @param {object} [options] FileLibrary overrides. @returns {Promise<object>} Fixture. */
async function fixture(t, options = {}) {
  const base = await mkdtemp(join(tmpdir(), 'scriptmcp-history-')), home = join(base, 'home'), instances = [];
  const open = async (extra = {}) => { const library = new FileLibrary({ home, scanIntervalMs: 10000, ...options, ...extra }); instances.push(library); await library.start(); return library; };
  t.after(async () => { for (const library of instances) await library.close(); assert.equal(dirname(resolve(base)), resolve(tmpdir())); assert.ok(base.includes('scriptmcp-history-')); await rm(base, { recursive: true, force: true }); });
  return { base, home, open, library: await open() };
}

test('Git versions exact source, keeps values out, diffs and restores through a new guarded revision', { timeout: 15000 }, async t => {
  const { library } = await fixture(t);
  const initial = '\uFEFF' + source(), { script } = await library.request('scripts.create', { source: initial });
  const first = (await library.request('history.list', { id: script.id })).entries[0].commit;
  assert.equal((await library.request('history.get', { id: script.id, commit: first })).source, initial);
  await library.request('scripts.values.set', { id: script.id, values: { secret: 'NOT-IN-GIT' }, expectedRevision: 0 });
  assert.equal(library.history.head, first);
  const secondSource = initial.replace('void 1;', 'void 2;');
  const changed = await library.request('scripts.update', { id: script.id, source: secondSource, expectedRevision: script.revision });
  const second = library.history.head; assert.notEqual(second, first);
  const diff = await library.request('history.diff', { id: script.id, commit: first });
  assert.match(diff.diff, /-void 1;/); assert.match(diff.diff, /\+void 2;/);
  const restored = await library.request('history.restore', { id: script.id, commit: first, expectedRevision: changed.script.revision });
  assert.equal(restored.script.source, initial); assert.deepEqual(restored.script.values, { secret: 'NOT-IN-GIT' });
  assert.equal(restored.script.revision, changed.script.revision + 1); assert.notEqual(library.history.head, second);
  assert.equal((await library.request('history.list', { id: script.id })).entries.length, 3);
  const tree = await library.history.command(['ls-tree', '-r', '--name-only', 'HEAD']);
  assert.equal(tree.includes('values'), false); assert.equal(tree.includes('config'), false);
  assert.equal((await library.history.command(['remote'])).trim(), '');
  await assert.rejects(library.request('history.restore', { id: script.id, commit: first, expectedRevision: 1 }), /revision|changed|conflict/i);
  await assert.rejects(library.request('history.get', { id: script.id, commit: '--help' }), /commit ID/);
});

test('external edits and trash/restore are recorded without touching another Git worktree', { timeout: 15000 }, async t => {
  const { library } = await fixture(t);
  await writeFile(join(library.scriptsDirectory, '.git'), 'unrelated gitdir marker');
  const path = join(library.scriptsDirectory, 'external.user.js'); await writeFile(path, source()); await library.scan();
  let record = (await library.request('scripts.list')).scripts[0];
  await writeFile(path, source('void 3;')); await library.scan();
  record = (await library.request('scripts.get', { id: record.id })).script;
  const removed = await library.request('scripts.delete', { id: record.id, expectedRevision: record.revision });
  const deletedHead = library.history.head;
  assert.equal((await library.request('history.get', { id: record.id, commit: deletedHead })).deleted, true);
  await library.request('scripts.restore', { id: record.id, expectedRevision: removed.script.revision });
  assert.equal((await library.request('history.list', { id: record.id })).entries.length, 4);
  assert.equal(await readFile(join(library.scriptsDirectory, '.git'), 'utf8'), 'unrelated gitdir marker');
});

test('a Git outage leaves source writes explicit and recoverable; restart catches up saved sources', { timeout: 15000 }, async t => {
  const { library, open } = await fixture(t);
  const { script } = await library.request('scripts.create', { source: source() });
  const first = library.history.head;
  library.history.executable = 'scriptmcp-nonexistent-git-test';
  const changed = await library.request('scripts.update', { id: script.id, source: source('void 4;'), expectedRevision: script.revision });
  assert.equal(changed.history.available, false); assert.equal(changed.history.pending, true);
  assert.match(changed.history.error, /Git/); assert.equal(await readFile(script.filePath, 'utf8'), source('void 4;'));
  assert.ok(library.status().warnings.some(value => value.startsWith('Git history:')));
  await library.close(); const reopened = await open();
  assert.equal(reopened.history.status().available, true); assert.notEqual(reopened.history.head, first);
  assert.equal((await reopened.request('history.get', { id: script.id, commit: reopened.history.head })).source, source('void 4;'));
});

test('an unrelated existing history directory is never initialized or overwritten', { timeout: 10000 }, async t => {
  const { home, library } = await fixture(t);
  const repo = join(home, 'history.git'); await mkdir(repo); await writeFile(join(repo, 'owner-data.txt'), 'keep');
  const result = await library.request('scripts.create', { source: source() });
  assert.equal(result.history.available, false); assert.match(result.history.error, /not owned/);
  assert.equal(await readFile(join(repo, 'owner-data.txt'), 'utf8'), 'keep');
  assert.equal(await readFile(result.script.filePath, 'utf8'), source());
});

test('one history request never retries a failed Git initialization; later saves and recovery remain durable', { timeout: 15000 }, async t => {
  const { library } = await fixture(t);
  const { script } = await library.request('scripts.create', { source: source() });
  const commit = library.history.head, command = library.history.command.bind(library.history);
  let attempts = 0;
  library.history.ready = false;
  library.history.command = async () => { attempts++; await new Promise(resolve => setTimeout(resolve, 5)); throw new Error('Fixture Git timeout'); };
  const status = await library.request('history.status');
  assert.equal(status.available, false); assert.equal(status.pending, true); assert.equal(attempts, 1);
  for (const action of ['history.list', 'history.get', 'history.diff', 'history.restore']) {
    const before = attempts;
    await assert.rejects(library.request(action, { id: script.id, commit, expectedRevision: script.revision }), error => error.code === 'HISTORY_UNAVAILABLE');
    assert.equal(attempts - before, 1, action + ' must make only one explicit retry');
  }
  const beforeSave = attempts;
  const changed = await library.request('scripts.update', { id: script.id, source: source('void 8;'), expectedRevision: script.revision });
  assert.equal(changed.history.pending, true); assert.equal(attempts, beforeSave);
  assert.equal(await readFile(script.filePath, 'utf8'), source('void 8;'));
  library.history.command = command; library.history.retryAt = 0;
  await library.scan();
  assert.equal(library.history.status().available, true); assert.notEqual(library.history.head, commit);
  assert.equal((await library.request('history.get', { id: script.id, commit: library.history.head })).source, source('void 8;'));
});
