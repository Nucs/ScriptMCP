/**
 * Unit-test the exact serialized userscript runtime factory with a small Chrome-port harness.
 * Usage: node --test scriptmcp/tests/runtime.test.mjs
 * Inputs: none; synthetic metadata/values and explicit message replies only.
 * Output: Node test verdicts, nonzero on failure. No browser execution or Chrome integration is claimed.
 * The VM provides document-independent primitives, controllable timers and a port; it does not emulate DOM APIs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { userscriptRuntime } from '../extension/lib/runtime.js';

/** Return a host-realm JSON value for assertions. @param {unknown} value VM JSON data. @returns {unknown} Equivalent ordinary data. */
function json(value) { return JSON.parse(JSON.stringify(value)); }

/**
 * Create the real runtime in a separate JS realm with deterministic port/timer control.
 * @param {object} testContext Node test context for cleanup.
 * @param {object} [options] Initial JSON values/grants/resources.
 * @returns {object} Evaluation, messages, response and lifecycle controls.
 * @throws {Error} Runtime initialization failure.
 */
function harness(testContext, options = {}) {
  const sent = [], ports = [], logs = [], timers = new Map(), events = new Map();
  let now = 0, nextTimer = 0;
  /** Schedule a controlled timeout. @param {Function} callback Callback. @param {number} delay Milliseconds. @returns {number} Timer ID. */
  function setTimer(callback, delay) { const id = ++nextTimer; timers.set(id, { callback, at: now + Number(delay) }); return id; }
  /** Cancel a controlled timeout. @param {number} id Timer ID. @returns {void} */
  function clearTimer(id) { timers.delete(id); }
  /** Open a synthetic port with actual listener callbacks. @returns {object} Chrome-shaped port. */
  function connect() {
    const messages = [], disconnects = [];
    const port = {
      disconnected: false,
      onMessage: { addListener(callback) { messages.push(callback); } },
      onDisconnect: { addListener(callback) { disconnects.push(callback); } },
      postMessage(message) { if (this.disconnected) throw new Error('Port closed'); sent.push(structuredClone(message)); },
      disconnect() { if (this.disconnected) return; this.disconnected = true; for (const callback of disconnects) callback(); },
      deliver(message) { if (!this.disconnected) for (const callback of messages) callback(structuredClone(message)); }
    };
    ports.push(port);
    return port;
  }
  const context = vm.createContext({
    chrome: { runtime: { connect, lastError: undefined } },
    // HTTP documents have getRandomValues but do not necessarily expose randomUUID.
    crypto: { getRandomValues: webcrypto.getRandomValues.bind(webcrypto) },
    structuredClone, URL, URLSearchParams, Blob, FormData, TextEncoder, TextDecoder, atob, btoa,
    location: { href: 'http://example.test/page' },
    setTimeout: setTimer, clearTimeout: clearTimer,
    console: { error: (...args) => logs.push(args), warn: (...args) => logs.push(args) },
    addEventListener(name, callback) { if (!events.has(name)) events.set(name, []); events.get(name).push(callback); }
  });
  const config = {
    id: 'synthetic-script', capability: 'a'.repeat(64), values: options.values ?? {}, valuesRevision: 0,
    metadata: { name: 'Runtime test', grants: options.grants ?? [
      'GM_getValue', 'GM_getValues', 'GM_listValues', 'GM_addValueChangeListener',
      'GM.setValue', 'GM.setValues', 'GM.deleteValue', 'GM.deleteValues', 'GM.xmlHttpRequest', 'GM.getResourceUrl'
    ] }, resources: options.resources ?? { icon: { text: 'resource', type: 'text/plain', base64: 'cmVzb3VyY2U=' } }
  };
  // Parse JSON rather than embedding a JS object literal, where __proto__ has special semantics.
  vm.runInContext(`globalThis.api = (${userscriptRuntime.toString()})(JSON.parse(${JSON.stringify(JSON.stringify(config))}));`, context, { timeout: 1000 });
  testContext.after(() => {
    for (const port of ports) if (!port.disconnected) port.deliver({ type: 'revoked' });
    for (const port of ports) port.disconnect();
    timers.clear();
  });
  return {
    sent, ports, timers, logs,
    contextId: sent.find(message => message.type === 'hello').contextId,
    /** Evaluate script API use in its own realm. @param {string} code Expression. @returns {unknown} Expression result. @throws {Error} Runtime/API exception. */
    run(code) { return vm.runInContext(code, context, { timeout: 1000 }); },
    /** Deliver a worker message to the newest port. @param {object} message Wire object. @returns {void} */
    deliver(message) { ports.at(-1).deliver(message); },
    /** Authenticate with a chosen authoritative snapshot. @param {object} [values] Initial values. @param {number} [revision=0] Values revision. @returns {void} */
    ready(values = options.values ?? {}, revision = 0) { ports.at(-1).deliver({ type: 'ready', values, revision }); },
    /** Select one observed privileged request. @param {string} operation Name. @param {number} [index=0] Matching occurrence. @returns {object} Request envelope. */
    request(operation, index = 0) { return sent.filter(message => message.type === 'request' && message.operation === operation)[index]; },
    /** Answer a request. @param {object} request Envelope. @param {object} result Result object. @param {object} [error] Optional application failure. @returns {void} */
    reply(request, result, error) {
      assert.ok(request, 'Expected a dispatched request');
      ports.at(-1).deliver({ type: 'response', id: request.id, ok: !error, ...(error ? { error } : { result }) });
    },
    /** Dispatch a lifecycle event to real registered handlers. @param {string} name Event name. @param {object} event Event fields. @returns {void} */
    event(name, event) { for (const callback of events.get(name) ?? []) callback(event); },
    /** Advance only mocked timers, bounded against accidental retry loops. @param {number} milliseconds Time jump. @returns {void} @throws {Error} Unexpected unbounded timer loop. */
    advance(milliseconds) {
      const end = now + milliseconds;
      let count = 0;
      while (true) {
        const due = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        if (++count > 1000) throw new Error('Unbounded timer loop');
        const [id, timer] = due; timers.delete(id); now = timer.at; timer.callback();
      }
      now = end;
    }
  };
}

