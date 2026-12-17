/**
 * 0.10.0 host behavior end to end, without a browser: RPC parts both ways, WebSocket parts both ways, file transfers
 * pulled part by part, results written to agentscratch, claims between two sessions, job and watch routing, screenshot
 * storage, and the 0.9 fallback. A synthetic 0.10 extension socket stands in for the browser.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { createServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startDaemon } from '../server/daemon.mjs';
import { callHost } from '../server/daemon-client.mjs';
import { EXTENSION_ID, EXTENSION_ORIGIN } from '../server/config.mjs';
import { PART_CHARS, Reassembler, partEnvelopes } from '../extension/lib/transfer.js';
import { setBudgets } from '../extension/lib/common.js';

/** @param {number} ms Delay. @returns {Promise<void>} Resolves after ms. */
function sleep(ms) { return new Promise(done => setTimeout(done, ms)); }
const alice = { id: 'claude:alice-session', label: 'session alice', features: ['parts'] }, bob = { id: 'claude:bob-session', label: 'session bob', features: ['parts'] };

/**
 * Poll until accept(value) holds.
 * @param {Function} read Reader. @param {Function} [accept=Boolean] Predicate. @param {number} [timeout=8000] Limit.
 * @returns {Promise<unknown>} The accepted value. @throws {Error} On timeout.
 */
async function poll(read, accept = Boolean, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const value = await read(); if (accept(value)) return value; await sleep(10); }
  throw new Error('Synthetic sizeless fixture timed out.');
}
/** @returns {Promise<number>} A free loopback port. */
async function freePort() { const server = createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening'); const { port } = server.address(); await new Promise(done => server.close(done)); return port; }

/** A library stand-in: browser tests must never reach the script library. */
class MemoryLibrary extends EventEmitter {
  /** @param {string} directory Scripts folder. */
  constructor(directory) { super(); this.directory = directory; this.scriptsDirectory = directory; }
  /** @returns {Promise<void>} Nothing to start. */
  async start() {}
  /** @returns {Promise<void>} Nothing to close. */
  async close() {}
  /** @returns {object} Minimal status. */
  status() { return { directory: this.directory, scriptsDirectory: this.directory, generation: 0, errors: [] }; }
  /** @returns {object} Empty snapshot. */
  snapshot() { return { generation: 0, scripts: [] }; }
  /** @returns {Promise<never>} Always refuses. @throws {Error} Library access. */
  async request() { throw new Error('Browser operations must never reach the script library.'); }
}

/**
 * A daemon on a private home with agentscratch and a scripts folder.
 * @param {object} t Test context. @returns {Promise<object>} {daemon, home, scratch, scripts}.
 */
async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'scriptmcp-sizeless-test-')), scripts = join(home, 'scripts');
  await mkdir(scripts, { recursive: true });
  let daemon;
  t.after(async () => { try { await daemon?.close(); } finally { assert.equal(dirname(resolve(home)), resolve(tmpdir())); await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }); } });
  daemon = await startDaemon({ home, port: await freePort(), library: new MemoryLibrary(scripts), requestTimeoutMs: 2000, heartbeatMs: 10000 });
  return { daemon, home, scripts, scratch: join(home, 'agentscratch') };
}

/**
 * A synthetic extension socket. version 0.10.0 speaks parts both ways; 0.8.0-test is a pre-0.10 peer.
 * @param {object} t Test context. @param {object} daemon Host. @param {string} profileId Profile. @param {string} [version='0.10.0'] Announced version.
 * @returns {Promise<object>} {messages, requests(action), next(action, index), respond(message, result, error), call(action, params), frames}.
 */
