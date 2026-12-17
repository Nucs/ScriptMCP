/** Shared validation and hashing primitives; no browser state is touched on import. */
export const VERSION = '0.11.0';

const MiB = 1024 * 1024;
/**
 * Hard ceilings for every budget. They are structural, not policy: the library database is one JSON document, and its
 * crash-safe transaction journal holds two copies of it in one JavaScript string (V8 caps strings at about 512 Mi
 * characters), so the database cannot pass 192 MiB; a single file is staged in memory on each hop.
 * A configured budget above its ceiling is refused, never silently raised.
 */
export const BUDGET_CEILINGS = Object.freeze({
  fileBytes: 1024 * MiB, stagedPageBytes: 2048 * MiB, transferBytes: 4096 * MiB, inlineResultBytes: 16 * MiB,
  sourceBytes: 128 * MiB, valuesBytes: 128 * MiB, bundleBytes: 128 * MiB, dependencyBytes: 128 * MiB,
  dependenciesBytes: 192 * MiB, databaseBytes: 192 * MiB
});
/**
 * Budgets used when config.json names none (256 MiB per file).
 * fileBytes: one file or one call's payload; stagedPageBytes: data parked in one page document at once;
 * transferBytes: all parts in flight on one host or connection; inlineResultBytes: larger tool results are written
 * to a file; source/values/bundle/dependency/dependencies/database: the saved library.
 */
export const DEFAULT_BUDGETS = Object.freeze({
  fileBytes: 256 * MiB, stagedPageBytes: 512 * MiB, transferBytes: 1024 * MiB, inlineResultBytes: 256 * 1024,
  sourceBytes: 64 * MiB, valuesBytes: 64 * MiB, bundleBytes: 64 * MiB, dependencyBytes: 64 * MiB,
  dependenciesBytes: 128 * MiB, databaseBytes: 192 * MiB
});
let activeBudgets = { ...DEFAULT_BUDGETS };

/**
 * Validate a (partial) budget object against the ceilings.
 * @param {unknown} input Budget overrides, e.g. config.json "budgets"; undefined means defaults.
 * @returns {object} A complete, frozen budget object (missing names take their defaults).
 * @throws {Error} VALIDATION_ERROR for unknown names, non-integers, values below 1 KiB or above a ceiling.
 */
export function normalizeBudgets(input) {
  if (input === undefined || input === null) return Object.freeze({ ...DEFAULT_BUDGETS });
  requireValid(typeof input === 'object' && !Array.isArray(input), 'budgets must be a JSON object.');
  const result = { ...DEFAULT_BUDGETS };
  for (const [name, value] of Object.entries(input)) {
    requireValid(Object.hasOwn(BUDGET_CEILINGS, name), `Unknown budget: ${name}.`);
    requireValid(Number.isSafeInteger(value) && value >= 1024 && value <= BUDGET_CEILINGS[name], `Budget ${name} must be an integer from 1024 to ${BUDGET_CEILINGS[name]}.`);
    result[name] = value;
  }
  return Object.freeze(result);
}

/**
 * Current budgets of this process (the host's config, or what the host last announced to the extension).
 * @returns {object} Complete frozen budget object.
 */
export function budgets() { return activeBudgets; }

/**
 * Replace this process's budgets.
 * @param {unknown} input Partial or complete budgets.
 * @returns {object} The new complete budgets.
 * @throws {Error} VALIDATION_ERROR (see normalizeBudgets); the previous budgets stay in force.
 */
export function setBudgets(input) { activeBudgets = normalizeBudgets(input); return activeBudgets; }

/**
 * Render a byte count for messages ("64 MiB", "256 KiB").
 * @param {number} bytes Byte count.
 * @returns {string} Human-readable size.
 */
export function sizeText(bytes) { return bytes % MiB === 0 ? `${bytes / MiB} MiB` : bytes % 1024 === 0 ? `${bytes / 1024} KiB` : `${bytes} bytes`; }

/**
 * Throw BUDGET_EXCEEDED unless bytes fit the named budget.
 * @param {string} name Budget name (a key of DEFAULT_BUDGETS).
 * @param {number} bytes Measured size.
 * @param {string} what What was measured, for the message ("Script source").
 * @returns {void}
 * @throws {Error} BUDGET_EXCEEDED naming the config.json setting to raise.
 */