test('runtime initializes without secure-context randomUUID and waits for authenticated readiness', { timeout: 3000 }, async t => {
  const h = harness(t);
  assert.match(h.contextId, /^[a-f0-9]{32}$/);
  const write = h.run('api.bindings.GM.setValue("beforeReady", 1)');
  assert.equal(h.request('values.change'), undefined);
  assert.equal(h.run('api.bindings.GM_getValue("beforeReady")'), 1);
  h.ready();
  h.reply(h.request('values.change'), { values: { beforeReady: 1 }, revision: 1 });
  await write;
});

test('startup diagnostics wait for authentication and flush once without retaining thrown objects', { timeout: 3000 }, t => {
  const h = harness(t);
  h.run('api.report(new Error("startup failure")); globalThis.failure = {message:"original text"}; api.report(failure); failure.message="changed later";');
  assert.deepEqual(h.sent.filter(message => message.type === 'log'), []);
  h.ready(); h.ready();
  assert.deepEqual(h.sent.filter(message => message.type === 'log').map(({ type, message }) => ({ type, message })), [
    { type: 'log', message: 'startup failure' }, { type: 'log', message: 'original text' }
  ]);
  assert.match(h.sent.find(message => message.type === 'log').stack, /startup failure/);
  h.ports.at(-1).disconnect(); h.advance(1000); h.ready();
  assert.equal(h.sent.filter(message => message.type === 'log').length, 2, 'Delivered diagnostics are not replayed after reconnect');
});

test('unauthenticated diagnostics retain only twenty bounded strings and tolerate hostile thrown values', { timeout: 3000 }, t => {
  const h = harness(t);
  h.run('for(let i=0;i<25;i++) api.report(new Error("failure "+i)); api.report({message:"x".repeat(5000)}); api.report({get message(){throw Error("getter failed")}});');
  h.ready();
  const messages = h.sent.filter(message => message.type === 'log').map(message => message.message);
  assert.equal(messages.length, 20);
  assert.equal(messages[0], 'failure 7');
  assert.equal(messages.at(-2), 'x'.repeat(2000));
  assert.equal(messages.at(-1), 'Userscript error (message unavailable).');
  assert.ok(messages.every(message => typeof message === 'string' && message.length <= 2000));
});

