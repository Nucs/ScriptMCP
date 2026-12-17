/** Global-host transport regressions. Only unique TEMP homes and loopback fixture sockets are used. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm, readFile, mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer as tcpServer } from 'node:net';
import { request as httpRequest } from 'node:http';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { WebSocket } from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startDaemon } from '../server/daemon.mjs';
import { loadConfig, saveConfig, validateConfig, EXTENSION_ID, EXTENSION_ORIGIN, authority } from '../server/config.mjs';
import { callHost, stopHost } from '../server/daemon-client.mjs';
import { BridgeError } from '../server/bridge.mjs';
const root = resolve(fileURLToPath(new URL('../', import.meta.url)));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Bounded condition wait. @param {Function} read Async getter. @param {Function} accept Predicate. @returns {Promise<*>} Matching result. */
async function poll(read, accept = Boolean) { const deadline = Date.now() + 4000; let value; while (Date.now() < deadline) { value = await read(); if (accept(value)) return value; await sleep(20); } throw new Error(`Timed out: ${JSON.stringify(value)}`); }
/** Reserve an unused loopback port momentarily. @returns {Promise<number>} Port. */
async function freePort() { const server = tcpServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening'); const port = server.address().port; await new Promise(resolve => server.close(resolve)); return port; }
/** Own a unique TEMP directory with bounded, checked cleanup. @param {object} t Test context. @returns {Promise<string>} Home. */
async function home(t) { const value = await mkdtemp(join(tmpdir(), 'scriptmcp-daemon-test-')); t.after(async () => { assert.ok(resolve(value).startsWith(resolve(tmpdir()) + sep)); await rm(value, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); }); return value; }
/** A deterministic library double isolates transport ordering from filesystem tests. */
class MemoryLibrary extends EventEmitter {
    constructor(home) { super(); this.home = home; this.generation = 0; this.scripts = []; }
    async start() {}
    async close() {}
    status() { return { directory: this.home, generation: this.generation, errors: [] }; }
    snapshot() { return { generation: this.generation, scripts: structuredClone(this.scripts) }; }
    async request(action, params) {
        if (action === 'scripts.list') return { scripts: this.scripts };
        if (action === 'scripts.get') return { script: this.scripts.find(s => s.id === params.id) };
        if (action === 'scripts.values.set') { const script = this.scripts.find(s => s.id === params.id); script.values = structuredClone(params.values); script.valuesRevision++; this.generation++; this.emit('change', { generation: this.generation }); return { values: script.values, revision: script.valuesRevision }; }
        if (action === 'scripts.create') { const script = { id: randomUUID(), source: params.source, enabled: params.enabled ?? true, revision: 1, valuesRevision: 0, values: {} }; this.scripts.push(script); this.generation++; this.emit('change', { generation: this.generation }); return { script }; }
        if (action === 'values.change') { const script = this.scripts.find(s => s.id === params.id); Object.assign(script.values, params.patch); script.valuesRevision++; this.generation++; this.emit('change', { generation: this.generation, contextId: params.contextId }); return { values: script.values, revision: script.valuesRevision }; }
        throw new BridgeError('UNKNOWN_ACTION', 'Unsupported fixture action.');
    }
}
/** Start a disposable owned daemon with an isolated transport fixture library. @param {object} t Test context. @param {object} options Overrides. @returns {Promise<object>} Daemon. */
async function fixture(t, options = {}) { const directory = await home(t); const daemon = await startDaemon({ home: directory, port: await freePort(), library: new MemoryLibrary(directory), heartbeatMs: 1000, requestTimeoutMs: 150, ...options }); t.after(() => daemon.close()); return daemon; }
/** Raw HTTP request to exercise Host/Origin/auth guards. @param {object} daemon Host. @param {object} options Path/headers/body. @returns {Promise<object>} HTTP result. */
async function http(daemon, { path = '/rpc', method = 'POST', headers = {}, body = { action: 'status', params: {} }, index = 0 } = {}) {
    const endpoint = daemon.state.config.listeners[index], bytes = body === null ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    return new Promise((resolve, reject) => { const req = httpRequest(`http://127.0.0.1:${endpoint.port}${path}`, { method, headers: { ...(bytes ? { 'Content-Type': 'application/json', 'Content-Length': bytes.length } : {}), ...headers } }, res => { const chunks = []; res.on('data', b => chunks.push(b)); res.on('end', () => { const text = Buffer.concat(chunks).toString(); let data; try { data = JSON.parse(text); } catch { data = text; } resolve({ status: res.statusCode, headers: res.headers, data }); }); }); req.on('error', reject); req.end(bytes); });
}
/** Connect an authenticated synthetic browser profile and ACK host snapshots. @param {object} t Test context. @param {object} daemon Host. @param {string} profileId Stable profile. @param {object} options Origin/token/ACK behavior. @returns {Promise<object>} Peer plus request helper. */
async function profile(t, daemon, profileId, options = {}) {
    const endpoint = daemon.state.config.listeners[0], messages = [], ws = new WebSocket(`ws://127.0.0.1:${endpoint.port}/extension`, { origin: options.origin ?? EXTENSION_ORIGIN });
    t.after(() => ws.terminate()); ws.on('error', () => {});
    ws.on('message', bytes => { const message = JSON.parse(bytes); messages.push(message); if (message.type === 'ping') ws.send(JSON.stringify({ type: 'pong' })); if (message.type === 'request' && options.ack !== false) ws.send(JSON.stringify({ type: 'response', id: message.id, ok: !options.failAck, ...(options.failAck ? { error: { code: 'FIXTURE_FAILURE', message: 'Fixture refused snapshot.' } } : { result: { generation: message.params.generation } }) })); });
    await once(ws, 'open'); ws.send(JSON.stringify({ type: 'hello', protocol: 2, token: options.token ?? daemon.state.config.token, extensionId: EXTENSION_ID, profileId, version: '0.2.0' }));
    if (options.token) return { ws, messages };
    await poll(() => messages.find(x => x.type === 'ready'));
    return { ws, messages, async call(action, params = {}) { const id = randomUUID(); ws.send(JSON.stringify({ type: 'request', id, action, params })); return poll(() => messages.find(x => x.type === 'response' && x.id === id)); } };
}

test('own-profile resync clears an initial failed snapshot only after a fresh acknowledgement, including MCP Off', async t => {
    const daemon = await fixture(t), failing = { failAck: true }, peer = await profile(t, daemon, 'permission-recovery', failing), other = await profile(t, daemon, 'healthy-peer');
    await poll(() => daemon.status().profiles.find(item => item.profileId === 'permission-recovery'), value => value?.syncError);
    const original = daemon.status().profiles.find(item => item.profileId === 'permission-recovery'); assert.equal(original.syncedGeneration, null);
    const otherCount = other.messages.filter(item => item.type === 'request' && item.action === 'library.snapshot').length;
    assert.equal((await peer.call('host.setEnabled', { enabled: false })).ok, true);
    const refused = await peer.call('library.resync'); assert.equal(refused.ok, false); assert.equal(refused.error.code, 'SYNC_FAILED');
    assert.equal(daemon.status().profiles.find(item => item.profileId === 'permission-recovery').syncedGeneration, null);
    failing.failAck = false; failing.ack = false;
    const before = peer.messages.length, pending = peer.call('library.resync');
    const snapshot = await poll(() => peer.messages.slice(before).find(item => item.type === 'request' && item.action === 'library.snapshot'));
    assert.equal(daemon.status().profiles.find(item => item.profileId === 'permission-recovery').syncError.code, 'FIXTURE_FAILURE', 'Previous failure stays visible until ACK');
    peer.ws.send(JSON.stringify({ type: 'response', id: snapshot.id, ok: true, result: { generation: 999999 } }));
    const result = await pending; assert.deepEqual(result.result, { syncedGeneration: 0 });
    const recovered = daemon.status().profiles.find(item => item.profileId === 'permission-recovery'); assert.equal(recovered.syncError, null); assert.equal(recovered.syncedGeneration, 0);
    assert.equal(other.messages.filter(item => item.type === 'request' && item.action === 'library.snapshot').length, otherCount, 'No unrelated profile resync');
    assert.equal(daemon.status().enabled, false);
    failing.ack = true; failing.failAck = true;
    const revoked = await peer.call('library.resync'); assert.equal(revoked.ok, false); assert.equal(revoked.error.code, 'SYNC_FAILED');
    const afterRevoke = daemon.status().profiles.find(item => item.profileId === 'permission-recovery');
    assert.equal(afterRevoke.syncedGeneration, 0, 'Last acknowledged generation is retained as history');
    assert.equal(afterRevoke.syncError.code, 'FIXTURE_FAILURE', 'Current failed application is visible without a generation change');
});

test('resync rejects RPC, stale peers and client-selected generation/profile parameters', async t => {
    const daemon = await fixture(t), peer = await profile(t, daemon, 'resync-guards');
    await assert.rejects(callHost(daemon.state, 'library.resync', {}), { code: 'FORBIDDEN' });
    await assert.rejects(daemon.request('library.resync', {}, { authenticated: true, key: 'resync-guards' }), { code: 'FORBIDDEN' });
    for (const params of [{ profileId: 'another-profile' }, { generation: 42 }, { syncedGeneration: 42 }]) {
      const result = await peer.call('library.resync', params); assert.equal(result.ok, false); assert.equal(result.error.code, 'FORBIDDEN');
    }
});

/** Editor-route fixture with real owned files but an inert launch spy. @param {object} t Test context. @returns {Promise<object>} Daemon, saved record and captured launches. */
async function editorFixture(t) {
    const launches = [], daemon = await fixture(t, { openEditor: async request => { launches.push(request); return { launched: true, editor: 'Visual Studio Code', ...request }; } });
    daemon.library.scriptsDirectory = join(daemon.state.home, 'scripts');
    await mkdir(daemon.library.scriptsDirectory);
    const script = { id: randomUUID(), filePath: join(daemon.library.scriptsDirectory, 'saved source.user.js'), deletedAt: null, source: '// saved source', enabled: true, revision: 1, values: {}, valuesRevision: 0 };
    await writeFile(script.filePath, script.source); daemon.library.scripts.push(script);
    return { daemon, script, launches };
}

test('configuration creation races retain one persistent token and validate explicit remote ACLs', async t => {
    const directory = await home(t), port = await freePort();
    const configs = await Promise.all(Array.from({ length: 12 }, () => loadConfig({ home: directory, port })));
    assert.equal(new Set(configs.map(x => x.config.token)).size, 1); assert.equal(configs[0].config.listeners[0].port, port);
    assert.throws(() => validateConfig({ ...configs[0].config, listeners: [{ host: '0.0.0.0', port }] }), /Invalid/);
    assert.throws(() => validateConfig({ ...configs[0].config, listeners: [{ host: 'example.test', port, allowedClients: ['127.0.0.1'] }] }), /Invalid/);
});

test('HTTP rejects absent/wrong auth, web Origins, wrong Hosts, and foreign-extension discovery', async t => {
    const daemon = await fixture(t), auth = { Authorization: `Bearer ${daemon.state.config.token}` };
    assert.equal((await http(daemon)).status, 401);
    assert.equal((await http(daemon, { headers: { Authorization: 'Bearer wrong' } })).status, 401);
    assert.equal((await http(daemon, { headers: { ...auth, Origin: 'https://hostile.example' } })).status, 403);
    assert.equal((await http(daemon, { headers: { ...auth, Host: `hostile.example:${daemon.state.config.listeners[0].port}` } })).status, 403);
    assert.equal((await http(daemon, { path: '/discovery', method: 'POST', body: null })).status, 403);
    assert.equal((await http(daemon, { path: '/discovery', method: 'POST', body: null, headers: { Origin: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' } })).status, 403);
    assert.equal((await http(daemon, { path: '/discovery', method: 'GET', body: null, headers: { Origin: EXTENSION_ORIGIN } })).status, 405);
    const discovery = await http(daemon, { path: '/discovery', method: 'POST', body: null, headers: { Origin: EXTENSION_ORIGIN } });
    assert.equal(discovery.status, 200); assert.equal(discovery.data.token, daemon.state.config.token); assert.equal(discovery.headers['access-control-allow-origin'], EXTENSION_ORIGIN);
    assert.equal((await http(daemon, { headers: auth })).data.result.protocol, 2);
});

test('secondary/wildcard listeners require bearer/IP ACL and never offer discovery', async t => {
    const directory = await home(t), state = await loadConfig({ home: directory, port: await freePort() });
    state.config.listeners.push({ host: '0.0.0.0', port: await freePort(), allowedClients: ['127.0.0.1'] }); await saveConfig(state, state.config);
    const daemon = await startDaemon({ home: directory, library: new MemoryLibrary(directory) }); t.after(() => daemon.close());
    assert.equal((await http(daemon, { index: 1 })).status, 401);
    assert.equal((await http(daemon, { index: 1, headers: { Authorization: `Bearer ${state.config.token}` } })).status, 200);
    assert.equal((await http(daemon, { index: 1, path: '/discovery', method: 'POST', body: null, headers: { Origin: EXTENSION_ORIGIN } })).status, 403);
    assert.equal(daemon.allowedNetwork({ headers: { host: `127.0.0.1:${state.config.listeners[1].port}` }, socket: { remoteAddress: '192.0.2.3', localAddress: '127.0.0.1' } }, state.config.listeners[1]), false);
});

test('two profiles coexist; replacing one leaves the other and sync completes before mutation response', async t => {
    const daemon = await fixture(t), first = await profile(t, daemon, 'profile-a'), second = await profile(t, daemon, 'profile-b');
    const created = await callHost(daemon.state, 'scripts.create', { source: '// synthetic' });
    assert.ok(created.script.id); assert.equal(daemon.profiles.size, 2);
    assert.equal(daemon.status().profiles.every(x => x.syncedGeneration === 1), true);
    assert.equal(first.messages.some(x => x.type === 'request' && x.params.generation === 1), true);
    const oldClosed = once(first.ws, 'close'); const replacement = await profile(t, daemon, 'profile-a'); await oldClosed;
    assert.equal(daemon.profiles.size, 2); assert.equal(second.ws.readyState, WebSocket.OPEN);
    const changed = await replacement.call('values.change', { id: created.script.id, patch: { a: 7 }, remove: [], contextId: 'context-a' });
    assert.equal(changed.ok, true); assert.equal(changed.result.values.a, 7);
    assert.equal(second.messages.some(x => x.type === 'request' && x.params.contextId === 'context-a'), true);
});

test('global MCP OFF persists and blocks public management while extension transport stays functional', async t => {
    const daemon = await fixture(t), peer = await profile(t, daemon, 'profile-control');
    assert.equal((await peer.call('host.setEnabled', { enabled: false })).ok, true);
    assert.equal((await callHost(daemon.state, 'status')).enabled, false);
    await assert.rejects(callHost(daemon.state, 'scripts.list'), error => error.code === 'MCP_DISABLED');
    assert.equal((await peer.call('scripts.create', { source: '// UI remains functional' })).ok, true);
    assert.equal(peer.messages.some(x => x.type === 'host.state' && x.enabled === false), true);
    const before = await readFile(daemon.state.path, 'utf8'); const config = JSON.parse(before); assert.equal(config.enabled, false);
    assert.equal((await http(daemon, { path: '/discovery', method: 'POST', body: null, headers: { Origin: EXTENSION_ORIGIN } })).status, 200);
    assert.equal((await peer.call('host.setEnabled', { enabled: true })).ok, true);
    await assert.rejects(callHost(daemon.state, 'host.setEnabled', { enabled: false }), error => error.code === 'FORBIDDEN');
});

test('editor route resolves only saved IDs and remains usable by the authenticated extension with MCP off', async t => {
    const { daemon, script, launches } = await editorFixture(t), peer = await profile(t, daemon, 'editor-control');
    const opened = await peer.call('scripts.openEditor', { id: script.id });
    assert.equal(opened.ok, true); assert.deepEqual(opened.result, { launched: true, editor: 'Visual Studio Code', filePath: script.filePath });
    assert.deepEqual(launches, [{ filePath: script.filePath }]);
    assert.equal((await peer.call('host.setEnabled', { enabled: false })).ok, true);
    await assert.rejects(callHost(daemon.state, 'scripts.openEditor', { id: script.id }), error => error.code === 'MCP_DISABLED');
    assert.equal((await peer.call('scripts.openEditor', { id: script.id })).ok, true);
    assert.equal(launches.length, 2);
    daemon.openEditor = async () => { throw new BridgeError('EDITOR_UNAVAILABLE', 'Fixture editor is not installed.'); };
    const unavailable = await peer.call('scripts.openEditor', { id: script.id });
    assert.equal(unavailable.ok, false); assert.equal(unavailable.error.code, 'EDITOR_UNAVAILABLE');
    assert.equal(launches.length, 2, 'A failed launch must not be reported as success.');
});

test('only the extension can open a currently reported JS problem or submit a restore selection', async t => {
    const { daemon, launches } = await editorFixture(t), peer = await profile(t, daemon, 'reported-file');
    const path = 'Broken sample.js', filePath = join(daemon.library.scriptsDirectory, path);
    await writeFile(filePath, 'const missing = ;');
    const status = daemon.library.status.bind(daemon.library);
    daemon.library.status = () => ({...status(),errors:[{path,message:'Syntax error'}]});
    for (const action of ['scripts.openProblem','scripts.restoreBackup']) {
        await assert.rejects(callHost(daemon.state, action, { path }), {code:'FORBIDDEN'});
    }
    for (const request of [{path:'../outside.js'}, {path:'other.js'}, {path,command:'something'}]) {
        assert.equal((await peer.call('scripts.openProblem', request)).error.code,'FORBIDDEN');
    }
    assert.equal((await peer.call('scripts.openProblem', { path })).ok,true);
    daemon.library.status = status;
    assert.equal((await peer.call('scripts.openProblem', { path })).error.code,'FORBIDDEN');
    assert.deepEqual(launches,[{filePath}]);
});

test('editor route rejects RPC, absent peers, unauthenticated sockets and client-supplied paths or commands', async t => {
    const { daemon, script, launches } = await editorFixture(t);
    await assert.rejects(callHost(daemon.state, 'scripts.openEditor', { id: script.id }), error => error.code === 'FORBIDDEN');
    await assert.rejects(daemon.request('scripts.openEditor', { id: script.id }), error => error.code === 'FORBIDDEN');
    const endpoint = daemon.state.config.listeners[0], ws = new WebSocket(`ws://127.0.0.1:${endpoint.port}/extension`, { origin: EXTENSION_ORIGIN });
    t.after(() => ws.terminate()); ws.on('error', () => {}); await once(ws, 'open');
    const closed = once(ws, 'close');
    ws.send(JSON.stringify({ type: 'request', id: randomUUID(), action: 'scripts.openEditor', params: { id: script.id } }));
    assert.equal((await closed)[0], 1008); assert.equal(daemon.profiles.size, 0);
    const peer = await profile(t, daemon, 'editor-guards');
    for (const params of [
        { id: script.id, filePath: script.filePath }, { id: script.id, path: script.filePath },
        { id: script.id, executable: 'other.exe' }, { id: script.id, command: 'code' }, {}, { id: 17 }
    ]) {
        const response = await peer.call('scripts.openEditor', params);
        assert.equal(response.ok, false); assert.equal(response.error.code, 'FORBIDDEN');
    }
    assert.deepEqual(launches, []);
});

test('editor route rejects missing, unowned, non-file and trashed saved sources without launching', async t => {
    const { daemon, script, launches } = await editorFixture(t), peer = await profile(t, daemon, 'editor-files');
    const outside = join(daemon.state.home, 'outside.user.js'), directory = join(daemon.library.scriptsDirectory, 'directory.js');
    await writeFile(outside, '// not in the scripts library'); await mkdir(directory);
    const originalPath = script.filePath;
    const cases = [
        { path: join(daemon.library.scriptsDirectory, 'missing.user.js'), code: 'NOT_FOUND' },
        { path: outside, code: 'VALIDATION_ERROR' }, { path: directory, code: 'NOT_FOUND' },
        { path: originalPath.replace(/\.js$/, '.txt'), code: 'NOT_FOUND' }
    ];
    for (const item of cases) {
        script.filePath = item.path;
        const response = await peer.call('scripts.openEditor', { id: script.id });
        assert.equal(response.ok, false, item.path); assert.equal(response.error.code, item.code, item.path);
    }
    const absent = await peer.call('scripts.openEditor', { id: randomUUID() });
    assert.equal(absent.ok, false); assert.equal(absent.error.code, 'NOT_FOUND');
    script.filePath = originalPath; script.deletedAt = new Date().toISOString();
    const trashed = await peer.call('scripts.openEditor', { id: script.id });
    assert.equal(trashed.ok, false, 'A trashed record must remain unavailable even when its previous path exists.');
    assert.equal(trashed.error.code, 'NOT_FOUND'); assert.deepEqual(launches, []);
});

test('coalesced concurrent values keep both writes and omit ambiguous local context attribution', async t => {
    const daemon = await fixture(t), peer = await profile(t, daemon, 'batch-profile');
    const created = await callHost(daemon.state, 'scripts.create', { source: '// batch source' });
    const snapshot = daemon.library.snapshot.bind(daemon.library);
    daemon.library.snapshot = async () => { await sleep(25); return snapshot(); };
    const results = await Promise.all([
        peer.call('values.change', { id: created.script.id, patch: { a: 1 }, remove: [], contextId: 'context-a' }),
        peer.call('values.change', { id: created.script.id, patch: { b: 2 }, remove: [], contextId: 'context-b' })
    ]);
    assert.ok(results.every(x => x.ok)); assert.deepEqual(daemon.library.scripts[0].values, { a: 1, b: 2 });
    const batches = peer.messages.filter(x => x.type === 'request' && x.action === 'library.snapshot' && x.params.generation === 3);
    assert.ok(batches.length); assert.ok(batches.every(x => !Object.hasOwn(x.params, 'contextId')));
});

test('diagnostic events publish the editable folder and errors without a library generation change', async t => {
    const daemon = await fixture(t), peer = await profile(t, daemon, 'diagnostics-profile');
    const previous = daemon.library.status.bind(daemon.library);
    daemon.library.status = () => ({ ...previous(), scriptsDirectory: join(daemon.state.home, 'scripts'), errors: [{ path: 'invalid.user.js', code: 'SYNTAX_ERROR', message: 'Invalid source.' }] });
    daemon.library.emit('diagnostic', daemon.library.status());
    const message = await poll(() => peer.messages.find(x => x.type === 'host.state' && x.errors?.length));
    assert.equal(message.directory, join(daemon.state.home, 'scripts')); assert.equal(message.errors[0].code, 'SYNTAX_ERROR'); assert.equal(daemon.library.generation, 0);
});

test('HTTP and WebSocket preserve own __proto__ keys through validation and the first replica snapshot', async t => {
    const daemon = await fixture(t), created = await callHost(daemon.state, 'scripts.create', { source: '// dictionary preservation' });
    const values = JSON.parse('{"__proto__":{"nested":"kept"},"nested":{"__proto__":{"leaf":7}}}');
    const result = await callHost(daemon.state, 'scripts.values.set', { id: created.script.id, values, expectedRevision: 0 });
    assert.deepEqual(result.values, values); assert.equal(Object.hasOwn(result.values, '__proto__'), true);
    const peer = await profile(t, daemon, 'dictionary-profile');
    const snapshot = await poll(() => peer.messages.find(x => x.type === 'request' && x.action === 'library.snapshot'));
    assert.deepEqual(snapshot.params.scripts[0].values, values);
    const changed = await peer.call('scripts.values.set', { id: created.script.id, values, expectedRevision: 1 });
    assert.deepEqual(changed.result.values, values); assert.equal(Object.hasOwn(changed.result.values.nested, '__proto__'), true);
});

test('failed or missing snapshot ACKs remain visible without rolling back durable library results', async t => {
    const daemon = await fixture(t); await profile(t, daemon, 'profile-failed', { failAck: true });
    const committed = await callHost(daemon.state, 'scripts.create', { source: '// committed' });
    assert.equal(committed.synchronization.profiles[0].syncError.code, 'FIXTURE_FAILURE');
    assert.equal(daemon.library.scripts.length, 1); assert.equal(daemon.status().profiles[0].syncError.code, 'FIXTURE_FAILURE');
    await profile(t, daemon, 'profile-timeout', { ack: false });
    await callHost(daemon.state, 'scripts.create', { source: '// committed despite timeout' });
    assert.equal(daemon.status().profiles.find(x => x.profileId === 'profile-timeout').syncError.code, 'SYNC_TIMEOUT');
});

test('logs and executions preserve every profile identity, forward filters, and reject limits above retention', async t => {
    const daemon = await fixture(t), good = await profile(t, daemon, 'diagnostics-good');
    await profile(t, daemon, 'diagnostics-failed', { failAck: true });
    await profile(t, daemon, 'diagnostics-timeout', { ack: false });
    const params = { id: 'fixture-script', tabId: 7, limit: 500 };
    for (const action of ['logs.list', 'executions.list']) {
        const result = await callHost(daemon.state, action, params);
        assert.deepEqual(result.profiles.map(item => item.profileId), ['diagnostics-good', 'diagnostics-failed', 'diagnostics-timeout']);
        assert.ok(result.profiles[0].result);
        assert.equal(result.profiles[1].error.code, 'FIXTURE_FAILURE');
        assert.equal(result.profiles[2].error.code, 'SYNC_TIMEOUT');
        assert.deepEqual(good.messages.find(message => message.action === action).params, params);
        await assert.rejects(callHost(daemon.state, action, { limit: 501 }), error => error.code === 'INVALID_PARAMS');
    }
});

test('wrong WebSocket bearer closes before profile registration and payload sizes are bounded', async t => {
    const daemon = await fixture(t, { maxBytes: 2048 });
    const bad = await profile(t, daemon, 'bad', { token: 'a'.repeat(43) }); await once(bad.ws, 'close'); assert.equal(daemon.profiles.size, 0);
    const response = await http(daemon, { headers: { Authorization: `Bearer ${daemon.state.config.token}` }, body: 'x'.repeat(3000) }); assert.equal(response.status, 413);
});

test('actual Streamable HTTP MCP initializes, lists tools and reports the shared host', async t => {
    const daemon = await fixture(t), endpoint = daemon.state.config.listeners[0];
    const client = new Client({ name: 'daemon-http-test', version: '1' });
    const transport = new StreamableHTTPClientTransport(new URL(`http://${authority(endpoint.host, endpoint.port)}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${daemon.state.config.token}` } } });
    t.after(() => client.close()); await client.connect(transport);
    const exposed = (await client.listTools()).tools;
    assert.ok(exposed.some(x => x.name === 'scriptmcp_create'));
    assert.equal(exposed.some(x => /open.?editor|vscode/i.test(x.name)), false, 'Native editor launches are absent from MCP tools.');
    const status = (await client.callTool({ name: 'scriptmcp_connection', arguments: {} })).structuredContent;
    assert.equal(status.daemonId, daemon.daemonId); assert.equal(Object.hasOwn(status, 'token'), false);
    const created = (await client.callTool({ name: 'scriptmcp_create', arguments: { source: '// HTTP MCP dictionary' } })).structuredContent.script;
    const values = JSON.parse('{"__proto__":{"transport":"HTTP MCP"},"nested":{"__proto__":7}}');
    assert.deepEqual((await client.callTool({ name: 'scriptmcp_set_values', arguments: { id: created.id, values, expectedRevision: 0 } })).structuredContent.values, values);
});

test('two real stdio clients from another cwd share one daemon and closing them leaves it alive', async t => {
    const daemon = await fixture(t), peers = [];
    t.after(async () => { for (const peer of peers) await peer.close(); });
    for (let n = 0; n < 2; n++) { const client = new Client({ name: `stdio-${n}`, version: '1' }); const transport = new StdioClientTransport({ command: process.execPath, args: [join(root, 'server/index.mjs')], cwd: tmpdir(), env: { ...process.env, SCRIPTMCP_HOME: daemon.state.home }, stderr: 'pipe' }); peers.push(client); await client.connect(transport); }
    const statuses = await Promise.all(peers.map(client => client.callTool({ name: 'scriptmcp_connection', arguments: {} })));
    assert.equal(statuses[0].structuredContent.daemonId, statuses[1].structuredContent.daemonId);
    await peers[0].callTool({ name: 'scriptmcp_create', arguments: { source: '// stdio shared source' } });
    assert.equal((await peers[1].callTool({ name: 'scriptmcp_list', arguments: {} })).structuredContent.scripts.length, 1);
    for (const peer of peers) await peer.close(); assert.equal((await callHost(daemon.state, 'status')).daemonId, daemon.daemonId);
});

test('restart keeps the token, enabled flag and every configured listener', async t => {
    const directory = await home(t), state = await loadConfig({ home: directory, port: await freePort() }); state.config.listeners.push({ host: '127.0.0.1', port: await freePort(), allowedClients: ['127.0.0.1'] }); await saveConfig(state, { ...state.config, enabled: false });
    const first = await startDaemon({ home: directory, library: new MemoryLibrary(directory) }); const initialId = first.daemonId; await first.close();
    const next = await startDaemon({ home: directory, library: new MemoryLibrary(directory) }); t.after(() => next.close());
    assert.notEqual(next.daemonId, initialId); assert.equal(next.state.config.token, state.config.token); assert.equal(next.status().enabled, false); assert.deepEqual(next.state.config.listeners, state.config.listeners); assert.equal((await callHost(next.state, 'status')).listeners.length, 2);
});

test('administrative stop rejects unauthenticated, web and non-loopback-listener callers', async t => {
    const directory = await home(t), state = await loadConfig({ home: directory, port: await freePort() });
    state.config.listeners.push({ host: '0.0.0.0', port: await freePort(), allowedClients: ['127.0.0.1'] }); await saveConfig(state, state.config);
    const daemon = await startDaemon({ home: directory, library: new MemoryLibrary(directory) }); t.after(() => daemon.close());
    const headers = { Authorization: `Bearer ${state.config.token}` };
    assert.equal((await http(daemon, { path: '/admin/stop' })).status, 401);
    assert.equal((await http(daemon, { path: '/admin/stop', headers: { ...headers, Origin: EXTENSION_ORIGIN } })).status, 403);
    assert.equal((await http(daemon, { path: '/admin/stop', index: 1, headers })).status, 403);
    assert.equal((await http(daemon, { path: '/admin/stop', method: 'GET', body: null, headers })).status, 405);
    await assert.rejects(callHost(state, 'admin.stop'), error => error.code === 'UNKNOWN_ACTION');
    assert.equal(daemon.closed, false);
});

test('administrative stop acknowledges before draining accepted library work and closing listeners', async t => {
    const daemon = await fixture(t); let release, started = false, drained = false, pending;
    const gate = new Promise(resolve => { release = resolve; }), original = daemon.library.request.bind(daemon.library);
    daemon.library.request = (action, params) => { pending = (async () => { started = true; await gate; return original(action, params); })(); return pending; };
    daemon.library.close = async () => { await pending; drained = true; };
    const mutation = callHost(daemon.state, 'scripts.create', { source: '// drain accepted mutation' }); await poll(() => started);
    const stopped = stopHost(daemon.state, 2000); await poll(() => daemon.closed);
    assert.equal(drained, false); assert.equal(daemon.servers[0].listening, true);
    release(); assert.ok((await mutation).script.id);
    assert.equal((await stopped).stopped, true); assert.equal(drained, true); assert.equal(daemon.servers[0].listening, false);
});

test('daemon --stop CLI waits for closure and succeeds when already stopped without changing credentials', async t => {
    const daemon = await fixture(t), token = daemon.state.config.token;
    const invoke = () => promisify(execFile)(process.execPath, [join(root, 'server/daemon.mjs'), '--stop'], { windowsHide: true, timeout: 4000, env: { ...process.env, SCRIPTMCP_HOME: daemon.state.home } });
    assert.equal(JSON.parse((await invoke()).stdout).stopped, true);
    assert.equal(JSON.parse((await invoke()).stdout).alreadyStopped, true);
    assert.equal((await loadConfig({ home: daemon.state.home })).config.token, token);
});

test('stop reports its bounded deadline honestly while the host continues draining without a kill', async t => {
    const daemon = await fixture(t); let release;
    daemon.library.close = () => new Promise(resolve => { release = resolve; });
    const started = Date.now();
    try { await assert.rejects(stopHost(daemon.state, 180), error => error.code === 'STOP_TIMEOUT'); assert.ok(Date.now() - started < 700); assert.equal(daemon.servers[0].listening, true); }
    finally { release?.(); await daemon.close(); }
});

test('concurrent stdio launches elect one real file-library daemon and auto-recover its restart', { timeout: 30000 }, async t => {
    assert.equal(existsSync(join(root, 'server/library.mjs')), true);
    const directory = await mkdtemp(join(tmpdir(), 'scriptmcp-daemon-test-autostart-'));
    const port = await freePort(), clients = [], ownedPids = new Set();
    let state;
    t.after(async () => {
        for (const client of clients) await client.close().catch(() => {});
        for (const pid of ownedPids) { assert.notEqual(pid, process.pid); try { process.kill(pid); } catch (error) { if (error.code !== 'ESRCH') throw error; } }
        await sleep(250);
        assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep));
        await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    });
    /** Launch a normal MCP client from an unrelated cwd. @returns {Promise<Client>} Connected client. */
    async function launch() {
        const client = new Client({ name: 'actual-autostart-test', version: '1' }); clients.push(client);
        await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(root, 'server/index.mjs')], cwd: tmpdir(), env: { ...process.env, SCRIPTMCP_HOME: directory, SCRIPTMCP_PORT: String(port) }, stderr: 'pipe' }));
        return client;
    }
    const [a, b] = await Promise.all([launch(), launch()]);
    const statuses = await Promise.all([a, b].map(client => client.callTool({ name: 'scriptmcp_connection', arguments: {} })));
    const first = statuses[0].structuredContent; assert.equal(first.home, directory); ownedPids.add(first.pid);
    assert.equal(first.daemonId, statuses[1].structuredContent.daemonId); assert.equal(first.pid, statuses[1].structuredContent.pid);
    state = await loadConfig({ home: directory }); const token = state.config.token;
    const source = '// ==UserScript==\n// @name Shared actual daemon\n// @namespace https://scriptmcp.test/daemon\n// @match http://127.0.0.1/*\n// @grant none\n// ==/UserScript==\nvoid 0;\n';
    const created = await a.callTool({ name: 'scriptmcp_create', arguments: { source } }); assert.equal(created.isError, undefined, JSON.stringify(created));
    const id = created.structuredContent.script.id;
    assert.equal((await b.callTool({ name: 'scriptmcp_get', arguments: { id } })).structuredContent.script.source, source);
    const values = JSON.parse('{"__proto__":{"nested":"stdio-kept"},"nested":{"__proto__":9}}');
    const setValues = await a.callTool({ name: 'scriptmcp_set_values', arguments: { id, expectedRevision: 0, values } });
    assert.deepEqual(setValues.structuredContent.values, values);
    assert.deepEqual((await b.callTool({ name: 'scriptmcp_get_values', arguments: { id } })).structuredContent.values, values);
    await a.close(); await b.close(); assert.equal((await callHost(state, 'status')).daemonId, first.daemonId);
    process.kill(first.pid); ownedPids.delete(first.pid);
    await poll(async () => { try { await callHost(state, 'status', {}, 200); return false; } catch { return true; } });
    const c = await launch(), recovered = (await c.callTool({ name: 'scriptmcp_connection', arguments: {} })).structuredContent;
    assert.equal(recovered.home, directory); ownedPids.add(recovered.pid); assert.notEqual(recovered.daemonId, first.daemonId);
    assert.equal((await loadConfig({ home: directory })).config.token, token);
    assert.equal((await c.callTool({ name: 'scriptmcp_get', arguments: { id } })).structuredContent.script.source, source);
    assert.deepEqual((await c.callTool({ name: 'scriptmcp_get_values', arguments: { id } })).structuredContent.values, values);
});
