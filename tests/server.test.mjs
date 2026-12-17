/**
 * Real-socket regression checks for the ScriptMCP bridge and strict MCP tools.
 * Usage: node --test scriptmcp/tests/server.test.mjs
 * Inputs: none; every test uses fresh loopback listeners/tokens and synthetic source.
 * Output: Node test runner verdicts. Exit nonzero on authentication, lifecycle or protocol failure.
 * No Chrome, extension installation, external network, profile data or persistent state is used.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { WebSocketBridge } from '../server/bridge.mjs';
import { createMcpServer, TOOL_DEFINITIONS } from '../server/tools.mjs';

const EXTENSION_ID = 'abcdefghijklmnopabcdefghijklmnop';
const OTHER_ID = 'pppppppppppppppppppppppppppppppp';
const ORIGIN = `chrome-extension://${EXTENSION_ID}`;

/**
 * Start a disposable bridge and register unconditional test cleanup.
 * @param {object} context Node test context.
 * @param {object} [options] Bridge timing/limit overrides.
 * @returns {Promise<WebSocketBridge>} Listening bridge.
 * @throws {Error} On listener startup failure.
 */
async function startBridge(context, options = {}) {
    const bridge = new WebSocketBridge({ heartbeatIntervalMs: 1000, ...options });
    context.after(() => bridge.close());
    await bridge.start();
    return bridge;
}

/**
 * Collect a bounded number of parsed messages without losing adjacent frames.
 * @param {WebSocket} ws Open or opening peer socket.
 * @param {number} count Number of matching messages required.
 * @param {Function} predicate Selection predicate accepting a parsed message.
 * @returns {Promise<object[]>} Matching messages in arrival order.
 * @throws {Error} On timeout, close or malformed JSON.
 */
function collectMessages(ws, count, predicate) {
    return new Promise((resolve, reject) => {
        const results = [];
        const timer = setTimeout(() => finish(new Error('Message wait timed out')), 2000);
        /**
         * Detach listeners and settle the collector exactly once.
         * @param {Error} [error] Failure, if any.
         * @returns {void}
         */
        function finish(error) {
            clearTimeout(timer);
            ws.off('message', onMessage);
            ws.off('close', onClose);
            if (error) reject(error);
            else resolve(results);
        }
        /**
         * Decode and retain one matching server message.
         * @param {Buffer} bytes JSON payload.
         * @returns {void}
         */
        function onMessage(bytes) {
            try {
                const message = JSON.parse(bytes.toString());
                if (predicate(message)) results.push(message);
                if (results.length === count) finish();
            } catch (error) {
                finish(error);
            }
        }
        /** Reject when a socket closes before the expected messages; returns void. */
        function onClose() {
            finish(new Error('Socket closed before the expected message'));
        }
        ws.on('message', onMessage);
        ws.once('close', onClose);
    });
}

/**
 * Open a real local peer with optional JSON heartbeat responses.
 * @param {object} context Node test context for cleanup.
 * @param {WebSocketBridge} bridge Listening bridge.
 * @param {object} [options] Origin/path and heartbeat behavior.
 * @returns {Promise<WebSocket>} Open socket; not authenticated yet.
 * @throws {Error} On WebSocket upgrade failure.
 */