async function profile(t, daemon, profileId, version = '0.10.0') {
  const ws = new WebSocket(`ws://127.0.0.1:${daemon.state.config.listeners[0].port}/extension`, { origin: EXTENSION_ORIGIN, maxPayload: 64 * 1024 * 1024 }), messages = [], frames = [];
  const assembler = new Reassembler({ maxChars: 512 * 1024 * 1024 });
  t.after(() => ws.terminate()); ws.on('error', () => {});
  /** @param {object} message Envelope. @returns {void} Sends it whole or in parts like a 0.10 extension. */
  const send = message => { const text = JSON.stringify(message); if (text.length > PART_CHARS && version === '0.10.0') for (const part of partEnvelopes(randomUUID(), text)) ws.send(JSON.stringify(part)); else ws.send(text); };
  /** @param {object} message Request. @param {unknown} result Result. @param {object} [error] Error. @returns {void} */
  const respond = (message, result, error) => send({ type: 'response', id: message.id, ok: !error, ...(error ? { error } : { result }) });
  ws.on('message', bytes => {
    frames.push(bytes.length);
    let message = JSON.parse(bytes);
    if (message.type === 'part') { const text = assembler.add(message); if (text === null) return; message = JSON.parse(text); }
    messages.push(message);
    if (message.type === 'ping') ws.send(JSON.stringify({ type: 'pong' }));
    if (message.type === 'request' && message.action === 'library.snapshot') respond(message, { generation: message.params.generation });
  });
  await once(ws, 'open');
  ws.send(JSON.stringify({ type: 'hello', protocol: 2, token: daemon.state.config.token, extensionId: EXTENSION_ID, profileId, version }));
  await poll(() => messages.some(message => message.type === 'ready'));
  /** @param {string} action Host-to-extension action. @returns {object[]} Requests of that action received so far. */
  const requests = action => messages.filter(message => message.type === 'request' && message.action === action);
  return { messages, frames, requests, respond,
    /** @param {string} action Action. @param {number} [index=0] Which request. @returns {Promise<object>} The request. */
    next(action, index = 0) { return poll(() => requests(action)[index]); },
    /** @param {string} action Extension-to-host action. @param {object} [params] Params. @returns {Promise<object>} The response. */
    async call(action, params = {}) { const id = randomUUID(); send({ type: 'request', id, action, params }); return poll(() => messages.find(message => message.type === 'response' && message.id === id)); }
  };
}
/** @param {unknown} value Result. @param {object} [extra] Fields. @returns {object} A finished 0.10 evaluation reply. */
const done = (value, extra = {}) => ({ ok: true, tabId: 7, world: 'MAIN', state: 'done', jobId: 'j-0123456789abcdef', results: [{ frameId: 0, documentId: 'doc', ok: true, state: 'done', resultType: 'json', result: value }], durationMs: 1, timedOut: false, executionMayContinue: false, ...extra });

test('a 5 Mi-character request and answer cross RPC and the WebSocket in parts, intact', async t => {
  const { daemon } = await fixture(t), peer = await profile(t, daemon, 'chrome-one');
  const big = 'שלום😀'.repeat(900000);
  const pending = callHost(daemon.state, 'browser.evaluate', { profileId: 'chrome-one', tabId: 7, code: 'return args[0].length;', args: [big], resultInline: true }, 30000, '/rpc', alice);
  const request = await peer.next('browser.evaluate');
  assert.equal(request.params.args[0], big, 'the extension received the arguments whole, reassembled from parts');
  assert.ok(peer.frames.length > 3, 'the host split its request into WebSocket parts');
  peer.respond(request, done(big + big));
  const result = await pending;
  assert.equal(result.results[0].result, big + big); assert.equal(result.profileId, 'chrome-one');
});

