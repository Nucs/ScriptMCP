/** Shared validation and content addressing for host-built userscript execution packages. */
import { budgets, requireBudget, requireValid, sourceHash } from './common.js';
import { parseMetadata } from './metadata.js';

const HASH = /^[a-f0-9]{64}$/;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const stable = value => Array.isArray(value) ? '[' + value.map(stable).join(',') + ']' : object(value) ? '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stable(value[key])).join(',') + '}' : JSON.stringify(value);
const descriptor = value => ({ url: value.url, text: value.text, base64: value.base64, type: value.type });

/** Hash normalized executable inputs; the supplied executionHash never participates in its own digest.
 * @param {object} prepared Compiler fields. @returns {Promise<string>} SHA-256 of deterministic JSON.
 */
export function workspaceExecutionHash(prepared) {
  return sourceHash(JSON.stringify({ sourceHash: prepared.sourceHash, compiledSource: prepared.compiledSource ?? null,
    requires: prepared.requires.map(descriptor), resources: Object.keys(prepared.resources).sort().map(name => [name, descriptor(prepared.resources[name])]),
    localFiles: prepared.localFiles.map(({ path, sourceHash, base64 }) => ({ path, sourceHash, base64 })) }));
}

/** Decode canonical base64 with a limit before allocating its decoded buffer. @param {unknown} value Base64. @param {number} limit Bytes. @returns {Uint8Array} Exact bytes. */
function bytes(value, limit) {
  requireValid(typeof value === 'string' && value.length <= Math.ceil(limit / 3) * 4 && value.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(value), 'Invalid or oversized execution package bytes.');
  const decoded = atob(value); requireValid(decoded.length <= limit && btoa(decoded) === value, 'Invalid execution package byte encoding.');
  return Uint8Array.from(decoded, char => char.charCodeAt(0));
}

/** Verify one fetched/local dependency descriptor without performing network or filesystem access. @param {object} value Descriptor. @param {string} url Exact metadata declaration. @returns {object} Whitelisted descriptor. */
function dependency(value, url) {
  requireValid(object(value) && Object.keys(value).every(key => ['url', 'text', 'base64', 'type'].includes(key)) && value.url === url && typeof value.text === 'string' && typeof value.type === 'string' && value.type.length <= 256, 'Execution package dependency does not match its metadata.');
  const data = bytes(value.base64, budgets().dependencyBytes);
  requireValid(new TextDecoder().decode(data) === value.text, 'Execution package dependency text differs from its bytes.');
  return descriptor(value);
}

/** Validate authoritative execution bytes against the exact editor source, metadata and digest.
 * @param {string} source Exact entry source. @param {object} prepared Host/compiler fields.
 * @returns {Promise<object>} Only immutable prepared fields; callers must keep source separately.
 * @throws {Error} Invalid schema, content mismatch, unsafe local path or memory limit.
 */
export async function validateWorkspacePackage(source, prepared) {
  requireValid(object(prepared) && object(prepared.metadata) && typeof prepared.executionHash === 'string' && HASH.test(prepared.executionHash), 'Invalid authoritative execution package.');
  const metadata = parseMetadata(source);
  requireValid(stable(metadata) === stable(prepared.metadata), 'Execution package metadata differs from its entry source.');
  requireValid(typeof prepared.sourceHash === 'string' && HASH.test(prepared.sourceHash) && await sourceHash(source) === prepared.sourceHash, 'Execution package source hash differs from its exact source.');
  requireValid(Array.isArray(prepared.requires) && prepared.requires.length === metadata.requires.length && object(prepared.resources) && Object.keys(prepared.resources).length === metadata.resources.length, 'Execution package dependency schema differs from its metadata.');
  const requires = prepared.requires.map((value, index) => dependency(value, metadata.requires[index])), resources = Object.create(null);
  for (const item of metadata.resources) {
    requireValid(Object.hasOwn(prepared.resources, item.name), 'Execution package resource is missing.');
    resources[item.name] = dependency(prepared.resources[item.name], item.url);
  }
  requireValid(prepared.compiledSource === undefined || typeof prepared.compiledSource === 'string' && prepared.compiledSource.length > 0 && new TextEncoder().encode(prepared.compiledSource).length <= budgets().bundleBytes, 'Compiled entry source must be nonempty and within budgets.bundleBytes.');
  requireValid(Array.isArray(prepared.localFiles) && prepared.localFiles.length <= 64, 'Execution package may contain at most 64 local dependencies.');
  let total = 0, previous = ''; const localFiles = [];
  for (const item of prepared.localFiles) {
    requireValid(object(item) && Object.keys(item).every(key => ['path', 'sourceHash', 'base64'].includes(key)) && typeof item.path === 'string' && item.path.length > 0 && item.path.length <= 4096 && !/[\\:\u0000-\u001f]/.test(item.path) && item.path.split('/').every(part => part && part !== '.' && part !== '..') && item.path > previous && typeof item.sourceHash === 'string' && HASH.test(item.sourceHash), 'Invalid, duplicate or unsorted local dependency path/hash.');
    const data = bytes(item.base64, budgets().dependencyBytes); total += data.length;
    requireBudget('dependenciesBytes', total, 'Local execution dependencies');
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data)), byte => byte.toString(16).padStart(2, '0')).join('');
    requireValid(digest === item.sourceHash, 'Local dependency hash differs from its exact bytes.');
    localFiles.push({ path: item.path, sourceHash: item.sourceHash, base64: item.base64 }); previous = item.path;
  }
  const result = { metadata, sourceHash: prepared.sourceHash, requires, resources,
    ...(prepared.compiledSource !== undefined ? { compiledSource: prepared.compiledSource } : {}), localFiles, executionHash: prepared.executionHash };
  requireValid(await workspaceExecutionHash(result) === prepared.executionHash, 'Execution package hash does not match its contents.');
  return result;
}
