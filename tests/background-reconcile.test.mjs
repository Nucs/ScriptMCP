/** Exercise the actual management dispatcher with controlled permission/duplex acknowledgements. */
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { parse } from 'acorn';
import { fault, requireValid } from '../extension/lib/common.js';

const code = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8');
const declaration = parse(code, { ecmaVersion: 'latest', sourceType: 'module' }).body.find(node => node.type === 'FunctionDeclaration' && node.id.name === 'dispatch');
const dispatcher = code.slice(declaration.start, declaration.end);
const removedNode = parse(code, { ecmaVersion: 'latest', sourceType: 'module' }).body.find(node => node.type === 'FunctionDeclaration' && node.id.name === 'handleUserScriptsRemoved');
const removedHandler = code.slice(removedNode.start, removedNode.end);
/** Supply closure state to the unchanged dispatcher function. @returns {object} Test controls. */
function harness() {
  const calls = [], engine = { state: { available: true, synchronized: true }, permissionChanged(value) { calls.push(['permission', value]); }, async reconcile() { calls.push(['engine']); } };
  const hub = { connected: true, synchronized: false, epoch: 1, error: 'previous failure', async request(action) { calls.push(['request', action]); this.synchronized = true; this.error = null; return { syncedGeneration: 0 }; } };
  const context = vm.createContext({ requireValid, fault, engine, hub, store: { ready: Promise.resolve(), db: {}, async _readBarrier() { calls.push(['barrier']); } }, badge: { refresh() {} },
    userScriptsPermissionState: async () => true, syncUserScriptConnectionListener: () => null, chrome: {}, handleUserScriptConnect() {}, userScriptEvent: null,
    hostDispatch() { throw new Error('Recovery must not fabricate a local host snapshot acknowledgement.'); } });
  vm.runInContext(dispatcher, context);
  return { calls, engine, hub, run: () => vm.runInContext("dispatch('engine.reconcile')", context) };
}

test('permission recovery asks the host to push and acknowledge a fresh snapshot', async () => {
  const h = harness(); const result = await h.run();
  assert.equal(result.synchronized, true); assert.deepEqual(h.calls, [['permission', true], ['barrier'], ['engine'], ['request', 'library.resync']]);
});
test('a response alone cannot fabricate local synchronized health', async () => {
  const h = harness(); h.hub.request = async () => ({ syncedGeneration: 42 });
  await assert.rejects(h.run(), { code: 'SYNC_FAILED' }); assert.equal(h.hub.synchronized, false); assert.equal(h.hub.error, 'previous failure');
});
test('revoke or connection replacement while recovery is pending cannot report success', async () => {
  for (const kind of ['permission', 'connection', 'offline']) {
    const h = harness(); let release, entered;
    const started = new Promise(resolve => { entered = resolve; });
    h.hub.request = async () => { entered(); await new Promise(resolve => { release = resolve; }); return { syncedGeneration: 0 }; };
    const result = h.run(); await started; h.hub.synchronized = true;
    if (kind === 'permission') h.engine.state.available = false;
    if (kind === 'connection') h.hub.epoch++;
    if (kind === 'offline') h.hub.connected = false;
    release(); await assert.rejects(result, { code: 'SYNC_FAILED' });
  }
});
test('host acknowledgement failure remains a failed recovery', async () => {
  const h = harness(); h.hub.request = async () => { throw fault('SYNC_FAILED', 'Snapshot refused.'); };
  await assert.rejects(h.run(), { code: 'SYNC_FAILED', message: 'Snapshot refused.' }); assert.equal(h.hub.synchronized, false);
});

test('permission removal revokes locally before requesting a host-observed negative snapshot acknowledgement', async () => {
  const calls = [], client = {}, engine = { state: { available: true, error: null }, permissionChanged(granted) { calls.push(['permission', granted]); this.state.available = granted; this.state.error = 'Allow execution.'; } };
  const hub = { connected: true, synchronized: true, error: null, async request(action) {
    assert.equal(engine.state.available, false); assert.equal(this.synchronized, false);
    calls.push(['request', action]); throw fault('SYNC_FAILED', 'The browser could not apply the host snapshot.');
  } };
  const context = vm.createContext({ chrome: {}, userScriptEvent: {}, handleUserScriptConnect() {},
    syncUserScriptConnectionListener(_api, _listener, _previous, enabled) { calls.push(['listener', enabled]); return null; },
    clients: new Set([client]), revoke(value) { assert.equal(value, client); calls.push(['revoke']); }, engine, hub, badge: { refresh() {} }, log(level, id, message) { calls.push(['log', level, id, message]); } });
  vm.runInContext(removedHandler, context);
  vm.runInContext("handleUserScriptsRemoved({permissions:['cookies']})", context); assert.deepEqual(calls, []);
  vm.runInContext("handleUserScriptsRemoved({permissions:['userScripts']})", context); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.slice(0, 4), [['listener', false], ['revoke'], ['permission', false], ['request', 'library.resync']]);
  assert.equal(calls[4][0], 'log'); assert.equal(hub.error, 'Allow execution.');
});
