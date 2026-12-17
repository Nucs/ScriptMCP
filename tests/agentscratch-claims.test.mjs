/** The agentscratch path rules and cleanup, and the tab claim store, on disposable folders only. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentScratch, previewJson, contentType } from '../server/agentscratch.mjs';
import { ClaimStore } from '../server/claims.mjs';
import { clientIdentity } from '../server/daemon-client.mjs';
import { setBudgets } from '../extension/lib/common.js';

/**
 * A private home with a scripts folder and a folder outside both allowed areas.
 * @param {object} t Test context (removes the folder afterwards). @returns {Promise<object>} {home, scripts, outside, scratch}.
 */
async function home(t) {
  const root = await mkdtemp(join(tmpdir(), 'scriptmcp-agentscratch-test-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const scripts = join(root, 'scripts'), outside = join(root, 'outside');
  await mkdir(scripts, { recursive: true }); await mkdir(outside, { recursive: true });
  const scratch = new AgentScratch({ home: root, scriptsDirectory: () => scripts });
  await scratch.start(); t.after(() => scratch.stop());
  return { root, scripts, outside, scratch };
}

test('reads are allowed in agentscratch and (read-only) in the scripts folder, and nowhere else', async t => {
  const { scripts, outside, scratch } = await home(t);
  await writeFile(join(scratch.root, 'plan.json'), '{"a":1}'); await writeFile(join(scripts, 'helper.js'), 'export const x = 1;'); await writeFile(join(outside, 'secret.txt'), 'no');
  assert.equal((await scratch.readable(join(scratch.root, 'plan.json'))).area, 'agentscratch');
  assert.equal((await scratch.readable(join(scripts, 'helper.js'))).area, 'scripts');
  await assert.rejects(scratch.readable(join(outside, 'secret.txt')), { code: 'PATH_NOT_ALLOWED' });
  await assert.rejects(scratch.readable('relative/plan.json'), { code: 'PATH_NOT_ALLOWED' });
  await assert.rejects(scratch.readable('\\\\server\\share\\x.js'), { code: 'PATH_NOT_ALLOWED' });
  await assert.rejects(scratch.readable(join(scratch.root, '..', 'outside', 'secret.txt')), { code: 'PATH_NOT_ALLOWED' });
  await assert.rejects(scratch.readable(join(scratch.root, 'missing.json')), { code: 'NOT_FOUND' });
  // Writing into the scripts folder would create library entries: only agentscratch is writable.
  await assert.rejects(scratch.writable(join(scripts, 'result.json')), { code: 'PATH_NOT_ALLOWED' });
  assert.deepEqual(await scratch.readText(join(scratch.root, 'plan.json')), '{"a":1}');
});

test('a link inside agentscratch cannot point a call at another folder', async t => {
  const { outside, scratch } = await home(t);
  await writeFile(join(outside, 'secret.txt'), 'no');
  // A junction needs no privilege on Windows; elsewhere a directory symlink plays the same role.
  try { await symlink(outside, join(scratch.root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { t.skip('cannot create a link here: ' + error.code); return; }
  await assert.rejects(scratch.readable(join(scratch.root, 'escape', 'secret.txt')), { code: 'PATH_NOT_ALLOWED' });
  await assert.rejects(scratch.writable(join(scratch.root, 'escape', 'out.json')), { code: 'PATH_NOT_ALLOWED' });
});

test('writes are atomic, respect the file budget, and describe() streams a hash and a content type', async t => {
  const { scratch } = await home(t);
  const written = await scratch.write(join(scratch.root, 'deep', 'result.json'), '{"ok":true}');
  assert.equal(written.bytes, 11); assert.match(written.sha256, /^[a-f0-9]{64}$/);
  assert.equal(await readFile(join(scratch.root, 'deep', 'result.json'), 'utf8'), '{"ok":true}');
  const info = await scratch.describe(join(scratch.root, 'deep', 'result.json'));
  assert.equal(info.size, 11); assert.equal(info.sha256, written.sha256); assert.equal(info.type, 'application/json');
  assert.equal(contentType('x.GIF'), 'image/gif'); assert.equal(contentType('x.unknown'), 'application/octet-stream');
  setBudgets({ fileBytes: 1024 }); t.after(() => setBudgets(undefined));
  await assert.rejects(scratch.write(join(scratch.root, 'big.bin'), Buffer.alloc(2048)), { code: 'BUDGET_EXCEEDED' });
  await writeFile(join(scratch.root, 'big.bin'), Buffer.alloc(2048));
  await assert.rejects(scratch.readBytes(join(scratch.root, 'big.bin')), error => error.code === 'BUDGET_EXCEEDED' && /budgets\.fileBytes/.test(error.message));
});

test('cleanup removes files untouched for seven days and empty old folders, and keeps fresh work', async t => {
  const { scratch } = await home(t);
  const old = join(scratch.root, 'old', 'a.txt'), fresh = join(scratch.root, 'fresh.txt');
  await mkdir(join(scratch.root, 'old'), { recursive: true }); await writeFile(old, 'x'); await writeFile(fresh, 'y');
  const eightDays = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  await utimes(old, eightDays, eightDays); await utimes(join(scratch.root, 'old'), eightDays, eightDays);
  const { removed } = await scratch.cleanup();
  assert.ok(removed >= 1);
  await assert.rejects(readFile(old)); assert.equal(await readFile(fresh, 'utf8'), 'y');
});

test('previewJson keeps the shape of a large result small', () => {
  const preview = previewJson({ long: 'x'.repeat(1000), list: Array.from({ length: 20 }, (_, i) => i), deep: { a: { b: { c: { d: { e: 1 } } } } } });
  assert.match(preview.long, /…\[1000 chars\]$/); assert.equal(preview.list.length, 6); assert.equal(preview.list[5], '…[20 items]');
  assert.equal(typeof preview.deep.a.b.c, 'string');
});

test('Codex shell identities survive restarts, prefer threads and keep Claude and anonymous callers separate', () => {
  const env = { CODEX_SESSION_ID: 'session-1234', CODEX_THREAD_ID: 'thread-9876' };
  assert.deepEqual(clientIdentity(env), clientIdentity(env));
  assert.equal(clientIdentity(env).id, 'codex:thread-9876');
  assert.equal(clientIdentity({ CODEX_SESSION_ID: 'session-1234' }).id, 'codex:session-1234');
  assert.equal(clientIdentity({ ...env, CLAUDE_CODE_SESSION_ID: 'thread-9876' }).id, 'claude:thread-9876');
  assert.match(clientIdentity({ CODEX_THREAD_ID: 'bad id!' }).id, /^proc:/);
  assert.notEqual(clientIdentity({}).id, clientIdentity({}).id);
});

test('claims refuse other sessions, renew for the owner, honour force, expire, release and survive a restart', async t => {
  const root = await mkdtemp(join(tmpdir(), 'scriptmcp-claims-test-')); t.after(() => rm(root, { recursive: true, force: true }));
  let now = 1_000_000; const changed = [];
  const store = new ClaimStore({ home: root, clock: () => now, onChange: key => changed.push(key) });
  const alice = { id: 'claude:alice', label: 'session alice' }, bob = { id: 'claude:bob', label: 'session bob' };
  const claim = store.claim(alice, 'chrome-1', 118, { label: 'article draft', ttlMinutes: 10 });
  assert.equal(claim.mine, true); assert.equal(claim.owner, 'session alice'); assert.deepEqual(changed, ['chrome-1']);
  assert.throws(() => store.check(bob, 'chrome-1', 118), error => error.code === 'TAB_CLAIMED' && error.details.owner === 'session alice' && /article draft/.test(error.message));
  store.check(bob, 'chrome-1', 118, true);
  store.check(alice, 'chrome-1', 119);
  now += 9 * 60000; store.check(alice, 'chrome-1', 118);
  now += 9 * 60000; assert.throws(() => store.check(bob, 'chrome-1', 118), { code: 'TAB_CLAIMED' }, 'the owner\'s call renewed the claim');
  assert.throws(() => store.claim(bob, 'chrome-1', 118), { code: 'TAB_CLAIMED' });
  assert.equal(store.forProfile('chrome-1', bob)[0].mine, false);
  await store.save();
  const reloaded = new ClaimStore({ home: root, clock: () => now }); await reloaded.load();
  assert.throws(() => reloaded.check(bob, 'chrome-1', 118), { code: 'TAB_CLAIMED' });
  now += 11 * 60000; reloaded.check(bob, 'chrome-1', 118); assert.equal(reloaded.get('chrome-1', 118), null, 'an expired claim is gone');
  store.claim(alice, 'firefox:2', 5);
  assert.throws(() => store.release(bob, 'firefox:2', 5), { code: 'TAB_CLAIMED' });
  assert.deepEqual(store.release(alice, 'firefox:2', 5), { released: true }); assert.deepEqual(store.release(alice, 'firefox:2', 5), { released: false });
  assert.throws(() => store.claim(alice, 'x', 1, { ttlMinutes: 0 }), { code: 'VALIDATION_ERROR' });
  // claim/release/expiry save without waiting; the folder's removal in t.after must not race their temp-file writes
  // (it failed once with ENOTEMPTY on 2026-12-16).
  await Promise.all([store.saving, reloaded.saving]);
});
