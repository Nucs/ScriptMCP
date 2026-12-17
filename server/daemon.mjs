#!/usr/bin/env node
/** Persistent ScriptMCP host: shared file library, authenticated HTTP MCP/RPC and browser-profile replicas.
 * CLI: node server/daemon.mjs [--init|--status|--stop]. Home defaults to ~/.scriptmcp; test overrides
 * SCRIPTMCP_HOME/SCRIPTMCP_PORT never require changing the owner's installation. No browser is launched.
 */
import { createServer } from 'node:http';
import { randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createMcpServer, TOOL_DEFINITIONS } from './tools.mjs';
import { BridgeError } from './bridge.mjs';
import { InputPolicy, inputPolicy } from './input-policy.mjs';
import { loadConfig, saveConfig, normalizeIp, isLoopback, authority, PROTOCOL, EXTENSION_ID, EXTENSION_ORIGIN, FIREFOX_EXTENSION_ID } from './config.mjs';
import { NativeTickets } from './native-auth.mjs';
import { callHost, stopHost } from './daemon-client.mjs';
import { openInVSCode } from './editor.mjs';
import { ownedPath, noLinks, stat } from './library-files.mjs';
import { relative, sep } from 'node:path';
import { browserRequest, selectProfiles, browserApiStatus, BROWSER_ACTIONS } from './browser-api.mjs';
import { closeNativeDriver } from './native-input.mjs';
import { isEntryPoint } from './entry-point.mjs';
import { budgets, setBudgets, VERSION } from '../extension/lib/common.js';
import { PART_CHARS, PART_TYPE, Reassembler, TransferStore, partEnvelopes } from '../extension/lib/transfer.js';
import { AgentScratch, previewJson } from './agentscratch.mjs';
import { ClaimStore } from './claims.mjs';
import { open as openFile } from 'node:fs/promises';

/** @param {unknown} value Candidate. @returns {boolean} Whether value is a plain (non-array) object. */
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
/** @param {object} value Object. @param {string[]} allowed Names. @returns {boolean} Whether every own key is allowed. */
const keys = (value, allowed) => Object.keys(value).every(key => allowed.includes(key));
/** @param {unknown} error Failure. @returns {object} Public error without stacks or internals. */
const errorData = error => ({ code: typeof error?.code === 'string' ? error.code : 'INTERNAL_ERROR', message: typeof error?.code === 'string' ? error.message : 'The host could not complete the request.', ...(error?.details === undefined ? {} : { details: error.details }) });
/** @param {number} ms Delay. @returns {Promise<void>} Resolves after ms. */
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
/** Features announced to extensions and proxies of 0.10.0+. */
export const HOST_FEATURES = Object.freeze(['parts', 'jobs', 'files', 'navigate', 'activate', 'screenshot', 'network', 'claims', 'toolkit', 'input-policy']);
/** Raw bytes per file part sent to the browser (base64 makes them 4 MiB of text, about two transport parts). */
export const FILE_PART_BYTES = 3 * 1024 * 1024;

/**
 * Whether a dotted version string is at least a minimum (numeric parts only, missing parts count as 0).
 * @param {unknown} version Candidate such as "0.10.0". @param {string} minimum Minimum such as "0.10.0".
 * @returns {boolean} True when version >= minimum.
 */
export function versionAtLeast(version, minimum) {
    if (typeof version !== 'string') return false;
    const a = version.split('.').map(Number), b = minimum.split('.').map(Number);
    for (let i = 0; i < Math.max(a.length, b.length); i++) { const x = a[i] || 0, y = b[i] || 0; if (!Number.isFinite(x)) return false; if (x !== y) return x > y; }
    return true;
}

/**
 * Validate the caller identity a stdio proxy sends with each RPC call, or build a fallback.
 * Claims and job ownership key on caller.id; a caller can only ever name itself, and a loopback-only listener means the
 * claim is between local sessions, not a security boundary against a hostile local process holding the token.
 * @param {unknown} value Envelope "client" field. @param {string} ip Canonical remote address.
 * @returns {{id: string, label: string, local: boolean, features: string[]}} Caller.
 */
export function callerFrom(value, ip) {
    const local = isLoopback(ip);
    if (record(value) && typeof value.id === 'string' && /^[A-Za-z0-9:._-]{1,160}$/.test(value.id)) {
        const label = typeof value.label === 'string' && value.label.length && value.label.length <= 80 ? value.label : 'client ' + value.id.slice(-8);
        const features = Array.isArray(value.features) ? value.features.filter(item => typeof item === 'string' && item.length <= 32).slice(0, 16) : [];
        return { id: value.id, label, local, features };
    }
    return { id: 'rpc:' + (ip || 'unknown'), label: 'RPC client ' + (ip || 'unknown'), local, features: [] };
}

