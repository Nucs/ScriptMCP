import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ScriptMcpDaemon } from '../server/daemon.mjs';
import { loadConfig } from '../server/config.mjs';
import { DEFAULT_INPUT, inputKind, inputPolicy, InputPolicy } from '../server/input-policy.mjs';
import { interact } from '../server/interaction.mjs';
import { closeNativeDriver, nativeDriver, sendNative } from '../server/native-input.mjs';

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'scriptmcp-input-policy-'));
  const host = new ScriptMcpDaemon({ library: { status: () => ({}) } });
  host.state = await loadConfig({ home });
  const peer = { key: 'test', pending: new Map(), authenticated: true, browser: 'chrome', profileId: 'a' };
  host.profiles.set(peer.key, peer);
  host.broadcastState = () => {};
  t.after(async () => {
    await closeNativeDriver(host);
    await rm(home, { recursive: true, force: true });
  });
  return {
    host,
    peer,
    policy: host.inputPolicy,
    call: (name, data) => host.request('host.' + name, data, peer),
  };
}

test('native input policy is explicit and rejects unknown fields, actions and non-boolean grants', () => {
  assert.equal(DEFAULT_INPUT.enabled, false);
  for (const op of ['type', 'key']) assert.equal(inputKind(op), 'keyboard');
  for (const op of ['click', 'focus', 'drag', 'scroll', 'hover']) assert.equal(inputKind(op), 'mouse');
  for (const op of ['tap', 'longPress', 'swipe', 'pinch']) assert.equal(inputKind(op), 'touch');
  assert.throws(() => inputKind('unknown'));
  for (const v of [null, {}, [], { ...DEFAULT_INPUT, enabled: 1 }, { ...DEFAULT_INPUT, extra: false }])
    assert.throws(() => inputPolicy(v));
});

test('only connected extension peers can change policy, stale writes fail, stop persists across restarts', async (t) => {
  const { host, peer, call, policy } = await fixture(t);
  const stale = await call('inputStatus');
  for (const op of ['setInput', 'stopInput', 'decideInput', 'inputStatus']) {
    await assert.rejects(host.request('host.' + op, {}), { code: 'FORBIDDEN' });
    await assert.rejects(host.request('host.' + op, {}, { ...peer }), { code: 'FORBIDDEN' });
  }
  const request = { revision: stale.revision, settings: { ...stale.settings, enabled: true } };
  await call('setInput', request);
  assert.equal((await loadConfig({ home: host.state.home })).config.nativeInput.enabled, true);
  await assert.rejects(call('setInput', request), { code: 'CONFLICT' });
  const action = policy.begin(peer, 'type');
  assert.throws(() => policy.begin(peer, 'click'), { code: 'BUSY' });
  await call('stopInput');
  assert.equal(action.signal.aborted, true);
  assert.equal((await loadConfig({ home: host.state.home })).config.nativeInput.enabled, false);
  policy.finish(action);
  assert.throws(() => policy.begin(peer, 'type'), { code: 'INPUT_DISABLED' });
  await call('setInput', { ...request, revision: policy.revision });
  await call('setEnabled', { enabled: false });
  assert.equal(policy.settings.enabled, false);
  await assert.rejects(call('setInput', { ...request, revision: policy.revision }), { code: 'MCP_DISABLED' });
  await call('setEnabled', { enabled: true });
  assert.equal(policy.settings.enabled, false);
});

test('approval is single-use, private to one profile, pinned to the tab and document, and never contains typed text', async () => {
  const host = { state: { config: { enabled: true, nativeInput: { ...DEFAULT_INPUT, enabled: true } } } };
  const policy = new InputPolicy(host),
    peer = {};
  const session = policy.begin(peer, 'type');
  const waiting = policy.authorize(
    session,
    { action: 'type', tabId: 7, target: '#field', text: 'private text' },
    'https://example.test',
    'doc',
  );
  const pending = policy.status(peer).pending;
  assert(!JSON.stringify(pending).includes('private text'));
  assert.equal(policy.status({}).pending, null);
  const yes = { id: pending.id, allow: true, tabId: 7, documentId: 'doc' };
  for (const [from, params] of [
    [{}, yes],
    [peer, { ...yes, tabId: 8 }],
    [peer, { ...yes, documentId: 'wrong' }],
    [peer, { ...yes, id: 'wrong' }],
  ])
    assert.throws(() => policy.decide(from, params), { code: 'STALE_APPROVAL' });
  policy.decide(peer, yes);
  await waiting;
  assert.throws(() => policy.decide(peer, yes), { code: 'STALE_APPROVAL' });
  policy.finish(session);
});

test('blocked and denied actions never dispatch, stop cancels a waiting action without a retry', async (t) => {
  const { host, peer, call, policy } = await fixture(t);
  let count = 0;
  const context = {
    host,
    peer,
    caller: { local: true },
    check() {},
    request: async (method) => {
      assert.equal(method, 'browser.tabs');
      count++;
      return {
        tabs: [
          {
            active: true,
            tabId: 7,
            url: 'https://example.test/only',
            frames: [{ documentId: 'doc', frameId: 0 }],
          },
        ],
      };
    },
  };
  const run = (action) => interact(context, { mode: 'native', action, target: '#safe', tabId: 7 });
  await assert.rejects(run('click'), { code: 'INPUT_DISABLED' });
  await call('setInput', { revision: policy.revision, settings: { ...DEFAULT_INPUT, enabled: true } });
  await assert.rejects(run('tap'), { code: 'INPUT_DISABLED' });
  assert.equal(count, 0);
  const denied = run('click');
  await new Promise(setImmediate);
  const summary = policy.status(peer).pending;
  assert.equal(summary.origin, 'https://example.test');
  await call('decideInput', { id: summary.id, allow: false });
  await assert.rejects(denied, { code: 'INPUT_DENIED' });
  const stopped = run('click');
  await new Promise(setImmediate);
  const waiting = assert.rejects(stopped, { code: 'INPUT_STOPPED' });
  await call('stopInput');
  await waiting;
  assert.equal(count, 4);
  assert.equal(policy.active, null);
  assert.equal(policy.pending, null);
});

test(
  'the revised Windows helper compiles and a cancelled operation never launches it',
  { skip: process.platform !== 'win32' || process.arch !== 'x64' },
  async (t) => {
    const { host } = await fixture(t);
    const exe = await nativeDriver(host);
    assert.deepEqual(await sendNative(exe, {}, () => assert.fail('dispatch'), AbortSignal.abort()), {
      ok: false,
      reason: 'INPUT_STOPPED',
      sent: false,
    });
  },
);
