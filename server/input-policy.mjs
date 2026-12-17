/** Host-owned policy. The extension can change permissions. MCP clients cannot. */
import { randomUUID } from 'node:crypto';
import { BridgeError } from './bridge.mjs';

export const DEFAULT_INPUT = Object.freeze({
  enabled: false,
  keyboard: true,
  mouse: true,
  touch: false,
  confirm: true,
});
const fields = Object.keys(DEFAULT_INPUT);
export function inputPolicy(value = DEFAULT_INPUT) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length !== fields.length ||
    fields.some((k) => !Object.hasOwn(value, k) || typeof value[k] !== 'boolean')
  ) {
    throw new BridgeError('INVALID_PARAMS', 'Expected all five native input settings as booleans.');
  }
  return Object.fromEntries(fields.map((k) => [k, value[k]]));
}

export function inputKind(action) {
  if (['type', 'key'].includes(action)) return 'keyboard';
  if (['tap', 'swipe', 'pinch', 'longPress'].includes(action)) return 'touch';
  if (['focus', 'click', 'drag', 'hover', 'scroll'].includes(action)) return 'mouse';
  throw new BridgeError('INVALID_PARAMS', 'Unknown native action.');
}

/** One in-flight action, one short-lived decision, bound to the authenticated target profile. */
export class InputPolicy {
  constructor(host) {
    this.host = host;
    this.active = null;
    this.pending = null;
    this.blocked = false;
    this.changes = 0;
  }
  get settings() {
    const value = inputPolicy(this.host.state.config.nativeInput);
    if (this.blocked || !this.host.state.config.enabled) value.enabled = false;
    return value;
  }
  get revision() {
    return this.host.daemonId + '/' + this.changes;
  }
  status(peer) {
    return {
      settings: this.settings,
      revision: this.revision,
      supported: process.platform === 'win32' && process.arch === 'x64',
      pending: this.pending?.peer === peer ? this.pending.summary : null,
    };
  }
  interrupt(peer) {
    if (peer && peer !== this.active?.peer) return;
    this.active?.controller.abort();
  }
  stop() {
    this.blocked = true;
    this.changes++;
    this.interrupt();
  }
  saved() {
    this.blocked = false;
    this.changes++;
    this.interrupt();
  }
  begin(peer, action) {
    const policy = this.settings;
    const kind = inputKind(action);
    if (!policy.enabled || !policy[kind])
      throw new BridgeError(
        'INPUT_DISABLED',
        'Native ' + kind + ' input is off. Check Settings → Native input.',
      );
    if (this.active) throw new BridgeError('BUSY', 'Another desktop action is running.');
    const controller = new AbortController();
    const session = { peer, controller, signal: controller.signal, confirm: policy.confirm };
    this.active = session;
    return session;
  }
  finish(session) {
    if (this.active === session) {
      this.interrupt();
      this.active = null;
    }
  }
  async authorize(session, params, origin, documentId) {
    if (session !== this.active || session.signal.aborted)
      throw new BridgeError('INPUT_STOPPED', 'Native input stopped.');
    if (!session.confirm) return;
    const summary = {
      id: randomUUID(),
      action: params.action,
      tabId: params.tabId,
      origin,
      target: params.target.slice(0, 180),
      expiresAt: Date.now() + 25000,
    };
    await new Promise((resolve, reject) => {
      const abort = () => finish(false, 'INPUT_STOPPED');
      const timer = setTimeout(() => finish(false, 'APPROVAL_TIMEOUT'), 25000);
      const finish = (allowed, code) => {
        clearTimeout(timer);
        session.signal.removeEventListener('abort', abort);
        this.pending = null;
        if (allowed) resolve();
        else reject(new BridgeError(code, 'Native input was not approved in the target browser popup.'));
      };
      this.pending = { peer: session.peer, summary, documentId, finish };
      session.signal.addEventListener('abort', abort, { once: true });
    });
  }
  decide(peer, { id, allow, tabId, documentId }) {
    const p = this.pending;
    if (
      !p ||
      p.peer !== peer ||
      p.summary.id !== id ||
      typeof allow !== 'boolean' ||
      p.summary.expiresAt <= Date.now() ||
      (allow && (tabId !== p.summary.tabId || p.documentId !== documentId))
    )
      throw new BridgeError(
        'STALE_APPROVAL',
        'This action is no longer awaiting your approval in this document.',
      );
    p.finish(allow, 'INPUT_DENIED');
    return { accepted: true };
  }
}
