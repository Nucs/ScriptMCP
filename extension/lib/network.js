/** Bounded HTTP transport for declared dependencies and granted script requests. */
import { budgets, fault, requireValid } from './common.js';
import { connectedUrl } from './metadata.js';
import { HOST_PORT } from './host-config.js';
const reservedHostPorts = new Set([HOST_PORT]);

/** Reserve an authenticated discovery port before connecting; userscript arguments never call this helper. @param {number} port Verified host listener. @returns {void} */
export function reserveHostPort(port) { requireValid(Number.isInteger(port) && port > 0 && port <= 65535, 'Invalid verified host port.'); reservedHostPorts.add(port); }

/** Deny local host credentials/transport to userscripts and dependency fetches before any network IO.
 * URL parsing canonicalizes shortened, hexadecimal, decimal and percent-encoded IPv4 aliases.
 * @param {URL} url Parsed destination. @returns {void} @throws {Error} Reserved local host endpoint.
 */
export function assertNotHostEndpoint(url) {
  if (!reservedHostPorts.has(Number(url.port || (url.protocol === 'https:' ? 443 : 80)))) return;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  const local = host === 'localhost' || host.endsWith('.localhost') || /^127\./.test(host) || host === '0.0.0.0' ||
    host === '[::1]' || host === '[::]' || /^\[::ffff:(?:7f[0-9a-f]{2}:|0:0\])/.test(host);
  if (local) throw fault('FORBIDDEN', 'The ScriptMCP host endpoint is reserved for extension management.');
}

/** Encode bytes for JSON messaging/storage. @param {Uint8Array} bytes Bytes. @returns {string} Base64. */
export function base64(bytes) {
  let text = '';
  for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(text);
}

/** Read a response with a hard memory limit. @param {Response} response HTTP response. @param {number} limit Maximum bytes. @returns {Promise<Uint8Array>} Body. @throws {Error} Too large or stream failure. */
export async function boundedBody(response, limit, onProgress) {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader(), chunks = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > limit) throw fault('LIMIT_EXCEEDED', `Response exceeds ${limit} bytes.`);
      chunks.push(value);
      onProgress?.({ loaded: length, total: Number(response.headers.get('content-length')) || 0, lengthComputable: response.headers.has('content-length'), readyState: 3 });
    }
  } catch (error) { await reader.cancel().catch(() => {}); throw error; }
  const result = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.length; }
  return result;
}

const redirectSlots = new Map(), headerCaptures = new Map();
let observingHeaders = false;
/** Observe only this extension's own fetch response headers; no website traffic or cookie extraHeaders.
 * @returns {void} Optional observer installed once when the permission is available.
 */
function observeRedirects() {
  const api = globalThis.browser || globalThis.chrome;
  if (observingHeaders || !api?.webRequest?.onHeadersReceived) return;
  const origin = api.runtime.getURL('').replace(/\/$/, '');
  api.webRequest.onHeadersReceived.addListener(details => {
    const initiator = details.initiator ?? details.originUrl;
    if (typeof initiator !== 'string' || !(initiator === origin || initiator.startsWith(origin + '/')) || details.type !== 'xmlhttprequest') return;
    const capture = headerCaptures.get(details.url);
    if (capture && capture.method === details.method) { capture.status = details.statusCode; capture.headers = details.responseHeaders || []; capture.received = true; capture.notify(); }
  }, { urls: ['<all_urls>'], types: ['xmlhttprequest'] }, ['responseHeaders']);
  observingHeaders = true;
}
/** Serialize headers for identical URLs so an opaque redirect cannot be associated with another call.
 * @param {string} address Exact URL. @param {object} options Fetch options.
 * @returns {Promise<{response:Response,capture:object}>} Response and observed redirect headers.
 */
async function fetchHop(address, options) {
  observeRedirects();
  const prior = redirectSlots.get(address) || Promise.resolve();
  let unlock; const lock = new Promise(resolve => { unlock = resolve; });
  const tail = prior.then(() => lock); redirectSlots.set(address, tail);
  tail.then(() => { if (redirectSlots.get(address) === tail) redirectSlots.delete(address); });
  let notify; const observed = new Promise(resolve => { notify = resolve; });
  const capture = { method: options.method, received: false, notify };
  try {
    await new Promise((resolve, reject) => {
      const abort = () => { options.signal.removeEventListener('abort', abort); reject(new Error('Request aborted while waiting for another response.')); };
      if (options.signal.aborted) { abort(); return; }
      options.signal.addEventListener('abort', abort, { once: true });
      prior.then(() => { options.signal.removeEventListener('abort', abort); resolve(); });
    });
    if (options.signal.aborted) throw new Error('Request aborted before dispatch.');
    headerCaptures.set(address, capture);
    const response = await fetch(address, options);
    if (response.type === 'opaqueredirect' && !capture.received && !options.signal.aborted) {
      // Fetch and webRequest use separate event deliveries. An opaque response
      // can resolve first; retain the URL lock until its header event arrives.
      await new Promise(resolve => {
        let timer;
        const finish = () => { clearTimeout(timer); options.signal.removeEventListener('abort', finish); resolve(); };
        timer = setTimeout(finish, 2000); options.signal.addEventListener('abort', finish, { once: true }); observed.then(finish);
      });
    }
    return { response, capture };
  }
  finally { if (headerCaptures.get(address) === capture) headerCaptures.delete(address); unlock(); }
}