test('a result over the inline budget goes to agentscratch; resultFile writes where asked, and only inside agentscratch', async t => {
  const { daemon, scratch } = await fixture(t), peer = await profile(t, daemon, 'chrome-one');
  const automatic = callHost(daemon.state, 'browser.evaluate', { profileId: 'chrome-one', tabId: 7, code: 'return 1' }, 30000, '/rpc', alice);
  peer.respond(await peer.next('browser.evaluate'), done('z'.repeat(300000)));
  const summary = await automatic;
  assert.equal(summary.spilled, true); assert.equal(summary.ok, true); assert.ok(summary.resultFile.startsWith(join(scratch, 'results')));
  assert.equal(JSON.parse(await readFile(summary.resultFile, 'utf8')).results[0].result.length, 300000);
  assert.match(summary.preview.results[0].result, /…\[300000 chars\]$/);
  const target = join(scratch, 'mine', 'tabs.json');
  const asked = callHost(daemon.state, 'browser.tabs', { profileId: 'chrome-one', resultFile: target }, 30000, '/rpc', alice);
  peer.respond(await peer.next('browser.tabs'), { tabs: [{ tabId: 7, windowId: 1, title: 'x', url: 'https://x.test/', active: true }], total: 1, offset: 0, nextOffset: null });
  const written = await asked;
  assert.equal(written.resultFile, target); assert.equal(JSON.parse(await readFile(target, 'utf8')).profiles[0].tabs[0].tabId, 7);
  await assert.rejects(callHost(daemon.state, 'browser.tabs', { profileId: 'chrome-one', resultFile: join(tmpdir(), 'elsewhere.json') }, 30000, '/rpc', alice).then(() => {}, error => { throw error; }), error => error.code === 'PATH_NOT_ALLOWED');
});

test('files are offered from agentscratch only and the extension pulls them part by part', async t => {
  const { daemon, scratch } = await fixture(t), peer = await profile(t, daemon, 'chrome-one');
  await mkdir(scratch, { recursive: true });
  const bytes = Buffer.alloc(7 * 1024 * 1024 + 11, 7); bytes.write('picture', 0); await writeFile(join(scratch, 'pic.png'), bytes);
  const pending = callHost(daemon.state, 'browser.evaluate', { profileId: 'chrome-one', tabId: 7, code: 'return 1', files: { pic: join(scratch, 'pic.png') } }, 30000, '/rpc', alice);
  const request = await peer.next('browser.evaluate');
  const [file] = request.params.files;
  assert.equal(file.name, 'pic'); assert.equal(file.size, bytes.length); assert.equal(file.type, 'image/png'); assert.equal(file.total, 3); assert.equal(file.fileName, 'pic.png');
  const pieces = [];
  for (let seq = 0; seq < file.total; seq++) { const reply = await peer.call('transfer.read', { id: file.id, seq }); assert.equal(reply.ok, true); pieces.push(Buffer.from(reply.result.data, 'base64')); }
  assert.ok(Buffer.concat(pieces).equals(bytes));
  const otherProfile = await profile(t, daemon, 'chrome-two');
  assert.equal((await otherProfile.call('transfer.read', { id: file.id, seq: 0 })).error.code, 'TRANSFER_NOT_FOUND', 'only the profile it was offered to may read it');
  peer.respond(request, done(1)); await pending;
  await assert.rejects(callHost(daemon.state, 'browser.evaluate', { profileId: 'chrome-one', tabId: 7, code: 'return 1', files: { secret: join(daemon.state.home, 'config.json') } }, 30000, '/rpc', alice), { code: 'PATH_NOT_ALLOWED' });
});

