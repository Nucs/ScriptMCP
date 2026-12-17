/** Release instruction synchronization; every write targets a private home and staging itself is injected. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, stat, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { syncInstructions } from '../scripts/sync-instructions.mjs';
import { stageRelease } from '../scripts/stage-chrome.mjs';
import { digest } from '../server/library-files.mjs';

const exec = promisify(execFile), cli = fileURLToPath(new URL('../scripts/sync-instructions.mjs', import.meta.url));
const sourcePath = fileURLToPath(new URL('../AGENTS.md', import.meta.url));

/** Own a private home; no test may infer the owner's default home. @param {object} t Test context. @returns {Promise<object>} Isolated paths/environment. */
async function fixture(t) {
  const base = await mkdtemp(join(tmpdir(), 'scriptmcp-instructions-release-')), home = join(base, 'home');
  t.after(async () => { assert.equal(dirname(resolve(base)), resolve(tmpdir())); assert.ok(base.includes('scriptmcp-instructions-release-')); await rm(base, { recursive: true, force: true }); });
  return { base, home, path: join(home, 'scripts', 'AGENTS.md'), env: { ...process.env, SCRIPTMCP_HOME: home } };
}

test('explicit CLI honors SCRIPTMCP_HOME from another cwd and reports exact bytes without touching extension staging', async t => {
  const { base, path, env } = await fixture(t), expected = await readFile(sourcePath);
  const invoke = () => exec(process.execPath, [cli], { cwd: base, env, windowsHide: true, timeout: 10000 });
  const first = JSON.parse((await invoke()).stdout);
  assert.deepEqual(first, { path, sourceHash: digest(expected), updated: true });
  assert.deepEqual(await readFile(path), expected);
  const before = (await stat(path)).mtimeMs, again = JSON.parse((await invoke()).stdout);
  assert.equal(again.updated, false); assert.equal(again.sourceHash, first.sourceHash); assert.equal((await stat(path)).mtimeMs, before);
});

test('created, updated and unchanged successful stages all synchronize instructions after staging', async t => {
  const { home, path } = await fixture(t), expected = await readFile(sourcePath);
  for (const status of ['created', 'updated', 'unchanged']) {
    await mkdir(dirname(path), { recursive: true });
    const previous = Buffer.from(`# Previous ${status} guidance\r\n`); await writeFile(path, previous);
    const order = [], staged = { status, target: join(home, 'fixture-only-stage'), sourceHash: 'fixture-extension-hash' };
    const result = await stageRelease({ stage: async () => { order.push('stage'); return staged; }, sync: async () => { order.push('sync'); return syncInstructions({ SCRIPTMCP_HOME: home }); } });
    assert.deepEqual(order, ['stage', 'sync']); assert.equal(result.status, status); assert.equal(result.sourceHash, staged.sourceHash);
    assert.equal(result.instructions.path, path); assert.equal(result.instructions.sourceHash, digest(expected)); assert.equal(result.instructions.updated, true);
    assert.deepEqual(await readFile(path), expected); assert.deepEqual(await readFile(result.instructions.backupPath), previous);
    await assert.rejects(stat(staged.target), { code: 'ENOENT' }, 'The injected stage must never create a deployment.');
  }
});

test('failed validation/staging never synchronizes instructions', async t => {
  const { home } = await fixture(t); let synchronized = false;
  const failure = new Error('Fixture stale build');
  await assert.rejects(stageRelease({ stage: async () => { throw failure; }, sync: async () => { synchronized = true; return syncInstructions({ SCRIPTMCP_HOME: home }); } }), error => error === failure);
  assert.equal(synchronized, false); await assert.rejects(stat(home), { code: 'ENOENT' });
});

test('instruction failures after staging are explicit partial success and preserve the conflicting destination', async t => {
  const { home, path } = await fixture(t); await mkdir(path, { recursive: true });
  const staged = { status: 'unchanged', target: join(home, 'fixture-only-stage') };
  await assert.rejects(stageRelease({ stage: async () => staged, sync: () => syncInstructions({ SCRIPTMCP_HOME: home }) }), error => {
    assert.match(error.message, /Extension staging completed \(unchanged\).*instructions synchronization failed/);
    assert.deepEqual(error.stageResult, staged); return true;
  });
  assert.equal((await stat(path)).isDirectory(), true);
});

test('CLI rejects arguments and reports synchronization errors with nonzero exit status', async t => {
  const { base, home, path, env } = await fixture(t);
  await assert.rejects(exec(process.execPath, [cli, '--unexpected'], { cwd: base, env, windowsHide: true, timeout: 10000 }), error => error.code === 1 && /Usage:/.test(error.stderr));
  await assert.rejects(stat(home), { code: 'ENOENT' });
  await mkdir(path, { recursive: true });
  await assert.rejects(exec(process.execPath, [cli], { cwd: base, env, windowsHide: true, timeout: 10000 }), error => error.code === 1 && /instructions synchronization failed/.test(error.stderr));
});