async function openPeer(context, bridge, options = {}) {
    const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}${options.path ?? '/scriptmcp'}`, {
        origin: options.origin ?? ORIGIN
    });
    context.after(() => ws.terminate());
    // A socket can fail while cleanup is already in progress; retain an error listener.
    ws.on('error', () => {});
    if (options.replyPings !== false) {
        ws.on('message', bytes => {
            const message = JSON.parse(bytes.toString());
            if (message.type === 'ping') ws.send(JSON.stringify({ type: 'pong' }));
        });
    }
    await once(ws, 'open');
    return ws;
}

/**
 * Build the protocol hello from an explicitly obtained connection code.
 * @param {WebSocketBridge} bridge Listening bridge.
 * @param {object} [overrides] Fields for negative authentication tests.
 * @returns {object} Hello envelope.
 */
function hello(bridge, overrides = {}) {
    const code = new URL(bridge.connectionInfo().code);
    return {
        type: 'hello', protocol: 1, token: code.pathname.slice(1),
        extensionId: EXTENSION_ID, version: '0.1.0', ...overrides
    };
}

/**
 * Complete the real WebSocket authentication handshake.
 * @param {object} context Node test context.
 * @param {WebSocketBridge} bridge Listening bridge.
 * @param {object} [options] Peer behavior overrides.
 * @returns {Promise<WebSocket>} Authenticated peer.
 * @throws {Error} On failed ready response.
 */
async function connectPeer(context, bridge, options = {}) {
    const ws = await openPeer(context, bridge, options);
    const ready = collectMessages(ws, 1, message => message.type === 'ready');
    ws.send(JSON.stringify(hello(bridge)));
    assert.deepEqual(await ready, [{ type: 'ready', protocol: 1 }]);
    return ws;
}

/**
 * Send an exact successful wire response.
 * @param {WebSocket} ws Authenticated socket.
 * @param {string} id Request correlation ID.
 * @param {object} result Response object.
 * @returns {void}
 */
function respond(ws, id, result) {
    ws.send(JSON.stringify({ type: 'response', id, ok: true, result }));
}

test('binds only IPv4 loopback and creates an unguessable connection code', async t => {
    const bridge = await startBridge(t);
    const info = bridge.connectionInfo();
    assert.equal(bridge.http.address().address, '127.0.0.1');
    assert.match(info.code, /^scriptmcp:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9_-]{43}$/);
    assert.equal(info.connected, false);
    assert.equal(info.pending, 0);
    assert.equal(bridge.options.maxPayloadBytes, 32 * 1024 * 1024);
    assert.equal((await bridge.start()).code, info.code);
    await assert.rejects(bridge.request('status'), { code: 'NOT_CONNECTED' });
});

test('rejects missing/web/malformed extension Origins and the wrong upgrade path', async t => {
    const bridge = await startBridge(t);
    const cases = [undefined, 'https://example.test', 'chrome-extension://abc', 'chrome-extension://zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz'];
    for (const origin of cases) {
        await new Promise((resolve, reject) => {
            const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}/scriptmcp`, origin ? { origin } : {});
            t.after(() => ws.terminate());
            const timer = setTimeout(() => reject(new Error('Upgrade rejection timed out')), 2000);
            ws.on('error', () => {});
            ws.on('unexpected-response', (_request, response) => {
                clearTimeout(timer);
                assert.equal(response.statusCode, 403);
                response.resume();
                ws.terminate();
                resolve();
            });
            ws.once('open', () => reject(new Error('Unauthorized Origin opened')));
        });
    }
    await assert.rejects(openPeer(t, bridge, { path: '/wrong' }), /403/);
    assert.equal(bridge.connectionInfo().connected, false);
});

test('rejects wrong tokens, mismatched extension IDs and invalid hello envelopes', async t => {
    const bridge = await startBridge(t);
    for (const override of [{ token: 'x'.repeat(43) }, { extensionId: OTHER_ID }, { protocol: 2 }, { extra: true }]) {
        const ws = await openPeer(t, bridge);
        const closed = once(ws, 'close');
        ws.send(JSON.stringify(hello(bridge, override)));
        const [code] = await closed;
        assert.equal(code, 1008);
        assert.equal(bridge.connectionInfo().connected, false);
    }
});

test('requires hello within the authentication deadline', async t => {
    const bridge = await startBridge(t, { authTimeoutMs: 40 });
    const ws = await openPeer(t, bridge);
    const [code] = await once(ws, 'close');
    assert.equal(code, 1008);
    assert.equal(bridge.connectionInfo().connected, false);
});

test('correlates simultaneous requests answered in reverse order', async t => {
    const bridge = await startBridge(t);
    const ws = await connectPeer(t, bridge);
    const received = collectMessages(ws, 2, message => message.type === 'request');
    const first = bridge.request('scripts.get', { id: 'first' });
    const second = bridge.request('scripts.get', { id: 'second' });
    const [a, b] = await received;
    assert.notEqual(a.id, b.id);
    respond(ws, b.id, { script: { id: 'second' } });
    respond(ws, a.id, { script: { id: 'first' } });
    assert.deepEqual(await first, { script: { id: 'first' } });
    assert.deepEqual(await second, { script: { id: 'second' } });
    assert.equal(bridge.connectionInfo().pending, 0);
});