/** One daemon; listen ownership elects the singleton before the file library starts. */
export class ScriptMcpDaemon {
    /** @param {object} [options] home/port/library and bounded timing/size overrides. */
    constructor(options = {}) {
        this.options = { authTimeoutMs: 5000, requestTimeoutMs: 15000, heartbeatMs: 15000, maxBytes: 32 * 1024 * 1024, maxProfiles: 32, maxHttp: 64, ...options };
        for (const key of ['authTimeoutMs', 'requestTimeoutMs', 'heartbeatMs', 'maxBytes', 'maxProfiles', 'maxHttp']) if (!Number.isSafeInteger(this.options[key]) || this.options[key] < 1) throw new TypeError(`Invalid ${key}`);
        this.state = null; this.library = options.library; this.servers = []; this.profiles = new Map(); this.peers = new Set(); this.daemonId = randomUUID(); this.ready = false; this.closed = false; this.activeHttp = 0; this.settingsTail = Promise.resolve(); this.closePromise = null;
        this.openEditor = options.openEditor || openInVSCode;
        this.browserAccessEpoch = 0;
        this.inputPolicy = new InputPolicy(this);
        this.nativeTickets = new NativeTickets(options.nativeTickets);
        this.onLibraryChange = event => { for (const peer of this.profiles.values()) this.queueSync(peer, event?.contextId, event?.generation); };
        this.onLibraryDiagnostic = () => this.broadcastState();
        /** Open host-side file transfers the browser pulls part by part: id → {path, size, total, expiresAt}. */
        this.fileTransfers = new Map();
    }
    /** Acquire every configured listener, then load durable library state. @returns {Promise<ScriptMcpDaemon>} Ready daemon. @throws {Error} EADDRINUSE or startup failure. */
    async start() {
        this.state = await loadConfig(this.options);
        // Budgets are process-wide: the shared validation code (library, workspace, values) reads them on every check.
        setBudgets(this.state.config.budgets);
        this.transfers = new TransferStore({ maxChars: budgets().transferBytes });
        this.scratch = new AgentScratch({ home: this.state.home, scriptsDirectory: () => this.library?.scriptsDirectory || null });
        await this.scratch.start();
        this.claims = new ClaimStore({ home: this.state.home, onChange: profileKey => this.broadcastClaims(profileKey) });
        await this.claims.load();
        this.digest = createHash('sha256').update(this.state.config.token).digest();
        this.wss = new WebSocketServer({ noServer: true, maxPayload: this.options.maxBytes, perMessageDeflate: false });
        try {
            for (const endpoint of this.state.config.listeners) {
                const server = createServer((req, res) => { void this.http(req, res, endpoint); });
                server.requestTimeout = 30000; server.headersTimeout = 10000; server.keepAliveTimeout = 3000; server.maxConnections = 128;
                server.on('upgrade', (req, socket, head) => this.upgrade(req, socket, head, endpoint));
                this.servers.push(server);
                await new Promise((resolve, reject) => { server.once('error', reject); server.listen(endpoint.port, endpoint.host, () => { server.off('error', reject); server.on('error', () => {}); resolve(); }); });
            }
            if (!this.library) { const { FileLibrary } = await import('./library.mjs'); this.library = new FileLibrary({ home: this.state.home, scanIntervalMs: this.options.scanIntervalMs }); }
            await this.library.start(); this.library.on('change', this.onLibraryChange); this.library.on('diagnostic', this.onLibraryDiagnostic); this.ready = true;
            this.heartbeat = setInterval(() => this.tick(), this.options.heartbeatMs); this.heartbeat.unref();
            return this;
        } catch (error) { await this.close(); throw error; }
    }
    /** Match a fixed-size bearer digest in constant time. @param {unknown} token Candidate. @returns {boolean} Authorized. */
    tokenMatches(token) { return typeof token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(token) && timingSafeEqual(createHash('sha256').update(token).digest(), this.digest); }
    /** Enforce literal Host and source-IP ACL on every HTTP/WebSocket path. @param {object} req HTTP request. @param {object} endpoint Config listener. @returns {boolean} Allowed origin of connection. */
    allowedNetwork(req, endpoint) {
        const ip = normalizeIp(req.socket.remoteAddress), local = normalizeIp(req.socket.localAddress);
        const host = endpoint.host === '0.0.0.0' || endpoint.host === '::' ? local : endpoint.host;
        return endpoint.allowedClients.includes(ip) && typeof req.headers.host === 'string' && req.headers.host.toLowerCase() === authority(host, endpoint.port).toLowerCase();
    }
    /** Write bounded JSON; no tokens/source appear in logs. @param {object} res HTTP response. @param {number} status Code. @param {object} value JSON. @returns {void} */
    json(res, status, value) {
        if (res.destroyed || res.writableEnded) return;
        let body = JSON.stringify(value);
        if (Buffer.byteLength(body) > this.options.maxBytes) { status = 413; body = JSON.stringify({ ok: false, error: { code: 'TOO_LARGE', message: 'Response exceeds the host payload limit.' } }); }
        res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(body);
    }
    /**
     * Write already-serialized JSON, so a long result is not stringified twice; the frame limit still applies.
     * @param {object} res HTTP response. @param {number} status Code. @param {string} body JSON text.
     * @returns {void}
     */
    jsonText(res, status, body) {
        if (res.destroyed || res.writableEnded) return;
        if (Buffer.byteLength(body) > this.options.maxBytes) { status = 413; body = JSON.stringify({ ok: false, error: { code: 'TOO_LARGE', message: 'Response exceeds the host payload limit; use a 0.10 client, which pulls long answers in parts.' } }); }
        res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(body);
    }
    /**
     * Optional caller identity header of HTTP MCP clients ({"id": ..., "label": ...} as JSON).
     * @param {object} req HTTP request.
     * @returns {object|null} Parsed header value, or null when absent or not JSON.
     */
    headerClient(req) {
        try { return JSON.parse(String(req.headers['x-scriptmcp-client'] || 'null')); } catch { return null; }
    }
    /** Read bounded JSON with a finite body deadline. @param {object} req Request. @returns {Promise<object>} Parsed body. @throws {BridgeError} Invalid/oversize/slow body. */
    readBody(req, limit = this.options.maxBytes) {
        return new Promise((resolve, reject) => {
            let bytes = 0; const chunks = [];
            const timer = setTimeout(() => finish(new BridgeError('TIMEOUT', 'Request body deadline exceeded.')), 5000);
            const finish = (error, value) => { clearTimeout(timer); req.removeListener('data', onData); req.removeListener('end', onEnd); req.removeListener('error', onError); if (error) { req.resume(); reject(error); } else resolve(value); };
            const onError = () => finish(new BridgeError('BAD_REQUEST', 'Incomplete request body.'));
            const onData = chunk => { bytes += chunk.length; if (bytes > limit) finish(new BridgeError('TOO_LARGE', 'Request exceeds the host payload limit.')); else chunks.push(chunk); };
            const onEnd = () => { try { finish(null, JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { finish(new BridgeError('BAD_REQUEST', 'Request body must be JSON.')); } };
            req.on('data', onData); req.once('end', onEnd); req.once('error', onError);
        });
    }
    /** Handle discovery, internal authenticated RPC, or standard Streamable HTTP MCP. @param {object} req Request. @param {object} res Response. @param {object} endpoint Listener. @returns {Promise<void>} Response sent. */
    async http(req, res, endpoint) {
        const deny = (status, code, message) => this.json(res, status, { ok: false, error: { code, message } });
        if (!this.allowedNetwork(req, endpoint)) return deny(403, 'FORBIDDEN', 'Host or client address is not allowed.');
        if (req.url === '/discovery') {
            const primary = this.state.config.listeners[0];
            if (endpoint.host !== primary.host || endpoint.port !== primary.port || !isLoopback(endpoint.host) || !isLoopback(normalizeIp(req.socket.remoteAddress)) || req.headers.origin !== EXTENSION_ORIGIN) return deny(403, 'FORBIDDEN', 'Discovery is reserved for the local ScriptMCP extension.');
            res.setHeader('Access-Control-Allow-Origin', EXTENSION_ORIGIN); res.setHeader('Vary', 'Origin');
            if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Max-Age': '0' }); res.end(); return; }
            if (req.method !== 'POST') return deny(405, 'METHOD_NOT_ALLOWED', 'Use POST.');
            if (!this.ready) return deny(503, 'HOST_STARTING', 'Host is starting.');
            return this.json(res, 200, { protocol: PROTOCOL, wsUrl: `ws://${authority(endpoint.host, endpoint.port)}/extension`, token: this.state.config.token });
        }
        // Native MCP/stdio clients do not send Origin. All website Origins are refused,
        // even with a leaked token; the extension uses its separate authenticated socket.
        if (req.headers.origin !== undefined || !this.tokenMatches(req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : null)) return deny(req.headers.origin !== undefined ? 403 : 401, 'UNAUTHORIZED', 'Authenticated non-browser client required.');
        if (req.url === '/admin/stop') {
            if (!isLoopback(endpoint.host) || !isLoopback(normalizeIp(req.socket.remoteAddress))) return deny(403, 'FORBIDDEN', 'Administrative stop requires a loopback listener and client.');
            if (req.method !== 'POST') return deny(405, 'METHOD_NOT_ALLOWED', 'Use POST.');
            res.once('finish', () => { setImmediate(() => { void this.close().catch(() => { process.stderr.write('ScriptMCP graceful shutdown failed.\n'); process.exitCode = 1; }); }); });
            return this.json(res, 200, { ok: true, result: { service: 'scriptmcp', stopping: true, daemonId: this.daemonId, home: this.state.home } });
        }
        if (!this.ready) return deny(503, 'HOST_STARTING', 'Host is starting.');
        if (!['/rpc', '/mcp', '/native/bootstrap'].includes(req.url)) return deny(404, 'NOT_FOUND', 'Unknown endpoint.');
        if (req.url === '/native/bootstrap' && (!isLoopback(endpoint.host) || !isLoopback(normalizeIp(req.socket.remoteAddress)))) return deny(403, 'FORBIDDEN', 'Native bootstrap requires an explicitly loopback-bound listener and local client.');
        if (req.method !== 'POST') return deny(405, 'METHOD_NOT_ALLOWED', 'This endpoint accepts POST; no SSE subscription is offered.');
        if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return deny(415, 'CONTENT_TYPE', 'Use application/json.');
        if (this.activeHttp >= this.options.maxHttp) return deny(429, 'BUSY', 'Too many concurrent requests.');
        this.activeHttp++;
        try {
            const ip = normalizeIp(req.socket.remoteAddress);
            // /mcp serves standard MCP clients that cannot use ScriptMCP's part protocol, so its single body may be as
            // large as one file budget; /rpc bodies stay small because 0.10 proxies upload long requests in parts.
            const body = await this.readBody(req, req.url === '/native/bootstrap' ? 4096 : req.url === '/mcp' ? Math.max(this.options.maxBytes, budgets().fileBytes) : this.options.maxBytes);
            if (req.url === '/native/bootstrap') {
                if (!record(body) || !keys(body, ['action', 'params']) || body.action !== 'bootstrap' || !record(body.params) || !keys(body.params, ['origin', 'extensionId'])) throw new BridgeError('BAD_REQUEST', 'Invalid native bootstrap envelope.');
                const token = this.nativeTickets.issue(body.params.origin, body.params.extensionId, authority(endpoint.host, endpoint.port));
                this.json(res, 200, { ok: true, result: { protocol: PROTOCOL, wsUrl: `ws://${authority(endpoint.host, endpoint.port)}/extension`, token } });
            } else if (req.url === '/rpc') {
                if (!record(body) || !keys(body, ['action', 'params', 'paramsTransfer', 'client']) || typeof body.action !== 'string' || !record(body.params ?? {}) || body.params !== undefined && body.paramsTransfer !== undefined) throw new BridgeError('BAD_REQUEST', 'Invalid RPC envelope.');
                const caller = callerFrom(body.client, ip);
                if (body.action === 'transfer.put' || body.action === 'transfer.get') {
                    // Parts carry tool payloads, so they obey the same MCP access switch as the tool call they belong to.
                    if (!this.state.config.enabled) throw new BridgeError('MCP_DISABLED', 'MCP access is disabled. Enable it in the ScriptMCP popup.');
                    this.json(res, 200, { ok: true, result: body.action === 'transfer.put' ? this.transfers.put(body.params ?? {}) : this.transfers.read(body.params ?? {}) });
                    return;
                }
                let params = body.params ?? {};
                if (body.paramsTransfer !== undefined) {
                    try { params = JSON.parse(this.transfers.take(body.paramsTransfer)); } catch (error) { if (error.code) throw error; throw new BridgeError('BAD_REQUEST', 'The uploaded request is not JSON.'); }
                    if (!record(params)) throw new BridgeError('BAD_REQUEST', 'The uploaded request must be a JSON object.');
                }
                const result = await this.request(body.action, params, undefined, caller), text = JSON.stringify(result);
                // A long answer goes out in parts only to a proxy that announced it can pull them; an older proxy gets
                // the single answer (bounded by the frame size as before).
                if (text.length > PART_CHARS && caller.features.includes('parts')) this.json(res, 200, { ok: true, transfer: this.transfers.offer(text) });
                else this.jsonText(res, 200, '{"ok":true,"result":' + text + '}');
            } else {
                const headerClient = this.headerClient(req);
                const caller = headerClient ? callerFrom(headerClient, ip) : { id: 'http:' + ip, label: 'HTTP client ' + ip, local: isLoopback(ip), features: [] };
                const mcp = createMcpServer({ start: async () => {}, connectionInfo: () => this.status(), request: (action, params) => this.request(action, params, undefined, caller) });
                const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
                const cleanup = () => { void mcp.close().catch(() => {}); };
                res.once('close', cleanup);
                try { await mcp.connect(transport); await transport.handleRequest(req, res, body); } catch (error) { cleanup(); throw error; }
            }
        } catch (error) { this.json(res, error.code === 'TOO_LARGE' ? 413 : 400, { ok: false, error: errorData(error) }); }
        finally { this.activeHttp--; }
    }
    /** Validate the browser connection before upgrading, then require its secret hello. @param {object} req Request. @param {object} socket Socket. @param {Buffer} head Initial bytes. @param {object} endpoint Listener. @returns {void} */
    upgrade(req, socket, head, endpoint) {
        const endpointKey = authority(endpoint.host, endpoint.port), origin = req.headers.origin;
        const firefox = isLoopback(endpoint.host) && isLoopback(normalizeIp(req.socket.remoteAddress)) && this.nativeTickets.enrolled(origin, endpointKey);
        if (!this.ready || this.closed || !this.allowedNetwork(req, endpoint) || req.url !== '/extension' || origin !== EXTENSION_ORIGIN && !firefox || this.peers.size >= this.options.maxProfiles) { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); return; }
        this.wss.handleUpgrade(req, socket, head, ws => {
            const peer = { ws, origin, endpoint: endpointKey, browser: firefox ? 'firefox' : 'chrome', authenticated: false, alive: true, pending: new Map(), inbound: new Set(), needsSync: false, syncedGeneration: null, syncError: null, syncPromise: null, lastSeen: Date.now() };
            this.peers.add(peer);
            peer.authTimer = setTimeout(() => ws.close(1008, 'Authentication timed out'), this.options.authTimeoutMs); peer.authTimer.unref();
            ws.on('message', (data, binary) => { void this.receive(peer, data, binary); });
            ws.on('close', () => this.detach(peer)); ws.on('error', () => { this.detach(peer); ws.terminate(); });
        });
    }
    /** Send one bounded wire envelope. @param {object} peer Profile socket. @param {object} value JSON. @returns {void} @throws {BridgeError} Closed or oversized. */
    send(peer, value) {
        const body = JSON.stringify(value);
        if (peer.ws.readyState !== WebSocket.OPEN) throw new BridgeError('DISCONNECTED', 'Profile disconnected.');
        // A 0.10+ extension reassembles parts, so a message of any length goes out in PART_CHARS slices, all queued in
        // one synchronous loop so parts of two messages never interleave on this socket. Older peers keep the old limit.
        if (body.length > PART_CHARS && peer.parts) {
            const envelopes = partEnvelopes(randomUUID(), body);
            for (const envelope of envelopes) peer.ws.send(JSON.stringify(envelope));
            return;
        }
        if (Buffer.byteLength(body) > this.options.maxBytes) throw new BridgeError('TOO_LARGE', 'Profile payload exceeds the limit.');
        peer.ws.send(body);
    }
    /** Parse/authenticate/correlate duplex messages without blocking the receive queue. @param {object} peer Socket state. @param {Buffer} data JSON bytes. @param {boolean} binary Binary flag. @returns {Promise<void>} Message processed. */
    async receive(peer, data, binary, reassembled = false) {
        try {
            if (binary) throw new BridgeError('PROTOCOL', 'JSON text required.'); const message = JSON.parse(data.toString());
            if (!record(message)) throw new BridgeError('PROTOCOL', 'Invalid message.');
            if (message.type === PART_TYPE) {
                // Parts are accepted only after authentication and never nest: a reassembled message is a whole envelope.
                if (!peer.authenticated || reassembled || !peer.parts || !keys(message, ['type', 'id', 'seq', 'total', 'data'])) throw new BridgeError('PROTOCOL', 'Invalid message part.');
                if (this.profiles.get(peer.key) !== peer) return;
                const text = peer.reassembler.add(message);
                if (text !== null) await this.receive(peer, text, false, true);
                return;
            }
            if (!peer.authenticated) {
                const extensionId = peer.browser === 'firefox' ? FIREFOX_EXTENSION_ID : EXTENSION_ID;
                if (!keys(message, ['type', 'protocol', 'token', 'extensionId', 'profileId', 'version']) || message.type !== 'hello' || message.protocol !== PROTOCOL || message.extensionId !== extensionId || typeof message.profileId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(message.profileId) || typeof message.version !== 'string' || !message.version.length || message.version.length > 64) throw new BridgeError('UNAUTHORIZED', 'Invalid hello.');
                const authenticated = peer.browser === 'firefox' ? this.nativeTickets.consume(message.token, peer.origin, extensionId, peer.endpoint) : this.tokenMatches(message.token);
                if (!authenticated) throw new BridgeError('UNAUTHORIZED', 'Invalid hello.');
                peer.key = peer.browser === 'firefox' ? 'firefox:' + message.profileId : message.profileId;
                clearTimeout(peer.authTimer); const prior = this.profiles.get(peer.key);
                if (prior) { this.detach(prior); prior.ws.close(1000, 'Profile reconnected'); }
                Object.assign(peer, { authenticated: true, profileId: message.profileId, extensionId: message.extensionId, version: message.version }); this.profiles.set(peer.key, peer);
                // 0.10+ extensions understand parts, budgets and claim messages; older ones get exactly the 0.9 protocol.
                peer.parts = versionAtLeast(message.version, '0.10.0');
                peer.reassembler = new Reassembler({ maxChars: budgets().transferBytes });
                this.send(peer, { type: 'ready', protocol: PROTOCOL, ...this.hostState(), ...(peer.parts ? { features: HOST_FEATURES, budgets: budgets() } : {}) });
                if (peer.parts) this.send(peer, { type: 'host.claims', claims: this.claims.forProfile(peer.key) });
                this.queueSync(peer); return;
            }
            if (this.profiles.get(peer.key) !== peer) return;
            peer.lastSeen = Date.now();
            if (message.type === 'pong' && keys(message, ['type'])) { peer.alive = true; return; }
            if (message.type === 'ping' && keys(message, ['type'])) { this.send(peer, { type: 'pong' }); return; }
            if (message.type === 'response') {
                if (!keys(message, ['type', 'id', 'ok', 'result', 'error']) || typeof message.id !== 'string' || typeof message.ok !== 'boolean') throw new BridgeError('PROTOCOL', 'Invalid response.');
                const pending = peer.pending.get(message.id); if (!pending) return; peer.pending.delete(message.id); clearTimeout(pending.timer);
                if (message.ok) pending.resolve(message.result); else pending.reject(new BridgeError(message.error?.code || 'PROFILE_ERROR', message.error?.message || 'Profile could not apply the request.', message.error?.details)); return;
            }
            if (message.type !== 'request' || !keys(message, ['type', 'id', 'action', 'params']) || typeof message.id !== 'string' || !message.id.length || message.id.length > 128 || typeof message.action !== 'string' || !record(message.params ?? {}) || peer.inbound.has(message.id)) throw new BridgeError('PROTOCOL', 'Invalid request.');
            if (peer.inbound.size >= 32) { this.send(peer, { type: 'response', id: message.id, ok: false, error: { code: 'BUSY', message: 'Profile has too many pending requests.' } }); return; }
            peer.inbound.add(message.id);
            try { const result = await this.request(message.action, message.params ?? {}, peer); this.send(peer, { type: 'response', id: message.id, ok: true, result }); }
            catch (error) { this.send(peer, { type: 'response', id: message.id, ok: false, error: errorData(error) }); }
            finally { peer.inbound.delete(message.id); }
        } catch { peer.ws.close(1008, 'Invalid protocol or authentication'); }
    }
    /** Call one profile with a deadline. @param {object} peer Profile. @param {string} action Action. @param {object} params Payload. @returns {Promise<object>} ACK/result. */
    profileRequest(peer, action, params, timeoutMs = this.options.requestTimeoutMs) {
        if (peer.pending.size >= 32) return Promise.reject(new BridgeError('BUSY', 'Profile request queue is full.'));
        return new Promise((resolve, reject) => { const id = randomUUID(); const timer = setTimeout(() => { peer.pending.delete(id); reject(new BridgeError(action.startsWith('browser.') ? 'TIMEOUT' : 'SYNC_TIMEOUT', action.startsWith('browser.') ? 'Profile did not respond before the deadline. Execution may continue; the request was not retried.' : 'Profile did not acknowledge synchronization.')); }, timeoutMs); timer.unref(); peer.pending.set(id, { resolve, reject, timer, action }); try { this.send(peer, { type: 'request', id, action, params }); } catch (error) { clearTimeout(timer); peer.pending.delete(id); reject(error); } });
    }
    /** Coalesce snapshots in order; batched writes have no single local context attribution.
     * @param {object} peer Profile. @param {string} [contextId] Value-write context.
     * @param {number} [generation] Observed durable generation. @returns {Promise<void>} Pump completion.
     */
    queueSync(peer, contextId, generation) {
        peer.needsSync = true; peer.nextContextId = contextId; peer.nextGeneration = generation; peer.syncChanges = (peer.syncChanges || 0) + 1;
        if (peer.syncPromise) return peer.syncPromise;
        peer.syncPromise = (async () => {
            while (peer.needsSync && this.profiles.get(peer.key) === peer && !this.closed) {
                peer.needsSync = false; const changeCount = peer.syncChanges, expectedGeneration = peer.nextGeneration;
                let attribution = peer.nextContextId; const snapshot = await this.library.snapshot();
                if (peer.syncChanges !== changeCount || snapshot.generation !== expectedGeneration || peer.syncedGeneration === null || snapshot.generation !== peer.syncedGeneration + 1) attribution = undefined;
                try { await this.profileRequest(peer, 'library.snapshot', { ...snapshot, ...this.hostState(), ...(attribution ? { contextId: attribution } : {}) }); peer.syncedGeneration = snapshot.generation; peer.syncError = null; }
                catch (error) { peer.syncError = errorData(error); }
            }
        })().catch(error => { peer.syncError = errorData(error); }).finally(() => { peer.syncPromise = null; if (peer.needsSync && this.profiles.get(peer.key) === peer && !this.closed) return this.queueSync(peer, peer.nextContextId, peer.nextGeneration); });
        return peer.syncPromise;
    }
    /**
     * Expose immutable diagnostic summaries, never the token.
     * @param {object} [caller] The asking client; its identity is echoed so a session can see how claims know it.
     * @returns {object} Status, including budgets, the agentscratch folder and the browser API capabilities.
     */
    status(caller) {
        return { service: 'scriptmcp', protocol: PROTOCOL, version: VERSION, automatic: true, browserApi: browserApiStatus(budgets()), nativeInput: this.inputPolicy.settings, budgets: budgets(), agentScratch: this.scratch?.root ?? null, daemonId: this.daemonId, pid: process.pid, home: this.state.home, enabled: this.state.config.enabled, ...this.library.status(), connected: this.profiles.size > 0, listeners: this.state.config.listeners.map(x => ({ ...x, mcpUrl: `http://${authority(x.host, x.port)}/mcp` })), profiles: [...this.profiles.values()].map(p => ({ profileId: p.profileId, browser: p.browser, extensionId: p.extensionId, version: p.version, connected: true, lastSeen: p.lastSeen, syncedGeneration: p.syncedGeneration, syncError: p.syncError })), ...(caller ? { client: { id: caller.id, label: caller.label } } : {}) };
    }
    /**
     * Send one profile's current claims to its 0.10+ extension (shown in the popup).
     * @param {string} profileKey Profile key whose claims changed.
     * @returns {void} Send failures detach the peer like any other send failure.
     */
    broadcastClaims(profileKey) {
        for (const peer of this.profiles.values()) {
            if (peer.key !== profileKey || !peer.parts) continue;
            try { this.send(peer, { type: 'host.claims', claims: this.claims.forProfile(profileKey) }); } catch { this.detach(peer); }
        }
    }
    /**
     * Offer a local file to one profile for reading in parts (evaluate's files and argsFile). The browser pulls part by
     * part, so neither the host nor the extension ever holds the whole file in one message.
     * @param {object} peer Exact profile that may read it. @param {{path: string, size: number}} file Checked file.
     * @returns {{id: string, total: number}} Transfer id and part count.
     */
    offerFile(peer, file) {
        const now = Date.now();
        for (const [id, transfer] of this.fileTransfers) if (transfer.expiresAt < now) this.fileTransfers.delete(id);
        const id = randomUUID(), total = Math.max(1, Math.ceil(file.size / FILE_PART_BYTES));
        this.fileTransfers.set(id, { peerKey: peer.key, path: file.path, size: file.size, total, expiresAt: now + 10 * 60000 });
        return { id, total };
    }
    /**
     * Serve one part of an offered file to the profile it was offered to.
     * @param {object} peer Requesting extension peer. @param {object} params {id, seq}.
     * @returns {Promise<{data: string, seq: number, total: number}>} The part as base64.
     * @throws {BridgeError} TRANSFER_NOT_FOUND (unknown, expired or another profile's) or VALIDATION_ERROR (bad seq).
     */
    async readFilePart(peer, params) {
        const transfer = record(params) && typeof params.id === 'string' ? this.fileTransfers.get(params.id) : undefined;
        if (!transfer || transfer.peerKey !== peer.key || transfer.expiresAt < Date.now()) throw new BridgeError('TRANSFER_NOT_FOUND', 'The file transfer is missing or expired.');
        if (!Number.isSafeInteger(params.seq) || params.seq < 0 || params.seq >= transfer.total) throw new BridgeError('VALIDATION_ERROR', 'Invalid file part number.');
        transfer.expiresAt = Date.now() + 10 * 60000;
        const offset = params.seq * FILE_PART_BYTES, length = Math.min(FILE_PART_BYTES, transfer.size - offset), buffer = Buffer.alloc(Math.max(0, length));
        const handle = await openFile(transfer.path, 'r');
        try { const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset); if (bytesRead !== buffer.length) throw new BridgeError('FILE_CHANGED', 'The file changed while it was being sent.'); }
        finally { await handle.close(); }
        return { data: buffer.toString('base64'), seq: params.seq, total: transfer.total };
    }
    /** UI-facing state names the actual editable source directory. @returns {object} Settings and bounded diagnostics. */
    hostState() { const state = this.library.status(); return { enabled: this.state.config.enabled, directory: state.scriptsDirectory || state.directory, errors: state.errors || [], warnings: state.warnings || [] }; }
    /** Broadcast settings/diagnostics without replacing any script buffer. @returns {void} */
    broadcastState() { const state = this.hostState(); for (const client of this.profiles.values()) { try { this.send(client, { type: 'host.state', ...state }); client.stateSignature = JSON.stringify(state); } catch { this.detach(client); } } }
    /**
     * Dispatch validated tools and privileged extension-only host actions.
     * @param {string} action Action. @param {object} params Payload. @param {object} [peer] Authenticated extension peer.
     * @param {object} [caller] Calling MCP/RPC client {id, label, local, features} (claims, jobs, result files).
     * @returns {Promise<object>} Result, or a summary {resultFile, bytes, sha256, preview} when it went to a file.
     * @throws {BridgeError} Disabled/invalid action, budget, path, claim or library failure.
     */
    async request(action, params = {}, peer, caller) {
        if (action === 'status' || action === 'connection') return this.status(caller);
        if (!peer && !this.state.config.enabled) throw new BridgeError('MCP_DISABLED', 'MCP access is disabled. Enable it in the ScriptMCP popup.');
        if (peer && BROWSER_ACTIONS.includes(action)) throw new BridgeError('FORBIDDEN', 'Direct browser tools are available only through authenticated MCP clients.');
        if (peer && action === 'transfer.read') return this.readFilePart(peer, params);
        if (action === 'profiles.list') return { profiles: this.status().profiles };
        if (action === 'scripts.openProblem') {
            // Resolve exclusively from current folder diagnostics. An unregistered, invalid file has no script ID.
            const problem = peer && record(params) && keys(params, ['path']) && typeof params.path === 'string'
                && this.library.status().errors.find(item => item.path === params.path && /\.js$/i.test(item.path));
            if (!problem) throw new BridgeError('FORBIDDEN', 'Select a current script error in the dashboard.');
            const path = ownedPath(this.library.scriptsDirectory, problem.path);
            await noLinks(path);
            if (!(await stat(path))?.isFile()) throw new BridgeError('NOT_FOUND', 'The file is no longer available. Refresh the library.');
            return this.openEditor({ filePath: path });
        }
        if (action === 'scripts.openEditor') {
            if (!peer || !record(params) || !keys(params, ['id']) || typeof params.id !== 'string') throw new BridgeError('FORBIDDEN', 'Only the extension can open a saved script in the local editor.');
            const { script } = await this.library.request('scripts.get', { id: params.id });
            const root = this.library.scriptsDirectory;
            if (!root || script?.deletedAt || typeof script?.filePath !== 'string' || !/\.js$/i.test(script.filePath)) throw new BridgeError('NOT_FOUND', 'This script has no active saved source file.');
            const name = relative(root, script.filePath).split(sep).join('/'), path = ownedPath(root, name);
            await noLinks(path);
            if (!(await stat(path))?.isFile()) throw new BridgeError('NOT_FOUND', 'The saved script file is no longer available.');
            return this.openEditor({ filePath: path });
        }
        if (['host.inputStatus', 'host.setInput', 'host.stopInput', 'host.decideInput'].includes(action)) {
            if (!peer?.authenticated || this.profiles.get(peer.key) !== peer || !record(params))
                throw new BridgeError('FORBIDDEN', 'Only a connected extension can manage native input.');
            const policy = this.inputPolicy;
            if (action === 'host.inputStatus') return policy.status(peer);
            if (action === 'host.decideInput') return policy.decide(peer, params);
            const stopping = action === 'host.stopInput';
            if (stopping) policy.stop();
            const save = this.settingsTail.then(async () => {
                if (this.profiles.get(peer.key) !== peer && !stopping) throw new BridgeError('DISCONNECTED','Profile disconnected.');
                if (!stopping && (params.revision !== policy.revision || !keys(params, ['revision', 'settings'])))
                    throw new BridgeError('CONFLICT', 'Native input settings changed. Review the latest settings first.');
                const next = stopping ? {...policy.settings, enabled:false} : inputPolicy(params.settings);
                if (next.enabled && !this.state.config.enabled) throw new BridgeError('MCP_DISABLED', 'Turn on MCP access first.');
                const revision = policy.revision;
                await saveConfig(this.state, { ...this.state.config, nativeInput: next });
                if (revision === policy.revision) policy.saved();
                return policy.status(peer);
            });
            this.settingsTail = save.catch(() => {});
            return save;
        }
        if (action === 'host.setEnabled') {
            if (!peer || !keys(params, ['enabled']) || typeof params.enabled !== 'boolean') throw new BridgeError('FORBIDDEN', 'Only the authenticated extension can change MCP access.');
            const save = this.settingsTail.then(async () => {
                const changed = this.state.config.enabled !== params.enabled;
                if (!params.enabled) this.inputPolicy.stop();
                const nativeInput = this.inputPolicy.settings;
                await saveConfig(this.state, { ...this.state.config, enabled: params.enabled, nativeInput });
                if (changed) {
                    this.browserAccessEpoch++;
                    for (const client of this.profiles.values()) for (const [id, pending] of client.pending) if (pending.action?.startsWith('browser.')) {
                        clearTimeout(pending.timer); client.pending.delete(id);
                        pending.reject(new BridgeError('MCP_DISABLED', 'MCP access changed while this request was pending. Already dispatched code may continue; no retry was made.'));
                    }
                }
                this.broadcastState(); return this.hostState();
            });
            this.settingsTail = save.catch(() => {}); return save;
        }
        if (action === 'library.snapshot') { if (!peer) throw new BridgeError('FORBIDDEN', 'Extension-only action.'); return this.library.snapshot(); }
        if (action === 'library.resync') {
            if (!peer?.authenticated || this.profiles.get(peer.key) !== peer || !record(params) || !keys(params, [])) throw new BridgeError('FORBIDDEN', 'Only the connected extension can request its own synchronization, without parameters.');
            // The requesting peer cannot select another profile or claim a
            // generation. Only the regular host snapshot/ACK pump records success.
            await this.queueSync(peer);
            if (this.profiles.get(peer.key) !== peer || this.closed) throw new BridgeError('DISCONNECTED', 'Profile disconnected during synchronization.');
            if (peer.syncError || peer.syncedGeneration === null) throw new BridgeError('SYNC_FAILED', 'The browser could not apply the host snapshot.', peer.syncError || undefined);
            return { syncedGeneration: peer.syncedGeneration };
        }
        if (action === 'library.adopt' || action === 'values.change' || action === 'scripts.restoreBackup') { if (!peer) throw new BridgeError('FORBIDDEN', 'Extension-only action.'); return this.toolRequest(action, params, peer, caller); }
        const definition = TOOL_DEFINITIONS.find(x => x.action === action);
        if (!definition) throw new BridgeError('UNKNOWN_ACTION', 'Unknown host action.');
        const parsed = definition.schema.safeParse(params);
        if (!parsed.success) throw new BridgeError('INVALID_PARAMS', 'Invalid action parameters: ' + parsed.error.issues.slice(0, 3).map(issue => (issue.path.join('.') || 'arguments') + ': ' + issue.message).join('; '));
        // resultFile/resultInline belong to every tool and are handled here, after the tool ran; the tool never sees them.
        const { resultFile, resultInline, ...rest } = parsed.data;
        const result = await this.toolRequest(action, await this.resolveInputs(action, rest), peer, caller);
        return peer ? result : this.deliver(definition, result, { resultFile, resultInline, caller });
    }
    /**
     * Read the *File inputs of library tools from agentscratch (or the scripts folder) into the fields the library
     * expects; browser tools resolve their own files in browser-api.mjs because those travel to the page in parts.
     * @param {string} action Tool action. @param {object} params Validated parameters.
     * @returns {Promise<object>} Parameters with sourceFile/valuesFile/backupFile replaced by their content.
     * @throws {BridgeError} PATH_NOT_ALLOWED, NOT_FOUND, BUDGET_EXCEEDED or VALIDATION_ERROR (bad UTF-8/JSON).
     */
    async resolveInputs(action, params) {
        const next = { ...params };
        if (next.sourceFile !== undefined) { next.source = await this.scratch.readText(next.sourceFile, 'sourceBytes', 'Script source'); delete next.sourceFile; }
        if (next.valuesFile !== undefined) { next.values = await this.readJsonFile(next.valuesFile, 'valuesBytes', 'The values file'); delete next.valuesFile; }
        if (next.backupFile !== undefined) { next.backup = await this.readJsonFile(next.backupFile, 'fileBytes', 'The backup file'); delete next.backupFile; }
        return next;
    }
    /**
     * Read and parse a JSON file from agentscratch (or the scripts folder).
     * @param {string} path Absolute path. @param {string} budget Budget name bounding its size. @param {string} what Message subject.
     * @returns {Promise<unknown>} Parsed JSON.
     * @throws {BridgeError} PATH_NOT_ALLOWED, NOT_FOUND, BUDGET_EXCEEDED, or VALIDATION_ERROR for invalid UTF-8/JSON.
     */
    async readJsonFile(path, budget, what) {
        const text = await this.scratch.readText(path, budget, what);
        try { return JSON.parse(text); } catch { throw new BridgeError('VALIDATION_ERROR', `${what} is not valid JSON: ${path}`); }
    }
    /**
     * Hand a tool result back: inline, or written to resultFile, or written to agentscratch/results automatically when
     * it is larger than budgets.inlineResultBytes (a huge answer helps no model and would be cut by MCP clients).
     * @param {object} definition Tool definition (spill:false keeps results inline, e.g. screenshots with an image).
     * @param {object} result Complete result. @param {object} options {resultFile, resultInline, caller}.
     * @returns {Promise<object>} The result, or {ok?, resultFile, bytes, sha256, spilled?, preview}.
     * @throws {BridgeError} PATH_NOT_ALLOWED or BUDGET_EXCEEDED when the file cannot be written.
     */
    async deliver(definition, result, { resultFile, resultInline, caller }) {
        if (definition.spill === false && resultFile === undefined) return result;
        const text = JSON.stringify(result);
        const automatic = resultFile === undefined && !resultInline && caller?.local !== false && Buffer.byteLength(text) > budgets().inlineResultBytes;
        if (resultFile === undefined && !automatic) return result;
        const written = await this.scratch.write(resultFile ?? this.scratch.newPath('results', definition.name, 'json'), text);
        return { ...(typeof result?.ok === 'boolean' ? { ok: result.ok } : {}), resultFile: written.path, bytes: written.bytes, sha256: written.sha256, ...(automatic ? { spilled: true } : {}), preview: previewJson(result) };
    }
    /**
     * Run one validated tool action (or an extension-only library action).
     * @param {string} action Action. @param {object} params Validated, resolved parameters.
     * @param {object} [peer] Extension peer. @param {object} [caller] MCP/RPC caller.
     * @returns {Promise<object>} Tool result.
     * @throws {BridgeError} Browser, profile or library failure.
     */
    async toolRequest(action, params, peer, caller) {
        if (BROWSER_ACTIONS.includes(action)) return browserRequest(this, action, params, caller);
        if (action === 'logs.list' || action === 'executions.list') {
            const profiles = selectProfiles(this, params), { profileId, browser, ...filter } = params;
            const responses = await Promise.allSettled(profiles.map(async client => ({ profileId: client.profileId, browser: client.browser, result: await this.profileRequest(client, action, filter) })));
            return { profiles: responses.map((item, index) => item.status === 'fulfilled' ? item.value : { profileId: profiles[index].profileId, browser: profiles[index].browser, error: errorData(item.reason) }) };
        }
        const result = await this.library.request(action, params, peer ? { contextId: params.contextId } : undefined);
        await Promise.all([...this.profiles.values()].map(client => client.syncPromise).filter(Boolean));
        const mutating = action === 'values.change' || action === 'library.adopt' || action === 'scripts.restoreBackup' || TOOL_DEFINITIONS.some(x => x.action === action && !x.readOnly);
        return mutating ? { ...result, synchronization: { generation: this.library.status().generation, profiles: this.status().profiles.map(({ profileId, browser, syncedGeneration, syncError }) => ({ profileId, browser, syncedGeneration, syncError })) } } : result;
    }
    /** Fail only this profile's requests and remove it if still current. @param {object} peer Profile. @returns {void} */
    detach(peer) { this.inputPolicy.interrupt(peer); clearTimeout(peer.authTimer); peer.reassembler?.clear(); this.peers.delete(peer); if (this.profiles.get(peer.key) === peer) this.profiles.delete(peer.key); for (const pending of peer.pending.values()) { clearTimeout(pending.timer); pending.reject(new BridgeError('DISCONNECTED', 'Profile disconnected.')); } peer.pending.clear(); }
    /** Application heartbeats keep the extension worker responsive and detect dead peers. @returns {void} */
    tick() {
        const state = this.hostState(), signature = JSON.stringify(state);
        for (const peer of this.profiles.values()) {
            if (!peer.alive) { peer.ws.terminate(); this.detach(peer); }
            else { peer.alive = false; try { if (peer.stateSignature !== signature) { this.send(peer, { type: 'host.state', ...state }); peer.stateSignature = signature; } this.send(peer, { type: 'ping' }); } catch { this.detach(peer); } }
        }
    }
    /** Reject new work, drain accepted library/settings work and replies, then release listeners. @returns {Promise<void>} Closed. */
    async close() {
        if (this.closePromise) return this.closePromise;
        this.closed = true; this.ready = false; clearInterval(this.heartbeat); this.nativeTickets.clear(); this.scratch?.stop();
        this.closePromise = (async () => {
            for (const peer of this.peers) { this.detach(peer); peer.ws.terminate(); }
            this.library?.off('change', this.onLibraryChange); this.library?.off('diagnostic', this.onLibraryDiagnostic);
            try {
                await closeNativeDriver(this);
                this.inputPolicy.interrupt(); await this.settingsTail; await this.library?.close();
                // Claim changes are saved without waiting (claims.json); let the last one reach the disk before exit.
                // `saving` never rejects: ClaimStore.save swallows write failures and keeps claims in memory.
                await this.claims?.saving;
                const deadline = Date.now() + 6000;
                while (this.activeHttp > 0 && Date.now() < deadline) await pause(10);
            } finally {
                await Promise.all(this.servers.map(server => new Promise(resolve => { server.closeAllConnections(); if (!server.listening) return resolve(); server.close(resolve); })));
                this.wss?.close();
            }
        })(); return this.closePromise;
    }
}
/** Start an owned daemon for embedding/tests. @param {object} [options] Constructor options. @returns {Promise<ScriptMcpDaemon>} Ready host. */
export async function startDaemon(options = {}) { return new ScriptMcpDaemon(options).start(); }