/** Decode a bounded JSON-safe body serialized by the runtime. @param {object} args Request.
 * @returns {string|Blob|FormData|undefined} Fetch body. @throws {Error} Invalid body or size.
 */
function requestBody(args) {
  const limit = 2 * 1024 * 1024;
  if (args.body === undefined) { requireValid(args.data === undefined || typeof args.data === 'string', 'Request data must be text, Blob, ArrayBuffer, URLSearchParams or FormData.'); requireValid(!args.data || new TextEncoder().encode(args.data).length <= limit, 'Request body exceeds 2 MiB.'); return args.data; }
  const body = args.body; requireValid(body && typeof body === 'object', 'Invalid request body.');
  let bytes = 0;
  /** Decode one binary part with a cumulative bound. @param {object} item Part. @returns {Blob} Binary body. */
  function binary(item) {
    requireValid(typeof item.base64 === 'string' && item.base64.length <= Math.ceil(limit / 3) * 4 && /^[A-Za-z0-9+/]*={0,2}$/.test(item.base64), 'Invalid binary request body.');
    const data = Uint8Array.from(atob(item.base64), c => c.charCodeAt(0)); bytes += data.length; requireValid(bytes <= limit, 'Request body exceeds 2 MiB.');
    return new Blob([data], { type: typeof item.type === 'string' ? item.type : '' });
  }
  if (body.kind === 'bytes') return binary(body);
  if (body.kind === 'text') { requireValid(typeof body.text === 'string' && new TextEncoder().encode(body.text).length <= limit, 'Request body exceeds 2 MiB.'); return body.text; }
  requireValid(body.kind === 'form' && Array.isArray(body.entries) && body.entries.length <= 1000, 'Invalid FormData body.');
  const form = new FormData();
  for (const entry of body.entries) {
    requireValid(entry && typeof entry.name === 'string', 'Invalid FormData field.'); bytes += new TextEncoder().encode(entry.name).length;
    if (typeof entry.value === 'string') { bytes += new TextEncoder().encode(entry.value).length; requireValid(bytes <= limit, 'Request body exceeds 2 MiB.'); form.append(entry.name, entry.value); }
    else { requireValid(entry.value && typeof entry.filename === 'string', 'Invalid FormData file.'); form.append(entry.name, binary(entry.value), entry.filename); }
  }
  return form;
}

/** Fetch a library/resource once at install/update; redirects cannot silently change destinations.
 * @param {string} address HTTP(S) dependency URL with optional #sha256/384/512 integrity.
 * @returns {Promise<object>} Immutable bytes/text snapshot.
 * @throws {Error} Invalid URL, timeout, redirect, HTTP failure, integrity mismatch or size excess.
 */
export async function dependency(address) {
  const url = new URL(address);
  requireValid(['http:', 'https:'].includes(url.protocol) && !url.username && !url.password, 'Dependencies require HTTP(S) URLs without credentials.');
  assertNotHostEndpoint(url);
  const integrity = url.hash.slice(1); url.hash = '';
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(url.href, { credentials: 'omit', redirect: 'error', signal: controller.signal, cache: 'no-store' });
    requireValid(response.ok, `Dependency HTTP ${response.status}: ${url.href}`);
    const bytes = await boundedBody(response, budgets().dependencyBytes);
    if (integrity) {
      const match = /^(sha256|sha384|sha512)[=-](.+)$/i.exec(integrity);
      requireValid(Boolean(match), 'Dependency hash must be sha256, sha384 or sha512.');
      const digest = new Uint8Array(await crypto.subtle.digest(match[1].toUpperCase().replace('SHA', 'SHA-'), bytes));
      const hex = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
      requireValid(match[2].toLowerCase() === hex || match[2] === base64(digest), `Dependency integrity mismatch: ${url.href}`);
    }
    return { url: address, text: new TextDecoder().decode(bytes), base64: base64(bytes), type: response.headers.get('content-type')?.split(';')[0] || 'application/octet-stream' };
  } finally { clearTimeout(timer); }
}

