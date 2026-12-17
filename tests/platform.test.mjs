/** Permission/API and Firefox clipboard adaptations without browser or OS side effects. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { isFirefoxApi, requestUserScriptsPermission, userScriptsPermissionState, syncUserScriptConnectionListener } from '../extension/lib/platform.js';
import { writeClipboardDocument } from '../extension/lib/clipboard.js';

test('Firefox permission request preserves the originating gesture by invoking the API synchronously', async () => {
  let invoked = false;
  const api = { runtime: { getURL: () => 'moz-extension://uuid/' }, permissions: { contains: async () => false, request(options) { invoked = true; assert.deepEqual(options, { permissions: ['userScripts'] }); return Promise.resolve(true); } } };
  assert.equal(isFirefoxApi(api), true); assert.equal(await userScriptsPermissionState(api), false);
  const granted = requestUserScriptsPermission(api); assert.equal(invoked, true); assert.equal(await granted, true);
  assert.equal(isFirefoxApi({ runtime: { getURL: () => 'chrome-extension://id/' } }), false);
});

test('permission-gated userScript port listeners attach, detach, and refresh a replacement namespace', () => {
  const events = () => ({ listeners: new Set(), addListener(fn) { this.listeners.add(fn); }, removeListener(fn) { this.listeners.delete(fn); } });
  const api = { runtime: {} }, listener = () => {};
  let previous = syncUserScriptConnectionListener(api, listener); assert.equal(previous, null);
  const first = events(); api.runtime.onUserScriptConnect = first;
  previous = syncUserScriptConnectionListener(api, listener, previous); assert.equal(first.listeners.has(listener), true);
  assert.equal(syncUserScriptConnectionListener(api, listener, previous), first); assert.equal(first.listeners.size, 1);
  previous = syncUserScriptConnectionListener(api, listener, previous, false); assert.equal(first.listeners.size, 0);
  const next = events(); api.runtime.onUserScriptConnect = next;
  previous = syncUserScriptConnectionListener(api, listener, previous); assert.equal(next.listeners.has(listener), true);
  Object.defineProperty(api.runtime, 'onUserScriptConnect', { get() { throw Error('Permission revoked'); } });
  assert.equal(syncUserScriptConnectionListener(api, listener, previous), null); assert.equal(next.listeners.size, 0);
});

test('Firefox background clipboard sets literal formats and cleans its node/listener even on failure', () => {
  let callback, removed = 0, detached = 0, accepted = true; const formats = {};
  const document = { body: { append() {} }, createElement() { return { style: {}, setAttribute() {}, select() {}, remove() { removed++; } }; },
    addEventListener(type, fn) { assert.equal(type, 'copy'); callback = fn; }, removeEventListener(type, fn) { assert.equal(fn, callback); detached++; },
    execCommand(command) { assert.equal(command, 'copy'); callback({ preventDefault() {}, clipboardData: { setData(type, data) { formats[type] = data; } } }); return accepted; } };
  assert.deepEqual(writeClipboardDocument(document, '<b>literal</b>', 'text/html'), { written: true });
  assert.deepEqual(formats, { 'text/html': '<b>literal</b>', 'text/plain': '<b>literal</b>' }); assert.equal(removed, 1); assert.equal(detached, 1);
  accepted = false; assert.throws(() => writeClipboardDocument(document, 'text', 'text/plain'), /refused/); assert.equal(removed, 2); assert.equal(detached, 2);
});
