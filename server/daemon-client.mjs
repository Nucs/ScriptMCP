/** Authenticated client of the persistent host; closing a stdio proxy leaves the host running. */
import { request as httpRequest } from 'node:http';
import { spawn } from 'node:child_process';
import { openSync, closeSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { loadConfig, clientEndpoint, authority, isLoopback, PROTOCOL } from './config.mjs';
import { BridgeError } from './bridge.mjs';
import { randomUUID } from 'node:crypto';
import { PART_CHARS, splitText } from '../extension/lib/transfer.js';
/** Largest single HTTP body either way; longer requests and answers travel as parts (transfer.js). */
const MAX_BYTES = 32 * 1024 * 1024;
/** @param {number} ms Delay. @returns {Promise<void>} Resolves after ms. */
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Map Codex's per-call thread or a CLI environment ID to the same owner across proxy restarts.
 * @param {unknown} id Client thread ID. @returns {object|null} A namespaced caller, or null on invalid input.
 */
function codexIdentity(id) {
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(id)) return null;
    return { id: 'codex:' + id, label: 'Codex ' + id.slice(-8), features: ['parts'] };
}

/**
 * Process fallback for shell clients and calls without thread metadata. An anonymous process gets a fresh ID
 * rather than sharing a claim with every client on the machine.
 * @param {object} [env=process.env] Environment.
 * @returns {{id: string, label: string, features: string[]}} Identity sent with every RPC call.
 */
export function clientIdentity(env = process.env) {
    const session = env.CLAUDE_CODE_SESSION_ID;
    if (typeof session === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(session)) return { id: 'claude:' + session, label: 'session ' + session.slice(0, 8), features: ['parts'] };
    const codex = codexIdentity(env.CODEX_THREAD_ID) ?? codexIdentity(env.CODEX_SESSION_ID);
    if (codex) return codex;
    const id = randomUUID();
    return { id: 'proc:' + id, label: 'client ' + id.slice(0, 8), features: ['parts'] };
}
/** The identity of this proxy process (computed once: claims must not change owner mid-session). */
export const CLIENT = clientIdentity();

/**
 * How long to wait for one action: browser calls that wait in the page get their own wait plus a margin, others 35 s.
 * @param {string} action Host action. @param {object} [params] Tool arguments (waitMs/timeoutMs are read).
 * @returns {number} Milliseconds.
 */
export function requestTimeout(action, params = {}) {
    if (action === 'browser.interact') return 90000;
    const wait = Number(params?.waitMs ?? params?.timeoutMs);
    if (action.startsWith('browser.') && Number.isFinite(wait) && wait > 0) return Math.min(wait, 300000) + 30000;
    if (action.startsWith('browser.')) return 90000;
    return 35000;
}

/**
 * One HTTP POST of a prepared envelope; the parsed JSON body is returned whatever its ok flag.
 * @param {object} state Loaded config. @param {object} envelope JSON envelope. @param {number} timeoutMs Deadline. @param {string} path Endpoint.
 * @returns {Promise<object>} Parsed reply {ok, result?|transfer?|error?}.
 * @throws {BridgeError} TOO_LARGE, TIMEOUT or a socket error.
 */
function post(state, envelope, timeoutMs, path) {
    const endpoint = clientEndpoint(state.config), body = Buffer.from(JSON.stringify(envelope));
    if (body.length > MAX_BYTES) return Promise.reject(new BridgeError('TOO_LARGE', 'Request exceeds the host payload limit.'));
    return new Promise((resolve, reject) => {
        const req = httpRequest(`http://${authority(endpoint.host, endpoint.port)}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${state.config.token}`, 'Content-Type': 'application/json', 'Content-Length': body.length } }, res => {
            let bytes = 0; const chunks = [];
            res.on('data', chunk => { bytes += chunk.length; if (bytes > MAX_BYTES) { res.destroy(); reject(new BridgeError('TOO_LARGE', 'Host response exceeds the payload limit.')); } else chunks.push(chunk); });
            res.on('error', reject);
            res.on('end', () => { try { const value = JSON.parse(Buffer.concat(chunks).toString('utf8')); value.statusCode = res.statusCode; resolve(value); } catch (error) { reject(error); } });
        });
        const deadline = setTimeout(() => req.destroy(new BridgeError('TIMEOUT', 'Host request timed out; a mutation may have completed. Read current state before retrying.')), timeoutMs);
        req.once('close', () => clearTimeout(deadline));
        req.on('error', reject); req.end(body);
    });
}

