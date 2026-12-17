#!/usr/bin/env node
/** One bounded Firefox native-message bootstrap. stdout contains only a framed JSON response. */
import { endianness } from 'node:os';
import { isAbsolute } from 'node:path';
import { request as httpRequest } from 'node:http';
import { FIREFOX_EXTENSION_ID, firefoxOrigin, hostHome, clientEndpoint, isLoopback, authority, PROTOCOL } from './config.mjs';
import { DaemonClient } from './daemon-client.mjs';
import { BridgeError } from './bridge.mjs';
import { readBytes } from './library-files.mjs';
import { isEntryPoint } from './entry-point.mjs';

export const MAX_NATIVE_BYTES = 4096;
const little = endianness() === 'LE';
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const keys = (value, allowed) => Object.keys(value).every(key => allowed.includes(key));

/** Firefox supplies manifest path and caller add-on ID as separate process arguments. */
export async function validateNativeCaller(args) {
  if (!Array.isArray(args) || args.length !== 2 || typeof args[0] !== 'string' || !isAbsolute(args[0]) || !/\.json$/i.test(args[0]) || args[1] !== FIREFOX_EXTENSION_ID) throw new BridgeError('UNAUTHORIZED', 'Firefox native bootstrap rejected the caller identity.');
  const bytes = await readBytes(args[0], 16384);
  let manifest; try { manifest = JSON.parse(bytes?.toString('utf8')); } catch {}
  if (!object(manifest) || manifest.type !== 'stdio' || typeof manifest.name !== 'string' || manifest.name.length > 128 || !/^[a-z\d_]+(?:\.[a-z\d_]+)*$/.test(manifest.name) || typeof manifest.path !== 'string' || !isAbsolute(manifest.path) || !Array.isArray(manifest.allowed_extensions) || manifest.allowed_extensions.length !== 1 || manifest.allowed_extensions[0] !== FIREFOX_EXTENSION_ID) throw new BridgeError('UNAUTHORIZED', 'Firefox native bootstrap requires its registered manifest.');
  return FIREFOX_EXTENSION_ID;
}

/** Decode one length-prefixed native JSON request with a strict byte/deadline bound. */
export function readNativeMessage(input, timeoutMs = 10000) {
  return new Promise((ok, bad) => {
    let data = Buffer.alloc(0), length, settled = false;
    const finish = (error, value) => {
      if (settled) return; settled = true; clearTimeout(timer);
      input.removeListener('data', chunk); input.removeListener('end', end); input.removeListener('error', fail); input.pause();
      error ? bad(error) : ok(value);
    };
    const fail = () => finish(new BridgeError('NATIVE_INPUT', 'Native input failed.'));
    const end = () => finish(new BridgeError('NATIVE_INPUT', 'Native message was incomplete.'));
    const chunk = bytes => {
      if (data.length + bytes.length > MAX_NATIVE_BYTES + 4) return finish(new BridgeError('TOO_LARGE', 'Native bootstrap message exceeds 4096 bytes.'));
      data = Buffer.concat([data, bytes]);
      if (length === undefined && data.length >= 4) {
        length = little ? data.readUInt32LE(0) : data.readUInt32BE(0);
        if (!length || length > MAX_NATIVE_BYTES) return finish(new BridgeError('TOO_LARGE', 'Invalid native bootstrap message length.'));
      }
      if (length !== undefined && data.length >= length + 4) {
        if (data.length !== length + 4) return finish(new BridgeError('NATIVE_INPUT', 'Only one native bootstrap message is accepted.'));
        try { const text = new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(4)); finish(null, JSON.parse(text)); }
        catch { finish(new BridgeError('BAD_REQUEST', 'Native message must contain UTF-8 JSON.')); }
      }
    };
    const timer = setTimeout(() => finish(new BridgeError('TIMEOUT', 'Native bootstrap input timed out.')), timeoutMs);
    input.on('data', chunk); input.once('end', end); input.once('error', fail);
  });
}

