/**
 * Sizeless transport for ScriptMCP: a JSON text message of any length crosses each hop (stdio proxy ⇄ host RPC, host ⇄
 * extension WebSocket) as bounded parts, so no hop needs a whole-message size limit. Only budgets remain, and they bound
 * memory, not message size.
 *
 * Shared verbatim by the host (Node) and the extension (Chrome service worker, Firefox event page), so it uses neither
 * Node nor browser-specific APIs. Callers own sockets and HTTP; this module only splits, validates and reassembles.
 *
 * Why characters, not bytes: JSON text is split as a JavaScript string. A part of PART_CHARS characters is at most
 * 6 × PART_CHARS bytes on the wire (every character escaped as \uXXXX in the worst case), which stays below the 32 MiB
 * frame ceiling that older peers still enforce, while typical text is about one byte per character.
 */
import { fault, requireValid } from './common.js';

/** Characters of JSON text per part (2 Mi). Small enough for any frame ceiling, large enough to keep part counts low. */
export const PART_CHARS = 2 * 1024 * 1024;
/** An incomplete transfer that receives no part for this long is dropped, releasing its budget. */
export const PART_TTL_MS = 120000;
/** Wire type of one part of a split message. */
export const PART_TYPE = 'part';

const ID = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Split text into parts of at most `size` characters.
 * A surrogate pair can be cut between two parts; each part is still a valid JavaScript string, JSON.stringify escapes
 * the lone halves, and joining the parsed parts restores the pair exactly.
 * @param {string} text Complete text, usually one JSON message.
 * @param {number} [size=PART_CHARS] Maximum characters per part (positive integer).
 * @returns {string[]} At least one part; their concatenation equals text.
 * @throws {TypeError} When text is not a string or size is not a positive safe integer.
 */
export function splitText(text, size = PART_CHARS) {
  if (typeof text !== 'string') throw new TypeError('splitText needs a string.');
  if (!Number.isSafeInteger(size) || size < 1) throw new TypeError('Invalid part size.');
  if (text.length <= size) return [text];
  const parts = [];
  for (let start = 0; start < text.length; start += size) parts.push(text.slice(start, start + size));
  return parts;
}

/**
 * Build the wire envelopes that carry one long message as parts.
 * @param {string} id Transfer identity, unique per sender connection ([A-Za-z0-9_-], 1-128 characters).
 * @param {string} text Complete message text.
 * @param {number} [size=PART_CHARS] Maximum characters per part.
 * @returns {object[]} Envelopes {type:'part', id, seq, total, data}, in order.
 * @throws {TypeError} Invalid id, text or size.
 */
export function partEnvelopes(id, text, size = PART_CHARS) {
  if (typeof id !== 'string' || !ID.test(id)) throw new TypeError('Invalid transfer id.');
  const parts = splitText(text, size);
  return parts.map((data, seq) => ({ type: PART_TYPE, id, seq, total: parts.length, data }));
}

/**
 * Validate one part's fields without trusting the sender: ids, counters and sizes are checked before anything is
 * buffered, so a malformed peer cannot allocate memory with a bogus total.
 * @param {object} part Candidate {id, seq, total, data}.
 * @param {number} maxChars Budget for the whole message, in characters.
 * @param {number} [size=PART_CHARS] Largest allowed part.
 * @returns {void}
 * @throws {Error} VALIDATION_ERROR for malformed fields; BUDGET_EXCEEDED when the declared total cannot fit maxChars.
 */
export function checkPart(part, maxChars, size = PART_CHARS) {
  requireValid(part && typeof part === 'object' && typeof part.id === 'string' && ID.test(part.id), 'Invalid transfer part id.');
  requireValid(Number.isSafeInteger(part.total) && part.total >= 1 && Number.isSafeInteger(part.seq) && part.seq >= 0 && part.seq < part.total, 'Invalid transfer part counters.');
  requireValid(typeof part.data === 'string' && part.data.length <= size, 'Invalid transfer part data.');
  // Every part but the last is full, so the declared total implies a minimum size that must fit the budget.
  if ((part.total - 1) * size >= maxChars + size) throw fault('BUDGET_EXCEEDED', `A transfer of ${part.total} parts exceeds the transfer budget (budgets.transferBytes).`);
}

