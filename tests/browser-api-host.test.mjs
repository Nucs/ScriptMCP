/** Browser MCP protocol tests use disposable homes and synthetic extension sockets only. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { createServer } from 'node:net';
import { request as httpRequest } from 'node:http';
import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startDaemon } from '../server/daemon.mjs';
import { callHost } from '../server/daemon-client.mjs';
import { EXTENSION_ID, EXTENSION_ORIGIN, FIREFOX_EXTENSION_ID } from '../server/config.mjs';
import { createMcpServer } from '../server/tools.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const toolName = action => ({ 'browser.tabs': 'scriptmcp_tabs', 'browser.evaluate': 'scriptmcp_evaluate' })[action];
const evaluateParams = { profileId: 'selected', tabId: 7, code: 'return args[0];' };

/** Bounded condition wait; errors never include credentials or fixture source. */
async function poll(read, accept = Boolean, timeout = 4000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { const value = await read(); if (accept(value)) return value; await sleep(10); }
  throw new Error('Synthetic browser protocol fixture timed out.');
}
/** Pick a private loopback listener without contacting an installed host. */
async function freePort() {
  const server = createServer(); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = server.address().port; await new Promise(resolve => server.close(resolve)); return port;
}
class MemoryLibrary extends EventEmitter {
  constructor(directory) { super(); this.directory = directory; }
  async start() {} async close() {}
  status() { return { directory: this.directory, generation: 0, errors: [] }; }
  snapshot() { return { generation: 0, scripts: [] }; }
  async request() { throw new Error('Browser operations must never reach the script library.'); }
}
/** Start only disposable fixture sockets and remove exactly their private home. */
async function fixture(t, options = {}) {
  const home = await mkdtemp(join(tmpdir(), 'scriptmcp-browser-api-test-'));
  let daemon;
  t.after(async () => {
    try { await daemon?.close(); }
    finally { assert.equal(dirname(resolve(home)), resolve(tmpdir())); assert.ok(home.includes('scriptmcp-browser-api-test-')); await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }); }
  });
  daemon = await startDaemon({ home, port: await freePort(), library: new MemoryLibrary(home), requestTimeoutMs: 200, heartbeatMs: 10000, ...options });
  return daemon;
}
/** The HTTP native bootstrap path enrolls a synthetic Firefox peer without a native process or registry. */
async function firefoxTicket(daemon, origin) {
  const bytes = Buffer.from(JSON.stringify({ action: 'bootstrap', params: { origin, extensionId: FIREFOX_EXTENSION_ID } }));
  return new Promise((resolve, reject) => {
    const req = httpRequest(`http://127.0.0.1:${daemon.state.config.listeners[0].port}/native/bootstrap`, { method: 'POST', headers: { Authorization: `Bearer ${daemon.state.config.token}`, 'Content-Type': 'application/json', 'Content-Length': bytes.length } }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.on('end', () => { try { const value = JSON.parse(Buffer.concat(chunks)); assert.equal(value.ok, true); resolve(value.result.token); } catch (error) { reject(error); } });
    }); req.on('error', reject); req.end(bytes);
  });
}
/** Authenticated synthetic profile. Browser requests remain pending until the test explicitly responds. */
async function profile(t, daemon, profileId, browser = 'chrome') {
  const origin = browser === 'firefox' ? 'moz-extension://' + randomUUID() : EXTENSION_ORIGIN;
  const token = browser === 'firefox' ? await firefoxTicket(daemon, origin) : daemon.state.config.token;
  const ws = new WebSocket(`ws://127.0.0.1:${daemon.state.config.listeners[0].port}/extension`, { origin }), messages = [];
  t.after(() => ws.terminate()); ws.on('error', () => {});
  const respond = (message, result, error) => ws.send(JSON.stringify({ type: 'response', id: message.id, ok: !error, ...(error ? { error } : { result }) }));
  ws.on('message', bytes => {
    const message = JSON.parse(bytes); messages.push(message);
    if (message.type === 'ping') ws.send(JSON.stringify({ type: 'pong' }));
    if (message.type === 'request' && message.action === 'library.snapshot') respond(message, { generation: message.params.generation });
  });
  await once(ws, 'open');
  ws.send(JSON.stringify({ type: 'hello', protocol: 2, token, extensionId: browser === 'firefox' ? FIREFOX_EXTENSION_ID : EXTENSION_ID, profileId, version: '0.8.0-test' }));
  await poll(() => messages.some(message => message.type === 'ready'));
  const requests = action => messages.filter(message => message.type === 'request' && message.action === action);
  return { ws, messages, requests, respond,
    async next(action, index = 0) { return poll(() => requests(action)[index]); },
    async call(action, params = {}) { const id = randomUUID(); ws.send(JSON.stringify({ type: 'request', id, action, params })); return poll(() => messages.find(message => message.type === 'response' && message.id === id)); }
  };
}
/** Exercise the real MCP SDK over its in-memory protocol, or the host's authenticated HTTP route. */
async function mcp(t, daemon, adapter) {
  const client = new Client({ name: 'browser-api-protocol-tests', version: '1.0.0' }); let server;
  t.after(async () => { await client.close(); await server?.close(); });
  if (adapter) {
    server = createMcpServer(adapter); const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport); await client.connect(clientTransport);
  } else {
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${daemon.state.config.listeners[0].port}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${daemon.state.config.token}` } } }));
  }
  return client;
}
const frameResult = (value = 42, extra = {}) => ({ ok: true, tabId: 7, world: 'MAIN', results: [{ frameId: 0, documentId: 'fixture-document', ok: true, resultType: 'json', result: value }], durationMs: 3, ...extra });

test('MCP browser tools advertise strict inputs, mutation risk and bounded-wait semantics', async t => {
  const calls = [], client = await mcp(t, null, { async start() {}, connectionInfo() { return {}; }, async request(action, params) { calls.push({ action, params }); return { fixture: true }; } });
  const { tools } = await client.listTools(), tabs = tools.find(tool => tool.name === 'scriptmcp_tabs'), evaluate = tools.find(tool => tool.name === 'scriptmcp_evaluate');
  assert.ok(tabs); assert.ok(evaluate);
  assert.equal(tabs.inputSchema.additionalProperties, false); assert.equal(evaluate.inputSchema.additionalProperties, false);
  assert.equal(tabs.annotations.readOnlyHint, true); assert.equal(tabs.annotations.openWorldHint, true);
  assert.equal(evaluate.annotations.readOnlyHint, false); assert.equal(evaluate.annotations.destructiveHint, true); assert.equal(evaluate.annotations.openWorldHint, true);
  assert.match(evaluate.description, /async.*BODY/i); assert.match(evaluate.description, /keeps running in the page/i); assert.match(evaluate.description, /scriptmcp_job/); assert.match(evaluate.description, /never automatically retry/i);
  assert.equal(evaluate.inputSchema.properties.timeoutMs.minimum, 100); assert.equal(evaluate.inputSchema.properties.timeoutMs.maximum, 300000); assert.equal(evaluate.inputSchema.properties.waitMs.maximum, 300000);
  assert.equal(evaluate.inputSchema.properties.maxResultBytes.minimum, 1024); assert.equal(evaluate.inputSchema.properties.maxResultBytes.maximum, 1048576);
  assert.ok(evaluate.inputSchema.required.includes('profileId')); assert.ok(evaluate.inputSchema.required.includes('tabId')); assert.ok(evaluate.inputSchema.properties.code && evaluate.inputSchema.properties.codeFile && evaluate.inputSchema.properties.files && evaluate.inputSchema.properties.resultFile);
  const params = { ...evaluateParams, args: JSON.parse('[{"__proto__":{"kept":true}},null,[1,"שלום"]]'), world: 'USER_SCRIPT', documentIds: ['document-one'], timeoutMs: 100, maxResultBytes: 1024 };
  const result = await client.callTool({ name: 'scriptmcp_evaluate', arguments: params });
  assert.equal(result.isError, undefined); assert.deepEqual(calls, [{ action: 'browser.evaluate', params }]);
  assert.deepEqual(result.structuredContent, { fixture: true }); assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
});

test('HTTP RPC and MCP reject the same malformed browser parameters before profile dispatch', async t => {
  const daemon = await fixture(t), selected = await profile(t, daemon, 'selected'), client = await mcp(t, daemon);
  const invalid = [
    ['browser.tabs', { surprise: true }], ['browser.tabs', { browser: 'edge' }], ['browser.tabs', { offset: -1 }], ['browser.tabs', { limit: 0 }], ['browser.tabs', { limit: 501 }], ['browser.tabs', { url: [] }], ['browser.tabs', { active: 'true' }],
    ...[{ profileId: undefined }, { tabId: -1 }, { tabId: 1.5 }, { code: '' }, { args: {} }, { world: 'ISOLATED' }, { timeoutMs: 99 }, { timeoutMs: 300001 }, { waitMs: 300001 }, { code: undefined }, { codeFile: 'C:/x.js' }, { argsFile: 'C:/a.json', args: [] }, { maxResultBytes: 1023 }, { maxResultBytes: 1048577 },
      { frameIds: [] }, { allFrames: false }, { frameIds: [0], documentIds: ['x'] }, { frameIds: [0], allFrames: true }, { documentIds: ['x'], allFrames: true }, { frameIds: Array.from({ length: 33 }, (_, i) => i) },
      { executeScript: true }, { code: 'return 1;', action: 'tabs.remove' }].map(extra => ['browser.evaluate', { ...evaluateParams, ...extra }])
  ];
  for (const [action, params] of invalid) {
    const wire = JSON.parse(JSON.stringify(params));
    await assert.rejects(callHost(daemon.state, action, wire), { code: 'INVALID_PARAMS' }, action + ' RPC');
    const result = await client.callTool({ name: toolName(action), arguments: wire }); assert.equal(result.isError, true, action + ' MCP');
  }
  assert.equal(selected.requests('browser.tabs').length, 0); assert.equal(selected.requests('browser.evaluate').length, 0);
  await assert.rejects(callHost(daemon.state, 'browser.dispatch', { action: 'tabs.remove', params: { tabId: 7 } }), { code: 'UNKNOWN_ACTION' });
});

test('extension peers cannot invoke MCP browser tools or choose another profile', async t => {
  const daemon = await fixture(t), selected = await profile(t, daemon, 'selected'), other = await profile(t, daemon, 'other');
  for (const [action, params] of [['browser.tabs', {}], ['browser.evaluate', evaluateParams]]) {
    const result = await other.call(action, params); assert.equal(result.ok, false); assert.equal(result.error.code, 'FORBIDDEN');
  }
  assert.equal(selected.requests('browser.tabs').length, 0); assert.equal(selected.requests('browser.evaluate').length, 0);
});

test('tabs aggregate independently paged profiles and preserve partial failures with attested identity', async t => {
  const daemon = await fixture(t), chrome = await profile(t, daemon, 'shared'), firefox = await profile(t, daemon, 'shared', 'firefox');
  const params = { includeFrames: true, active: false, offset: 2, limit: 1, title: 'fixture' }, pending = callHost(daemon.state, 'browser.tabs', params);
  const [chromeRequest, firefoxRequest] = await Promise.all([chrome.next('browser.tabs'), firefox.next('browser.tabs')]);
  assert.deepEqual(chromeRequest.params, params); assert.deepEqual(firefoxRequest.params, params);
  const page = { tabs: [{ id: 7, windowId: 3, active: false, title: 'fixture tab', url: 'https://fixture.invalid/', frames: [{ frameId: 0, documentId: 'document-one' }] }], total: 4, offset: 2, nextOffset: 3 };
  chrome.respond(chromeRequest, { ...page, profileId: 'forged', browser: 'firefox' });
  firefox.respond(firefoxRequest, undefined, { code: 'EXECUTION_UNAVAILABLE', message: 'Synthetic browser inventory failure.' });
  assert.deepEqual(await pending, { ok: false, profiles: [{ ...page, profileId: 'shared', browser: 'chrome' }, { profileId: 'shared', browser: 'firefox', error: { code: 'EXECUTION_UNAVAILABLE', message: 'Synthetic browser inventory failure.' } }] });
  const filtered = callHost(daemon.state, 'browser.tabs', { browser: 'firefox', profileId: 'shared', tabId: 7, limit: 1 });
  const selected = await firefox.next('browser.tabs', 1); assert.deepEqual(selected.params, { tabId: 7, limit: 1 });
  firefox.respond(selected, { tabs: [], total: 0, offset: 0, nextOffset: null });
  assert.deepEqual(await filtered, { ok: true, profiles: [{ profileId: 'shared', browser: 'firefox', tabs: [], total: 0, offset: 0, nextOffset: null }] });
  assert.equal(chrome.requests('browser.tabs').length, 1);
});

test('missing explicit profiles fail while an empty unfiltered tab inventory succeeds', async t => {
  const daemon = await fixture(t);
  assert.deepEqual(await callHost(daemon.state, 'browser.tabs'), { ok: true, profiles: [] });
  const { browserApi } = await callHost(daemon.state, 'status');
  assert.deepEqual(browserApi.tools, ['scriptmcp_tabs', 'scriptmcp_evaluate', 'scriptmcp_job', 'scriptmcp_navigate', 'scriptmcp_activate', 'scriptmcp_claim', 'scriptmcp_screenshot', 'scriptmcp_network','scriptmcp_interact']); assert.equal(browserApi.sizeless, true); assert.equal(browserApi.jobs, 'automatic'); assert.equal(browserApi.timeoutCancelsExecution, false); assert.equal(browserApi.retries, false);
  for (const action of ['browser.tabs', 'browser.evaluate']) await assert.rejects(callHost(daemon.state, action, action === 'browser.tabs' ? { profileId: 'missing' } : { ...evaluateParams, profileId: 'missing' }), { code: 'PROFILE_NOT_FOUND' });
});

test('evaluate routes exactly once and requires browser disambiguation for colliding profile IDs', async t => {
  const daemon = await fixture(t), chrome = await profile(t, daemon, 'selected'), firefox = await profile(t, daemon, 'selected', 'firefox'), other = await profile(t, daemon, 'other');
  await assert.rejects(callHost(daemon.state, 'browser.evaluate', evaluateParams), { code: 'AMBIGUOUS_PROFILE' });
  assert.equal(chrome.requests('browser.evaluate').length, 0); assert.equal(firefox.requests('browser.evaluate').length, 0);
  const args = JSON.parse('[{"__proto__":{"kept":true},"constructor":"data"},null,[1,"שלום"]]');
  const params = { ...evaluateParams, browser: 'firefox', args, world: 'USER_SCRIPT', frameIds: [0, 9], timeoutMs: 100, maxResultBytes: 1024 };
  const pending = callHost(daemon.state, 'browser.evaluate', params), request = await firefox.next('browser.evaluate');
  const { profileId, browser, ...payload } = params; assert.deepEqual(request.params, payload);
  const result = frameResult({ exact: args }, { world: 'USER_SCRIPT', profileId: 'forged', browser: 'chrome' }); firefox.respond(request, result);
  assert.deepEqual(await pending, { ...result, profileId: 'selected', browser: 'firefox' });
  assert.equal(firefox.requests('browser.evaluate').length, 1); assert.equal(chrome.requests('browser.evaluate').length, 0); assert.equal(other.requests('browser.evaluate').length, 0);
});

test('MCP preserves frame results, explicit undefined, stacks and failed-execution isError', async t => {
  const daemon = await fixture(t), selected = await profile(t, daemon, 'selected'), client = await mcp(t, daemon);
  const pending = client.callTool({ name: 'scriptmcp_evaluate', arguments: { ...evaluateParams, allFrames: true } }), request = await selected.next('browser.evaluate');
  const result = frameResult(undefined, { ok: false, results: [
    { frameId: 0, documentId: 'main-document', ok: true, resultType: 'undefined' },
    { frameId: 4, documentId: 'child-document', ok: false, error: { code: 'EXECUTION_ERROR', message: 'Synthetic page failure', stack: 'Error: Synthetic page failure\n    at fixture:4:7' } }
  ] });
  selected.respond(request, result);
  const answer = await pending; assert.equal(answer.isError, true);
  assert.deepEqual(answer.structuredContent, { ...result, profileId: 'selected', browser: 'chrome' });
  assert.deepEqual(JSON.parse(answer.content[0].text), answer.structuredContent);
  assert.equal(Object.hasOwn(answer.structuredContent.results[0], 'result'), false);
});

test('MCP Off rejects new and in-flight browser work and does not revive late results after On', async t => {
  const daemon = await fixture(t), selected = await profile(t, daemon, 'selected'), client = await mcp(t, daemon);
  const evaluation = callHost(daemon.state, 'browser.evaluate', evaluateParams).then(value => ({ value }), error => ({ error }));
  const tabs = callHost(daemon.state, 'browser.tabs').then(value => ({ value }), error => ({ error }));
  const [evaluationRequest, tabsRequest] = await Promise.all([selected.next('browser.evaluate'), selected.next('browser.tabs')]);
  assert.equal((await selected.call('host.setEnabled', { enabled: false })).ok, true);
  const [evaluationOutcome, tabsOutcome] = await Promise.all([evaluation, tabs]);
  assert.equal(evaluationOutcome.error?.code, 'MCP_DISABLED'); assert.equal(tabsOutcome.error?.code, 'MCP_DISABLED');
  assert.match(evaluationOutcome.error.message, /continue|already|dispatched/i);
  for (const action of ['browser.tabs', 'browser.evaluate']) {
    const params = action === 'browser.tabs' ? {} : evaluateParams;
    await assert.rejects(callHost(daemon.state, action, params), { code: 'MCP_DISABLED' });
    const rejected = await client.callTool({ name: toolName(action), arguments: params }); assert.equal(rejected.isError, true); assert.equal(rejected.structuredContent.error.code, 'MCP_DISABLED');
  }
  assert.equal((await selected.call('host.setEnabled', { enabled: true })).ok, true);
  selected.respond(evaluationRequest, frameResult('late private result')); selected.respond(tabsRequest, { tabs: [], total: 0, offset: 0, nextOffset: null });
  const next = callHost(daemon.state, 'browser.evaluate', evaluateParams), nextRequest = await selected.next('browser.evaluate', 1);
  selected.respond(nextRequest, frameResult('fresh')); assert.equal((await next).results[0].result, 'fresh');
  assert.equal(selected.requests('browser.evaluate').length, 2); assert.equal(selected.requests('browser.tabs').length, 1);
});

test('profile replacement rejects pending execution without replaying on the replacement', async t => {
  const daemon = await fixture(t), old = await profile(t, daemon, 'selected');
  const pending = callHost(daemon.state, 'browser.evaluate', evaluateParams).then(value => ({ value }), error => ({ error }));
  await old.next('browser.evaluate'); const replacement = await profile(t, daemon, 'selected');
  assert.equal((await pending).error?.code, 'DISCONNECTED');
  assert.equal(old.requests('browser.evaluate').length, 1); assert.equal(replacement.requests('browser.evaluate').length, 0);
});

test('evaluation deadline reports uncertain execution, ignores late replies and never retries', async t => {
  const daemon = await fixture(t), selected = await profile(t, daemon, 'selected');
  const pending = callHost(daemon.state, 'browser.evaluate', { ...evaluateParams, timeoutMs: 100 }).then(value => ({ value }), error => ({ error }));
  const request = await selected.next('browser.evaluate'), outcome = await pending;
  assert.equal(outcome.error?.code, 'TIMEOUT'); assert.match(outcome.error.message, /continue|may.*occur/i); assert.match(outcome.error.message, /not retried|no retry/i);
  selected.respond(request, frameResult('late')); assert.equal(selected.requests('browser.evaluate').length, 1);
  const next = callHost(daemon.state, 'browser.evaluate', evaluateParams), nextRequest = await selected.next('browser.evaluate', 1);
  selected.respond(nextRequest, frameResult('new')); assert.equal((await next).results[0].result, 'new');
});

test('host rejects oversized or malformed evaluation responses independently of extension serialization', async t => {
  const daemon = await fixture(t), selected = await profile(t, daemon, 'selected');
  const invalid = [
    [frameResult('x'.repeat(70000)), 'RESULT_TOO_LARGE'], [frameResult(42, { tabId: 8 }), 'INVALID_PROFILE_RESPONSE'],
    [frameResult(42, { results: Array.from({ length: 33 }, () => ({ frameId: 0, ok: true, result: null })) }), 'INVALID_PROFILE_RESPONSE'],
    [[], 'INVALID_PROFILE_RESPONSE']
  ];
  for (let index = 0; index < invalid.length; index++) {
    const [result, code] = invalid[index], pending = callHost(daemon.state, 'browser.evaluate', { ...evaluateParams, maxResultBytes: 1024 }).then(value => ({ value }), error => ({ error }));
    selected.respond(await selected.next('browser.evaluate', index), result); assert.equal((await pending).error?.code, code);
  }
});

test('MCP evaluation errors cannot bypass the requested host response budget', async t => {
  const daemon = await fixture(t), selected = await profile(t, daemon, 'selected'), client = await mcp(t, daemon);
  const pending = client.callTool({ name: 'scriptmcp_evaluate', arguments: { ...evaluateParams, maxResultBytes: 1024 } });
  selected.respond(await selected.next('browser.evaluate'), undefined, { code: 'INJECTION_ERROR', message: 'Native fixture failure ' + 'x'.repeat(70000), details: { oversized: 'x'.repeat(70000) } });
  const result = await pending;
  assert.equal(result.isError, true); assert.equal(result.structuredContent.error.code, 'INJECTION_ERROR');
  assert.match(result.structuredContent.error.message, /^Native fixture failure /); assert.ok(result.structuredContent.error.message.length <= 2048);
  assert.equal(Object.hasOwn(result.structuredContent.error, 'details'), false);
  assert.ok(Buffer.byteLength(JSON.stringify(result.structuredContent)) <= 1024 + 65536);
});

test('tab inventories reject missing, negative and mismatched pagination from individual profiles', async t => {
  const daemon = await fixture(t), selected = await profile(t, daemon, 'selected');
  const invalid = [
    { tabs: [], total: 0 }, { tabs: [], total: 0, offset: -1, nextOffset: null },
    { tabs: [], total: 0, offset: 1, nextOffset: null }, { tabs: [], total: 0, offset: 0, nextOffset: -1 }
  ];
  for (let index = 0; index < invalid.length; index++) {
    const pending = callHost(daemon.state, 'browser.tabs', { profileId: 'selected' });
    selected.respond(await selected.next('browser.tabs', index), invalid[index]);
    const result = await pending;
    assert.equal(result.ok, false); assert.equal(result.profiles[0].error?.code, 'INVALID_PROFILE_RESPONSE');
  }
});

test('MCP marks partial tab failures as errors while preserving each successful profile result', async t => {
  const result = { ok: false, profiles: [{ profileId: 'healthy', browser: 'chrome', tabs: [], total: 0, offset: 0, nextOffset: null }, { profileId: 'failed', browser: 'firefox', error: { code: 'DISCONNECTED', message: 'Profile disconnected.' } }] };
  const client = await mcp(t, null, { async start() {}, connectionInfo() { return {}; }, async request() { return result; } });
  const answer = await client.callTool({ name: 'scriptmcp_tabs', arguments: {} });
  assert.equal(answer.isError, true); assert.deepEqual(answer.structuredContent, result); assert.deepEqual(JSON.parse(answer.content[0].text), result);
});

test('MCP writes a combined tab inventory larger than the inline budget to agentscratch instead of failing', async t => {
  const daemon = await fixture(t, { requestTimeoutMs: 3000 }), peers = [];
  for (let index = 0; index < 3; index++) peers.push(await profile(t, daemon, 'large-' + index));
  const client = await mcp(t, daemon), pending = client.callTool({ name: 'scriptmcp_tabs', arguments: { limit: 1 } });
  const page = { tabs: [{ id: 7, title: 'x'.repeat(6 * 1024 * 1024) }], total: 1, offset: 0, nextOffset: null };
  for (const peer of peers) peer.respond(await peer.next('browser.tabs'), page);
  // 0.10.0 is sizeless: the 18 MiB answer goes to a file in agentscratch/results and the reply is a small summary.
  const result = await pending; assert.equal(result.isError, undefined); assert.equal(result.structuredContent.spilled, true); assert.equal(result.structuredContent.ok, true);
  assert.ok(result.structuredContent.bytes > 18 * 1024 * 1024); assert.match(result.structuredContent.resultFile, /agentscratch[\\/]results[\\/]/);
  assert.ok(Buffer.byteLength(JSON.stringify(result.structuredContent)) < 64 * 1024);
  const { readFile } = await import('node:fs/promises'); assert.equal(JSON.parse(await readFile(result.structuredContent.resultFile, 'utf8')).profiles.length, 3);
});

test('diagnostics selectors route to the same browser/profile scope without leaking selector fields', async t => {
  const daemon = await fixture(t), chrome = await profile(t, daemon, 'shared'), firefox = await profile(t, daemon, 'shared', 'firefox');
  for (const action of ['logs.list', 'executions.list']) {
    const pending = callHost(daemon.state, action, { profileId: 'shared', browser: 'firefox', tabId: 7, limit: 3 });
    const request = await firefox.next(action); assert.deepEqual(request.params, { tabId: 7, limit: 3 });
    const result = { entries: [{ tabId: 7, fixture: true }] }; firefox.respond(request, result);
    assert.deepEqual(await pending, { profiles: [{ profileId: 'shared', browser: 'firefox', result }] }); assert.equal(chrome.requests(action).length, 0);
  }
});
