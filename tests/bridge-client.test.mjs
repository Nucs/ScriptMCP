/** Automatic host discovery/reconnection over real isolated loopback sockets; never the owner's daemon. */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import WebSocket, { WebSocketServer } from 'ws';
import { BridgeHub, HOST_STATE_KEY } from '../extension/lib/bridge.js';
import { assertNotHostEndpoint } from '../extension/lib/network.js';

/** Wait for an observed state with a deadline. @param {Function} check Predicate. @returns {Promise<void>} Reached state. @throws {Error} Deadline. */
async function until(check) { const end = Date.now() + 3000; while (!check()) { if (Date.now() > end) throw new Error('State deadline'); await new Promise(resolve => setTimeout(resolve, 5)); } }
/** A durable profile storage area and alarm listeners. @param {object} initial Keys. @returns {object} Chrome-shaped API. */
function api(initial = {}) {
  const data = structuredClone(initial), listeners = new Set();
  return { data, runtime: { id: 'abcdefghijklmnopabcdefghijklmnop' }, storage: { local: { async get(key) { return { [key]: structuredClone(data[key]) }; }, async set(value) { Object.assign(data, structuredClone(value)); } } },
    alarms: { listeners, created: [], async create(name, options) { this.created.push({ name, ...options }); }, async clear() {}, onAlarm: { addListener(fn) { listeners.add(fn); }, removeListener(fn) { listeners.delete(fn); } } } };
}
/** Real socket host fixture implementing the v2 envelopes and authoritative global access state.
 * @param {object} t Node test. @param {object} options Initial state. @returns {Promise<object>} Isolated host.
 */
