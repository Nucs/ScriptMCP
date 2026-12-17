/** Exact workspace-instruction synchronization in disposable homes; no owner files or browser are used. */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { installWorkspaceInstructions } from '../server/workspace-instructions.mjs';
import { FileLibrary } from '../server/library.mjs';
import { digest, noLinks, readBytes } from '../server/library-files.mjs';

const sourcePath = fileURLToPath(new URL('../AGENTS.md', import.meta.url));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
/** Poll only private fixture state. */
async function until(read, accept = Boolean) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) { const value = await read(); if (accept(value)) return value; await pause(20); }
  throw new Error('Instruction fixture did not converge.');
}

/** @param {object} t Test context. @returns {Promise<object>} Owned home and destination. */
async function fixture(t) {
  const base = await fs.mkdtemp(join(tmpdir(), 'scriptmcp-instructions-')), home = join(base, 'home'), scripts = join(home, 'scripts');
  await fs.mkdir(scripts, { recursive: true });
  t.after(async () => { assert.equal(dirname(resolve(base)), resolve(tmpdir())); assert.ok(base.includes('scriptmcp-instructions-')); await fs.rm(base, { recursive: true, force: true }); });
  return { base, home, scripts, destination: join(scripts, 'AGENTS.md') };
}

test('library startup installs exact package bytes without a script, generation or Git history change', async t => {
  const { home, destination } = await fixture(t), library = new FileLibrary({ home, scanIntervalMs: 10000 });
  t.after(() => library.close());
  await library.start();
  assert.deepEqual(await fs.readFile(destination), await fs.readFile(sourcePath));
  assert.deepEqual(await library.snapshot(), { generation: 0, scripts: [] });
  assert.equal(library.history.head, null);
  await assert.rejects(fs.stat(join(home, 'history.git')), { code: 'ENOENT' });
});

test('an identical installation leaves the file identity and modification time untouched', async t => {
  const { home, destination } = await fixture(t);
  const first = await installWorkspaceInstructions(home); assert.equal(first.updated, true);
  await fs.utimes(destination, new Date('2001-01-01T00:00:00Z'), new Date('2001-01-01T00:00:00Z'));
  const before = await fs.stat(destination, { bigint: true });
  const lock = join(home, '.instructions-lock.json'), locked = JSON.stringify({ pid: process.pid, token: 'test-active-owner' });
  await fs.writeFile(lock, locked);
  const second = await installWorkspaceInstructions(home), after = await fs.stat(destination, { bigint: true });
  assert.equal(second.updated, false); assert.equal(second.sourceHash, first.sourceHash);
  assert.equal(after.ino, before.ino); assert.equal(after.mtimeNs, before.mtimeNs);
  assert.equal(await fs.readFile(lock, 'utf8'), locked, 'Identical copies do not wait for or modify a mutation lock.');
  await assert.rejects(fs.stat(join(home, 'instruction-backups')), { code: 'ENOENT' });
});

test('an update preserves exact prior bytes once outside scripts before replacing the installed copy', async t => {
  const { home, destination } = await fixture(t), previous = Buffer.from('\uFEFF# Previous custom instructions\r\nKeep these exact bytes.\r\n');
  await fs.writeFile(destination, previous);
  const result = await installWorkspaceInstructions(home), expectedBackup = join(home, 'instruction-backups', `AGENTS.${digest(previous)}.md`);
  assert.equal(result.updated, true); assert.equal(result.backupPath, expectedBackup);
  assert.deepEqual(await fs.readFile(expectedBackup), previous); assert.deepEqual(await fs.readFile(destination), await fs.readFile(sourcePath));
  const before = await fs.stat(expectedBackup, { bigint: true });
  await fs.writeFile(destination, previous); await installWorkspaceInstructions(home);
  assert.equal((await fs.stat(expectedBackup, { bigint: true })).mtimeNs, before.mtimeNs);
  assert.deepEqual(await fs.readdir(join(home, 'instruction-backups')), [`AGENTS.${digest(previous)}.md`]);
});