/**
 * Turn a reply into its result or a thrown BridgeError.
 * @param {object} value Parsed reply. @returns {unknown} value.result.
 * @throws {BridgeError} The host's error.
 */
function unwrap(value) {
    if (!value.ok) throw new BridgeError(value.error?.code || `HTTP_${value.statusCode}`, value.error?.message || 'The host refused the request.', value.error?.details);
    return value.result;
}

/** How long a client keeps speaking the 0.9 envelope to a host that refused the 0.10 one before it tries 0.10 again. */
const LEGACY_RECHECK_MS = 60000;

/**
 * Whether a reply is a host older than 0.10 refusing the 0.10 envelope. Up to 0.9.0 the host accepted exactly
 * `{action, params}` and answered any other key (here `client`) with this refusal before it looked at the action, so
 * nothing ran and the same call can be sent again in the old shape. Measured 2026-12-16: without this, every 0.10
 * proxy, `daemon.mjs --status` and `--stop` failed against the running 0.9 host ("ScriptMCP startup failed
 * (BAD_REQUEST)" in every Claude session whose proxy restarted, and install-host.ps1 could not stop the old host).
 * A 0.10 host gives the same answer only to a truly malformed envelope, which the old shape cannot fix either: the
 * resend then fails the same way and that error surfaces.
 * @param {object} reply Parsed reply from post().
 * @returns {boolean} True for the 0.9 refusal of an unknown envelope key.
 */
function legacyRefusal(reply) {
    return reply?.ok === false && reply.error?.code === 'BAD_REQUEST' && reply.error?.message === 'Invalid RPC envelope.';
}

/**
 * Send one call in the 0.9 envelope `{action, params}`: no caller identity (the host then sees an anonymous local
 * caller), no parts (one HTTP body of at most 32 MiB, as 0.9 had). Remembers the old host for LEGACY_RECHECK_MS.
 * @param {object} state Loaded config; gets `legacyUntil`. @param {string} action Action. @param {object} params Payload.
 * @param {number} timeoutMs Deadline. @param {string} path Endpoint.
 * @returns {Promise<unknown>} The result.
 * @throws {BridgeError} TOO_LARGE for a call over one body, the host's error, TIMEOUT or a socket error.
 */
async function legacyCall(state, action, params, timeoutMs, path) {
    state.legacyUntil = Date.now() + LEGACY_RECHECK_MS;
    return unwrap(await post(state, { action, params }, timeoutMs, path));
}

/**
 * Bounded authenticated RPC with no redirects/replays. Requests longer than one part are uploaded in parts first and
 * answers longer than one part are pulled in parts, so neither direction has a size limit beyond the host's budgets.
 * A host older than 0.10 (it refuses the `client` field and knows no parts) is answered in its own 0.9 envelope:
 * the refused call is sent again in that shape (safe: the refusal comes before any work), and later calls keep that
 * shape for a minute before the 0.10 envelope is tried again, so a host restarted on newer code is picked up.
 * @param {object} state Loaded config (callHost keeps `legacyUntil` on it). @param {string} action Action.
 * @param {object} params Payload.
 * @param {number} [timeoutMs] Deadline of the call itself (parts each get 35 s). @param {string} [path='/rpc'] Endpoint.
 * @param {object} [client=CLIENT] Caller identity sent to the host.
 * @returns {Promise<object>} Result.
 * @throws {Error} Transport/application failure; a timeout may hide a completed mutation; TOO_LARGE for a call over
 * 32 MiB to a 0.9 host.
 */