test('unsent diagnostics survive an initial disconnect and a failed port send without duplication', { timeout: 3000 }, t => {
  const h = harness(t);
  h.run('api.report(new Error("before disconnect"));');
  h.ports.at(-1).disconnect(); h.advance(1000);
  h.run('api.report(new Error("while reconnecting"));');
  const port = h.ports.at(-1), post = port.postMessage;
  port.postMessage = function(message) { if (message.type === 'log') throw Error('Worker is stopping'); return post.call(this, message); };
  h.ready();
  assert.equal(h.sent.filter(message => message.type === 'log').length, 0);
  port.disconnect(); h.advance(1000); h.ready(); h.ready();
  assert.deepEqual(h.sent.filter(message => message.type === 'log').map(message => message.message), ['before disconnect', 'while reconnecting']);
});

test('revocation discards queued diagnostics and prevents later reports or BFCache delivery', { timeout: 3000 }, t => {
  const h = harness(t);
  h.run('api.report(new Error("queued before revocation"));');
  h.deliver({ type: 'revoked' });
  h.run('api.report(new Error("after revocation"));');
  h.event('pagehide', { persisted: true }); h.event('pageshow', { persisted: true }); h.advance(60000); h.ready();
  assert.equal(h.ports.length, 1);
  assert.deepEqual(h.sent.filter(message => message.type === 'log'), []);
});

test('own older snapshots preserve newer optimistic writes until both acknowledgements', { timeout: 3000 }, async t => {
  const h = harness(t); h.ready();
  const first = h.run('api.bindings.GM.setValue("first", 1)');
  const second = h.run('api.bindings.GM.setValue("second", 2)');
  assert.deepEqual(json(h.run('api.bindings.GM_getValues()')), { first: 1, second: 2 });
  h.deliver({ type: 'values', values: { first: 1 }, revision: 1, contextId: h.contextId });
  assert.equal(h.run('api.bindings.GM_getValue("second")'), 2);
  h.reply(h.request('values.change', 0), { values: { first: 1 }, revision: 1 });
  await first;
  assert.equal(h.run('api.bindings.GM_getValue("second")'), 2);
  h.reply(h.request('values.change', 1), { values: { first: 1, second: 2 }, revision: 2 });
  await second;
  assert.deepEqual(json(h.run('api.bindings.GM_getValues()')), { first: 1, second: 2 });
});

test('failed optimistic write restores authoritative data without erasing another pending write', { timeout: 3000 }, async t => {
  const h = harness(t, { values: { original: 'old' } }); h.ready();
  const failed = h.run('api.bindings.GM.setValue("original", "new")');
  const rejected = assert.rejects(failed, /storage failed/);
  const surviving = h.run('api.bindings.GM.setValue("other", 2)');
  h.reply(h.request('values.change', 0), null, { code: 'STORAGE_FAILED', message: 'storage failed' });
  await rejected;
  assert.deepEqual(json(h.run('api.bindings.GM_getValues()')), { original: 'old', other: 2 });
  h.reply(h.request('values.snapshot'), { values: { original: 'old' }, revision: 0 });
  await Promise.resolve();
  assert.equal(h.run('api.bindings.GM_getValue("other")'), 2);
  h.reply(h.request('values.change', 1), { values: { original: 'old', other: 2 }, revision: 1 });
  await surviving;
  assert.deepEqual(json(h.run('api.bindings.GM_getValues()')), { original: 'old', other: 2 });
});

test('recovery snapshot after an uncertain failure can reveal a committed write', { timeout: 3000 }, async t => {
  const h = harness(t); h.ready();
  const write = h.run('api.bindings.GM.setValue("committed", 7)');
  const rejected = assert.rejects(write, /unknown outcome/);
  h.reply(h.request('values.change'), null, { code: 'SYNC_FAILED', message: 'unknown outcome' });
  await rejected;
  h.reply(h.request('values.snapshot'), { values: { committed: 7 }, revision: 1 });
  await Promise.resolve();
  assert.equal(h.run('api.bindings.GM_getValue("committed")'), 7);
});