test('unsafe linked destinations and directory targets fail without touching outside bytes', async t => {
  const { base, home, destination } = await fixture(t), outside = join(base, 'outside');
  await fs.mkdir(outside); await fs.writeFile(join(outside, 'sentinel.md'), 'keep');
  await fs.symlink(outside, destination, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(installWorkspaceInstructions(home), { code: 'UNSAFE_PATH' });
  assert.equal(await fs.readFile(join(outside, 'sentinel.md'), 'utf8'), 'keep');
  await fs.unlink(destination); await fs.mkdir(destination);
  await assert.rejects(installWorkspaceInstructions(home), /ordinary file/);
  assert.deepEqual(await fs.readdir(destination), []);
});

test('a conflicting content-addressed backup stops replacement and preserves both files', async t => {
  const { home, destination } = await fixture(t), previous = Buffer.from('# Owner notes\n');
  await fs.writeFile(destination, previous); await fs.mkdir(join(home, 'instruction-backups'));
  const backup = join(home, 'instruction-backups', `AGENTS.${digest(previous)}.md`); await fs.writeFile(backup, 'unrelated backup bytes');
  await assert.rejects(installWorkspaceInstructions(home), { code: 'INSTRUCTIONS_BACKUP_CONFLICT' });
  assert.deepEqual(await fs.readFile(destination), previous); assert.equal(await fs.readFile(backup, 'utf8'), 'unrelated backup bytes');
  await assert.rejects(fs.stat(join(home, '.instructions-lock.json')), { code: 'ENOENT' });
});

test('a running library synchronizes atomic project edits and installed-copy edits without changing script state', { timeout: 15000 }, async t => {
  const { base, home, destination } = await fixture(t), canonical = join(base, 'canonical.md');
  const first = Buffer.from('# First instructions\r\n'), second = Buffer.from('\uFEFF# Second instructions\r\n');
  await fs.writeFile(canonical, first);
  const library = new FileLibrary({ home, scanIntervalMs: 20, instructionsSource: canonical }); t.after(() => library.close()); await library.start();
  const source = '// ==UserScript==\n// @name Instruction watcher fixture\n// @match https://example.invalid/*\n// @grant none\n// ==/UserScript==\nvoid 1;';
  const { script } = await library.request('scripts.create', { source });
  await library.request('scripts.values.set', { id: script.id, values: { retained: 7 }, expectedRevision: 0 });
  const snapshot = await library.snapshot(), head = library.history.head, capability = library.store.record(script.id).capability;
  const temporary = canonical + '.next'; await fs.writeFile(temporary, second); await fs.rename(temporary, canonical);
  await until(() => fs.readFile(destination), bytes => bytes.equals(second));
  assert.deepEqual(await library.snapshot(), snapshot); assert.equal(library.history.head, head); assert.equal(library.store.record(script.id).capability, capability);
  assert.deepEqual(await fs.readFile(join(home, 'instruction-backups', `AGENTS.${digest(first)}.md`)), first);
  const custom = Buffer.from('# Edited installed copy\n'); await fs.writeFile(destination, custom);
  await until(() => fs.readFile(destination), bytes => bytes.equals(second));
  assert.deepEqual(await fs.readFile(join(home, 'instruction-backups', `AGENTS.${digest(custom)}.md`)), custom);
  assert.deepEqual(await library.snapshot(), snapshot); assert.equal(library.history.head, head);
});

test('missing, empty or invalid project source retains the last copy and diagnostics recover while scripts keep scanning', { timeout: 15000 }, async t => {
  const { base, home, destination, scripts } = await fixture(t), canonical = join(base, 'canonical.md'), good = Buffer.from('# Good instructions\n');
  await fs.writeFile(canonical, good);
  const library = new FileLibrary({ home, scanIntervalMs: 20, instructionsSource: canonical }); t.after(() => library.close()); await library.start();
  const events = []; library.on('diagnostic', value => events.push(value.errors));
  await fs.unlink(canonical);
  await until(() => library.status().errors.some(error => error.code === 'INSTRUCTIONS_SYNC_FAILED'));
  const source = '// ==UserScript==\n// @name Still scanning\n// @match https://example.invalid/*\n// @grant none\n// ==/UserScript==\nvoid 1;';
  await fs.writeFile(join(scripts, 'still-scanning.js'), source);
  await until(async () => (await library.snapshot()).scripts.length === 1);
  const snapshot = await library.snapshot(), head = library.history.head;
  for (const bytes of [Buffer.alloc(0), Buffer.from([255]), Buffer.from(' \n\t')]) {
    await fs.writeFile(canonical, bytes); await library.scan();
    assert.equal(library.status().errors.some(error => error.code === 'INSTRUCTIONS_SYNC_FAILED'), true);
    assert.deepEqual(await fs.readFile(destination), good); assert.deepEqual(await library.snapshot(), snapshot); assert.equal(library.history.head, head);
  }
  const repaired = Buffer.from('# Repaired project instructions\n');
  await fs.writeFile(canonical + '.next', repaired); await fs.rename(canonical + '.next', canonical);
  await until(() => library.status().errors.every(error => error.code !== 'INSTRUCTIONS_SYNC_FAILED'));
  assert.deepEqual(await fs.readFile(destination), repaired); assert.deepEqual(await library.snapshot(), snapshot);
  assert.equal(events.some(errors => errors.some(error => error.code === 'INSTRUCTIONS_SYNC_FAILED')), true);
  assert.equal(events.at(-1).some(error => error.code === 'INSTRUCTIONS_SYNC_FAILED'), false);
});

test('mutation lock waits are bounded and dead owners can be reclaimed', async t => {
  const { home, destination } = await fixture(t), lock = join(home, '.instructions-lock.json');
  await fs.writeFile(destination, '# Previous instructions\n');
  const active = JSON.stringify({ pid: process.pid, token: 'active-lock' }); await fs.writeFile(lock, active);
  await assert.rejects(installWorkspaceInstructions(home, { lockTimeoutMs: 40 }), { code: 'INSTRUCTIONS_LOCK_TIMEOUT' });
  assert.equal(await fs.readFile(lock, 'utf8'), active);
  assert.equal(await fs.readFile(destination, 'utf8'), '# Previous instructions\n');
  const exited = Number((await promisify(execFile)(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { windowsHide: true })).stdout);
  assert.throws(() => process.kill(exited, 0), error => error.code === 'ESRCH');
  await fs.writeFile(lock, JSON.stringify({ pid: exited, token: 'dead-lock' }));
  assert.equal((await installWorkspaceInstructions(home)).updated, true);
  await assert.rejects(fs.stat(lock), { code: 'ENOENT' });
});

test('two processes re-read after contention and preserve the current destination once', { timeout: 15000 }, async t => {
  const { base, home, destination } = await fixture(t), canonical = join(base, 'canonical.md'), lock = join(home, '.instructions-lock.json');
  await fs.writeFile(canonical, '# Initial project version\n'); await fs.writeFile(destination, '# Initial installed version\n');
  await fs.writeFile(lock, JSON.stringify({ pid: process.pid, token: 'test-held-lock' }));
  const worker = `import { installWorkspaceInstructions } from ${JSON.stringify(new URL('../server/workspace-instructions.mjs', import.meta.url).href)}; process.stdout.write('ready\\n'); const result=await installWorkspaceInstructions(process.argv[1],{sourcePath:process.argv[2]}); process.stdout.write(JSON.stringify(result)+'\\n');`;
  const launch = () => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', worker, home, canonical], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(() => child.kill()); let output = '', errors = '';
    const ready = new Promise(resolve => child.stdout.on('data', bytes => { output += bytes; if (output.includes('ready')) resolve(); }));
    child.stderr.on('data', bytes => { errors += bytes; });
    const done = new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', code => code === 0 ? resolve(JSON.parse(output.slice(output.indexOf('{')).trim())) : reject(new Error(errors))); });
    return { ready, done };
  };
  const one = launch(), two = launch(); await Promise.all([one.ready, two.ready]); await pause(100);
  const edited = Buffer.from('# Concurrent local notes\r\n'), latest = Buffer.from('# Latest project version\r\n');
  await fs.writeFile(destination, edited); await fs.writeFile(canonical + '.next', latest); await fs.rename(canonical + '.next', canonical);
  await fs.unlink(lock);
  const results = await Promise.all([one.done, two.done]);
  assert.equal(results.filter(result => result.updated).length, 1);
  assert.deepEqual(await fs.readFile(destination), latest);
  assert.deepEqual(await fs.readFile(join(home, 'instruction-backups', `AGENTS.${digest(edited)}.md`)), edited);
  assert.deepEqual(await fs.readdir(join(home, 'instruction-backups')), [`AGENTS.${digest(edited)}.md`]);
  await assert.rejects(fs.stat(lock), { code: 'ENOENT' });
});

test('a waiting reclaimer cannot unlink the next live owner after the reclaim guard is released', { timeout: 15000 }, async t => {
  const { base, home, destination } = await fixture(t), canonical = join(base, 'canonical.md');
  const lock = join(home, '.instructions-lock.json'), guard = join(home, '.instructions-reclaim.json');
  const exited = Number((await promisify(execFile)(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { windowsHide: true })).stdout);
  assert.throws(() => process.kill(exited, 0), error => error.code === 'ESRCH');
  await fs.writeFile(canonical, '# Canonical\n'); await fs.writeFile(destination, '# Previous\n');
  await fs.writeFile(lock, JSON.stringify({ pid: exited, token: 'old-dead-owner' }));
  await fs.writeFile(guard, JSON.stringify({ pid: process.pid, token: 'first-reclaimer' }));
  const worker = `import { installWorkspaceInstructions } from ${JSON.stringify(new URL('../server/workspace-instructions.mjs', import.meta.url).href)}; process.stdout.write('ready'); await installWorkspaceInstructions(process.argv[1],{sourcePath:process.argv[2]});`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', worker, home, canonical], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => child.kill()); let errors = '';
  child.stderr.on('data', bytes => { errors += bytes; });
  const ready = new Promise(resolve => child.stdout.once('data', resolve));
  const done = new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', code => code === 0 ? resolve() : reject(new Error(errors))); });
  await ready; await pause(100);
  assert.equal(await fs.readFile(destination, 'utf8'), '# Previous\n', 'A second reclaimer must wait for the guard.');
  const live = JSON.stringify({ pid: process.pid, token: 'new-live-owner' });
  await fs.writeFile(lock, live); await fs.unlink(guard); await pause(100);
  assert.equal(await fs.readFile(lock, 'utf8'), live, 'The stale reclaim decision must be checked again inside the guard.');
  assert.equal(await fs.readFile(destination, 'utf8'), '# Previous\n');
  await fs.unlink(lock); await done;
  assert.equal(await fs.readFile(destination, 'utf8'), '# Canonical\n');
});

test('an interrupted reclaim guard fails closed with a bounded diagnostic', async t => {
  const { home, destination } = await fixture(t), lock = join(home, '.instructions-lock.json'), guard = join(home, '.instructions-reclaim.json');
  const exited = Number((await promisify(execFile)(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { windowsHide: true })).stdout);
  assert.throws(() => process.kill(exited, 0), error => error.code === 'ESRCH');
  const abandoned = JSON.stringify({ pid: exited, token: 'abandoned' });
  await fs.writeFile(lock, abandoned); await fs.writeFile(guard, abandoned); await fs.writeFile(destination, '# Previous\n');
  await assert.rejects(installWorkspaceInstructions(home, { lockTimeoutMs: 40 }), { code: 'INSTRUCTIONS_LOCK_TIMEOUT' });
  assert.equal(await fs.readFile(lock, 'utf8'), abandoned); assert.equal(await fs.readFile(guard, 'utf8'), abandoned);
  assert.equal(await fs.readFile(destination, 'utf8'), '# Previous\n');
});

test('a file that another process keeps creating and deleting reads as present or absent, never as a link or ENOENT', { timeout: 20000 }, async t => {
  const { home } = await fixture(t), churn = join(home, '.churn-lock.json');
  // The lock owners' pattern at full speed, so the checks below land in every window of the file's life: being
  // created, present, delete pending, parked in $Extend\$Deleted, gone. Measured 2026-12-16 on Windows 11 in 4 s: the
  // 0.9.0 noLinks/readBytes failed 1,414 of 2,229 checks (633 ENOENT, 624 "Path resolves elsewhere", 95 EPERM and
  // 45 EBADF from realpath, 17 ENOENT from open); the fixed ones 21 of 1,235, all EPERM from lstat/open.
  const worker = "const fs=require('node:fs');const p=process.argv[1];process.stdout.write('ready');const end=Date.now()+Number(process.argv[2]);while(Date.now()<end){try{fs.writeFileSync(p,'{}',{flag:'wx'});}catch{}try{fs.unlinkSync(p);}catch{}}";
  const child = spawn(process.execPath, ['-e', worker, churn, '6000'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise(resolve => child.once('exit', resolve));
  t.after(() => child.kill());
  await new Promise(resolve => child.stdout.once('data', resolve));
  const outcomes = { present: 0, absent: 0 }, failures = [], deadline = Date.now() + 2500;
  while (Date.now() < deadline) {
    try { await noLinks(churn, true); outcomes[(await readBytes(churn, 4096)) ? 'present' : 'absent']++; }
    catch (error) { failures.push({ code: error.code, path: error.path, message: String(error.message).slice(0, 120) }); }
  }
  // kill() only sends the signal: wait for the exit, or the fixture's folder removal races the churn (EPERM).
  child.kill(); await exited;
  assert.ok(outcomes.present > 0 && outcomes.absent > 0, `The churn must be seen in both states: ${JSON.stringify(outcomes)}`);
  // Windows' delete-pending window may still answer EPERM (EACCES, EBUSY, EBADF are its neighbours) for the file
  // itself; the instructions lock treats exactly those as contention. Anything else, above all a false UNSAFE_PATH
  // or a raw ENOENT, is a regression.
  const passing = process.platform === 'win32' ? ['EPERM', 'EACCES', 'EBUSY', 'EBADF'] : [];
  assert.deepEqual(failures.filter(failure => !passing.includes(failure.code) || failure.path !== churn), [], JSON.stringify(outcomes));
});