test('a .mjs codeFile cannot bundle files outside agentscratch, not even through glob imports esbuild expands itself', async t => {
  // 2026-12-17: esbuild expanded import(`../../${n}.json`) and require(`../../${n}.json`) without asking the
  // onResolve check, so a module bundled the home's config.json (the bearer token) into page code.
  const { daemon, scratch } = await fixture(t), peer = await profile(t, daemon, 'chrome-one');
  await mkdir(join(scratch, 'mod'), { recursive: true });
  await writeFile(join(scratch, 'mod', 'inside.json'), JSON.stringify({ marker: 'inside-data' }));
  const modules = {
    globImport: "export default async () => { const n = 'config'; return (await import(`../../${n}.json`)).default; };",
    globRequire: "export default () => { const n = 'config'; return require(`../../${n}.json`); };",
    plainImport: "import c from '../../config.json'; export default () => c;"
  };
  for (const [name, source] of Object.entries(modules)) {
    await writeFile(join(scratch, 'mod', name + '.mjs'), source);
    await assert.rejects(callHost(daemon.state, 'browser.evaluate', { profileId: 'chrome-one', tabId: 7, codeFile: join(scratch, 'mod', name + '.mjs') }, 30000, '/rpc', alice), { code: 'PATH_NOT_ALLOWED' }, name);
  }
  assert.equal(peer.requests('browser.evaluate').length, 0, 'nothing reached the browser');
  await writeFile(join(scratch, 'mod', 'globInside.mjs'), "export default async () => { const n = 'inside'; return (await import(`./${n}.json`)).default; };");
  const pending = callHost(daemon.state, 'browser.evaluate', { profileId: 'chrome-one', tabId: 7, codeFile: join(scratch, 'mod', 'globInside.mjs') }, 30000, '/rpc', alice);
  const request = await peer.next('browser.evaluate');
  assert.match(request.params.module.code, /inside-data/, 'a glob that stays inside agentscratch still bundles');
  assert.doesNotMatch(request.params.module.code, new RegExp(daemon.state.config.token), 'the token never enters a bundle');
  peer.respond(request, done({ marker: 'inside-data' })); await pending;
});

test('a claimed tab refuses other sessions, accepts force and its owner, shows in tab lists, and can be released', async t => {
  const { daemon } = await fixture(t), peer = await profile(t, daemon, 'chrome-one');
  const tabs = { tabs: [{ tabId: 7, windowId: 1, title: 'Draft', url: 'https://medium.com/p/1/edit', active: true }], total: 1, offset: 0, nextOffset: null };
  const claiming = callHost(daemon.state, 'browser.claim', { profileId: 'chrome-one', tabId: 7, label: 'article 2 draft' }, 30000, '/rpc', alice);
  peer.respond(await peer.next('browser.tabs'), tabs);
  const claimed = await claiming;
  assert.equal(claimed.claim.owner, 'session alice'); assert.equal(claimed.claim.title, 'Draft');
  await poll(() => peer.messages.find(message => message.type === 'host.claims' && message.claims.length === 1), Boolean, 4000);
  await assert.rejects(callHost(daemon.state, 'browser.evaluate', { profileId: 'chrome-one', tabId: 7, code: 'return 1' }, 30000, '/rpc', bob), error => error.code === 'TAB_CLAIMED' && /session alice/.test(error.message) && /article 2 draft/.test(error.message));
  await assert.rejects(callHost(daemon.state, 'browser.navigate', { profileId: 'chrome-one', tabId: 7, reload: true }, 30000, '/rpc', bob), { code: 'TAB_CLAIMED' });
  const forced = callHost(daemon.state, 'browser.evaluate', { profileId: 'chrome-one', tabId: 7, code: 'return 1', force: true }, 30000, '/rpc', bob);
  peer.respond(await peer.next('browser.evaluate'), done(1)); assert.equal((await forced).ok, true);
  const listed = callHost(daemon.state, 'browser.tabs', { profileId: 'chrome-one' }, 30000, '/rpc', bob);
  peer.respond(await peer.next('browser.tabs', 1), tabs);
  const view = (await listed).profiles[0].tabs[0].claim;
  assert.equal(view.owner, 'session alice'); assert.equal(view.mine, false); assert.equal(view.label, 'article 2 draft');
  const owner = callHost(daemon.state, 'browser.evaluate', { profileId: 'chrome-one', tabId: 7, code: 'return 2' }, 30000, '/rpc', alice);
  peer.respond(await peer.next('browser.evaluate', 1), done(2)); assert.equal((await owner).results[0].result, 2);
  const releasing = callHost(daemon.state, 'browser.claim', { profileId: 'chrome-one', tabId: 7, release: true }, 30000, '/rpc', alice);
  peer.respond(await peer.next('browser.tabs', 2), tabs); assert.equal((await releasing).released, true);
  const after = callHost(daemon.state, 'browser.evaluate', { profileId: 'chrome-one', tabId: 7, code: 'return 3' }, 30000, '/rpc', bob);
  peer.respond(await peer.next('browser.evaluate', 2), done(3)); assert.equal((await after).results[0].result, 3);
});