test('local listeners fire immediately and authoritative own acknowledgements do not duplicate them', { timeout: 3000 }, async t => {
  const h = harness(t); h.ready();
  h.run('globalThis.changes = []; api.bindings.GM_addValueChangeListener("count", (...args) => changes.push(args));');
  const write = h.run('api.bindings.GM.setValue("count", 1)');
  assert.deepEqual(json(h.run('changes')), [['count', null, 1, false]]);
  h.deliver({ type: 'values', values: { count: 1 }, revision: 1, contextId: h.contextId });
  h.reply(h.request('values.change'), { values: { count: 1 }, revision: 1 });
  await write;
  assert.equal(h.run('changes.length'), 1);
  h.deliver({ type: 'values', values: { count: 2 }, revision: 2, contextId: 'other-document' });
  assert.deepEqual(json(h.run('changes[1]')), ['count', 1, 2, true]);
});

test('throwing XHR lifecycle/user callbacks cannot prevent modern promise settlement', { timeout: 3000 }, async t => {
  const h = harness(t); h.ready();
  const response = h.run(`api.bindings.GM.xmlHttpRequest({url:'/ok',
    onreadystatechange(){throw new Error('ready callback');},
    onload(){throw new Error('load callback');}, onloadend(){throw new Error('end callback');}})`);
  h.reply(h.request('xhr'), { status: 200, readyState: 4, responseText: 'done', responseHeaders: '' });
  assert.equal((await response).response, 'done');
  const failure = h.run(`api.bindings.GM.xmlHttpRequest({url:'/bad', onerror(){throw new Error('error callback');}})`);
  const rejected = assert.rejects(failure, /network failed/);
  h.reply(h.request('xhr', 1), null, { code: 'NETWORK_ERROR', message: 'network failed' });
  await rejected;
  assert.ok(h.logs.length >= 4);
});

test('revocation rejects pending/new calls and never retries the old capability', { timeout: 3000 }, async t => {
  const h = harness(t); h.ready();
  const write = h.run('api.bindings.GM.setValue("revoked", 1)');
  const rejected = assert.rejects(write, /disconnected|revoked/i);
  h.deliver({ type: 'revoked' });
  await rejected;
  h.advance(60000);
  assert.equal(h.ports.length, 1);
  await assert.rejects(h.run('api.bindings.GM.setValue("after", 2)'), /paused|revoked/i);
  assert.equal(h.run('api.bindings.GM_getValue("after", "missing")'), 'missing');
});

test('BFCache resumes a valid context but cannot resurrect a revoked capability', { timeout: 3000 }, t => {
  const h = harness(t); h.ready();
  h.event('pagehide', { persisted: true });
  h.advance(60000);
  assert.equal(h.ports.length, 1);
  h.event('pageshow', { persisted: true });
  assert.equal(h.ports.length, 2, 'A valid cached context should reconnect');
  h.ready();
  h.deliver({ type: 'revoked' });
  h.event('pagehide', { persisted: true });
  h.event('pageshow', { persisted: true });
  assert.equal(h.ports.length, 2, 'A revoked context must wait for a new document');
});

test('GM_getValues preserves own __proto__ keys without changing the result prototype', { timeout: 3000 }, t => {
  const values = JSON.parse('{"__proto__":{"stored":true},"ordinary":1}');
  const h = harness(t, { values });
  assert.deepEqual(json(h.run('api.bindings.GM_getValue("__proto__")')), { stored: true });
  h.ready();
  const result = h.run('api.bindings.GM_getValues()');
  assert.equal(Object.hasOwn(result, '__proto__'), true);
  assert.deepEqual(json(result), values);
  assert.equal(Object.getPrototypeOf(result)?.stored, undefined);
});

test('modern resource URL getter returns a thenable', { timeout: 3000 }, async t => {
  const h = harness(t); h.ready();
  const result = h.run('api.bindings.GM.getResourceUrl("icon")');
  assert.equal(typeof result?.then, 'function');
  assert.equal(await result, 'data:text/plain;base64,cmVzb3VyY2U=');
});