export async function callHost(state, action, params = {}, timeoutMs = 35000, path = '/rpc', client = CLIENT) {
    if (path !== '/rpc') return unwrap(await post(state, { action, params }, timeoutMs, path));
    if (state.legacyUntil > Date.now()) return legacyCall(state, action, params, timeoutMs, path);
    const text = JSON.stringify(params);
    let envelope = { action, params, client };
    if (text.length > PART_CHARS) {
        const id = randomUUID(), parts = splitText(text);
        // Parts go one after another: the host keeps them in memory against its transfer budget until the call names them.
        for (let seq = 0; seq < parts.length; seq++) {
            const put = await post(state, { action: 'transfer.put', params: { id, seq, total: parts.length, data: parts[seq] }, client }, 35000, path);
            // A 0.9 host refuses the first part's envelope: nothing was stored, so the whole call goes in the old shape.
            if (seq === 0 && legacyRefusal(put)) return legacyCall(state, action, params, timeoutMs, path);
            unwrap(put);
        }
        envelope = { action, paramsTransfer: id, client };
    }
    const reply = await post(state, envelope, timeoutMs, path);
    if (legacyRefusal(reply)) return legacyCall(state, action, params, timeoutMs, path);
    delete state.legacyUntil;
    if (!reply.ok || !reply.transfer) return unwrap(reply);
    const { id, total } = reply.transfer, pieces = [];
    for (let seq = 0; seq < total; seq++) pieces.push(unwrap(await post(state, { action: 'transfer.get', params: { id, seq }, client }, 35000, path)).data);
    return JSON.parse(pieces.join(''));
}
/** Stop only an authenticated host on an explicitly loopback listener, then wait for its port to close.
 * No daemon is started and no PID is killed. @param {object} state Loaded configuration.
 * @param {number} [timeoutMs=10000] Overall deadline. @returns {Promise<object>} Non-secret outcome.
 * @throws {BridgeError} Authentication, wrong host, replacement host or stop deadline.
 */