test('preserves application error codes/details and clears pending requests', async t => {
    const bridge = await startBridge(t);
    const ws = await connectPeer(t, bridge);
    const received = collectMessages(ws, 1, message => message.type === 'request');
    const promise = bridge.request('scripts.update', { id: 'one', expectedRevision: 1, source: 'x' });
    const checked = assert.rejects(promise, error => error.code === 'REVISION_CONFLICT' && error.details.actual === 2);
    const [request] = await received;
    ws.send(JSON.stringify({ type: 'response', id: request.id, ok: false, error: { code: 'REVISION_CONFLICT', message: 'Revision changed.', details: { actual: 2 } } }));
    await checked;
    assert.equal(bridge.pending.size, 0);
});

test('disconnect rejects every pending request and a fresh connection works', async t => {
    const bridge = await startBridge(t);
    const ws = await connectPeer(t, bridge);
    const a = assert.rejects(bridge.request('status'), { code: 'DISCONNECTED' });
    const b = assert.rejects(bridge.request('scripts.list'), { code: 'DISCONNECTED' });
    ws.close();
    await Promise.all([a, b]);
    assert.equal(bridge.pending.size, 0);
    const successor = await connectPeer(t, bridge);
    const received = collectMessages(successor, 1, message => message.type === 'request');
    const next = bridge.request('status');
    respond(successor, (await received)[0].id, { connected: true });
    assert.deepEqual(await next, { connected: true });
});

test('authenticated replacement rejects old work; stale IDs cannot settle successor work', async t => {
    const bridge = await startBridge(t);
    const previous = await connectPeer(t, bridge);
    const previousMessage = collectMessages(previous, 1, message => message.type === 'request');
    const previousRequest = assert.rejects(bridge.request('status'), { code: 'CONNECTION_REPLACED' });
    const [old] = await previousMessage;
    const successor = await connectPeer(t, bridge);
    await previousRequest;
    const received = collectMessages(successor, 1, message => message.type === 'request');
    const current = bridge.request('status');
    const [next] = await received;
    respond(successor, old.id, { stale: true });
    respond(successor, next.id, { current: true });
    assert.deepEqual(await current, { current: true });
    assert.equal(bridge.pending.size, 0);
});

test('request timeout releases capacity and ignores late responses', async t => {
    const bridge = await startBridge(t, { requestTimeoutMs: 50, maxPending: 1 });
    const ws = await connectPeer(t, bridge);
    const received = collectMessages(ws, 1, message => message.type === 'request');
    const expired = assert.rejects(bridge.request('status'), { code: 'REQUEST_TIMEOUT' });
    await assert.rejects(bridge.request('status'), { code: 'BUSY' });
    const [old] = await received;
    await expired;
    assert.equal(bridge.pending.size, 0);
    const nextMessage = collectMessages(ws, 1, message => message.type === 'request');
    const next = bridge.request('status');
    respond(ws, old.id, { late: true });
    respond(ws, (await nextMessage)[0].id, { good: true });
    assert.deepEqual(await next, { good: true });
});

test('outgoing payload limit counts UTF-8 bytes and a rejected request leaves the connection usable', async t => {
    const bridge = await startBridge(t, { maxPayloadBytes: 512 });
    const ws = await connectPeer(t, bridge);
    await assert.rejects(bridge.request('scripts.create', { source: '💡'.repeat(150) }), { code: 'INVALID_REQUEST' });
    assert.equal(bridge.pending.size, 0);
    assert.equal(bridge.connectionInfo().connected, true);
    const received = collectMessages(ws, 1, message => message.type === 'request');
    const result = bridge.request('status');
    respond(ws, (await received)[0].id, { good: true });
    assert.deepEqual(await result, { good: true });
});

test('oversized incoming payload disconnects its socket and releases pending requests', async t => {
    const bridge = await startBridge(t, { maxPayloadBytes: 512 });
    const ws = await connectPeer(t, bridge);
    const received = collectMessages(ws, 1, message => message.type === 'request');
    const rejected = assert.rejects(bridge.request('status'), { code: 'DISCONNECTED' });
    const [request] = await received;
    respond(ws, request.id, { tooLarge: 'x'.repeat(1024) });
    await rejected;
    assert.equal(bridge.pending.size, 0);
    assert.equal(bridge.connectionInfo().connected, false);
});