export function requireBudget(name, bytes, what) {
  const limit = activeBudgets[name];
  if (bytes > limit) throw fault('BUDGET_EXCEEDED', `${what} is ${sizeText(bytes)}, over the ${sizeText(limit)} budget (config.json budgets.${name}).`, { budget: name, limit, bytes });
}

/** Ceiling for one saved source; actual saves are checked against budgets().sourceBytes. */
export const MAX_SOURCE_BYTES = BUDGET_CEILINGS.sourceBytes;
/** Ceiling for one script's values; actual saves are checked against budgets().valuesBytes. */
export const MAX_VALUES_BYTES = BUDGET_CEILINGS.valuesBytes;
/** Largest single unsplit WebSocket frame (kept for 0.9.x peers); longer messages travel as parts (transfer.js). */
export const MAX_BRIDGE_BYTES = 32 * 1024 * 1024;

/** Construct a serializable application failure. @param {string} code Stable code. @param {string} message Explanation. @param {object} [details] Context. @returns {Error} Typed error. */
export function fault(code, message, details) {
  return Object.assign(new Error(message), { code, ...(details ? { details } : {}) });
}

/** Serialize a caught failure without stack/internal credentials. @param {unknown} error Failure. @returns {object} Public error. */
export function errorData(error) {
  return { code: error?.code || 'INTERNAL_ERROR', message: error?.message || String(error), ...(error?.details ? { details: error.details } : {}) };
}

/** Reject an invalid assertion. @param {boolean} condition Validity. @param {string} message Error text. @returns {void} @throws {Error} VALIDATION_ERROR. */
export function requireValid(condition, message) {
  if (!condition) throw fault('VALIDATION_ERROR', message);
}

/** Copy strictly JSON-compatible data, rejecting lossy conversion. @param {unknown} value Input. @returns {unknown} Independent JSON value. @throws {Error} Invalid/cyclic/oversized data. */
export function jsonValue(value) {
  const seen = new Set();
  /** Check a nested value before stringify. @param {unknown} item Value. @returns {void} @throws {Error} Unsupported value. */
  function visit(item) {
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return;
    if (typeof item === 'number') return requireValid(Number.isFinite(item), 'Values must use finite numbers.');
    requireValid(item && typeof item === 'object' && (Array.isArray(item) || Object.getPrototypeOf(item) === Object.prototype || Object.getPrototypeOf(item) === null), 'Values must be JSON-compatible.');
    requireValid(!seen.has(item), 'Cyclic values are not supported.');
    if (Array.isArray(item)) for (let i = 0; i < item.length; i++) requireValid(Object.hasOwn(item, i), 'Sparse arrays are not JSON-compatible.');
    seen.add(item);
    for (const child of Object.values(item)) visit(child);
    seen.delete(item);
  }
  visit(value);
  const text = JSON.stringify(value);
  requireBudget('valuesBytes', new TextEncoder().encode(text).length, 'The values object');
  return JSON.parse(text);
}

/** Validate a dictionary of stored values. @param {unknown} value Input. @returns {object} Copy. @throws {Error} Invalid values. */
export function valueObject(value) {
  requireValid(value !== null && typeof value === 'object' && !Array.isArray(value), 'Values must be a JSON object.');
  return jsonValue(value);
}

/** Hash exact UTF-8 source. @param {string} source Source bytes represented as text. @returns {Promise<string>} Lowercase SHA-256. */
export async function sourceHash(source) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(source));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}

/** Create a per-script opaque capability. @returns {string} 256-bit hex token. */
export function capability() {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, '0')).join('');
}

/** Compare revision without coercion. @param {number} expected Caller revision. @param {number} actual Current revision. @returns {void} @throws {Error} CONFLICT or invalid revision. */
export function checkRevision(expected, actual) {
  requireValid(Number.isSafeInteger(expected) && expected >= 0, 'An expectedRevision integer is required.');
  if (expected !== actual) throw fault('CONFLICT', 'This record changed. Reload it before saving.', { expectedRevision: expected, actualRevision: actual });
}
