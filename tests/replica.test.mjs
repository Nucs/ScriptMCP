/** Authoritative host replica invariants, using real metadata/revision logic and isolated async storage. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { ScriptStore, DATABASE_KEY } from '../extension/lib/store.js';
import { sourceHash } from '../extension/lib/common.js';
import { parseMetadata } from '../extension/lib/metadata.js';

/** Synthetic exact source. @param {string} name Identity. @param {string} body Body. @returns {string} Source. */
function source(name = 'One', body = 'void 0;') { return `// ==UserScript==\n// @name ${name}\n// @namespace replica-test\n// @match https://example.test/*\n// @grant GM_getValue\n// ==/UserScript==\n${body}\n`; }
/** Clone-isolated backend. @returns {object} Storage. */
function storage() { return { data: {}, beforeSet: null, async get(key) { return { [key]: structuredClone(this.data[key]) }; }, async set(value) { await this.beforeSet?.(value); Object.assign(this.data, structuredClone(value)); } }; }
/** Real metadata/hash with a recognizable dependency snapshot. @param {string} text Source. @returns {Promise<object>} Fields. */
async function prepare(text) { return { metadata: parseMetadata(text), sourceHash: await sourceHash(text), requires: [{ text: 'private cached dependency' }], resources: [] }; }
/** Start a local replica or host record factory. @param {object} options Hooks. @returns {Promise<object>} Store/storage. */
async function setup(options = {}) { const backend = options.storage || storage(); const store = new ScriptStore(backend, { prepare: options.prepare || prepare, reconcile: options.reconcile || (async () => {}) }); await store.ready; return { store, storage: backend }; }
/** Build valid public host records through the actual store. @param {string[]} names Identities. @returns {Promise<object[]>} Records. */
async function records(names = ['One']) { const { store } = await setup(); return Promise.all(names.map(async name => (await store.dispatch('scripts.create', { source: source(name) })).script)); }
/** Bind a host generation. @param {ScriptStore} store Replica. @param {number} generation Generation. @param {object[]} scripts Records. @param {object} extra Attribution. @returns {Promise<object>} Ack. */
function apply(store, generation, scripts, extra = {}) { return store.applySnapshot({ generation, scripts, ...extra }, { directory: 'C:\\isolated-test\\scripts' }); }
/** Controllable completion gate. @returns {object} Gate. */
function gate() { let resolve; const promise = new Promise(yes => { resolve = yes; }); return { promise, resolve }; }

test('two profiles adopt global IDs/revisions/values but own independent capabilities and dependency snapshots', async () => {
  const [entry] = await records(), a = await setup(), b = await setup();
  entry.values = { shared: true }; entry.valuesRevision = 8; entry.revision = 4; entry.filePath = 'C:\\isolated-test\\scripts\\one.user.js';
  await Promise.all([apply(a.store, 9, [entry]), apply(b.store, 9, [entry])]);
  assert.equal(a.store.record(entry.id).revision, 4);
  assert.equal(b.store.record(entry.id).valuesRevision, 8);
  assert.notEqual(a.store.record(entry.id).capability, b.store.record(entry.id).capability);
  assert.deepEqual(a.store.record(entry.id).values, { shared: true });
  assert.equal((await a.store.dispatch('scripts.get', { id: entry.id })).script.filePath, entry.filePath);
  assert.equal(a.store.record(entry.id).requires[0].text, 'private cached dependency');
});

test('value generations preserve execution capability/cache and publish origin after acknowledged commit', async () => {
  const [entry] = await records(); let prepares = 0;
  const { store } = await setup({ prepare: async text => { prepares++; return prepare(text); } });
  await apply(store, 1, [entry]); const token = store.record(entry.id).capability; const events = [];
  store.onValues = event => { assert.equal(store.db.replica.generation, 2); events.push(event); };
  await apply(store, 2, [{ ...entry, values: { x: 2 }, valuesRevision: 1 }], { contextId: 'origin-context' });
  assert.equal(prepares, 1); assert.equal(store.record(entry.id).capability, token);
  assert.deepEqual(events, [{ id: entry.id, values: { x: 2 }, revision: 1, contextId: 'origin-context' }]);
});

test('human filenames project from paths without changing old snapshot signatures or script capabilities', async () => {
  const [entry] = await records(), { store } = await setup();
  entry.filePath = 'C:\\isolated-test\\scripts\\My folder\\Friendly name.user.js';
  await apply(store, 1, [entry]);
  const signature = store.db.replica.signature, token = store.record(entry.id).capability;
  assert.equal((await store.dispatch('scripts.get', { id: entry.id })).script.filename, 'My folder/Friendly name.user.js');
  const same = await apply(store, 1, [{ ...entry, filename: 'My folder/Friendly name.user.js' }]);
  assert.equal(same.applied, false); assert.equal(store.db.replica.signature, signature);
  await apply(store, 2, [{ ...entry, revision: 2, filePath: 'C:\\isolated-test\\scripts\\Renamed.js', filename: 'Renamed.js' }]);
  const renamed = (await store.dispatch('scripts.get', { id: entry.id })).script;
  assert.equal(renamed.filename, 'Renamed.js'); assert.equal(renamed.source, entry.source);
  assert.equal(store.record(entry.id).capability, token);
  assert.equal((await store.dispatch('scripts.export')).scripts[0].filename, 'Renamed.js');
});