test('unsupported local values are rejected before optimistic mutation or dispatch', { timeout: 3000 }, t => {
  const h = harness(t); h.ready();
  for (const expression of ['NaN', '1n', 'function(){}', '{nested:undefined}', 'new Date()', 'new Map([["lost",1]])']) {
    const rejected = h.run(`(() => { try { const result = api.bindings.GM.setValue('invalid', ${expression}); result?.catch(()=>{}); return false; } catch { return true; } })()`);
    assert.equal(rejected, true, expression);
    assert.equal(h.run('api.bindings.GM_getValue("invalid", "missing")'), 'missing');
  }
  assert.equal(h.request('values.change'), undefined);
});

test('menus keep callbacks in the runtime and replay registration after reconnect', async t => {
  const h = harness(t, { grants: ['GM_registerMenuCommand', 'GM_unregisterMenuCommand'] }); h.ready();
  const id = h.run('globalThis.menuClicks=0;api.bindings.GM_registerMenuCommand("Run",()=>{menuClicks++},{accessKey:"r"})');
  const request = h.request('menu.register'); assert.equal(request.args.id, id); assert.equal(request.args.name, 'Run'); assert.equal(JSON.stringify(request).includes('menuClicks'), false);
  h.reply(request, { id }); await Promise.resolve();
  h.deliver({ type: 'event', channel: 'menu', id, kind: 'click', data: {} }); assert.equal(h.run('menuClicks'), 1);
  h.ports.at(-1).disconnect(); h.advance(1000); h.ready(); assert.equal(h.sent.filter(item => item.operation === 'menu.register').length, 2);
  h.reply(h.request('menu.register', 1), { id });
  h.run(`api.bindings.GM_unregisterMenuCommand(${JSON.stringify(id)})`); h.reply(h.request('menu.unregister'), { removed: true });
  h.deliver({ type: 'event', channel: 'menu', id, kind: 'click', data: {} }); assert.equal(h.run('menuClicks'), 1);
});

test('tab handles close after asynchronous creation and receive onclose', async t => {
  const h = harness(t, { grants: ['GM_openInTab'] }); h.ready();
  h.run('globalThis.tabClosed=0;globalThis.tabHandle=api.bindings.GM_openInTab("/next",true);tabHandle.onclose=()=>tabClosed++;tabHandle.close();');
  const request = h.request('tabs.open'); assert.equal(request.args.options.active, false); assert.equal(request.args.url, 'http://example.test/next');
  h.reply(request, { tabId: 45 }); await Promise.resolve(); await Promise.resolve();
  assert.equal(h.request('tabs.close').args.id, request.args.id); h.reply(h.request('tabs.close'), { closed: true });
  h.deliver({ type: 'event', channel: 'tabs', id: request.args.id, kind: 'close', data: {} });
  assert.equal(h.run('tabHandle.closed'), true); assert.equal(h.run('tabClosed'), 1);
});

test('tab discard binds only when granted, sends no tab ID, and delivers a decline or refusal to both forms', async t => {
  const none = harness(t, { grants: ['GM.getTab'] }); none.ready();
  assert.equal(none.run('typeof api.bindings.GM.discardTab'), 'undefined'); assert.equal(none.run('typeof api.bindings.GM_discardTab'), 'undefined');
  const h = harness(t, { grants: ['GM.discardTab', 'GM_discardTab'] }); h.ready();
  const declined = h.run('api.bindings.GM.discardTab()');
  assert.deepEqual(json(h.request('tabs.discard').args), {}, 'The page never names a tab; the worker uses the sender');
  h.reply(h.request('tabs.discard'), { discarded: false }); assert.deepEqual(json(await declined), { discarded: false });
  const refused = h.run('api.bindings.GM.discardTab()');
  h.reply(h.request('tabs.discard', 1), null, { code: 'VALIDATION_ERROR', message: 'The tab in front cannot be unloaded.' });
  await assert.rejects(refused, /tab in front/);
  h.run('globalThis.discardAnswer=null;api.bindings.GM_discardTab((result,error)=>{discardAnswer={result,error};})');
  h.reply(h.request('tabs.discard', 2), null, { code: 'VALIDATION_ERROR', message: 'Only the top document of a tab can unload its tab.' });
  await Promise.resolve(); await Promise.resolve();
  assert.deepEqual(json(h.run('discardAnswer')), { error: 'Only the top document of a tab can unload its tab.' });
});

