/** Ephemeral Firefox bootstrap tickets. No master credential is returned to Firefox. */
import { createHash, randomBytes } from 'node:crypto';
import { FIREFOX_EXTENSION_ID, firefoxOrigin } from './config.mjs';
import { BridgeError } from './bridge.mjs';

const digest = token => createHash('sha256').update(token).digest('hex');
/** Bound pending native enrollments to one origin/addon/listener and consume each secret once. */
export class NativeTickets {
  /** @param {object} [options] Trusted timing/capacity overrides for isolated tests. */
  constructor({ ttlMs = 30000, maximum = 64, now = Date.now } = {}) {
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > 120000 || !Number.isSafeInteger(maximum) || maximum < 1 || maximum > 256) throw new TypeError('Invalid native ticket limits.');
    this.ttlMs = ttlMs; this.maximum = maximum; this.now = now; this.pending = new Map();
  }
  /** Remove expired enrollment state without timers or durable writes. */
  prune() { const now = this.now(); for (const [key, ticket] of this.pending) if (ticket.expiresAt <= now) this.pending.delete(key); }
  /** Mint only for the fixed Firefox add-on and a verified listener. */
  issue(origin, extensionId, endpoint) {
    if (!firefoxOrigin(origin) || extensionId !== FIREFOX_EXTENSION_ID) throw new BridgeError('INVALID_PARAMS', 'Invalid Firefox bootstrap identity.');
    this.prune();
    if (this.pending.size >= this.maximum) throw new BridgeError('BUSY', 'Too many pending Firefox bootstrap requests. Retry after the ticket deadline.');
    const token = randomBytes(32).toString('base64url');
    this.pending.set(digest(token), { origin, extensionId, endpoint, expiresAt: this.now() + this.ttlMs });
    return token;
  }
  /** Only origins with a still-pending ticket may open a Firefox WebSocket handshake. */
  enrolled(origin, endpoint) { this.prune(); return firefoxOrigin(origin) && [...this.pending.values()].some(ticket => ticket.origin === origin && ticket.endpoint === endpoint); }
  /** Authenticate synchronously before profile registration; mismatches cannot consume another origin's ticket. */
  consume(token, origin, extensionId, endpoint) {
    this.prune();
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) return false;
    const key = digest(token), ticket = this.pending.get(key);
    if (!ticket || ticket.origin !== origin || ticket.extensionId !== extensionId || ticket.endpoint !== endpoint) return false;
    this.pending.delete(key); return true;
  }
  /** Clear credentials on host shutdown. */
  clear() { this.pending.clear(); }
}
