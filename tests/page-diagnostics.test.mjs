/** Exercise the exact isolated relay source with modeled DOM listener lifetime and trust flags. */
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../extension/page-diagnostics.js', import.meta.url), 'utf8');

/** Minimal DOM target retaining real once-listener semantics for synthetic events. */
class Target {
  listeners = new Map();
  addEventListener(type, callback, options = {}) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push({ callback, once: options.once });
  }
  removeEventListener(type, callback) { this.listeners.set(type, (this.listeners.get(type) || []).filter(item => item.callback !== callback)); }
  dispatchEvent(event) {
    for (const item of [...(this.listeners.get(event.type) || [])]) {
      if (item.once) this.removeEventListener(event.type, item.callback);
      item.callback(event);
    }
    return true;
  }
  count(type) { return (this.listeners.get(type) || []).length; }
}

/** Run one relay without a browser or host. @param {object} [options] Document state/scope. @returns {object} Events and captured extension messages. */
function fixture({ readyState = 'loading', protocol = 'blob:', child = true } = {}) {
  const document = new Target(), window = new Target(), messages = [], self = {};
  Object.assign(document, { readyState, documentElement: { setAttribute() {} } });
  const context = vm.createContext({ document, location: { protocol }, self, top: child ? {} : self,
    addEventListener: window.addEventListener.bind(window), removeEventListener: window.removeEventListener.bind(window),
    Event: class { constructor(type) { this.type = type; this.isTrusted = false; } },
    chrome: { runtime: { sendMessage: message => { messages.push(structuredClone(message)); return Promise.resolve(); } } } });
  vm.runInContext(source, context, { timeout: 1000 });
  return { document, window, phases: () => messages.filter(message => message.type === 'scriptmcp:inherited-frame').map(message => message.phase) };
}

test('synthetic blob lifecycle events neither trigger injection nor consume the trusted subscriptions', () => {
  const h = fixture();
  assert.deepEqual(h.phases(), ['start']);
  for (let count = 0; count < 2; count++) {
    h.document.dispatchEvent({ type: 'DOMContentLoaded', isTrusted: false });
    h.window.dispatchEvent({ type: 'load', isTrusted: false });
  }
  assert.deepEqual(h.phases(), ['start']);
  assert.equal(h.document.count('DOMContentLoaded'), 1); assert.equal(h.window.count('load'), 1);
  h.document.readyState = 'interactive';
  h.document.dispatchEvent({ type: 'DOMContentLoaded', isTrusted: true });
  assert.deepEqual(h.phases(), ['start', 'end']); assert.equal(h.document.count('DOMContentLoaded'), 0);
  h.document.readyState = 'complete';
  h.window.dispatchEvent({ type: 'load', isTrusted: true });
  assert.deepEqual(h.phases(), ['start', 'end', 'idle']); assert.equal(h.window.count('load'), 0);
  h.document.dispatchEvent({ type: 'DOMContentLoaded', isTrusted: true });
  h.window.dispatchEvent({ type: 'load', isTrusted: true });
  assert.deepEqual(h.phases(), ['start', 'end', 'idle']);
});

test('already completed blob documents report phases immediately; ordinary or top documents do not', () => {
  const completed = fixture({ readyState: 'complete' });
  assert.deepEqual(completed.phases(), ['start', 'end', 'idle']);
  assert.equal(completed.document.count('DOMContentLoaded'), 0); assert.equal(completed.window.count('load'), 0);
  assert.deepEqual(fixture({ protocol: 'https:' }).phases(), []);
  assert.deepEqual(fixture({ child: false }).phases(), []);
});