/**
 * Collects parts of messages arriving on one connection and yields each message once complete.
 * Parts of different messages may interleave; parts of one message may arrive in any order. Memory is bounded by
 * maxChars across all incomplete messages; stale transfers expire after ttlMs without a new part.
 */
export class Reassembler {
  /**
   * @param {object} options Limits and clock.
   * @param {number} options.maxChars Characters that all incomplete messages together may hold.
   * @param {number} [options.ttlMs=PART_TTL_MS] Idle time after which an incomplete message is dropped.
   * @param {() => number} [options.clock=Date.now] Time source (tests).
   * @param {number} [options.partChars=PART_CHARS] Largest allowed part.
   * @throws {TypeError} When maxChars or ttlMs is not a positive safe integer.
   */
  constructor({ maxChars, ttlMs = PART_TTL_MS, clock = () => Date.now(), partChars = PART_CHARS }) {
    if (!Number.isSafeInteger(maxChars) || maxChars < 1 || !Number.isSafeInteger(ttlMs) || ttlMs < 1) throw new TypeError('Invalid reassembly limits.');
    this.maxChars = maxChars; this.ttlMs = ttlMs; this.clock = clock; this.partChars = partChars;
    this.pending = new Map(); this.used = 0;
  }

  /**
   * Add one part; returns the complete text when this part finished its message.
   * @param {object} part Envelope fields {id, seq, total, data}.
   * @returns {string|null} The joined message, or null while parts are missing.
   * @throws {Error} VALIDATION_ERROR (malformed, duplicate or inconsistent part) or BUDGET_EXCEEDED (memory budget);
   * the failed transfer is dropped either way so a broken sender cannot pin memory.
   */
  add(part) {
    this.sweep();
    checkPart(part, this.maxChars, this.partChars);
    let entry = this.pending.get(part.id);
    if (!entry) { entry = { total: part.total, parts: new Array(part.total), count: 0, chars: 0, touched: this.clock() }; this.pending.set(part.id, entry); }
    try {
      requireValid(entry.total === part.total, 'Transfer part total changed mid-transfer.');
      requireValid(entry.parts[part.seq] === undefined, 'Duplicate transfer part.');
      if (this.used + part.data.length > this.maxChars) throw fault('BUDGET_EXCEEDED', 'Incomplete transfers exceed the transfer budget (budgets.transferBytes).');
    } catch (error) { this.drop(part.id); throw error; }
    entry.parts[part.seq] = part.data; entry.count++; entry.chars += part.data.length; entry.touched = this.clock(); this.used += part.data.length;
    if (entry.count < entry.total) return null;
    this.drop(part.id);
    return entry.parts.join('');
  }

  /**
   * Forget one transfer and release its budget.
   * @param {string} id Transfer id.
   * @returns {void}
   */
  drop(id) { const entry = this.pending.get(id); if (!entry) return; this.used -= entry.chars; this.pending.delete(id); }

  /**
   * Drop transfers idle for longer than ttlMs.
   * @returns {number} How many transfers were dropped.
   */
  sweep() {
    const now = this.clock(); let dropped = 0;
    for (const [id, entry] of this.pending) if (now - entry.touched > this.ttlMs) { this.drop(id); dropped++; }
    return dropped;
  }

  /**
   * Drop every incomplete transfer (connection closed).
   * @returns {void}
   */
  clear() { this.pending.clear(); this.used = 0; }
}

/**
 * Host-side store for request/response transfers over stateless HTTP RPC: a client uploads a long request's parts
 * (put) before naming the transfer in its call, and pulls a long response's parts (read) after the call answered with
 * a transfer handle. Uploads and downloads share one character budget and expire when idle.
 */
