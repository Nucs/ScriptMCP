/**
 * Authenticated loopback bridge from the MCP process to the ScriptMCP extension.
 * This module never launches a browser, persists scripts, or logs pairing secrets.
 * Node 22+, with the pinned `ws` dependency, is required.
 */
import { createServer } from 'node:http';
import { randomBytes, randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';

const ORIGIN_PATTERN = /^chrome-extension:\/\/([a-p]{32})$/;
const PROTOCOL = 1;

/** A wire/application failure whose code survives the MCP response boundary. */
export class BridgeError extends Error {
    /**
     * Preserve a safe error code, explanation and optional JSON details.
     * @param {string} code Stable machine-readable code.
     * @param {string} message Human-readable explanation.
     * @param {unknown} [details] Optional JSON data from the application.
     * @returns {BridgeError} The constructed error.
     */
    constructor(code, message, details) {
        super(message);
        this.name = 'BridgeError';
        this.code = code;
        if (details !== undefined) this.details = details;
    }
}

/**
 * Recognize a JSON object rather than null or an array.
 * @param {unknown} value Candidate value.
 * @returns {boolean} Whether the value is an object record.
 */
function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Reject extra envelope fields without interpreting their values.
 * @param {object} value Parsed message object.
 * @param {string[]} allowed Allowed field names.
 * @returns {boolean} Whether all own fields are allowed.
 */
function onlyKeys(value, allowed) {
    return Object.keys(value).every(key => allowed.includes(key));
}

/**
 * Compare fixed-size token digests using the platform constant-time primitive.
 * @param {string} candidate Untrusted token.
 * @param {Buffer} expectedDigest SHA-256 digest of the server token.
 * @returns {boolean} Whether the token matches.
 */
function matchesToken(candidate, expectedDigest) {
    if (typeof candidate !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(candidate)) return false;
    return timingSafeEqual(createHash('sha256').update(candidate).digest(), expectedDigest);
}

/** One authenticated extension connection with bounded requests and reconnect support. */
export class WebSocketBridge {
    /**
     * Configure bounded lifetimes; defaults are the production protocol limits.
     * @param {object} [options] Timing/queue limits, overridable for local tests.
     * @param {number} [options.authTimeoutMs=5000] Maximum time to send hello.
     * @param {number} [options.requestTimeoutMs=30000] Maximum request wait.
     * @param {number} [options.heartbeatIntervalMs=15000] JSON ping cadence.
     * @param {number} [options.maxPending=128] Maximum outstanding requests.
     * @param {number} [options.maxPayloadBytes=33554432] Maximum inbound/outbound UTF-8 JSON size (32 MiB).
     * @throws {TypeError} If a limit is not a positive safe integer.
     */
    constructor(options = {}) {
        this.options = {
            authTimeoutMs: 5000,
            requestTimeoutMs: 30000,
            heartbeatIntervalMs: 15000,
            maxPending: 128,
            maxPayloadBytes: 32 * 1024 * 1024,
            ...options
        };
        for (const value of Object.values(this.options)) {
            if (!Number.isSafeInteger(value) || value < 1) throw new TypeError('Bridge limits must be positive integers');
        }
        this.token = randomBytes(32).toString('base64url');
        this.tokenDigest = createHash('sha256').update(this.token).digest();
        this.pending = new Map();
        this.active = null;
        this.http = null;
        this.wss = null;
        this.port = null;
        this.startPromise = null;
        this.closePromise = null;
        this.closed = false;
        this.heartbeat = null;
    }

    /**
     * Listen on a random IPv4 loopback port, never a wildcard address.
     * @returns {Promise<object>} Current pairing information.
     * @throws {BridgeError|Error} If closed or the listener cannot start.
     */
    async start() {
        if (this.closed) throw new BridgeError('CLOSED', 'The bridge is closed.');
        if (this.startPromise) return this.startPromise;
        this.startPromise = new Promise((resolve, reject) => {
            this.http = createServer((_request, response) => {
                response.writeHead(404, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
                response.end('Not found');
            });
            this.wss = new WebSocketServer({ noServer: true, maxPayload: this.options.maxPayloadBytes, perMessageDeflate: false });
            this.http.on('upgrade', (request, socket, head) => {
                const origin = request.headers.origin;
                const match = typeof origin === 'string' && ORIGIN_PATTERN.exec(origin);
                if (this.closed || request.url !== '/scriptmcp' || !match || this.wss.clients.size >= 16) {
                    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
                    return;
                }
                this.wss.handleUpgrade(request, socket, head, ws => this.accept(ws, match[1]));
            });
            this.http.once('error', reject);
            this.http.listen(0, '127.0.0.1', () => {
                this.port = this.http.address().port;
                this.heartbeat = setInterval(() => this.tick(), this.options.heartbeatIntervalMs);
                this.heartbeat.unref();
                resolve(this.connectionInfo());
            });
        });
        return this.startPromise;
    }

    /**
     * Return pairing data only when explicitly requested; never log this result.
     * @returns {{code:string|null,port:number|null,connected:boolean,protocol:number,extensionId:string|null,version:string|null,pending:number}}
     */
    connectionInfo() {
        return {
            code: this.port === null || this.closed ? null : `scriptmcp://127.0.0.1:${this.port}/${this.token}`,
            port: this.port,
            connected: Boolean(this.active && this.active.ws.readyState === WebSocket.OPEN),
            protocol: PROTOCOL,
            extensionId: this.active?.extensionId ?? null,
            version: this.active?.version ?? null,
            pending: this.pending.size
        };
    }

    /**
     * Authenticate a candidate socket before it can replace the active connection.
     * @param {WebSocket} ws Candidate socket.
     * @param {string} originId Extension ID captured from the validated Origin.
     * @returns {void}
     */
    accept(ws, originId) {
        const client = { ws, originId, authenticated: false, alive: true, authTimer: null };
        client.authTimer = setTimeout(() => ws.close(1008, 'Authentication timed out'), this.options.authTimeoutMs);
        client.authTimer.unref();
        ws.on('message', (data, binary) => this.receive(client, data, binary));
        ws.on('close', () => {
            clearTimeout(client.authTimer);
            this.detach(client, new BridgeError('DISCONNECTED', 'The extension disconnected.'));
        });
        ws.on('error', () => {
            clearTimeout(client.authTimer);
            this.detach(client, new BridgeError('DISCONNECTED', 'The extension connection failed.'));
            ws.terminate();
        });
    }

    /**
     * Parse strict protocol envelopes, correlate responses and ignore stale sockets.
     * @param {object} client Socket state created by accept.
     * @param {Buffer} data Message bytes.
     * @param {boolean} binary Whether the peer sent a binary frame.
     * @returns {void}
     */
    receive(client, data, binary) {
        if (this.closed || client.ws.readyState !== WebSocket.OPEN) return;
        if (client.authenticated && this.active !== client) return;
        let message;
        try {
            if (binary) throw new Error('binary');
            message = JSON.parse(data.toString());
            if (!isRecord(message)) throw new Error('record');
        } catch {
            this.failProtocol(client);
            return;
        }
        if (!client.authenticated) {
            const valid = onlyKeys(message, ['type', 'protocol', 'token', 'extensionId', 'version']) &&
                message.type === 'hello' && message.protocol === PROTOCOL &&
                message.extensionId === client.originId && typeof message.version === 'string' &&
                message.version.length > 0 && message.version.length <= 64 &&
                matchesToken(message.token, this.tokenDigest);
            if (!valid) {
                client.ws.close(1008, 'Authentication failed');
                return;
            }
            clearTimeout(client.authTimer);
            const previous = this.active;
            if (previous) {
                this.detach(previous, new BridgeError('CONNECTION_REPLACED', 'A new extension connection replaced the previous connection.'));
                previous.ws.close(1000, 'Connection replaced');
            }
            client.authenticated = true;
            client.extensionId = message.extensionId;
            client.version = message.version;
            this.active = client;
            this.send(client, { type: 'ready', protocol: PROTOCOL });
            return;
        }
        if (message.type === 'pong' && onlyKeys(message, ['type'])) {
            client.alive = true;
            return;
        }
        if (message.type === 'ping' && onlyKeys(message, ['type'])) {
            this.send(client, { type: 'pong' });
            return;
        }
        const common = message.type === 'response' && typeof message.id === 'string' &&
            message.id.length <= 128 && typeof message.ok === 'boolean';
        const success = common && message.ok && onlyKeys(message, ['type', 'id', 'ok', 'result']) && isRecord(message.result);
        const failure = common && !message.ok && onlyKeys(message, ['type', 'id', 'ok', 'error']) &&
            isRecord(message.error) && onlyKeys(message.error, ['code', 'message', 'details']) &&
            typeof message.error.code === 'string' && message.error.code.length > 0 && message.error.code.length <= 128 &&
            typeof message.error.message === 'string' && message.error.message.length <= 8192;
        if (!success && !failure) {
            this.failProtocol(client);
            return;
        }
        const pending = this.pending.get(message.id);
        // Timed-out or stale responses cannot settle another request.
        if (!pending || pending.client !== client) return;
        clearTimeout(pending.timer);
        this.pending.delete(message.id);
        if (message.ok) pending.resolve(message.result);
        else pending.reject(new BridgeError(message.error.code, message.error.message, message.error.details));
    }

    /**
     * Close a malformed peer and reject its outstanding requests.
     * @param {object} client Faulting socket state.
     * @returns {void}
     */
    failProtocol(client) {
        clearTimeout(client.authTimer);
        this.detach(client, new BridgeError('PROTOCOL_ERROR', 'The extension sent an invalid protocol message.'));
        client.ws.close(1008, 'Invalid protocol message');
    }

    /**
     * Send application heartbeat traffic so the extension worker receives onmessage activity.
     * @returns {void}
     */
    tick() {
        const client = this.active;
        if (!client) return;
        if (!client.alive) {
            this.detach(client, new BridgeError('DISCONNECTED', 'The extension heartbeat timed out.'));
            client.ws.terminate();
            return;
        }
        client.alive = false;
        this.send(client, { type: 'ping' });
    }

    /**
     * Serialize a server envelope and turn transport errors into request failures.
     * @param {object} client Authenticated socket state.
     * @param {object} message Protocol envelope without circular data.
     * @returns {void}
     */
    send(client, message) {
        client.ws.send(JSON.stringify(message), error => {
            if (!error) return;
            this.detach(client, new BridgeError('DISCONNECTED', 'The extension connection could not send a message.'));
            client.ws.terminate();
        });
    }

    /**
     * Reject pending requests belonging to a lost socket without touching its successor.
     * @param {object} client Socket state to retire.
     * @param {BridgeError} error Reason supplied to affected callers.
     * @returns {void}
     */
    detach(client, error) {
        if (this.active === client) this.active = null;
        for (const [id, pending] of this.pending) {
            if (pending.client !== client) continue;
            clearTimeout(pending.timer);
            this.pending.delete(id);
            pending.reject(error);
        }
    }

    /**
     * Send a correlated application request with bounded time and queue capacity.
     * @param {string} action Extension action name.
     * @param {object} [params={}] JSON request parameters.
     * @returns {Promise<object>} Exact extension result object.
     * @throws {BridgeError} On unavailable connection, invalid input, saturation, timeout or application failure.
     */
    async request(action, params = {}) {
        const client = this.active;
        if (this.closed) throw new BridgeError('CLOSED', 'The bridge is closed.');
        if (!client || client.ws.readyState !== WebSocket.OPEN) throw new BridgeError('NOT_CONNECTED', 'Connect the ScriptMCP extension using scriptmcp_connection first.');
        if (typeof action !== 'string' || !action || action.length > 128 || !isRecord(params)) throw new BridgeError('INVALID_REQUEST', 'Action and parameters are invalid.');
        if (this.pending.size >= this.options.maxPending) throw new BridgeError('BUSY', 'The bridge has too many pending requests.');
        const id = randomUUID();
        let message;
        try {
            message = JSON.stringify({ type: 'request', id, action, params });
            if (Buffer.byteLength(message) > this.options.maxPayloadBytes) throw new Error('size');
        } catch {
            throw new BridgeError('INVALID_REQUEST', 'Request parameters must fit in a JSON message.');
        }
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new BridgeError('REQUEST_TIMEOUT', 'The extension did not answer before the request deadline. The operation may still have completed.'));
            }, this.options.requestTimeoutMs);
            timer.unref();
            this.pending.set(id, { client, resolve, reject, timer });
            client.ws.send(message, error => {
                if (!error) return;
                this.detach(client, new BridgeError('DISCONNECTED', 'The extension connection could not send a request.'));
                client.ws.terminate();
            });
        });
    }

    /**
     * Stop listeners, candidates and active sockets; release all pending promises.
     * @returns {Promise<void>} Resolves when both server listeners are closed.
     */
    async close() {
        if (this.closePromise) return this.closePromise;
        this.closed = true;
        clearInterval(this.heartbeat);
        if (this.active) this.detach(this.active, new BridgeError('CLOSED', 'The bridge is closed.'));
        this.closePromise = (async () => {
            if (this.startPromise) await this.startPromise.catch(() => {});
            // Start can complete concurrently with close; stop its newly created timer too.
            clearInterval(this.heartbeat);
            const waits = [];
            if (this.wss) {
                for (const ws of this.wss.clients) ws.terminate();
                waits.push(new Promise(resolve => this.wss.close(() => resolve())));
            }
            if (this.http) {
                this.http.closeAllConnections();
                waits.push(new Promise(resolve => this.http.close(() => resolve())));
            }
            await Promise.all(waits);
        })();
        return this.closePromise;
    }
}