test('a running job is routed back to its profile by jobId; watches by watchId', async t => {
  const { daemon } = await fixture(t), peer = await profile(t, daemon, 'chrome-one');
  const starting = callHost(daemon.state, 'browser.evaluate', { profileId: 'chrome-one', tabId: 7, code: 'return 1', waitMs: 100 }, 30000, '/rpc', alice);
  const request = await peer.next('browser.evaluate');
  assert.match(request.params.jobId, /^j-[a-f0-9]{16}$/); assert.equal(request.params.waitMs, 100);
  peer.respond(request, { ...done(undefined), state: 'running', jobId: request.params.jobId, results: [{ frameId: 0, documentId: 'doc', ok: true, state: 'running' }] });
  const running = await starting; assert.equal(running.state, 'running');
  const reading = callHost(daemon.state, 'browser.job', { jobId: running.jobId, waitMs: 1000 }, 30000, '/rpc', bob);
  const read = await peer.next('browser.job');
  assert.deepEqual(read.params, { jobId: running.jobId, waitMs: 1000 });
  peer.respond(read, done(5, { jobId: running.jobId })); assert.equal((await reading).results[0].result, 5);
  // An id the host does not know is asked of the profiles first (the rediscovery after a host restart); none knows it.
  const unknown = callHost(daemon.state, 'browser.job', { jobId: 'j-ffffffffffffffff' }, 30000, '/rpc', alice);
  peer.respond(await peer.next('browser.job', 1), null, { code: 'JOB_NOT_FOUND', message: 'No such job.' });
  await assert.rejects(unknown, { code: 'JOB_NOT_FOUND' });
  const starting2 = callHost(daemon.state, 'browser.network', { action: 'start', profileId: 'chrome-one', tabId: 7, urls: ['*://medium.com/*'] }, 30000, '/rpc', alice);
  peer.respond(await peer.next('browser.network'), { ok: true, watchId: 'w-0123456789ab', tabId: 7 });
  const { watchId } = await starting2;
  const reading2 = callHost(daemon.state, 'browser.network', { action: 'read', watchId, waitMs: 500 }, 30000, '/rpc', alice);
  const networkRead = await peer.next('browser.network', 1); assert.deepEqual(networkRead.params, { action: 'read', watchId, waitMs: 500 });
  peer.respond(networkRead, { ok: true, watchId, tabId: 7, events: [{ seq: 1, method: 'POST', status: 200 }], lastSeq: 1, more: false, dropped: 0 });
  assert.equal((await reading2).events[0].status, 200);
});

test('after a host restart a running job and a request watch are found again in the profile that holds them', async t => {
  // A restart empties the host's in-memory id -> profile tables while the job lives on in its page and the watch in
  // the extension (until 2026-12-17 every host update cut agents off from their running jobs).
  const { daemon } = await fixture(t), peer = await profile(t, daemon, 'chrome-one'), other = await profile(t, daemon, 'chrome-two');
  daemon.jobs = new Map(); daemon.watches = new Map();
  const jobId = 'j-00112233445566778899';
  const reading = callHost(daemon.state, 'browser.job', { jobId, waitMs: 2000 }, 30000, '/rpc', alice);
  const probe = await peer.next('browser.job'), otherProbe = await other.next('browser.job');
  assert.deepEqual(probe.params, { jobId, waitMs: 0 }, 'the probe does not wait and cannot cancel');
  other.respond(otherProbe, null, { code: 'JOB_NOT_FOUND', message: 'No such job.' });
  peer.respond(probe, { ...done(undefined), state: 'running', jobId, results: [{ frameId: 0, documentId: 'doc', ok: true, state: 'running' }] });
  const real = await peer.next('browser.job', 1);
  assert.deepEqual(real.params, { jobId, waitMs: 2000 }, 'then the real call goes to the profile that answered');
  peer.respond(real, done(9, { jobId }));
  const result = await reading;
  assert.equal(result.results[0].result, 9); assert.equal(result.profileId, 'chrome-one');
  assert.equal(other.requests('browser.job').length, 1, 'the other profile only got the probe');
  const watchId = 'w-0123456789ab';
  const watching = callHost(daemon.state, 'browser.network', { action: 'read', watchId, waitMs: 500 }, 30000, '/rpc', alice);
  const watchProbe = await peer.next('browser.network'), otherWatchProbe = await other.next('browser.network');
  assert.deepEqual(watchProbe.params, { action: 'read', watchId, waitMs: 0, max: 1 });
  other.respond(otherWatchProbe, null, { code: 'WATCH_NOT_FOUND', message: 'No such watch.' });
  peer.respond(watchProbe, { ok: true, watchId, tabId: 7, events: [], lastSeq: 0, more: false, dropped: 0 });
  const realRead = await peer.next('browser.network', 1);
  peer.respond(realRead, { ok: true, watchId, tabId: 7, events: [{ seq: 1, method: 'GET', status: 204 }], lastSeq: 1, more: false, dropped: 0 });
  assert.equal((await watching).events[0].status, 204);
});