export async function stopHost(state, timeoutMs = 10000) {
    const endpoint = clientEndpoint(state.config);
    if (!state.config.listeners.some(x => isLoopback(x.host) && x.host === endpoint.host && x.port === endpoint.port)) throw new BridgeError('FORBIDDEN', 'Administrative stop requires an explicitly loopback-bound listener.');
    const deadline = Date.now() + timeoutMs;
    let stopping;
    try { stopping = await callHost(state, '', {}, Math.min(1500, timeoutMs), '/admin/stop'); }
    catch (error) { if (error.code === 'ECONNREFUSED') return { stopped: false, alreadyStopped: true, home: state.home }; throw error; }
    if (stopping.service !== 'scriptmcp' || stopping.home !== state.home || !stopping.stopping || typeof stopping.daemonId !== 'string') throw new BridgeError('HOST_MISMATCH', 'The listener did not acknowledge this ScriptMCP host.');
    while (Date.now() < deadline) {
        await sleep(Math.min(50, Math.max(1, deadline - Date.now())));
        try {
            const status = await callHost(state, 'status', {}, Math.max(1, Math.min(500, deadline - Date.now())));
            if (status.daemonId !== stopping.daemonId) throw new BridgeError('HOST_REPLACED', 'A replacement host started before shutdown verification completed.');
        } catch (error) {
            if (error.code === 'ECONNREFUSED') return { stopped: true, daemonId: stopping.daemonId, home: state.home };
            if (!['HOST_STARTING', 'HOST_STOPPING', 'ECONNRESET', 'TIMEOUT'].includes(error.code)) throw error;
        }
    }
    throw new BridgeError('STOP_TIMEOUT', 'The host is still draining work after the stop deadline; no process was killed.');
}
/** Adapter accepted by createMcpServer. */
export class DaemonClient {
    /** @param {object} [options] home/port/autostart/startupTimeoutMs overrides. */
    constructor(options = {}) { this.options = options; this.state = null; this.startPromise = null; }
    /** @returns {Promise<object>} Verified host status. @throws {Error} Startup failure. */
    async start() { if (!this.startPromise) this.startPromise = this.ensure().catch(error => { this.startPromise = null; throw error; }); return this.startPromise; }
    /** Probe before launching; never replace a conflicting service. @returns {Promise<object>} Status. */
    async ensure() {
        this.state = await loadConfig(this.options);
        const verify = async () => { const status = await callHost(this.state, 'status', {}, 1500); if (status.protocol !== PROTOCOL || status.service !== 'scriptmcp' || status.home !== this.state.home) throw new BridgeError('HOST_MISMATCH', 'Endpoint belongs to a different ScriptMCP host.'); return status; };
        try { return await verify(); } catch (error) { if (!['ECONNREFUSED', 'ECONNRESET', 'HOST_STARTING', 'TIMEOUT'].includes(error.code)) throw error; }
        const endpoint = clientEndpoint(this.state.config);
        if (this.options.autostart === false || !isLoopback(endpoint.host)) throw new BridgeError('HOST_OFFLINE', 'Host is offline. Remote hosts must be started explicitly.');
        let scheduled = false;
        if (process.platform === 'win32' && this.state.home.toLowerCase() === resolve(homedir(), '.scriptmcp').toLowerCase()) {
            try {
                const marker = JSON.parse((await readFile(join(this.state.home, 'host-task.json'), 'utf8')).replace(/^\uFEFF/, ''));
                if (marker.taskName === 'ScriptMCP-Host') scheduled = await new Promise(resolve => { const child = spawn('schtasks.exe', ['/Run', '/TN', 'ScriptMCP-Host'], { windowsHide: true, stdio: 'ignore' }); child.once('error', () => resolve(false)); child.once('exit', code => resolve(code === 0)); });
            } catch (error) { if (error.code !== 'ENOENT') throw error; }
        }
        if (!scheduled) {
            const log = openSync(join(this.state.home, 'daemon.log'), 'a', 0o600);
            try { const child = spawn(process.execPath, [fileURLToPath(new URL('./daemon.mjs', import.meta.url))], { detached: true, windowsHide: true, stdio: ['ignore', log, log], env: { ...process.env, SCRIPTMCP_HOME: this.state.home } }); child.on('error', () => {}); child.unref(); }
            finally { closeSync(log); }
        }
        const deadline = Date.now() + (this.options.startupTimeoutMs || 15000);
        while (Date.now() < deadline) { await sleep(100); try { return await verify(); } catch (error) { if (!['ECONNREFUSED', 'ECONNRESET', 'HOST_STARTING', 'TIMEOUT'].includes(error.code)) throw error; } }
        throw new BridgeError('HOST_START_FAILED', 'ScriptMCP host did not start. Inspect daemon.log in the ScriptMCP home.');
    }
    /** @param {string} [threadId] MCP thread. @returns {Promise<object>} Connection diagnostics without credentials. */
    async connectionInfo(threadId) { return this.request('status', {}, threadId); }
    /** @param {string} action Action. @param {object} params Payload. @param {string} [threadId] MCP thread.
     * @returns {Promise<object>} Result. @throws {BridgeError} Host refusal or connection error.
     */
    async request(action, params = {}, threadId) {
        await this.start();
        // One stdio proxy can serve concurrent threads. Never overwrite the default identity on a shared adapter.
        const caller = codexIdentity(threadId) ?? CLIENT;
        const timeout = requestTimeout(action, params);
        try { return await callHost(this.state, action, params, timeout, '/rpc', caller); }
        catch (error) { if (error.code !== 'ECONNREFUSED') throw error; this.startPromise = null; await this.start(); return callHost(this.state, action, params, timeout, '/rpc', caller); }
    }
    /** Release this adapter; the daemon is independent. @returns {Promise<void>} Complete. */
    async close() {}
}
