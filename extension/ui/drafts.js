/** Profile-local crash recovery. Each editor session owns its own keys; Git never receives these drafts. */
const PREFIX = 'scriptmcp-recovery-v1:';
const token = value => typeof value === 'string' && /^[a-f\d-]{36}$/i.test(value);

/** Serialize recovery writes/removes so a delayed save cannot resurrect an explicitly discarded draft. */
export class DraftRecovery {
  /** @param {object} storage chrome.storage.local-shaped adapter. @param {string} owner Random session identity. */
  constructor(storage, owner) { if (!storage || !token(owner)) throw new Error('Invalid recovery storage/session.'); this.storage = storage; this.owner = owner; this.tail = Promise.resolve(); }
  /** Build only this session's namespaced key. @param {string} draftId Stable draft identity. @returns {string} Key. */
  key(draftId) { if (!token(draftId)) throw new Error('Invalid recovery draft ID.'); return PREFIX + this.owner + ':' + draftId; }
  /** Wait for earlier writes while preserving errors for callers. @param {Function} work IO operation. @returns {Promise<unknown>} Result. */
  enqueue(work) { const pending = this.tail.then(work); this.tail = pending.catch(() => {}); return pending; }
  /** Read only recovery entries, never the script database or credentials. @returns {Promise<object[]>} Valid recovery records with storage keys. */
  async list() {
    await this.tail;
    const keys = typeof this.storage.getKeys === 'function' ? (await this.storage.getKeys()).filter(key => key.startsWith(PREFIX)) : Object.keys(await this.storage.get(null)).filter(key => key.startsWith(PREFIX));
    const values = keys.length ? await this.storage.get(keys) : {};
    return Object.entries(values).filter(([key, value]) => key.startsWith(PREFIX) && value?.schema === 1 && token(value.owner) && token(value.draftId) && typeof value.source === 'string' && typeof value.values === 'string' && typeof value.sourceBase === 'string' && typeof value.valuesBase === 'string' && Number.isFinite(value.savedAt))
      .map(([key, value]) => ({ ...value, key })).sort((a, b) => b.savedAt - a.savedAt);
  }
  /** Persist a full source/value recovery snapshot under an isolated session key. @param {object} snapshot Exact draft/baseline text. @returns {Promise<object>} Stored entry. @throws {Error} Storage or size failure; never reported as saved prematurely. */
  save(snapshot) {
    const key = this.key(snapshot.draftId), entry = { ...snapshot, schema: 1, owner: this.owner, savedAt: Date.now(), saveId: crypto.randomUUID() };
    delete entry.key;
    if (new TextEncoder().encode(JSON.stringify(entry)).length > 24 * 1024 * 1024) return Promise.reject(new Error('Recovery draft exceeds 24 MiB. Download a copy before closing.'));
    return this.enqueue(async () => { await this.storage.set({ [key]: entry }); return { ...entry, key }; });
  }
  /** Discard this session's snapshot only after earlier writes settle. @param {string} draftId Session draft ID. @returns {Promise<void>} Removed. */
  remove(draftId) { const key = this.key(draftId); return this.enqueue(() => this.storage.remove(key)); }
  /** Remove the exact reviewed recovery record, refusing to delete a concurrent editor's newer work. @param {object} record Previously listed entry. @returns {Promise<boolean>} Removed or changed. */
  discard(record) {
    if (typeof record?.key !== 'string' || !record.key.startsWith(PREFIX)) return Promise.reject(new Error('Invalid recovery record.'));
    return this.enqueue(async () => { const current = (await this.storage.get(record.key))[record.key]; if (!current || current.saveId !== record.saveId || current.savedAt !== record.savedAt || current.source !== record.source || current.values !== record.values) return false; await this.storage.remove(record.key); return true; });
  }
}
