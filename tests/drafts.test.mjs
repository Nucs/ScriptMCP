/** Exact draft-storage adapter tests: no browser profile or owner data. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DraftRecovery } from '../extension/ui/drafts.js';

/** In-memory async storage with optional write gate. @returns {object} Storage adapter. */
function memory() { const data = {}; return { data, gate: null, async get(keys) { if (keys === null) return structuredClone(data); return Object.fromEntries((Array.isArray(keys) ? keys : [keys]).filter(key => key in data).map(key => [key, structuredClone(data[key])])); }, async getKeys() { return Object.keys(data); }, async set(values) { if (this.gate) await this.gate; Object.assign(data, structuredClone(values)); }, async remove(key) { delete data[key]; } }; }
/** Recovery data may intentionally contain invalid JSON or incomplete source. @param {string} draftId UUID. @returns {object} Draft. */
function draft(draftId = randomUUID()) { return { draftId, scriptId: 'test', name: 'Unsaved', source: '// unfinished', values: '{bad json', sourceBase: '// saved', valuesBase: '{}', sourceRevision: 3, valuesRevision: 4 }; }

test('independent editors retain source and invalid JSON without overwriting each other', async () => {
  const storage = memory(), one = new DraftRecovery(storage, randomUUID()), two = new DraftRecovery(storage, randomUUID()), id = randomUUID();
  await one.save(draft(id)); await two.save({ ...draft(id), source: '// other editor' });
  const saved = await one.list(); assert.equal(saved.length, 2); assert.ok(saved.every(entry => entry.values === '{bad json'));
  await one.remove(id); assert.equal((await two.list()).length, 1); assert.equal((await two.list())[0].source, '// other editor');
});

test('explicit discard waits for an in-flight write and cannot be resurrected by it', async () => {
  const storage = memory(), recovery = new DraftRecovery(storage, randomUUID()), item = draft();
  let release; storage.gate = new Promise(resolve => { release = resolve; });
  const writing = recovery.save(item), removing = recovery.remove(item.draftId); release(); await Promise.all([writing, removing]);
  assert.equal((await recovery.list()).length, 0);
});

test('discard refuses a reviewed recovery record that another editor changed', async () => {
  const storage = memory(), recovery = new DraftRecovery(storage, randomUUID()), item = draft();
  const first = await recovery.save(item); await recovery.save({ ...item, source: '// newer' });
  assert.equal(await recovery.discard(first), false); assert.equal((await recovery.list())[0].source, '// newer');
});