/** Encode bounded native output without a console/text wrapper. */
export function nativeFrame(value) {
  const bytes = Buffer.from(JSON.stringify(value));
  if (!bytes.length || bytes.length > MAX_NATIVE_BYTES) throw new BridgeError('TOO_LARGE', 'Native bootstrap output exceeds its limit.');
  const header = Buffer.alloc(4); little ? header.writeUInt32LE(bytes.length) : header.writeUInt32BE(bytes.length);
  return Buffer.concat([header, bytes]);
}

/** Ask only the verified local host for a ticket; never forward its persistent credential. */
export function requestNativeTicket(state, origin) {
  const endpoint = clientEndpoint(state.config);
  if (!isLoopback(endpoint.host) || !state.config.listeners.some(item => item.host === endpoint.host && item.port === endpoint.port && isLoopback(item.host))) throw new BridgeError('FORBIDDEN', 'Native bootstrap requires a loopback listener.');
  const address = authority(endpoint.host, endpoint.port), body = Buffer.from(JSON.stringify({ action: 'bootstrap', params: { origin, extensionId: FIREFOX_EXTENSION_ID } }));
  return new Promise((ok, bad) => {
    const req = httpRequest(`http://${address}/native/bootstrap`, { method: 'POST', agent: false, headers: { Authorization: `Bearer ${state.config.token}`, 'Content-Type': 'application/json', 'Content-Length': body.length } }, response => {
      let bytes = 0; const parts = [];
      response.on('data', part => { bytes += part.length; if (bytes > MAX_NATIVE_BYTES) response.destroy(new BridgeError('TOO_LARGE', 'Native bootstrap response exceeds its limit.')); else parts.push(part); });
      response.on('error', bad);
      response.on('end', () => {
        try {
          const reply = JSON.parse(Buffer.concat(parts).toString('utf8'));
          if (response.statusCode !== 200 || reply.ok !== true) throw new BridgeError(reply.error?.code || 'NATIVE_HOST_FAILED', 'The shared host refused Firefox bootstrap.');
          const value = reply.result;
          if (!object(value) || !keys(value, ['protocol', 'wsUrl', 'token']) || value.protocol !== PROTOCOL || value.wsUrl !== `ws://${address}/extension` || typeof value.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value.token) || value.token === state.config.token) throw new BridgeError('NATIVE_HOST_FAILED', 'The shared host returned an invalid Firefox ticket.');
          ok(value);
        } catch (error) { bad(error instanceof BridgeError ? error : new BridgeError('NATIVE_HOST_FAILED', 'The shared host returned invalid bootstrap JSON.')); }
      });
    });
    const timer = setTimeout(() => req.destroy(new BridgeError('TIMEOUT', 'Firefox bootstrap request timed out.')), 5000);
    req.once('close', () => clearTimeout(timer)); req.on('error', bad); req.end(body);
  });
}

/** Process a validated native request against the same singleton used by MCP clients. */
export async function bootstrapNative(args, request, { home = hostHome(), makeClient = options => new DaemonClient(options) } = {}) {
  await validateNativeCaller(args);
  if (!object(request) || !keys(request, ['action', 'origin']) || request.action !== 'bootstrap' || !firefoxOrigin(request.origin)) throw new BridgeError('BAD_REQUEST', 'Expected a Firefox extension-origin bootstrap request.');
  const client = makeClient({ home, localOnly: true });
  try { await client.start(); return await requestNativeTicket(client.state, request.origin); }
  finally { await client.close(); }
}

/** Firefox sendNativeMessage creates one process per request. */
export async function nativeMain({ args = process.argv.slice(2), input = process.stdin, output = process.stdout, home = hostHome() } = {}) {
  let value;
  try { await validateNativeCaller(args); value = await bootstrapNative(args, await readNativeMessage(input), { home }); }
  catch (error) { value = { error: { code: typeof error.code === 'string' ? error.code : 'NATIVE_HOST_FAILED', message: 'Firefox could not bootstrap ScriptMCP. Check the native host installation and local host status.' } }; }
  await new Promise((ok, bad) => output.write(nativeFrame(value), error => error ? bad(error) : ok()));
  input.destroy();
}

// Real paths on both sides: the native-host manifest's command may name this file through a junction to the
// checkout, and a plain path comparison would then answer Firefox with nothing at all.
if (isEntryPoint(import.meta.url)) nativeMain().catch(() => { process.exitCode = 1; });