test('JSON ping/pong keeps the worker connection alive', async t => {
    const bridge = await startBridge(t, { heartbeatIntervalMs: 30 });
    const ws = await connectPeer(t, bridge);
    await collectMessages(ws, 3, message => message.type === 'ping');
    assert.equal(bridge.connectionInfo().connected, true);
});

test('missing JSON pong terminates the socket and rejects outstanding work', async t => {
    const bridge = await startBridge(t, { heartbeatIntervalMs: 30 });
    const ws = await connectPeer(t, bridge, { replyPings: false });
    const pending = assert.rejects(bridge.request('status'), { code: 'DISCONNECTED' });
    const closed = once(ws, 'close');
    await Promise.all([pending, closed]);
    assert.equal(bridge.connectionInfo().connected, false);
});

test('malformed response rejects pending work and disconnects the peer', async t => {
    const bridge = await startBridge(t);
    const ws = await connectPeer(t, bridge);
    const received = collectMessages(ws, 1, message => message.type === 'request');
    const rejected = assert.rejects(bridge.request('status'), { code: 'PROTOCOL_ERROR' });
    const [request] = await received;
    ws.send(JSON.stringify({ type: 'response', id: request.id, ok: true, result: [], extra: true }));
    await rejected;
    assert.equal(bridge.pending.size, 0);
});

test('close is idempotent, rejects work and releases an unauthenticated candidate', async t => {
    const bridge = await startBridge(t);
    await connectPeer(t, bridge);
    const candidate = await openPeer(t, bridge);
    const candidateClosed = once(candidate, 'close');
    const pending = assert.rejects(bridge.request('status'), { code: 'CLOSED' });
    await Promise.all([bridge.close(), bridge.close(), pending, candidateClosed]);
    await assert.rejects(bridge.start(), { code: 'CLOSED' });
    assert.equal(bridge.connectionInfo().code, null);
});

test('MCP lists strict tools, exposes pairing offline, and preserves source/error results', async t => {
    const bridge = await startBridge(t);
    const server = createMcpServer(bridge);
    const client = new Client({ name: 'scriptmcp-tests', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    t.after(async () => { await client.close(); await server.close(); });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const listing = await client.listTools();
    assert.equal(listing.tools.length, TOOL_DEFINITIONS.length + 1);
    assert.ok(listing.tools.every(tool => tool.inputSchema.additionalProperties === false));
    const pairing = await client.callTool({ name: 'scriptmcp_connection', arguments: {} });
    assert.equal(pairing.structuredContent.connected, false);
    assert.equal(pairing.structuredContent.code, bridge.connectionInfo().code);
    const offline = await client.callTool({ name: 'scriptmcp_status', arguments: {} });
    assert.equal(offline.isError, true);
    assert.equal(offline.structuredContent.error.code, 'NOT_CONNECTED');
    const ws = await connectPeer(t, bridge);
    const bad = await client.callTool({ name: 'scriptmcp_update', arguments: { id: 'one', source: 'x', expectedRevision: 1, surprise: true } });
    assert.equal(bad.isError, true);
    assert.equal(bridge.pending.size, 0);
    const received = collectMessages(ws, 1, message => message.type === 'request');
    const toolCall = client.callTool({ name: 'scriptmcp_get', arguments: { id: 'one' } });
    const [request] = await received;
    assert.deepEqual(request.params, { id: 'one' });
    const result = { script: { id: 'one', source: '// ==UserScript==\n// @name שלום\n// ==/UserScript==\n', values: { count: 1 }, revision: 2, valuesRevision: 0 } };
    respond(ws, request.id, result);
    const answer = await toolCall;
    assert.deepEqual(answer.structuredContent, result);
    assert.deepEqual(JSON.parse(answer.content[0].text), result);
    const failedMessage = collectMessages(ws, 1, message => message.type === 'request');
    const failedCall = client.callTool({ name: 'scriptmcp_get_values', arguments: { id: 'one' } });
    const [failedRequest] = await failedMessage;
    assert.equal(failedRequest.action, 'scripts.values.get');
    ws.send(JSON.stringify({ type: 'response', id: failedRequest.id, ok: false, error: { code: 'NOT_FOUND', message: 'Missing script.' } }));
    const failed = await failedCall;
    assert.equal(failed.isError, true);
    assert.deepEqual(failed.structuredContent, { error: { code: 'NOT_FOUND', message: 'Missing script.' } });
});
