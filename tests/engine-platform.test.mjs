/** Exercise the exact engine module against delayed browser acknowledgements and permission changes. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { ScriptStore } from '../extension/lib/store.js';
import { parseMetadata } from '../extension/lib/metadata.js';

// Source vendor files are build output; redirect only import locations to the same pinned parser.
const location = new URL('../extension/lib/engine.js', import.meta.url);
const code = (await readFile(location, 'utf8')).replace(/from '([^']+)'/g, (_all, path) => `from '${path === '../vendor/acorn.mjs' ? new URL('../node_modules/acorn/dist/acorn.mjs', import.meta.url).href : new URL(path, location).href}'`);
const { ScriptEngine, compileScript } = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
/** Controllable native browser completion. @returns {object} Gate. */
function gate() { let resolve; const promise = new Promise(yes => { resolve = yes; }); return { promise, resolve }; }

test('permission removal prevents a late successful availability probe from reviving engine health', async () => {
  const pending = gate(), engine = new ScriptEngine({ userScripts: { getScripts: () => pending.promise } });
  const result = engine.registrations(); engine.permissionChanged(false); pending.resolve([]);
  await assert.rejects(result, { code: 'ENGINE_UNAVAILABLE' }); assert.equal(engine.state.available, false); assert.equal(engine.state.synchronized, false);
});

test('in-flight reconciliation cannot report success after revoke and a later grant can recover', async () => {
  const pending = gate(), entered = gate();
  const api = { userScripts: { getScripts: async () => [], getWorldConfigurations: () => { entered.resolve(); return pending.promise; } } }, engine = new ScriptEngine(api);
  const result = engine.reconcile({ scripts: {} }); await entered.promise; engine.permissionChanged(false); pending.resolve([]);
  await assert.rejects(result, { code: 'ENGINE_UNAVAILABLE' }); assert.equal(engine.state.available, false); assert.equal(engine.state.synchronized, false);
  engine.permissionChanged(true); api.userScripts.getWorldConfigurations = async () => [];
  assert.equal((await engine.reconcile({ scripts: {} })).synchronized, true);
});

test('missing optional userscript namespace does not prevent the dashboard store from loading', async () => {
  const engine = new ScriptEngine({ runtime: { getURL: () => 'moz-extension://fixture/' } }), storage = { async get() { return {}; }, async set() {} };
  const store = new ScriptStore(storage, { prepare: async () => {}, reconcile: db => engine.reconcile(db) });
  await store.ready; assert.deepEqual(await store.dispatch('scripts.list'), { scripts: [] });
  assert.equal(engine.state.available, false); assert.match(engine.state.error, /Allow user scripts/);
});

test('an old availability probe cannot erase a successful reconciliation after regrant', async () => {
  const old = gate(), api = { userScripts: { getScripts: () => old.promise, getWorldConfigurations: async () => [] } }, engine = new ScriptEngine(api);
  const stale = engine.registrations(); engine.permissionChanged(false); engine.permissionChanged(true);
  api.userScripts.getScripts = async () => []; await engine.reconcile({ scripts: {} }); old.resolve([]);
  await assert.rejects(stale, { code: 'ENGINE_UNAVAILABLE' }); assert.equal(engine.state.synchronized, true); assert.equal(engine.state.available, true);
});

test('Firefox compiled wrappers initialize native deadlines before lexical timers and preserve source-local shadowing', async () => {
  for (const shadow of [false, true]) {
    const source = '// ==UserScript==\n// @name Firefox lexical scheduler\n// @match http://example.test/*\n// @grant GM_log\n// ==/UserScript==\n' +
      (shadow ? 'const setTimeout=globalThis.setTimeout;\n' : '') + 'globalThis.callbackId=setTimeout(()=>{throw new Error("compiled timer")},21);';
    const record = { id: 'compiled-fixture', source, sourceHash: 'a'.repeat(64), revision: 1, capability: 'b'.repeat(64), metadata: parseMetadata(source), requires: [], resources: {}, values: {}, valuesRevision: 0 };
    const scheduled = new Map(), sent = []; let next = 0, receive;
    const port = { onMessage: { addListener(fn) { receive = fn; } }, onDisconnect: { addListener() {} }, disconnect() {}, postMessage(message) { sent.push(message); } };
    const context = vm.createContext({ browser: { runtime: { connect: () => port } }, crypto: webcrypto, structuredClone,
      location: { href: 'http://example.test/page' }, URL, console: { error() {}, warn() {} }, addEventListener() {},
      setTimeout(callback, delay) { const id = ++next; scheduled.set(id, { callback, delay }); return id; }, clearTimeout(id) { scheduled.delete(id); } });
    vm.runInContext('globalThis.self=globalThis.top=globalThis', context);
    vm.runInContext(compileScript(record, { firefox: true }), context);
    assert.equal([...scheduled.values()].some(item => item.delay === 8000), true, 'Handshake native timer initialized before lexical binding');
    receive({ type: 'ready', values: {}, revision: 0 }); await new Promise(resolve => setImmediate(resolve));
    assert.throws(() => scheduled.get(context.callbackId).callback(), /compiled timer/);
    assert.equal(sent.filter(item => item.type === 'log' && item.message === 'compiled timer').length, shadow ? 0 : 1, 'Source may deliberately shadow lexical adapter');
    const chromeCode = compileScript(record, { firefox: false }); assert.equal(chromeCode.includes('callbackDiagnostics'), false);
  }
});
