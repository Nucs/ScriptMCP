/** Metadata parsing and URL matching shared by the worker and tests. */
import { requireBudget, requireValid } from './common.js';

export const SUPPORTED_GRANTS = new Set([
  'none', 'GM_info', 'GM.info', 'GM_getValue', 'GM.getValue', 'GM_getValues', 'GM.getValues',
  'GM_setValue', 'GM.setValue', 'GM_setValues', 'GM.setValues', 'GM_deleteValue', 'GM.deleteValue',
  'GM_deleteValues', 'GM.deleteValues', 'GM_listValues', 'GM.listValues',
  'GM_addValueChangeListener', 'GM.addValueChangeListener', 'GM_removeValueChangeListener', 'GM.removeValueChangeListener',
  'GM_xmlhttpRequest', 'GM.xmlHttpRequest', 'GM_addStyle', 'GM.addStyle', 'GM_addElement', 'GM.addElement',
  'GM_getResourceText', 'GM.getResourceText', 'GM_getResourceURL', 'GM.getResourceUrl',
  'unsafeWindow', 'GM_log', 'GM.log', 'GM_registerMenuCommand', 'GM.registerMenuCommand', 'GM_unregisterMenuCommand', 'GM.unregisterMenuCommand',
  'GM_openInTab', 'GM.openInTab', 'GM_getTab', 'GM.getTab', 'GM_saveTab', 'GM.saveTab', 'GM_getTabs', 'GM.getTabs',
  // ScriptMCP's own addition (no Tampermonkey equivalent): unload the caller's own background tab, see privileged.js.
  'GM_discardTab', 'GM.discardTab',
  'GM_setClipboard', 'GM.setClipboard', 'GM_download', 'GM.download', 'GM_notification', 'GM.notification',
  'GM_cookie', 'GM.cookie', 'GM_cookie.list', 'GM_cookie.set', 'GM_cookie.delete', 'GM.cookie.list', 'GM.cookie.set', 'GM.cookie.delete',
]);

/** Classify a declared dependency without reading files or fetching it. Local paths are workspace-relative.
 * @param {string} address Dependency spelling. @returns {'local'|'remote'} Resolution kind.
 * @throws {Error} Unsupported protocol or malformed local path.
 */
