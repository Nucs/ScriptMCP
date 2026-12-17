/** Firefox native bootstrap uses only private homes, fixture daemons and synthetic browser origins. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, stat, rm } from 'node:fs/promises';
import { tmpdir, endianness } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { request } from 'node:http';
import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import { NativeTickets } from '../server/native-auth.mjs';
import { nativeFrame, readNativeMessage, bootstrapNative, validateNativeCaller } from '../server/native-host.mjs';
import { startDaemon } from '../server/daemon.mjs';
import { loadConfig, saveConfig, EXTENSION_ID, EXTENSION_ORIGIN, FIREFOX_EXTENSION_ID, firefoxOrigin } from '../server/config.mjs';
import { callHost } from '../server/daemon-client.mjs';

const origin = 'moz-extension://11111111-2222-3333-4444-555555555555';
const anotherOrigin = 'moz-extension://aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
/** Bounded fixture polling. */
async function poll(read) { const until = Date.now() + 3000; while (Date.now() < until) { const value = read(); if (value) return value; await pause(10); } throw new Error('Fixture response timeout.'); }
/** Obtain a fresh loopback port. */
async function port() { const server = createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening'); const number = server.address().port; await new Promise(resolve => server.close(resolve)); return number; }
class MemoryLibrary extends EventEmitter {
  constructor(home) { super(); this.home = home; this.generation = 0; this.scripts = []; }
  async start() {} async close() {}
  status() { return { directory: this.home, generation: this.generation, errors: [] }; }
  snapshot() { return { generation: this.generation, scripts: this.scripts }; }
  async request(action) { if (action === 'scripts.list') return { scripts: this.scripts }; if (action === 'scripts.create') { const script = { id: randomUUID() }; this.scripts.push(script); this.generation++; this.emit('change', { generation: this.generation }); return { script }; } throw new Error('Unsupported fixture request.'); }
}
/** Private files and daemon; native manifests contain no credentials. */
async function fixture(t, options = {}) {
  const base = await mkdtemp(join(tmpdir(), 'scriptmcp-native-test-')), home = join(base, 'home');
  const daemon = await startDaemon({ home, port: await port(), library: new MemoryLibrary(home), requestTimeoutMs: 500, heartbeatMs: 10000, ...options });
  const manifest = join(base, 'com.scriptmcp.fixture.json');
  await writeFile(manifest, JSON.stringify({ name: 'com.scriptmcp.fixture', type: 'stdio', path: process.execPath, allowed_extensions: [FIREFOX_EXTENSION_ID] }));
  t.after(async () => { await daemon.close(); assert.equal(dirname(resolve(base)), resolve(tmpdir())); assert.ok(base.includes('scriptmcp-native-test-')); await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  return { base, home, daemon, manifest };
}
/** Exercise authenticated HTTP guards without browser/native process side effects. */
async function http(daemon, { path = '/native/bootstrap', headers = {}, auth = true, method = 'POST', body = { action: 'bootstrap', params: { origin, extensionId: FIREFOX_EXTENSION_ID } }, index = 0 } = {}) {
  const bytes = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)), endpoint = daemon.state.config.listeners[index];
  return new Promise((ok, bad) => {
    const req = request(`http://127.0.0.1:${endpoint.port}${path}`, { method, headers: { ...(auth ? { Authorization: `Bearer ${daemon.state.config.token}` } : {}), 'Content-Type': 'application/json', 'Content-Length': bytes.length, ...headers } }, res => { const parts = []; res.on('data', part => parts.push(part)); res.on('end', () => ok({ status: res.statusCode, body: JSON.parse(Buffer.concat(parts).toString()) })); }); req.on('error', bad); req.end(bytes);
  });
}
/** Open only a fixture WebSocket; acknowledge snapshots and preserve response envelopes. */
async function socket(t, daemon, address) {
  const ws = new WebSocket(`ws://127.0.0.1:${daemon.state.config.listeners[0].port}/extension`, { origin: address }), messages = [];
  t.after(() => ws.terminate()); ws.on('error', () => {});
  ws.on('message', bytes => { const item = JSON.parse(bytes); messages.push(item); if (item.type === 'request') ws.send(JSON.stringify({ type: 'response', id: item.id, ok: true, result: { generation: item.params.generation } })); if (item.type === 'ping') ws.send(JSON.stringify({ type: 'pong' })); });
  await once(ws, 'open');
  return { ws, messages,
    hello(token, extensionId = FIREFOX_EXTENSION_ID, profileId = 'shared-profile') { ws.send(JSON.stringify({ type: 'hello', protocol: 2, token, extensionId, profileId, version: '0.7.0' })); },
    async call(action, params = {}) { const id = randomUUID(); ws.send(JSON.stringify({ type: 'request', id, action, params })); return poll(() => messages.find(item => item.type === 'response' && item.id === id)); }
  };
}
/** A denied upgrade never reaches an authenticated socket. */
async function deniedSocket(daemon, address) {
  return new Promise((ok, bad) => { const ws = new WebSocket(`ws://127.0.0.1:${daemon.state.config.listeners[0].port}/extension`, { origin: address }); ws.on('error', () => {}); ws.on('unexpected-response', (_, res) => { assert.equal(res.statusCode, 403); res.resume(); ws.terminate(); ok(); }); ws.on('open', () => { ws.terminate(); bad(new Error('Unexpected successful upgrade.')); }); });
}

test('native tickets are exact-origin/addon/listener bound, one-use, expiring and bounded', () => {
  let now = 100; const tickets = new NativeTickets({ ttlMs: 20, maximum: 1, now: () => now }), endpoint = '127.0.0.1:1';
  const token = tickets.issue(origin, FIREFOX_EXTENSION_ID, endpoint);
  assert.equal(tickets.enrolled(origin, endpoint), true);
  assert.equal(tickets.consume(token, anotherOrigin, FIREFOX_EXTENSION_ID, endpoint), false);
  assert.equal(tickets.consume(token, origin, 'wrong@example', endpoint), false);
  assert.equal(tickets.consume(token, origin, FIREFOX_EXTENSION_ID, '127.0.0.1:2'), false);
  assert.throws(() => tickets.issue(anotherOrigin, FIREFOX_EXTENSION_ID, endpoint), { code: 'BUSY' });
  assert.equal(tickets.consume(token, origin, FIREFOX_EXTENSION_ID, endpoint), true);
  assert.equal(tickets.consume(token, origin, FIREFOX_EXTENSION_ID, endpoint), false);
  tickets.issue(origin, FIREFOX_EXTENSION_ID, endpoint); now += 20;
  assert.equal(tickets.enrolled(origin, endpoint), false); assert.equal(tickets.pending.size, 0);
  for (const value of ['https://example.com', origin + '/', origin + '?x', 'moz-extension://host', origin.toUpperCase()]) assert.equal(firefoxOrigin(value), false);
});

test('native bootstrap HTTP guards retain exact Chrome discovery and reject browser/remote/malformed access', async t => {
  const { daemon } = await fixture(t);
  assert.equal((await http(daemon, { auth: false })).status, 401);
  for (const value of ['https://example.invalid', origin, EXTENSION_ORIGIN, 'null']) assert.equal((await http(daemon, { headers: { Origin: value } })).status, 403);
  assert.equal((await http(daemon, { method: 'GET' })).status, 405);
  assert.equal((await http(daemon, { body: { action: 'bootstrap', params: { origin, extensionId: 'other@extension' } } })).status, 400);
  assert.equal((await http(daemon, { body: { action: 'bootstrap', params: { origin, extensionId: FIREFOX_EXTENSION_ID, path: 'arbitrary' } } })).status, 400);
  assert.equal((await http(daemon, { body: 'x'.repeat(4097) })).status, 413);
  assert.equal((await http(daemon, { path: '/discovery', auth: false, headers: { Origin: origin } })).status, 403);
  assert.equal((await http(daemon, { path: '/discovery', auth: false, headers: { Origin: EXTENSION_ORIGIN } })).status, 200);
  await assert.rejects(callHost(daemon.state, 'native.bootstrap', { origin }), { code: 'UNKNOWN_ACTION' });
});

test('Firefox and Chrome coexist with the same profile UUID and keep UI working when MCP is off', async t => {
  const { daemon, manifest, home } = await fixture(t);
  const ticket = await bootstrapNative([manifest, FIREFOX_EXTENSION_ID], { action: 'bootstrap', origin }, { home });
  assert.ok(ticket.token !== daemon.state.config.token); assert.match(ticket.token, /^[A-Za-z0-9_-]{43}$/);
  const firefox = await socket(t, daemon, origin); firefox.hello(ticket.token); await poll(() => firefox.messages.find(item => item.type === 'ready'));
  const chrome = await socket(t, daemon, EXTENSION_ORIGIN); chrome.hello(daemon.state.config.token, EXTENSION_ID); await poll(() => chrome.messages.find(item => item.type === 'ready'));
  assert.deepEqual(daemon.status().profiles.map(item => item.browser).sort(), ['chrome', 'firefox']); assert.equal(daemon.profiles.size, 2);
  const created = await callHost(daemon.state, 'scripts.create', { source: '// synthetic' });
  assert.deepEqual(created.synchronization.profiles.map(item => item.browser).sort(), ['chrome', 'firefox']);
  const logs = await callHost(daemon.state, 'logs.list'); assert.deepEqual(logs.profiles.map(item => item.browser).sort(), ['chrome', 'firefox']);
  assert.equal((await firefox.call('host.setEnabled', { enabled: false })).ok, true);
  await assert.rejects(callHost(daemon.state, 'scripts.list'), { code: 'MCP_DISABLED' });
  assert.equal((await firefox.call('scripts.list')).ok, true);
  assert.equal((await http(daemon)).status, 200, 'MCP off must not disable native extension bootstrap.');
  const statusText = JSON.stringify(daemon.status()); assert.equal(statusText.includes(ticket.token), false); assert.equal(statusText.includes(daemon.state.config.token), false);
});

test('Firefox upgrades and hellos reject unenrolled origins, master-token use, ticket replay and expired tickets', async t => {
  let now = 10; const { daemon } = await fixture(t, { nativeTickets: { now: () => now, ttlMs: 20 } });
  await deniedSocket(daemon, origin);
  const ticket = (await http(daemon)).body.result;
  await deniedSocket(daemon, anotherOrigin);
  const bad = await socket(t, daemon, origin), closed = once(bad.ws, 'close'); bad.hello(daemon.state.config.token); assert.equal((await closed)[0], 1008);
  const valid = await socket(t, daemon, origin); valid.hello(ticket.token); await poll(() => valid.messages.find(item => item.type === 'ready'));
  await deniedSocket(daemon, origin);
  const next = (await http(daemon)).body.result, replay = await socket(t, daemon, origin), replayClosed = once(replay.ws, 'close'); replay.hello(ticket.token); assert.equal((await replayClosed)[0], 1008);
  const late = await socket(t, daemon, origin), lateClosed = once(late.ws, 'close'); now += 20; late.hello(next.token); assert.equal((await lateClosed)[0], 1008);
  await deniedSocket(daemon, origin);
});

test('native request parsing rejects oversize, trailing, invalid UTF-8 and partial frames', async () => {
  const valid = new PassThrough(), pending = readNativeMessage(valid), frame = nativeFrame({ action: 'bootstrap', origin });
  valid.write(frame.subarray(0, 2)); valid.write(frame.subarray(2, 7)); valid.write(frame.subarray(7));
  assert.deepEqual(await pending, { action: 'bootstrap', origin }); valid.destroy();
  for (const data of [Buffer.concat([frame, frame]), Buffer.from([2,0,0,0,255,255]), Buffer.from([255,255,255,127]), frame.subarray(0, 3)]) {
    const stream = new PassThrough(), read = readNativeMessage(stream, 100); stream.end(data); await assert.rejects(read); stream.destroy();
  }
});

test('caller identity comes only from Firefox arguments, not a spoofable request field', async t => {
  const { manifest, home } = await fixture(t); let started = false;
  const makeClient = () => { started = true; throw new Error('Must not start'); };
  await assert.rejects(bootstrapNative([manifest, 'wrong@extension'], { action: 'bootstrap', origin }, { home, makeClient }), { code: 'UNAUTHORIZED' });
  await assert.rejects(bootstrapNative([manifest, FIREFOX_EXTENSION_ID], { action: 'bootstrap', origin, extensionId: FIREFOX_EXTENSION_ID }, { home, makeClient }), { code: 'BAD_REQUEST' });
  await assert.rejects(validateNativeCaller([manifest]), { code: 'UNAUTHORIZED' });
  assert.equal(started, false);
});

test('native CLI produces one binary-framed response and never exposes the master credential', async t => {
  const { base, manifest, home, daemon } = await fixture(t), entry = fileURLToPath(new URL('../server/native-host.mjs', import.meta.url));
  const result = await new Promise((ok, bad) => {
    const child = spawn(process.execPath, [entry, manifest, FIREFOX_EXTENSION_ID], { cwd: base, windowsHide: true, env: { ...process.env, SCRIPTMCP_HOME: home }, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [], err = []; child.stdout.on('data', part => out.push(part)); child.stderr.on('data', part => err.push(part)); child.on('error', bad); child.stdin.on('error', () => {});
    child.on('close', code => ok({ code, out: Buffer.concat(out), err: Buffer.concat(err) })); child.stdin.end(nativeFrame({ action: 'bootstrap', origin }));
  });
  assert.equal(result.code, 0); assert.equal(result.err.length, 0);
  const length = endianness() === 'LE' ? result.out.readUInt32LE(0) : result.out.readUInt32BE(0); assert.equal(result.out.length, length + 4);
  const response = JSON.parse(result.out.subarray(4).toString()); assert.equal(response.protocol, 2); assert.ok(response.token !== daemon.state.config.token);
  assert.equal(result.out.includes(Buffer.from(daemon.state.config.token)), false);
});

test('native local-only configuration refuses remote and wildcard listeners before making any host request', async t => {
  const { home, daemon } = await fixture(t); await daemon.close();
  const state = await loadConfig({ home });
  await saveConfig(state, { ...state.config, listeners: [{ host: '0.0.0.0', port: state.config.listeners[0].port, allowedClients: ['127.0.0.1'] }] });
  await assert.rejects(loadConfig({ home, localOnly: true }), { code: 'FORBIDDEN' });
  await saveConfig(state, { ...state.config, listeners: [{ host: '192.0.2.1', port: state.config.listeners[0].port, allowedClients: ['127.0.0.1'] }] });
  await assert.rejects(loadConfig({ home, localOnly: true }), { code: 'FORBIDDEN' });
});

test('native bootstrap rejects wildcard configuration before DaemonClient can probe the mapped loopback address', async t => {
  const { home, daemon, manifest } = await fixture(t); let probes = 0;
  daemon.servers[0].on('request', () => probes++);
  const state = await loadConfig({ home });
  await saveConfig(state, { ...state.config, listeners: [{ host: '0.0.0.0', port: state.config.listeners[0].port, allowedClients: ['127.0.0.1'] }] });
  await assert.rejects(bootstrapNative([manifest, FIREFOX_EXTENSION_ID], { action: 'bootstrap', origin }, { home }), { code: 'FORBIDDEN' });
  assert.equal(probes, 0, 'The master credential must not reach even a mapped wildcard endpoint before rejection.');
});
