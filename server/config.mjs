/** Persistent host configuration; listeners and clients must be explicit literal IPs. */
import { mkdir, readFile, writeFile, link, unlink, rename } from 'node:fs/promises';
import { homedir } from 'node:os';
import { resolve, join } from 'node:path';
import { isIP } from 'node:net';
import { randomBytes, randomUUID } from 'node:crypto';
import { BridgeError } from './bridge.mjs';
import { normalizeBudgets } from '../extension/lib/common.js';
import { inputPolicy } from './input-policy.mjs';
export const PROTOCOL = 2;
export const EXTENSION_ID = 'jgdoecbcfcfieabipokambnkmeaolfhi';
export const EXTENSION_ORIGIN = `chrome-extension://${EXTENSION_ID}`;
export const FIREFOX_EXTENSION_ID = 'scriptmcp@scriptmcp.local';
export const FIREFOX_NATIVE_HOST = 'com.scriptmcp.host';
export const DEFAULT_PORT = 37373;
/** Accept only Firefox's exact generated extension origin, never a web URL or path-bearing alias. */
export function firefoxOrigin(value) { return typeof value === 'string' && /^moz-extension:\/\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value); }
/** Canonicalize a literal IP including mapped IPv4 socket addresses. @param {string} value IP. @returns {string|null} Canonical literal. */
export function normalizeIp(value) {
    if (typeof value !== 'string' || value.includes('%')) return null;
    if (value.toLowerCase().startsWith('::ffff:') && isIP(value.slice(7)) === 4) return value.slice(7);
    if (isIP(value) === 4) return value;
    if (isIP(value) === 6) return new URL(`http://[${value}]/`).hostname.slice(1, -1);
    return null;
}
/** @param {string} ip Canonical address. @returns {boolean} Loopback. */
export function isLoopback(ip) { return ip === '::1' || /^127\./.test(ip ?? ''); }
/** @param {string} host Literal IP. @param {number} port Port. @returns {string} HTTP authority. */
export function authority(host, port) { return `${host.includes(':') ? `[${host}]` : host}:${port}`; }
/** Validate saved configuration without inventing remote access permissions. @param {object} input JSON. @returns {object} Canonical config. @throws {BridgeError} Invalid config. */
export function validateConfig(input) {
    const fail = () => { throw new BridgeError('CONFIG_INVALID', 'Invalid ScriptMCP config.json: require a persistent token and explicit literal-IP listeners/allowedClients.'); };
    if (!input || input.version !== 1 || typeof input.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(input.token) || typeof input.enabled !== 'boolean' || !Array.isArray(input.listeners) || !input.listeners.length || input.listeners.length > 8) fail();
    const endpoints = new Set();
    const listeners = input.listeners.map(item => {
        const host = normalizeIp(item?.host);
        if (!host || !Number.isInteger(item.port) || item.port < 1 || item.port > 65535 || !Array.isArray(item.allowedClients) || !item.allowedClients.length || item.allowedClients.length > 256) fail();
        const allowedClients = item.allowedClients.map(normalizeIp);
        if (allowedClients.some(x => !x || x === '0.0.0.0' || x === '::')) fail();
        const key = authority(host, item.port); if (endpoints.has(key)) fail(); endpoints.add(key);
        return { host, port: item.port, allowedClients: [...new Set(allowedClients)] };
    });
    // Budgets are optional overrides (0.10.0). Only the names given are kept, so a saved file never pins today's
    // defaults and a later release can raise a default for owners who never changed it.
    let budgets;
    if (input.budgets !== undefined) {
        try { normalizeBudgets(input.budgets); } catch (error) { throw new BridgeError('CONFIG_INVALID', 'Invalid ScriptMCP config.json budgets: ' + error.message); }
        budgets = { ...input.budgets };
    }
    let nativeInput;
    if (input.nativeInput !== undefined) {
        try { nativeInput = inputPolicy(input.nativeInput); }
        catch { throw new BridgeError('CONFIG_INVALID', 'Invalid native input settings.'); }
    }
    return { version: 1, token: input.token, enabled: input.enabled, listeners, ...(nativeInput ? { nativeInput } : {}), ...(budgets ? { budgets } : {}) };
}
/** Resolve independently of cwd. @param {object} [env] Environment. @returns {string} Absolute home. */
export function hostHome(env = process.env) { return resolve(env.SCRIPTMCP_HOME || join(homedir(), '.scriptmcp')); }
/** Create atomically once; concurrent launchers reuse the winning token. @param {object} [options] home/port for tests. @returns {Promise<object>} home/path/config. @throws {Error} IO or invalid config. */
export async function loadConfig({ home = hostHome(), port = process.env.SCRIPTMCP_PORT || DEFAULT_PORT, localOnly = false } = {}) {
    home = resolve(home); const path = join(home, 'config.json');
    const loaded = config => {
        config = validateConfig(config);
        if (localOnly && !config.listeners.some(endpoint => isLoopback(endpoint.host))) throw new BridgeError('FORBIDDEN', 'Native browser bootstrap requires an explicitly loopback-bound ScriptMCP listener.');
        return { home, path, config };
    };
    await mkdir(home, { recursive: true, mode: 0o700 });
    try { return loaded(JSON.parse(await readFile(path, 'utf8'))); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const config = validateConfig({ version: 1, enabled: true, token: randomBytes(32).toString('base64url'), listeners: [{ host: '127.0.0.1', port: Number(port), allowedClients: ['127.0.0.1', '::1'] }] });
    const temporary = join(home, `.config-${randomUUID()}.tmp`);
    try {
        await writeFile(temporary, JSON.stringify(config, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
        // Hard-link publication is atomic and refuses replacement, unlike rename.
        try { await link(temporary, path); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    } finally { await unlink(temporary).catch(() => {}); }
    return loaded(JSON.parse(await readFile(path, 'utf8')));
}
/** Persist host settings atomically; only the singleton writes after creation. @param {object} state Loaded config. @param {object} config New config. @returns {Promise<void>} Saved. @throws {Error} IO failure. */
export async function saveConfig(state, config) {
    config = validateConfig(config); const temporary = join(state.home, `.config-${randomUUID()}.tmp`);
    try { await writeFile(temporary, JSON.stringify(config, null, 2) + '\n', { flag: 'wx', mode: 0o600 }); await rename(temporary, state.path); state.config = config; }
    finally { await unlink(temporary).catch(() => {}); }
}
/** @param {object} config Configuration. @returns {object} Usable preferred local endpoint. */
export function clientEndpoint(config) {
    const endpoint = config.listeners.find(x => isLoopback(x.host)) || config.listeners[0];
    return { ...endpoint, host: endpoint.host === '0.0.0.0' ? '127.0.0.1' : endpoint.host === '::' ? '::1' : endpoint.host };
}