export function dependencyKind(address) {
  requireValid(typeof address === 'string' && address.length > 0 && address.length <= 2048 && !/[\\\x00-\x1f]/.test(address), 'Invalid dependency reference.');
  if (/^https?:\/\//i.test(address)) {
    let url; try { url = new URL(address); } catch { requireValid(false, 'Invalid HTTP(S) dependency URL.'); }
    requireValid(!url.username && !url.password, 'Dependencies cannot include URL credentials.');
    return 'remote';
  }
  requireValid((address.startsWith('./') || address.startsWith('../') || address.startsWith('/') && !address.startsWith('//')) &&
    address.length <= 1024 && !/[<>:"|?*#%]/.test(address), 'Local dependencies require ./, ../ or a single workspace-root / path; file URLs and packages are not supported.');
  return 'local';
}

/** Compile a wildcard/regex include into a serializable regexp source. @param {string} pattern Include/exclude. @returns {string} Regex source. @throws {Error} Invalid pattern. */
export function globSource(pattern) {
  if (pattern.startsWith('/') && pattern.endsWith('/') && pattern.length > 1) {
    const body = pattern.slice(1, -1);
    try { new RegExp(body); } catch { requireValid(false, `Invalid URL regular expression: ${pattern}`); }
    return body;
  }
  return '^' + pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$';
}

/** Validate and compile a Chrome-style URL match. @param {string} pattern Pattern. @returns {object} Parsed match. @throws {Error} Invalid/unsupported pattern. */
export function matchPattern(pattern) {
  if (pattern === '<all_urls>') return { all: true };
  const match = /^(\*|https?|file):\/\/([^/]*)(\/.*)$/.exec(pattern);
  requireValid(Boolean(match), `Unsupported @match pattern: ${pattern}`);
  const [, scheme, host, path] = match;
  requireValid(scheme === 'file' ? host === '' : Boolean(host) && !/[\s:@?#]/.test(host), `Invalid match host: ${pattern}`);
  requireValid(!host.includes('*') || host === '*' || (host.startsWith('*.') && !host.slice(2).includes('*')), `Invalid wildcard host: ${pattern}`);
  return { scheme, host: host.toLowerCase(), path: globSource(path) };
}

/** Test a normalized metadata URL scope without executing code. @param {object} metadata Parsed header. @param {string} address URL. @returns {boolean} Whether permitted. */
export function urlMatches(metadata, address) {
  let url;
  try { url = new URL(address); } catch { return false; }
  if (!['http:', 'https:', 'file:'].includes(url.protocol)) return false;
  /** Test one @match. @param {string} pattern Pattern. @returns {boolean} Match. */
  function match(pattern) {
    const rule = matchPattern(pattern);
    if (rule.all) return true;
    if (rule.scheme === '*' ? !['http:', 'https:'].includes(url.protocol) : url.protocol !== rule.scheme + ':') return false;
    if (rule.host && rule.host !== '*' && !(rule.host.startsWith('*.') ? url.hostname === rule.host.slice(2) || url.hostname.endsWith(rule.host.slice(1)) : url.hostname === rule.host)) return false;
    return new RegExp(rule.path).test(url.pathname + url.search);
  }
  return (metadata.matches.some(match) || metadata.includes.some(pattern => new RegExp(globSource(pattern)).test(url.href))) &&
    !metadata.excludeMatches.some(match) && !metadata.excludes.some(pattern => new RegExp(globSource(pattern)).test(url.href));
}

/** Parse a header while preserving the original source separately. @param {string} source Exact userscript. @returns {object} Metadata. @throws {Error} Missing scope/name or unsupported execution clauses. */
export function parseMetadata(source) {
  requireValid(typeof source === 'string' && source.length > 0, 'Source must be nonempty.');
  requireBudget('sourceBytes', new TextEncoder().encode(source).length, 'Script source');
  const header = /^\s*\/\/\s*==UserScript==\s*\r?\n([\s\S]*?)^\s*\/\/\s*==\/UserScript==/m.exec(source);
  requireValid(Boolean(header), 'A complete // ==UserScript== metadata block is required.');
  const fields = Object.create(null);
  for (const line of header[1].split(/\r?\n/)) {
    const entry = /^\s*\/\/\s*@([^\s]+)(?:\s+(.*?))?\s*$/.exec(line);
    if (entry) (fields[entry[1]] ||= []).push(entry[2] || '');
  }
  /** Read first metadata value. @param {string} key Field. @param {string} [fallback] Default. @returns {string} Value. */
  const first = (key, fallback = '') => fields[key]?.[0] ?? fallback;
  const grants = [...new Set(fields.grant || ['none'])];
  for (const grant of grants) requireValid(SUPPORTED_GRANTS.has(grant), `Unsupported @grant: ${grant}`);
  requireValid(!grants.includes('none') || grants.length === 1, '@grant none cannot be mixed with privileged grants.');
  for (const key of ['unwrap', 'sandbox', 'inject-into', 'run-in', 'webRequest']) requireValid(!fields[key], `@${key} is not supported by ScriptMCP.`);
  const runAt = first('run-at', 'document-idle');
  requireValid(['document-start', 'document-body', 'document-end', 'document-idle'].includes(runAt), `Unsupported @run-at: ${runAt}`);
  const matches = fields.match || [], excludeMatches = fields['exclude-match'] || [], includes = fields.include || [], excludes = fields.exclude || [];
  requireValid(matches.length + includes.length > 0, 'Declare at least one @match or @include.');
  [...matches, ...excludeMatches].forEach(matchPattern);
  [...includes, ...excludes].forEach(globSource);
  const name = first('name').trim();
  requireValid(name.length > 0 && name.length <= 256, '@name is required (maximum 256 characters).');
  const connect = (fields.connect || []).map(host => host.toLowerCase());
  for (const host of connect) requireValid(host === '*' || host === 'self' || /^(\*\.)?[a-z\d.-]+$/i.test(host), `Unsupported @connect: ${host}`);
  const resources = [];
  for (const value of fields.resource || []) {
    const entry = /^(\S+)\s+(.+)$/.exec(value);
    requireValid(Boolean(entry), '@resource requires a name and URL.');
    requireValid(!resources.some(item => item.name === entry[1]), `Duplicate @resource name: ${entry[1]}`);
    resources.push({ name: entry[1], url: entry[2] });
  }
  requireValid((fields.require || []).length + resources.length <= 20, 'At most 20 declared dependencies are supported.');
  for (const address of [...fields.require || [], ...resources.map(item => item.url)]) dependencyKind(address);
  return { name, namespace: first('namespace'), version: first('version'), description: first('description'), author: first('author'),
    matches, excludeMatches, includes, excludes, grants, connect, runAt, noframes: Boolean(fields.noframes),
    requires: fields.require || [], resources, downloadURL: first('downloadURL'), updateURL: first('updateURL') };
}

/** Enforce XHR destination policy before any request. @param {object} metadata Script metadata. @param {string} address Destination. @param {string} caller Calling document URL. @returns {URL} Allowed URL. @throws {Error} Invalid URL or missing @connect. */
export function connectedUrl(metadata, address, caller) {
  const url = new URL(address, caller);
  requireValid(['http:', 'https:'].includes(url.protocol) && !url.username && !url.password, 'Requests require an HTTP(S) URL without embedded credentials.');
  const origin = new URL(caller);
  const allowed = url.origin === origin.origin || metadata.connect.some(host => host === '*' ||
    (host === 'self' ? url.hostname === origin.hostname : host.startsWith('*.') ? url.hostname === host.slice(2) || url.hostname.endsWith(host.slice(1)) : url.hostname === host || url.hostname.endsWith('.' + host)));
  requireValid(allowed, `Request denied: add @connect ${url.hostname} to this script.`);
  return url;
}
