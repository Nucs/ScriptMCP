/** Complementary polling-lifecycle checks using a private canonical file and private ScriptMCP home. */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { FileLibrary } from '../server/library.mjs';
import { digest } from '../server/library-files.mjs';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
/** Windows can deny an atomic replacement while the polling reader has the old file open.
 * Retry only that transient fixture-write collision, with a finite deadline; assertions are never retried.
 * @param {string} from Staged fixture. @param {string} to Canonical fixture. @returns {Promise<void>} Published.
 */
async function replaceFixture(from, to) {
  const deadline = Date.now() + 1000;
  for (;;) {
    try { await fs.rename(from, to); return; }
    catch (error) { if (process.platform !== 'win32' || !['EPERM', 'EBUSY'].includes(error.code) || Date.now() >= deadline) throw error; await pause(10); }
  }
}
/** Wait for a real poll result, retaining the last observation on timeout. @param {Function} read Read. @param {Function} matches Match. @returns {Promise<*>} Matched value. */
async function until(read, matches = Boolean) {
  const deadline = Date.now() + 5000; let last;
  while (Date.now() < deadline) { last = await read(); if (matches(last)) return last; await pause(20); }
  throw Error('Instruction polling timed out: ' + String(last));
}
/** Create a completely private canonical source and home, and close before removing the owned directory. @param {object} t Test context. @returns {Promise<object>} Paths/library. */
async function fixture(t) {
  const base = await fs.mkdtemp(join(tmpdir(), 'scriptmcp-instructions-live-')), home = join(base, 'home'), project = join(base, 'project');
  await fs.mkdir(project); const canonical = join(project, 'AGENTS.md'), destination = join(home, 'scripts', 'AGENTS.md');
  const first = Buffer.from('# Private first version\r\n'); await fs.writeFile(canonical, first);
  const library = new FileLibrary({ home, instructionsSource: canonical, scanIntervalMs: 20 });
  t.after(async () => { await library.close(); assert.equal(dirname(resolve(base)), resolve(tmpdir())); assert.ok(base.includes('scriptmcp-instructions-live-')); await fs.rm(base, { recursive: true, force: true }); });
  await library.start(); return { base, home, canonical, destination, first, library };
}

test('rapid atomic source replacements and delete-recreate converge without library or history mutations', { timeout: 15000 }, async t => {
  const { home, canonical, destination, first, library } = await fixture(t), before = await library.snapshot(), head = library.history.head;
  const completeVersions = [first];
  for (let index = 0; index < 4; index++) {
    for (const suffix of ['intermediate', 'latest']) {
      const bytes = Buffer.from(`\uFEFF# Complete ${index} ${suffix} Ω\r\n`); completeVersions.push(bytes);
      await fs.writeFile(canonical + '.next', bytes); await replaceFixture(canonical + '.next', canonical);
    }
    const latest = completeVersions.at(-1); await until(() => fs.readFile(destination), value => value.equals(latest));
  }
  const lastGood = await fs.readFile(destination); await fs.unlink(canonical);
  await until(() => library.status().errors.some(error => error.code === 'INSTRUCTIONS_SYNC_FAILED'));
  assert.deepEqual(await fs.readFile(destination), lastGood);
  const repaired = Buffer.from('# Recreated canonical source\n'); completeVersions.push(repaired);
  await fs.writeFile(canonical + '.next', repaired); await replaceFixture(canonical + '.next', canonical);
  await until(() => fs.readFile(destination), value => value.equals(repaired));
  await until(() => library.status().errors.every(error => error.code !== 'INSTRUCTIONS_SYNC_FAILED'));
  assert.deepEqual(await library.snapshot(), before); assert.equal(library.history.head, head);
  await assert.rejects(fs.stat(join(home, 'history.git')), { code: 'ENOENT' });
  for (const name of await fs.readdir(join(home, 'instruction-backups'))) {
    const bytes = await fs.readFile(join(home, 'instruction-backups', name));
    assert.ok(completeVersions.some(version => version.equals(bytes)), 'Every backup contains one complete observed canonical version');
    assert.equal(name, `AGENTS.${digest(bytes)}.md`);
  }
});

test('closing a library drains its scan and stops later instruction polling and file adoption', { timeout: 15000 }, async t => {
  const { home, canonical, destination, first, library } = await fixture(t);
  await library.close(); const before = await fs.readFile(join(home, 'library-state.json'));
  await fs.writeFile(canonical + '.next', '# Changed after close\n'); await fs.rename(canonical + '.next', canonical);
  await fs.writeFile(join(home, 'scripts', 'after-close.js'), '// ==UserScript==\n// @name After close\n// @match https://example.invalid/*\n// @grant none\n// ==/UserScript==\nvoid 0;');
  await pause(160);
  assert.deepEqual(await fs.readFile(destination), first);
  assert.deepEqual(await fs.readFile(join(home, 'library-state.json')), before);
  assert.equal(library.closed, true); await assert.rejects(library.scan(), { code: 'CLOSED' });
  await assert.rejects(fs.stat(join(home, 'instruction-backups')), { code: 'ENOENT' });
  await assert.rejects(fs.stat(join(home, '.instructions-lock.json')), { code: 'ENOENT' });
});