test('modern service APIs settle real results and downloads wait for terminal events', async t => {
  const h = harness(t, { grants: ['GM.download', 'GM.cookie.list', 'GM.setClipboard', 'GM.getTab'] }); h.ready();
  const downloaded = h.run('api.bindings.GM.download({url:"/file",name:"file.txt"})');
  const download = h.request('download.start'); h.reply(download, { downloadId: 9 });
  let resolved = false; downloaded.then(() => { resolved = true; }); await Promise.resolve(); assert.equal(resolved, false);
  h.deliver({ type: 'event', channel: 'download', id: download.args.id, kind: 'load', data: { id: 9, state: 'complete' } }); assert.equal((await downloaded).state, 'complete');
  const cookies = h.run('api.bindings.GM.cookie.list({name:"session"})'); h.reply(h.request('cookies.list'), { cookies: [{ name: 'session', value: 'x' }] }); assert.equal((await cookies)[0].value, 'x');
  const clipboard = h.run('api.bindings.GM.setClipboard("copy", "html")'); assert.equal(h.request('clipboard.write').args.type, 'html'); h.reply(h.request('clipboard.write'), { written: true }); assert.equal((await clipboard).written, true);
  const tab = h.run('api.bindings.GM.getTab()'); h.reply(h.request('tabs.get'), { data: { count: 1 } }); assert.equal((await tab).count, 1);
  assert.equal(h.run('api.bindings.GM.cookie.set'), undefined, 'A granular list grant does not add setter bindings');
});

test('execution receipts and later errors retain stack and event kind after authenticated startup', t => {
  const h = harness(t); h.run('api.execution("started");api.execution("completed")');
  assert.equal(h.sent.some(item => item.type === 'execution'), false); h.ready();
  assert.deepEqual(h.sent.filter(item => item.type === 'execution').map(item => item.state), ['started', 'completed']);
  h.event('error', { error: new Error('timer failure') }); h.event('unhandledrejection', { reason: new Error('promise failure') });
  const errors = h.sent.filter(item => item.type === 'log'); assert.equal(errors[0].kind, 'error'); assert.match(errors[0].stack, /timer failure/); assert.equal(errors[1].kind, 'unhandledrejection');
});

test('XHR progress is nonterminal and binary request views are serialized exactly', async t => {
  const h = harness(t); h.ready();
  const result = h.run('globalThis.progress=[];api.bindings.GM.xmlHttpRequest({url:"/binary",method:"POST",data:new Uint8Array([1,2,3]),onprogress:e=>progress.push(e.loaded)})');
  const request = h.request('xhr'); assert.equal(request.args.body.base64, 'AQID');
  h.deliver({ type: 'event', channel: 'xhr', id: request.args.requestId, kind: 'progress', data: { loaded: 2, total: 3, readyState: 3 } });
  assert.deepEqual(json(h.run('progress')), [2]); h.reply(request, { status: 200, responseText: 'ok' }); assert.equal((await result).response, 'ok');
});

test('Blob uploads await DOM promises without reading their then property and preserve binary bytes', async t => {
  const h = harness(t); h.ready();
  const result = h.run(`globalThis.blob=new Blob([new Uint8Array([0,1,127,128,255,10,13,65])],{type:'application/octet-stream'});
    blob.arrayBuffer=()=>{const promise=Promise.resolve(new Uint8Array([0,1,127,128,255,10,13,65]).buffer);Object.defineProperty(promise,'then',{get(){throw new Error('Cross-compartment then constructor forbidden');}});return promise;};
    api.bindings.GM.xmlHttpRequest({url:'/upload',method:'POST',data:blob})`);
  await new Promise(resolve => setImmediate(resolve));
  const request = h.request('xhr'); assert.deepEqual(json(request.args.body), { kind: 'bytes', type: 'application/octet-stream', base64: 'AAF/gP8KDUE=' });
  h.reply(request, { status: 200, responseText: 'uploaded' }); assert.equal((await result).response, 'uploaded');
});