test('source, disable, trash and restore generations revoke previous capabilities', async () => {
  let [entry] = await records(); const { store } = await setup(); await apply(store, 1, [entry]);
  let token = store.record(entry.id).capability;
  const text = source('One', 'console.log(2);');
  const changes = [{ source: text, sourceHash: await sourceHash(text) }, { enabled: false }, { deletedAt: new Date().toISOString() }, { deletedAt: null }];
  for (const [index, change] of changes.entries()) {
    entry = { ...entry, ...change, revision: entry.revision + 1 }; await apply(store, index + 2, [entry]);
    const next = store.record(entry.id, true).capability; assert.notEqual(next, token); token = next;
  }
});

test('invalid batches, duplicates, hash mismatch and revision reuse never alter a committed replica', async () => {
  const [entry, another] = await records(['One', 'Two']); const { store, storage: backend } = await setup(); await apply(store, 1, [entry]);
  const before = structuredClone(backend.data);
  for (const batch of [[entry, { ...another, sourceHash: '0'.repeat(64) }], [entry, entry], [{ ...entry, values: { x: 1 } }], [{ ...entry, enabled: false }], [{ ...entry, revision: 0 }], [entry, { ...entry, id: another.id }]]) {
    await assert.rejects(apply(store, 2, batch)); assert.deepEqual(backend.data, before);
  }
  await assert.rejects(apply(store, 1, [{ ...entry, values: { x: 1 }, valuesRevision: 1 }]), { code: 'SNAPSHOT_CONFLICT' });
  assert.deepEqual(backend.data, before);
});

test('older generations cannot downgrade, while newer empty generations can purge an already bound cache', async () => {
  const [entry] = await records(); const { store, storage: backend } = await setup(); await apply(store, 5, [entry]);
  assert.deepEqual(await apply(store, 4, []), { applied: false, generation: 5, count: 1 });
  const restarted = await setup({ storage: backend }); await apply(restarted.store, 6, []);
  assert.equal(Object.keys(restarted.store.db.scripts).length, 0); assert.equal(restarted.store.db.replica.generation, 6);
});

test('legacy caches require explicit empty-host adoption and are retained on conflict or directory change', async () => {
  const { store } = await setup(); const entry = (await store.dispatch('scripts.create', { source: source() })).script;
  await assert.rejects(apply(store, 0, []), { code: 'ADOPTION_REQUIRED' });
  assert.deepEqual(await store.adoptionScripts(), [entry]);
  await assert.rejects(apply(store, 1, [{ ...entry, id: crypto.randomUUID() }]), { code: 'ADOPTION_CONFLICT' });
  const token = store.record(entry.id).capability; await apply(store, 1, [entry]); assert.equal(store.record(entry.id).capability, token);
  await assert.rejects(store.applySnapshot({ generation: 2, scripts: [] }, { directory: 'D:\\different-library' }), { code: 'LIBRARY_CHANGED' });
  assert.equal(store.record(entry.id).id, entry.id);
});

test('snapshot acknowledgement waits for storage and engine; engine failure restores the last host marker', async () => {
  const [entry] = await records(); const durable = gate(), registered = gate(); let block = false, fail = false;
  const { store, storage: backend } = await setup({ reconcile: async () => { if (block) await registered.promise; if (fail) throw new Error('engine unavailable'); } });
  await apply(store, 1, []); const before = structuredClone(store.db); block = true;
  backend.beforeSet = () => durable.promise;
  let done = false; const pending = apply(store, 2, [entry]).then(() => { done = true; });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(done, false); durable.resolve();
  await new Promise(resolve => setImmediate(resolve)); assert.equal(done, false); registered.resolve(); await pending;
  backend.beforeSet = null; block = false; fail = true;
  await assert.rejects(apply(store, 3, []), { code: 'SYNC_FAILED' });
  assert.equal(store.db.replica.generation, 2); assert.equal(backend.data[DATABASE_KEY].replica.generation, 2); assert.notDeepEqual(store.db, before);
});

test('storage rejection leaves records, capabilities and host generation unchanged', async () => {
  const [entry] = await records(); const { store, storage: backend } = await setup(); await apply(store, 1, [entry]);
  const before = structuredClone(store.db); backend.beforeSet = async () => { throw new Error('disk quota'); };
  await assert.rejects(apply(store, 2, []), { code: 'STORAGE_FAILED' }); assert.deepEqual(store.db, before);
});