/** Foreground CLI, initialization/diagnostics or authenticated local stop. @returns {Promise<void>} Command or daemon lifetime. */
export async function main() {
    const args = process.argv.slice(2); if (args.some(x => !['--init', '--status', '--stop'].includes(x)) || args.length > 1) throw new BridgeError('USAGE', 'Use daemon.mjs [--init|--status|--stop].');
    const state = await loadConfig();
    if (args[0] === '--init') { process.stdout.write(JSON.stringify({ home: state.home, directory: state.home, configPath: state.path, listeners: state.config.listeners, enabled: state.config.enabled }) + '\n'); return; }
    if (args[0] === '--status') { process.stdout.write(JSON.stringify(await callHost(state, 'status', {}, 1500)) + '\n'); return; }
    if (args[0] === '--stop') { process.stdout.write(JSON.stringify(await stopHost(state, 10000)) + '\n'); return; }
    let daemon;
    try { daemon = await startDaemon({ home: state.home }); }
    catch (error) {
        if (error.code !== 'EADDRINUSE') throw error;
        for (let attempt = 0; attempt < 40; attempt++) { try { const status = await callHost(state, 'status', {}, 1000); if (status.service === 'scriptmcp' && status.protocol === PROTOCOL && status.home === state.home) return; throw new BridgeError('HOST_MISMATCH', 'Listener is occupied by another service.'); } catch (probeError) { if (!['HOST_STARTING', 'ECONNRESET', 'ECONNREFUSED', 'TIMEOUT'].includes(probeError.code)) throw probeError; await pause(100); } }
        throw new BridgeError('HOST_START_FAILED', 'Another host owns the listener but did not become ready.');
    }
    process.stdout.write(`ScriptMCP host ready (${daemon.daemonId}).\n`);
    const close = () => { void daemon.close().catch(() => { process.exitCode = 1; }); }; process.once('SIGINT', close); process.once('SIGTERM', close);
}
// Real paths on both sides: the logon task may start this file through a junction to the checkout, and a plain
// import.meta.url/argv[1] comparison would then skip main() and exit 0 with no host and no error.
if (isEntryPoint(import.meta.url)) main().catch(error => { process.stderr.write(`ScriptMCP host failed (${error.code || 'STARTUP_ERROR'}).\n`); process.exitCode = 1; });