test('binary encoding does not read typed-array species constructors', async t => {
  const h = harness(t); h.ready();
  h.run(`globalThis.blob=new Blob([new Uint8Array([0,1,127,128,255,10,13,65])],{type:'application/octet-stream'});Object.defineProperty(Uint8Array.prototype,'constructor',{get(){throw new Error('Xray constructor is inaccessible');}});`);
  const result = h.run(`api.bindings.GM.xmlHttpRequest({url:'/upload',method:'POST',data:blob})`);
  await new Promise(resolve => setImmediate(resolve));
  const request = h.request('xhr'); assert.equal(request.args.body.base64, 'AAF/gP8KDUE=');
  h.reply(request, { status: 200, responseText: 'uploaded' }); await result;
});

test('FormData serializes repeated Unicode names and files without touching a foreign iterator', async t => {
  const h = harness(t); h.ready();
  const result = h.run(`globalThis.form=new FormData();form.append('label','form שלום');form.append('label','second');form.append('asset',new Blob([new Uint8Array([0,255,65])],{type:'application/octet-stream'}),'fixture.bin');
    form.entries=()=>{throw new Error('Foreign iterator must not be used');};
    api.bindings.GM.xmlHttpRequest({url:'/upload',method:'POST',data:form})`);
  await new Promise(resolve => setImmediate(resolve));
  const request = h.request('xhr'); assert.deepEqual(json(request.args.body), { kind: 'form', entries: [
    { name: 'label', value: 'form שלום' }, { name: 'label', value: 'second' }, { name: 'asset', filename: 'fixture.bin', value: { kind: 'bytes', type: 'application/octet-stream', base64: 'AP9B' } }
  ] });
  assert.equal(request.args.headers['Content-Type'], undefined, 'The worker supplies the multipart boundary');
  h.reply(request, { status: 200, responseText: 'uploaded' }); await result;
});

test('Blob downloads use the same bounded byte serializer and settle on a terminal native event', async t => {
  const h = harness(t, { grants: ['GM.download'] }); h.ready();
  const result = h.run(`api.bindings.GM.download({url:new Blob([new Uint8Array([0,255,65])],{type:'application/octet-stream'}),name:'fixture.bin'})`);
  await new Promise(resolve => setImmediate(resolve));
  const request = h.request('download.start'); assert.equal(request.args.url, 'data:application/octet-stream;base64,AP9B');
  h.reply(request, { id: request.args.id }); h.deliver({ type: 'event', channel: 'download', id: request.args.id, kind: 'load', data: { filename: 'fixture.bin' } });
  assert.equal((await result).filename, 'fixture.bin');
});

test('oversized Blob or aggregate FormData never reaches the privileged wire', async t => {
  const h = harness(t); h.ready();
  await assert.rejects(h.run(`api.bindings.GM.xmlHttpRequest({url:'/upload',data:new Blob([new Uint8Array(2*1024*1024+1)])})`), /2 MiB/);
  await assert.rejects(h.run(`(()=>{const form=new FormData();form.append('a',new Blob([new Uint8Array(1024*1024)]));form.append('b',new Blob([new Uint8Array(1024*1024)]));return api.bindings.GM.xmlHttpRequest({url:'/upload',data:form});})()`), /2 MiB/);
  await assert.rejects(h.run(`(()=>{const form=new FormData();for(let i=0;i<1001;i++)form.append('x','');return api.bindings.GM.xmlHttpRequest({url:'/upload',data:form});})()`), /1000 fields/);
  assert.equal(h.request('xhr'), undefined);
});

test('aborting while Blob conversion is pending prevents delayed HTTP dispatch', async t => {
  const h = harness(t); h.ready();
  const result = h.run(`globalThis.blob=new Blob(['abc']);blob.arrayBuffer=()=>new Promise(resolve=>globalThis.releaseBlob=resolve);globalThis.request=api.bindings.GM.xmlHttpRequest({url:'/upload',data:blob});request`);
  const rejected = assert.rejects(result, /aborted/); h.run('request.abort();releaseBlob(new Uint8Array([97,98,99]).buffer)'); await rejected; await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.request('xhr'), undefined);
});