async function host(t, options = {}) {
  const state = { token: 'a'.repeat(43), enabled: options.enabled ?? true, peers: new Set(), hellos: [], calls: [], responses: [], discovers: 0, hold: new Set(), generation: 1 };
  const server = http.createServer((request, response) => {
    assert.equal(request.method, 'POST');
    state.discovers++; response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ protocol: 2, token: state.token, wsUrl: `ws://127.0.0.1:${server.address().port}/extension` }));
  });
  const wss = new WebSocketServer({ server });
  state.send = (peer, message) => peer.send(JSON.stringify(message));
  state.snapshot = peer => state.send(peer, { type: 'request', id: crypto.randomUUID(), action: 'library.snapshot', params: { generation: state.generation, scripts: [] } });
  wss.on('connection', peer => {
    state.peers.add(peer); peer.on('close', () => state.peers.delete(peer));
    peer.on('message', bytes => {
      const message = JSON.parse(bytes.toString());
      if (message.type === 'hello') {
        assert.equal(message.token, state.token); assert.equal(message.protocol, 2); state.hellos.push(message);
        state.send(peer, { type: 'ready', protocol: 2, enabled: state.enabled, directory: 'C:\\isolated-test\\scripts', errors: [], warnings: [] }); state.snapshot(peer); return;
      }
      if (message.type === 'response') { state.responses.push(message); return; }
      if (message.type !== 'request') return;
      state.calls.push(message);
      if (state.hold.has(message.action)) return;
      if (message.action === 'host.setEnabled') {
        state.enabled = message.params.enabled;
        for (const other of state.peers) state.send(other, { type: 'host.state', enabled: state.enabled, directory: 'C:\\isolated-test\\scripts' });
        state.send(peer, { type: 'response', id: message.id, ok: true, result: { enabled: state.enabled } });
      } else state.send(peer, { type: 'response', id: message.id, ok: true, result: { values: message.params.patch || {}, revision: 1 } });
    });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  state.url = `http://127.0.0.1:${server.address().port}/discovery`;
  t.after(async () => { for (const peer of wss.clients) peer.terminate(); await new Promise(resolve => wss.close(resolve)); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return state;
}
/** Start a hub with short bounded deadlines against the isolated host. @param {object} t Test. @param {object} server Host. @param {object} profile API. @param {Function} dispatch Incoming calls. @returns {Promise<BridgeHub>} Hub. */
async function connect(t, server, profile = api(), dispatch = async () => ({ applied: true })) {
  const hub = new BridgeHub(dispatch, profile, { discoveryUrl: server.url, WebSocket, retryDelayMs: 15, maxRetryDelayMs: 30, requestTimeoutMs: 80, handshakeTimeoutMs: 200 });
  t.after(() => hub.close()); await hub.init(); await until(() => hub.connected); return hub;
}

test('automatic discovery sends an identity, never stores the token, and waits for snapshot application before acknowledgement', async t => {
  const server = await host(t), profile = api(); let release;
  const gate = new Promise(resolve => { release = resolve; });
  const hub = await connect(t, server, profile, async () => { await gate; return { applied: true }; });
  assert.equal(profile.alarms.created[0].periodInMinutes, 0.5);
  assert.equal(hub.synchronized, false); assert.equal(server.responses.length, 0);
  assert.equal(server.hellos[0].extensionId, profile.runtime.id); assert.equal(server.hellos[0].profileId, profile.data[HOST_STATE_KEY].profileId);
  assert.equal(JSON.stringify(profile.data).includes(server.token), false);
  release(); await until(() => server.responses.length === 1); assert.equal(server.responses[0].ok, true); assert.equal(hub.synchronized, true);
});

test('Firefox uses fresh native tickets on every reconnect without HTTP discovery or persisted credentials', async t => {
  const server = await host(t), profile = api(), messages = [];
  profile.runtime.id = 'scriptmcp@scriptmcp.local'; profile.runtime.getURL = path => 'moz-extension://11111111-2222-4333-8444-555555555555/' + path;
  profile.runtime.sendNativeMessage = async (name, message) => { messages.push({ name, message }); return { protocol: 2, wsUrl: server.url.replace('http:', 'ws:').replace('/discovery', '/extension'), token: server.token }; };
  const hub = await connect(t, server, profile); await until(() => hub.synchronized);
  assert.equal(profile.alarms.created[0].periodInMinutes, 0.25);
  assert.equal(server.discovers, 0); assert.deepEqual(messages[0], { name: 'com.scriptmcp.host', message: { action: 'bootstrap', origin: profile.runtime.getURL('').slice(0, -1) } });
  assert.throws(() => assertNotHostEndpoint(new URL(server.url)), { code: 'FORBIDDEN' });
  server.token = 'b'.repeat(43); for (const peer of server.peers) peer.terminate();
  await until(() => server.hellos.length === 2 && hub.synchronized); assert.equal(messages.length, 2); assert.equal(server.hellos[1].token, server.token);
  assert.equal(JSON.stringify(profile.data).includes(server.token), false);
});

test('Firefox rejects non-loopback bootstrap endpoints and reports missing native companion errors', async t => {
  const profile = api(); profile.runtime.getURL = () => 'moz-extension://uuid/'; let sockets = 0;
  profile.runtime.sendNativeMessage = async () => ({ protocol: 2, token: 'a'.repeat(43), wsUrl: 'ws://example.test:37373/extension' });
  const hub = new BridgeHub(async () => ({}), profile, { WebSocket: class { constructor() { sockets++; } }, retryDelayMs: 10000 }); t.after(() => hub.close());
  await hub.init(); await hub.open(); assert.equal(sockets, 0); assert.match(hub.error, /unexpected destination/);
  profile.runtime.sendNativeMessage = async () => { throw Error('No such native application com.scriptmcp.host'); };
  await hub.open(); assert.match(hub.error, /Run the host installer/); assert.match(hub.error, /No such native application/);
});

test('Firefox native cold starts receive a bounded longer deadline while explicit overrides and Chrome remain unchanged', async t => {
  const chrome = new BridgeHub(async () => ({}), api()), profile = api(); profile.runtime.getURL = () => 'moz-extension://fixture/';
  const firefox = new BridgeHub(async () => ({}), profile), overridden = new BridgeHub(async () => ({}), profile, { discoveryTimeoutMs: 50 });
  t.after(async () => { await chrome.close(); await firefox.close(); await overridden.close(); });
  assert.equal(chrome.discoveryTimeout, 5000); assert.equal(firefox.discoveryTimeout, 25000); assert.equal(overridden.discoveryTimeout, 50);
});

test('permission revocation during snapshot application cannot restore synchronized health', async t => {
  const server = await host(t), profile = api(); let release, permitted = true;
  const held = new Promise(resolve => { release = resolve; });
  const hub = new BridgeHub(async () => { await held; return { applied: true }; }, profile, { discoveryUrl: server.url, WebSocket, canSynchronize: () => permitted });
  t.after(() => hub.close()); await hub.init(); await until(() => hub.connected);
  permitted = false; release(); await until(() => server.responses.length === 1);
  assert.equal(server.responses[0].ok, false); assert.equal(hub.synchronized, false); assert.match(hub.error, /engine is unavailable/);
});

test('global MCP Off reaches two profiles without disconnecting snapshots or GM/UI transport', async t => {
  const server = await host(t), a = await connect(t, server), b = await connect(t, server);
  await until(() => a.synchronized && b.synchronized); assert.notEqual(a.profileId, b.profileId);
  await a.setEnabled(false); await until(() => !b.enabled);
  assert.equal(a.connected && b.connected, true); assert.equal(server.peers.size, 2);
  assert.deepEqual(await b.request('values.change', { patch: { shared: 2 } }), { values: { shared: 2 }, revision: 1 });
  const previous = server.responses.length; server.generation++; for (const peer of server.peers) server.snapshot(peer);
  await until(() => server.responses.length === previous + 2); assert.equal(a.synchronized && b.synchronized, true);
  await b.setEnabled(true); await until(() => a.enabled); assert.equal(server.enabled, true);
});

test('worker restart retains profile identity and cached Off does not suppress reconnect or override the host', async t => {
  const server = await host(t, { enabled: false }), profile = api(), original = await connect(t, server, profile);
  await until(() => original.synchronized && profile.data[HOST_STATE_KEY].enabled === false); const id = original.profileId;
  await original.close(); server.enabled = true;
  const restarted = await connect(t, server, profile); await until(() => restarted.enabled);
  assert.equal(restarted.profileId, id); assert.equal(server.calls.some(call => call.action === 'host.setEnabled'), false);
  assert.equal(profile.alarms.listeners.size, 1);
});

test('host restart discovers a fresh token, rejects ambiguous pending writes, and never replays them', async t => {
  const server = await host(t), hub = await connect(t, server); await until(() => hub.synchronized);
  server.hold.add('scripts.create'); const pending = hub.request('scripts.create', { source: 'synthetic' });
  const rejected = assert.rejects(pending, { code: 'HOST_DISCONNECTED' }); await until(() => server.calls.length === 1);
  server.token = 'b'.repeat(43); for (const peer of server.peers) peer.terminate(); await rejected;
  await until(() => server.hellos.length === 2 && hub.synchronized);
  assert.equal(server.hellos[1].token, server.token); assert.ok(server.discovers >= 2); assert.equal(server.calls.length, 1); assert.equal(hub.pending.size, 0);
});

test('offline calls fail promptly and unanswered calls have bounded lifetime', async t => {
  const profile = api(), hub = new BridgeHub(async () => ({}), profile); t.after(() => hub.close());
  await assert.rejects(hub.request('values.change', {}), { code: 'HOST_UNAVAILABLE' });
  const server = await host(t), online = await connect(t, server); server.hold.add('slow');
  await assert.rejects(online.request('slow'), { code: 'HOST_TIMEOUT' }); assert.equal(online.pending.size, 0);
});

test('snapshot errors are visible and a later generation can recover', async t => {
  const server = await host(t); let fail = true;
  const hub = await connect(t, server, api(), async () => { if (fail) throw Object.assign(new Error('execution permission missing'), { code: 'SYNC_FAILED' }); return { applied: true }; });
  await until(() => server.responses.length === 1); assert.equal(server.responses[0].ok, false); assert.match(hub.error, /permission/); assert.equal(hub.synchronized, false);
  fail = false; for (const peer of server.peers) server.snapshot(peer); await until(() => hub.synchronized); assert.equal(hub.error, null);
});

test('discovery refuses redirected destinations and bounds the bootstrap body before opening a socket', async t => {
  let constructed = 0; const profile = api();
  for (const body of [JSON.stringify({ protocol: 2, token: 'a'.repeat(43), wsUrl: 'ws://example.test:37373/extension' }), 'x'.repeat(17000)]) {
    const hub = new BridgeHub(async () => ({}), profile, { fetch: async () => new Response(body), WebSocket: class { constructor() { constructed++; } }, retryDelayMs: 10000 });
    t.after(() => hub.close()); await hub.init(); await hub.open(); assert.equal(hub.state, 'error'); await hub.close();
  }
  assert.equal(constructed, 0);
});

test('an alarm wakes discovery after a failed attempt without waiting for a suspended retry timer', async t => {
  const server = await host(t), profile = api(); let available = false;
  const hub = new BridgeHub(async () => ({ applied: true }), profile, { discoveryUrl: server.url, WebSocket, retryDelayMs: 10000,
    fetch: (...args) => { if (!available) return Promise.reject(new Error('host stopped')); return fetch(...args); } });
  t.after(() => hub.close()); await hub.init(); await hub.open(); assert.equal(hub.state, 'error');
  available = true; for (const listener of profile.alarms.listeners) listener({ name: 'scriptmcp-host-reconnect' });
  await until(() => hub.synchronized); assert.equal(server.discovers, 1);
});

test('late completion from a disconnected socket cannot overwrite the new connection health', async t => {
  const server = await host(t); let rejectOld, calls = 0;
  const old = new Promise((resolve, reject) => { rejectOld = reject; });
  const hub = await connect(t, server, api(), async () => { calls++; if (calls === 1) return old; return { applied: true }; });
  await until(() => calls === 1); for (const peer of server.peers) peer.terminate();
  await until(() => calls === 2 && hub.synchronized);
  rejectOld(new Error('obsolete snapshot failure')); await new Promise(resolve => setImmediate(resolve));
  assert.equal(hub.synchronized, true); assert.equal(hub.error, null); assert.equal(hub.inFlight.size, 0);
});

test('a 0.10 host and the hub exchange messages of any length in parts, plus budgets, features and claims', async t => {
  const { PART_CHARS, Reassembler, partEnvelopes } = await import('../extension/lib/transfer.js');
  const { budgets, setBudgets } = await import('../extension/lib/common.js');
  t.after(() => setBudgets(undefined));
  const assembler = new Reassembler({ maxChars: 64 * 1024 * 1024 }), received = [];
  const server = http.createServer((request, response) => { response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify({ protocol: 2, token: 'b'.repeat(43), wsUrl: `ws://127.0.0.1:${server.address().port}/extension` })); });
  const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 * 1024 }); let peer;
  wss.on('connection', socket => {
    peer = socket;
    socket.on('message', bytes => {
      let message = JSON.parse(bytes.toString());
      if (message.type === 'part') { const text = assembler.add(message); if (text === null) return; message = JSON.parse(text); }
      received.push(message);
      if (message.type === 'hello') socket.send(JSON.stringify({ type: 'ready', protocol: 2, enabled: true, directory: 'C:\isolated-test\scripts', errors: [], warnings: [], features: ['parts', 'claims'], budgets: { inlineResultBytes: 128 * 1024 } }));
    });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { for (const client of wss.clients) client.terminate(); await new Promise(resolve => wss.close(resolve)); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const seen = []; let claims = null;
  const hub = new BridgeHub(async (action, params) => { seen.push([action, params.big.length]); return { echo: params.big + '!' }; }, api(), { discoveryUrl: `http://127.0.0.1:${server.address().port}/discovery`, WebSocket, retryDelayMs: 15, maxRetryDelayMs: 30, requestTimeoutMs: 2000, handshakeTimeoutMs: 500, onClaims: value => { claims = value; } });
  t.after(() => hub.close()); await hub.init(); await until(() => hub.connected);
  assert.deepEqual(hub.features, ['parts', 'claims']); assert.equal(budgets().inlineResultBytes, 128 * 1024);
  const big = 'x'.repeat(PART_CHARS * 2 + 3), id = crypto.randomUUID();
  for (const part of partEnvelopes('req-1', JSON.stringify({ type: 'request', id, action: 'status', params: { big } }))) peer.send(JSON.stringify(part));
  await until(() => received.some(message => message.type === 'response' && message.id === id));
  assert.deepEqual(seen, [['status', big.length]]);
  assert.equal(received.find(message => message.id === id).result.echo, big + '!', 'the hub split its long reply into parts the host reassembled');
  peer.send(JSON.stringify({ type: 'host.claims', claims: [{ tabId: 7, owner: 'session alice', label: 'draft', expiresAt: '2026-12-16T16:52:00.000Z', mine: false }] }));
  await until(() => claims !== null);
  assert.equal(hub.status().claims[0].owner, 'session alice');
});
