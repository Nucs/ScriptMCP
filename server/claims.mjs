/**
 * Tab claims: a session claims a browser tab, and other sessions'
 * calls that change that tab (evaluate, job cancel, navigate, activate, network watches, a screenshot that switches tabs)
 * are refused with TAB_CLAIMED unless they pass force:true. Reading (tab lists, screenshots without switching, network
 * reads) stays open to everyone.
 *
 * The stdio proxy uses Codex's per-call thread ID or the Claude session ID so a restarted proxy keeps its claims.
 * Caller IDs coordinate cooperating clients. Claims expire
 * ttlMinutes after the owner's last call on the tab and survive host restarts (claims.json in the ScriptMCP home).
 */
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { fault, requireValid } from '../extension/lib/common.js';

/** Minutes a claim lasts after its owner's last call when no ttlMinutes is given. */
export const DEFAULT_CLAIM_MINUTES = 30;

/**
 * Render a time as local HH:MM for messages a person reads.
 * @param {number} ms Epoch milliseconds.
 * @returns {string} Local hours and minutes.
 */
function clockText(ms) { const date = new Date(ms); return String(date.getHours()).padStart(2, '0') + ':' + String(date.getMinutes()).padStart(2, '0'); }

/** All claims of one host, keyed by profile and tab. */
export class ClaimStore {
  /**
   * @param {object} options Location and clock.
   * @param {string} options.home ScriptMCP home folder (claims.json lives there).
   * @param {() => number} [options.clock=Date.now] Time source (tests).
   * @param {(profileKey: string) => void} [options.onChange] Called after a profile's claims changed (broadcast to the browser).
   */
  constructor({ home, clock = () => Date.now(), onChange = () => {} }) {
    this.path = join(home, 'claims.json'); this.clock = clock; this.onChange = onChange; this.claims = new Map(); this.saving = Promise.resolve();
  }

  /**
   * Load saved claims, dropping expired ones; a missing or corrupt file starts empty (claims are a convenience, never
   * a reason for the host not to start).
   * @returns {Promise<void>} Resolves once loaded.
   */
  async load() {
    try {
      const saved = JSON.parse(await readFile(this.path, 'utf8'));
      for (const claim of Array.isArray(saved?.claims) ? saved.claims : []) {
        if (typeof claim?.profileKey !== 'string' || !Number.isSafeInteger(claim.tabId) || typeof claim.owner !== 'string' || !(claim.expiresAt > this.clock())) continue;
        this.claims.set(this.key(claim.profileKey, claim.tabId), claim);
      }
    } catch { this.claims.clear(); }
  }

  /**
   * Persist claims atomically; writes are chained so two quick changes cannot reorder.
   * @returns {Promise<void>} Resolves when this change is on disk (failures are swallowed: claims stay in memory).
   */
  save() {
    const body = JSON.stringify({ version: 1, claims: [...this.claims.values()] }, null, 1) + '\n';
    this.saving = this.saving.then(async () => {
      const temporary = this.path + '.' + randomBytes(4).toString('hex') + '.tmp';
      try { await writeFile(temporary, body, { flag: 'wx' }); await rename(temporary, this.path); }
      catch { await unlink(temporary).catch(() => {}); }
    });
    return this.saving;
  }

  /**
   * Map key of one tab in one profile.
   * @param {string} profileKey Host profile key ("firefox:<id>" for Firefox). @param {number} tabId Native tab id.
   * @returns {string} Key.
   */
  key(profileKey, tabId) { return profileKey + '#' + tabId; }

  /**
   * The live claim on a tab, or null; an expired claim is removed on sight.
   * @param {string} profileKey Profile key. @param {number} tabId Tab id.
   * @returns {object|null} Claim {profileKey, tabId, owner, ownerLabel, label, ttlMs, claimedAt, expiresAt}.
   */
  get(profileKey, tabId) {
    const key = this.key(profileKey, tabId), claim = this.claims.get(key);
    if (!claim) return null;
    if (claim.expiresAt <= this.clock()) { this.claims.delete(key); void this.save(); this.onChange(profileKey); return null; }
    return claim;
  }