export class TransferStore {
  /**
   * @param {object} options Limits and clock.
   * @param {number} options.maxChars Characters all stored transfers together may hold.
   * @param {number} [options.ttlMs=PART_TTL_MS] Idle expiry.
   * @param {() => number} [options.clock=Date.now] Time source.
   * @param {() => string} [options.newId] Download id generator (defaults to crypto.randomUUID).
   * @throws {TypeError} Invalid limits.
   */
  constructor({ maxChars, ttlMs = PART_TTL_MS, clock = () => Date.now(), newId = () => globalThis.crypto.randomUUID() }) {
    this.uploads = new Reassembler({ maxChars, ttlMs, clock });
    this.complete = new Map(); this.downloads = new Map(); this.maxChars = maxChars; this.ttlMs = ttlMs; this.clock = clock; this.newId = newId;
  }

  /** @returns {number} Characters held by complete uploads and offered downloads (uploads in progress are counted by the reassembler). */
  heldChars() { let total = 0; for (const value of this.complete.values()) total += value.text.length; for (const value of this.downloads.values()) total += value.text.length; return total; }

  /**
   * Store one uploaded part.
   * @param {object} part {id, seq, total, data}.
   * @returns {{id: string, complete: boolean}} Whether the upload is now complete.
   * @throws {Error} VALIDATION_ERROR or BUDGET_EXCEEDED.
   */
  put(part) {
    this.sweep();
    requireValid(!this.complete.has(part?.id), 'This transfer is already complete.');
    const text = this.uploads.add(part);
    if (text === null) return { id: part.id, complete: false };
    if (this.uploads.used + this.heldChars() + text.length > this.maxChars) throw fault('BUDGET_EXCEEDED', 'Stored transfers exceed the transfer budget (budgets.transferBytes).');
    this.complete.set(part.id, { text, touched: this.clock() });
    return { id: part.id, complete: true };
  }

  /**
   * Take a complete upload's text (once).
   * @param {string} id Transfer id named by the call.
   * @returns {string} The uploaded text.
   * @throws {Error} TRANSFER_NOT_FOUND when unknown, incomplete or expired.
   */
  take(id) {
    this.sweep();
    const value = typeof id === 'string' ? this.complete.get(id) : undefined;
    if (!value) throw fault('TRANSFER_NOT_FOUND', 'The uploaded request is missing, incomplete or expired; upload it again.');
    this.complete.delete(id); return value.text;
  }

  /**
   * Offer a long response for download in parts.
   * @param {string} text Complete response text.
   * @param {number} [size=PART_CHARS] Characters per part.
   * @returns {{id: string, total: number, chars: number}} The handle the client pulls with read().
   * @throws {Error} BUDGET_EXCEEDED when the store cannot hold it.
   */
  offer(text, size = PART_CHARS) {
    this.sweep();
    if (this.uploads.used + this.heldChars() + text.length > this.maxChars) throw fault('BUDGET_EXCEEDED', 'The response exceeds the transfer budget (budgets.transferBytes).');
    const id = this.newId(), total = Math.max(1, Math.ceil(text.length / size));
    this.downloads.set(id, { text, size, total, next: 0, touched: this.clock() });
    return { id, total, chars: text.length };
  }

  /**
   * Read one part of an offered download; the last part releases it.
   * @param {object} request {id, seq}.
   * @returns {{data: string, seq: number, total: number}} The part.
   * @throws {Error} TRANSFER_NOT_FOUND for an unknown/expired id, VALIDATION_ERROR for a bad seq.
   */
  read({ id, seq } = {}) {
    this.sweep();
    const value = typeof id === 'string' ? this.downloads.get(id) : undefined;
    if (!value) throw fault('TRANSFER_NOT_FOUND', 'The response transfer is missing or expired; repeat the call.');
    requireValid(Number.isSafeInteger(seq) && seq >= 0 && seq < value.total, 'Invalid transfer part number.');
    value.touched = this.clock();
    const data = value.text.slice(seq * value.size, (seq + 1) * value.size);
    if (seq === value.total - 1) this.downloads.delete(id);
    return { data, seq, total: value.total };
  }

  /**
   * Expire idle uploads and downloads.
   * @returns {void}
   */
  sweep() {
    const now = this.clock();
    this.uploads.sweep();
    for (const [id, value] of this.complete) if (now - value.touched > this.ttlMs) this.complete.delete(id);
    for (const [id, value] of this.downloads) if (now - value.touched > this.ttlMs) this.downloads.delete(id);
  }
}