/** Execute one request with every redirect destination authorized and bounded body/time.
 * @param {object} record Current script record. @param {string} caller Actual sender document URL.
 * @param {object} args Wire request. @param {AbortController} controller Per-port abort controller.
 * @param {object} [trusted] Internal byte limit/progress hooks; never supplied by userscript messages.
 * @returns {Promise<object>} JSON-safe response. @throws {Error} Permission, protocol, timeout/abort or network error.
 */
export async function scriptRequest(record, caller, args, controller, trusted = {}) {
  let url = connectedUrl(record.metadata, args.url, caller);
  assertNotHostEndpoint(url);
  let method = String(args.method || 'GET').toUpperCase();
  requireValid(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(method), 'Unsupported request method.');
  requireValid(['text', 'json', 'arraybuffer', 'blob', 'document', ''].includes(args.responseType || ''), 'Unsupported responseType; use text, JSON, ArrayBuffer, Blob or document.');
  requireValid(args.redirect === undefined || ['follow', 'error', 'manual'].includes(args.redirect), 'Invalid redirect mode.');
  let body = requestBody(args);
  const headers = new Headers();
  requireValid(!args.headers || typeof args.headers === 'object' && !Array.isArray(args.headers), 'Headers must be an object.');
  for (const [key, value] of Object.entries(args.headers || {})) {
    requireValid(!/^(cookie|origin|referer|host|connection|content-length|proxy-|sec-)/i.test(key), `Controlled header is not supported: ${key}`);
    headers.set(key, String(value));
  }
  const timeout = Math.max(1, Math.min(Number(args.timeout) || 30000, 120000));
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeout);
  try {
    let response;
    for (let hops = 0; ; hops++) {
      url.hash = ''; assertNotHostEndpoint(url);
      const hop = await fetchHop(url.href, { method, headers, body: ['GET', 'HEAD'].includes(method) ? undefined : body,
        credentials: args.anonymous ? 'omit' : 'include', redirect: 'manual', signal: controller.signal });
      response = hop.response;
      const status = response.type === 'opaqueredirect' ? hop.capture.status : response.status;
      if (![301, 302, 303, 307, 308].includes(status)) {
        requireValid(response.type !== 'opaqueredirect', 'Redirect metadata is unavailable; enable the extension webRequest permission.'); break;
      }
      requireValid(args.redirect !== 'error', 'This request disallows redirects.');
      const location = response.headers.get('location') || hop.capture.headers?.find(header => header.name.toLowerCase() === 'location')?.value;
      requireValid(location, 'Redirect did not provide a readable Location header.');
      if (args.redirect === 'manual') return { status, statusText: response.statusText || 'Redirect', finalUrl: url.href, readyState: 4, responseText: '', responseHeaders: 'location: ' + location };
      requireValid(hops < 9, 'Too many HTTP redirects.');
      const next = connectedUrl(record.metadata, new URL(location, url).href, caller); assertNotHostEndpoint(next);
      if (next.origin !== url.origin) headers.delete('authorization');
      if (status === 303 && method !== 'HEAD' || [301, 302].includes(status) && method === 'POST') { method = 'GET'; body = undefined; headers.delete('content-type'); }
      await response.body?.cancel().catch(() => {}); url = next;
    }
    trusted.onProgress?.({ loaded: 0, total: Number(response.headers.get('content-length')) || 0, lengthComputable: response.headers.has('content-length'), readyState: 2 });
    const limit = Math.max(1, Math.min(Number(trusted.maxBytes) || 8 * 1024 * 1024, 64 * 1024 * 1024));
    const bytes = await boundedBody(response, limit, trusted.onProgress);
    let decoder;
    try { decoder = new TextDecoder(/charset=([^;\s]+)/i.exec(response.headers.get('content-type') || '')?.[1] || 'utf-8'); } catch { decoder = new TextDecoder(); }
    return { status: response.status, statusText: response.statusText, finalUrl: response.url || url.href, readyState: 4, contentType: response.headers.get('content-type') || '',
      responseHeaders: Array.from(response.headers, ([key, value]) => key + ': ' + value).join('\r\n'),
      responseText: ['arraybuffer', 'blob'].includes(args.responseType) ? '' : decoder.decode(bytes), ...(['arraybuffer', 'blob'].includes(args.responseType) ? { base64: base64(bytes) } : {}) };
  } catch (error) {
    if (timedOut) throw fault('TIMEOUT', 'The request timed out.');
    if (controller.signal.aborted) throw fault('ABORTED', 'The request was aborted.');
    if (error.code) throw error;
    throw fault('NETWORK_ERROR', 'The HTTP request failed.');
  } finally { clearTimeout(timer); }
}