  /**
   * The error another session gets.
   * @param {object} claim Live claim. @param {number} tabId Tab id.
   * @returns {Error} TAB_CLAIMED with owner, label and expiry in details.
   */
  claimedError(claim, tabId) {
    return fault('TAB_CLAIMED', `Tab ${tabId} is claimed by ${claim.ownerLabel}${claim.label ? ` ("${claim.label}")` : ''} until ${clockText(claim.expiresAt)}. Pass force:true to override.`,
      { owner: claim.ownerLabel, label: claim.label || null, expiresAt: new Date(claim.expiresAt).toISOString() });
  }

  /**
   * Refuse a changing call on a tab claimed by someone else; renew the caller's own claim.
   * @param {{id: string}} caller Calling client. @param {string} profileKey Profile key. @param {number} tabId Tab id.
   * @param {boolean} [force=false] Override another session's claim (the claim stays).
   * @returns {void}
   * @throws {Error} TAB_CLAIMED when another session holds the tab and force is not set.
   */
  check(caller, profileKey, tabId, force = false) {
    const claim = this.get(profileKey, tabId);
    if (!claim) return;
    if (claim.owner === caller?.id) { claim.expiresAt = this.clock() + claim.ttlMs; void this.save(); return; }
    if (!force) throw this.claimedError(claim, tabId);
  }

  /**
   * Claim (or renew) a tab for the caller.
   * @param {{id: string, label: string}} caller Calling client.
   * @param {string} profileKey Profile key. @param {number} tabId Tab id.
   * @param {object} [options] Claim options.
   * @param {string} [options.label] What the tab is used for (shown to others and in the popup), up to 200 characters.
   * @param {number} [options.ttlMinutes=30] Minutes after the owner's last call (1-1440).
   * @param {boolean} [options.force=false] Take over another session's claim.
   * @returns {object} The claim as shown to callers.
   * @throws {Error} TAB_CLAIMED (held by another session, no force) or VALIDATION_ERROR (bad label/ttl).
   */
  claim(caller, profileKey, tabId, { label, ttlMinutes = DEFAULT_CLAIM_MINUTES, force = false } = {}) {
    requireValid(label === undefined || typeof label === 'string' && label.length <= 200, 'label must be text of at most 200 characters.');
    requireValid(Number.isSafeInteger(ttlMinutes) && ttlMinutes >= 1 && ttlMinutes <= 1440, 'ttlMinutes must be 1 to 1440.');
    const existing = this.get(profileKey, tabId);
    if (existing && existing.owner !== caller.id && !force) throw this.claimedError(existing, tabId);
    const now = this.clock(), ttlMs = ttlMinutes * 60000;
    const claim = { profileKey, tabId, owner: caller.id, ownerLabel: caller.label, label: label || null, ttlMs, claimedAt: existing?.owner === caller.id ? existing.claimedAt : now, expiresAt: now + ttlMs };
    this.claims.set(this.key(profileKey, tabId), claim); void this.save(); this.onChange(profileKey);
    return this.view(claim, caller);
  }

  /**
   * Release a claim.
   * @param {{id: string}} caller Calling client. @param {string} profileKey Profile key. @param {number} tabId Tab id.
   * @param {boolean} [force=false] Release another session's claim.
   * @returns {{released: boolean}} Whether a claim existed and was removed.
   * @throws {Error} TAB_CLAIMED when the claim is another session's and force is not set.
   */
  release(caller, profileKey, tabId, force = false) {
    const claim = this.get(profileKey, tabId);
    if (!claim) return { released: false };
    if (claim.owner !== caller.id && !force) throw this.claimedError(claim, tabId);
    this.claims.delete(this.key(profileKey, tabId)); void this.save(); this.onChange(profileKey);
    return { released: true };
  }

  /**
   * A claim as callers see it.
   * @param {object} claim Stored claim. @param {{id: string}} [caller] Viewer, to mark their own claims.
   * @returns {object} {tabId, owner, label, expiresAt, mine}.
   */
  view(claim, caller) {
    return { tabId: claim.tabId, owner: claim.ownerLabel, label: claim.label, expiresAt: new Date(claim.expiresAt).toISOString(), mine: claim.owner === caller?.id };
  }

  /**
   * Live claims of one profile (for tab lists and the popup).
   * @param {string} profileKey Profile key. @param {{id: string}} [caller] Viewer.
   * @returns {object[]} Views of the live claims.
   */
  forProfile(profileKey, caller) {
    const result = [];
    for (const claim of [...this.claims.values()]) if (claim.profileKey === profileKey && this.get(profileKey, claim.tabId)) result.push(this.view(claim, caller));
    return result;
  }
}