test('a screenshot is saved in agentscratch/shots and the MCP answer carries the preview as an image block', async t => {
  const { daemon, scratch } = await fixture(t), peer = await profile(t, daemon, 'chrome-one');
  const client = new Client({ name: 'sizeless-tests', version: '1.0.0' }); t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${daemon.state.config.listeners[0].port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${daemon.state.config.token}` } } }));
  const png = Buffer.from('89504e470d0a1a0a0000', 'hex');
  const pending = client.callTool({ name: 'scriptmcp_screenshot', arguments: { profileId: 'chrome-one', tabId: 7 } });
  peer.respond(await peer.next('browser.screenshot'), { ok: true, browser: 'chrome', format: 'png', width: 800, height: 600, data: png.toString('base64'), preview: { mimeType: 'image/jpeg', data: '/9j/4AAQ', width: 800, height: 600 }, fullPage: false, truncated: false, rect: null, activated: false });
  const result = await pending;
  assert.equal(result.content[0].type, 'image'); assert.equal(result.content[0].mimeType, 'image/jpeg'); assert.equal(result.content[0].data, '/9j/4AAQ');
  assert.ok(result.structuredContent.file.startsWith(join(scratch, 'shots'))); assert.equal(result.structuredContent.preview.data, undefined);
  assert.ok((await readFile(result.structuredContent.file)).equals(png));
});

test('a 0.9 profile keeps the 0.9 evaluate contract and refuses 0.10-only inputs and tools clearly', async t => {
  const { daemon } = await fixture(t), peer = await profile(t, daemon, 'old-firefox', '0.8.0-test');
  const legacy = callHost(daemon.state, 'browser.evaluate', { profileId: 'old-firefox', tabId: 7, code: 'return 1', waitMs: 5000 }, 30000, '/rpc', alice);
  const request = await peer.next('browser.evaluate');
  assert.deepEqual(request.params, { tabId: 7, code: 'return 1', timeoutMs: 5000 });
  peer.respond(request, { ok: true, tabId: 7, world: 'MAIN', results: [{ frameId: 0, documentId: 'doc', ok: true, resultType: 'json', result: 1 }], durationMs: 1, timedOut: false, executionMayContinue: false });
  assert.equal((await legacy).results[0].result, 1);
  await assert.rejects(callHost(daemon.state, 'browser.evaluate', { profileId: 'old-firefox', tabId: 7, code: 'return 1', waitMs: 60000 }, 30000, '/rpc', alice), error => error.code === 'UNSUPPORTED' && /0\.10\.0/.test(error.message));
  await assert.rejects(callHost(daemon.state, 'browser.navigate', { profileId: 'old-firefox', tabId: 7, reload: true }, 30000, '/rpc', alice), { code: 'UNSUPPORTED' });
  assert.equal(peer.messages.some(message => message.type === 'host.claims'), false, 'a 0.9 extension never receives 0.10 message types');
});

test('a 0.10 client still talks to a 0.9 host: the refused envelope is resent in the 0.9 shape, also for big calls', async t => {
  // A stand-in for the 0.9 host's /rpc, refusing exactly what 0.9.0 refused (any key besides action and params) with its
  // exact answer. On 2026-12-16 the real 0.9 host answered every 0.10 proxy, `--status` and `--stop` this way, which
  // broke ScriptMCP in every Claude session whose proxy restarted and kept install-host.ps1 from stopping it.
  const seen = [];
  const server = createHttpServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')), keys = Object.keys(body).sort();
      seen.push({ action: body.action, keys });
      const legal = keys.every(key => key === 'action' || key === 'params');
      res.writeHead(legal ? 200 : 400, { 'content-type': 'application/json' });
      res.end(JSON.stringify(legal ? { ok: true, result: { action: body.action, chars: JSON.stringify(body.params ?? {}).length } } : { ok: false, error: { code: 'BAD_REQUEST', message: 'Invalid RPC envelope.' } }));
    });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => server.close());
  const state = { home: 'unused', config: { token: 'a'.repeat(64), enabled: true, listeners: [{ host: '127.0.0.1', port: server.address().port, allowedClients: ['127.0.0.1'] }] } };

  assert.deepEqual(await callHost(state, 'status', {}, 5000, '/rpc', alice), { action: 'status', chars: 2 });
  assert.deepEqual(seen.map(call => call.keys.join(',')), ['action,client,params', 'action,params'], 'refused once, then resent without the client field');
  assert.ok(state.legacyUntil > Date.now(), 'the client remembers the old host');

  seen.length = 0;
  assert.equal((await callHost(state, 'scripts.list', {}, 5000, '/rpc', alice)).action, 'scripts.list');
  assert.deepEqual(seen.map(call => call.keys.join(',')), ['action,params'], 'while remembered, no refused round trip');

  // A call bigger than one part: a 0.9 host knows no transfer.put, so the first part is refused and the call goes whole.
  seen.length = 0; delete state.legacyUntil;
  const big = { source: 'x'.repeat(PART_CHARS + 1000) };
  assert.equal((await callHost(state, 'scripts.create', big, 5000, '/rpc', alice)).chars, JSON.stringify(big).length);
  assert.deepEqual(seen.map(call => `${call.action}:${call.keys.join(',')}`), ['transfer.put:action,client,params', 'scripts.create:action,params']);

  // After the minute the 0.10 envelope is tried again, so a host restarted on newer code is picked up by itself.
  seen.length = 0; state.legacyUntil = Date.now() - 1;
  await callHost(state, 'status', {}, 5000, '/rpc', alice);
  assert.deepEqual(seen.map(call => call.keys.join(',')), ['action,client,params', 'action,params']);
});

test('config.json budgets are applied (spill threshold, file budget) and an invalid budgets entry stops the host', async t => {
  const home = await mkdtemp(join(tmpdir(), 'scriptmcp-sizeless-test-')), scripts = join(home, 'scripts'), port = await freePort();
  await mkdir(scripts, { recursive: true });
  let daemon;
  t.after(async () => { try { await daemon?.close(); } finally { setBudgets(undefined); assert.equal(dirname(resolve(home)), resolve(tmpdir())); await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }); } });
  const base = { version: 1, token: 'A'.repeat(43), enabled: true, listeners: [{ host: '127.0.0.1', port, allowedClients: ['127.0.0.1'] }] };
  await writeFile(join(home, 'config.json'), JSON.stringify({ ...base, budgets: { fileBytes: 'big' } }));
  await assert.rejects(startDaemon({ home, port, library: new MemoryLibrary(scripts) }), { code: 'CONFIG_INVALID' }, 'a bad budget never runs with guessed limits');
  await writeFile(join(home, 'config.json'), JSON.stringify({ ...base, budgets: { unknownBudget: 4096 } }));
  await assert.rejects(startDaemon({ home, port, library: new MemoryLibrary(scripts) }), { code: 'CONFIG_INVALID' });
  await writeFile(join(home, 'config.json'), JSON.stringify({ ...base, budgets: { inlineResultBytes: 64 * 1024, fileBytes: 2 * 1024 * 1024 } }));
  daemon = await startDaemon({ home, port, library: new MemoryLibrary(scripts), requestTimeoutMs: 2000, heartbeatMs: 10000 });
  const status = await callHost(daemon.state, 'status', {}, 5000, '/rpc', alice);
  assert.equal(status.budgets.inlineResultBytes, 64 * 1024); assert.equal(status.budgets.fileBytes, 2 * 1024 * 1024);
  assert.equal(status.budgets.databaseBytes, 192 * 1024 * 1024, 'budgets the file does not name keep their defaults');
  const peer = await profile(t, daemon, 'chrome-one');
  assert.equal(peer.messages.find(message => message.type === 'ready').budgets.inlineResultBytes, 64 * 1024, 'the extension is told the configured budgets');
  const pending = callHost(daemon.state, 'browser.evaluate', { profileId: 'chrome-one', tabId: 7, code: 'return 1' }, 30000, '/rpc', alice);
  peer.respond(await peer.next('browser.evaluate'), done('m'.repeat(100 * 1024)));
  assert.equal((await pending).spilled, true, 'a 100 KiB result spills under a 64 KiB inline budget');
  const scratch = join(home, 'agentscratch'); await mkdir(scratch, { recursive: true }); await writeFile(join(scratch, 'three.bin'), Buffer.alloc(3 * 1024 * 1024));
  await assert.rejects(callHost(daemon.state, 'browser.evaluate', { profileId: 'chrome-one', tabId: 7, code: 'return 1', files: { x: join(scratch, 'three.bin') } }, 30000, '/rpc', alice), error => error.code === 'BUDGET_EXCEEDED' && /budgets\.fileBytes/.test(error.message));
});

test('the HTTP /mcp route takes a payload beyond the old 32 MiB envelope and names its caller from X-ScriptMCP-Client', async t => {
  const { daemon } = await fixture(t), peer = await profile(t, daemon, 'chrome-one');
  const client = new Client({ name: 'sizeless-http', version: '1.0.0' }); t.after(() => client.close());
  const headers = { Authorization: `Bearer ${daemon.state.config.token}`, 'X-ScriptMCP-Client': JSON.stringify({ id: 'http:codex-one', label: 'codex one' }) };
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${daemon.state.config.listeners[0].port}/mcp`), { requestInit: { headers } }));
  const big = 'h'.repeat(40 * 1024 * 1024);
  const pending = client.callTool({ name: 'scriptmcp_evaluate', arguments: { profileId: 'chrome-one', tabId: 7, code: 'return args[0].length;', args: [big] } }, undefined, { timeout: 120000 });
  const request = await peer.next('browser.evaluate');
  assert.equal(request.params.args[0].length, big.length, '40 MiB of arguments reached the extension whole');
  peer.respond(request, done(big.length));
  assert.equal((await pending).structuredContent.results[0].result, big.length);
  const claiming = client.callTool({ name: 'scriptmcp_claim', arguments: { profileId: 'chrome-one', tabId: 7, label: 'http claim' } });
  peer.respond(await peer.next('browser.tabs'), { tabs: [{ tabId: 7, windowId: 1, title: 'x', url: 'https://x.test/', active: true }], total: 1, offset: 0, nextOffset: null });
  assert.equal((await claiming).structuredContent.claim.owner, 'codex one', 'the header named the caller');
});

test('a 0.10 client forgets a remembered 0.9 host as soon as a 0.10 host accepts its envelope', async t => {
  const { daemon } = await fixture(t);
  const state = { ...daemon.state, legacyUntil: Date.now() - 1 };
  const status = await callHost(state, 'status', {}, 5000, '/rpc', alice);
  assert.equal(status.client?.id, alice.id, 'the 0.10 host saw the caller identity again');
  assert.equal(state.legacyUntil, undefined);
});
