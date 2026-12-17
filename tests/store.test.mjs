/**
 * Verify ScriptStore acknowledgement, revision and rollback invariants with an async memory backend.
 * Usage: node --test scriptmcp/tests/store.test.mjs
 * Inputs: none. Synthetic scripts, storage failures and registration failures are local test data.
 * Output: Node test runner verdicts; exit nonzero on invariant failures.
 * These tests exercise persistence orchestration, not Chrome storage or userScripts integration.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { ScriptStore, DATABASE_KEY } from '../extension/lib/store.js';
import { sourceHash } from '../extension/lib/common.js';
import { parseMetadata } from '../extension/lib/metadata.js';

/** Create a complete synthetic userscript. @param {string} [name='One'] Identity. @param {string} [body='void 0;'] Body. @returns {string} Exact source. */
function source(name = 'One', body = 'void 0;') {
  return `// ==UserScript==\n// @name ${name}\n// @namespace test\n// @version 1\n// @match https://example.test/*\n// @grant none\n// ==/UserScript==\n${body}\n`;
}

/** Provide a controllable asynchronous boundary. @returns {{promise:Promise,resolve:Function,reject:Function}} Gate. */
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

/** Async, clone-isolated storage with an injectable pre-ack hook. @param {object} [initial={}] Initial keys. @returns {object} Chrome-shaped backend plus observations. */
function memoryStorage(initial = {}) {
  return {
    data: structuredClone(initial), writes: [], beforeSet: null,
    /** Read an independent stored key. @param {string} key Storage key. @returns {Promise<object>} Chrome-style wrapper. */
    async get(key) { return { [key]: structuredClone(this.data[key]) }; },
    /** Persist only after the injected acknowledgement gate succeeds. @param {object} update Keys to save. @returns {Promise<void>} Durable-in-memory acknowledgement. @throws {Error} Injected backend failure. */
    async set(update) {
      if (this.beforeSet) await this.beforeSet(update);
      const snapshot = structuredClone(update);
      Object.assign(this.data, snapshot);
      this.writes.push(snapshot);
    }
  };
}

/** Prepare real metadata/hash with recognizable private dependency snapshots. @param {string} text Source. @returns {Promise<object>} Prepared fields. @throws {Error} Invalid metadata. */
async function prepare(text) {
  return { metadata: parseMetadata(text), sourceHash: await sourceHash(text),
    requires: [{ text: 'PRIVATE_DEPENDENCY_SNAPSHOT' }], resources: [{ base64: 'PRIVATE_RESOURCE_SNAPSHOT' }] };
}

/** Initialize a local store with injectable hooks. @param {object} [options] Storage/prepare/reconcile overrides. @returns {Promise<object>} Store/backend pair. @throws {Error} Initialization failure. */
async function setup(options = {}) {
  const storage = options.storage ?? memoryStorage();
  const store = new ScriptStore(storage, { prepare: options.prepare ?? prepare, reconcile: options.reconcile ?? (async () => {}) });
  await store.ready;
  return { store, storage };
}

/** Create a script and unwrap the public record. @param {ScriptStore} store Target. @param {string} [name='One'] Name. @returns {Promise<object>} Public full record. @throws {Error} Create failure. */
async function create(store, name = 'One') {
  return (await store.dispatch('scripts.create', { source: source(name) })).script;
}

test('initial registration failure leaves management available while malformed storage rejects', { timeout: 5000 }, async () => {
  const { store, storage } = await setup({ reconcile: async () => { throw new Error('Allow User Scripts is disabled'); } });
  assert.deepEqual(await store.dispatch('scripts.list'), { scripts: [] });
  assert.match(store.initialReconcileError, /disabled/);
  assert.deepEqual(storage.data[DATABASE_KEY], { schema: 1, scripts: {} });
  const invalid = new ScriptStore(memoryStorage({ [DATABASE_KEY]: { schema: 2, scripts: {} } }), { prepare, reconcile: async () => {} });
  await assert.rejects(invalid.ready, { code: 'VALIDATION_ERROR' });
});

test('source identities include trash, restore preserves enabled, and purge releases the identity', { timeout: 5000 }, async () => {
  const { store } = await setup();
  const script = await create(store);
  assert.equal(script.source, source());
  assert.equal(script.revision, 1);
  assert.equal(script.valuesRevision, 0);
  assert.equal(script.enabled, true);
  assert.match(script.sourceHash, /^[a-f0-9]{64}$/);
  await assert.rejects(create(store), { code: 'CONFLICT' });
  await assert.rejects(store.dispatch('scripts.purge', { id: script.id, expectedRevision: 1 }), { code: 'VALIDATION_ERROR' });
  const deleted = (await store.dispatch('scripts.delete', { id: script.id, expectedRevision: 1 })).script;
  assert.ok(deleted.deletedAt);
  assert.equal(deleted.enabled, true);
  assert.equal(deleted.revision, 2);
  assert.throws(() => store.record(script.id), { code: 'NOT_FOUND' });
  assert.equal(store.record(script.id, true).id, script.id);
  assert.equal((await store.dispatch('scripts.get', { id: script.id })).script.source, source());
  assert.equal((await store.dispatch('scripts.list')).scripts.length, 0);
  await assert.rejects(create(store), { code: 'CONFLICT' });
  const restored = (await store.dispatch('scripts.restore', { id: script.id, expectedRevision: 2 })).script;
  assert.equal(restored.deletedAt, null);
  assert.equal(restored.enabled, true);
  assert.equal(restored.revision, 3);
  await store.dispatch('scripts.delete', { id: script.id, expectedRevision: 3 });
  assert.deepEqual(await store.dispatch('scripts.purge', { id: script.id, expectedRevision: 4 }), { removed: true });
  assert.notEqual((await create(store)).id, script.id);
});

test('identical source and enabled state are revision-checked no-ops', { timeout: 5000 }, async () => {
  const { store, storage } = await setup();
  const script = await create(store);
  const writes = storage.writes.length;
  const update = await store.dispatch('scripts.update', { id: script.id, source: script.source, expectedRevision: 1 });
  const toggle = await store.dispatch('scripts.toggle', { id: script.id, enabled: true, expectedRevision: 1 });
  assert.equal(update.script.revision, 1);
  assert.equal(toggle.script.revision, 1);
  assert.equal(storage.writes.length, writes);
  await assert.rejects(store.dispatch('scripts.update', { id: script.id, source: script.source, expectedRevision: 0 }), { code: 'CONFLICT' });
  await assert.rejects(store.dispatch('scripts.toggle', { id: script.id, enabled: false }), { code: 'VALIDATION_ERROR' });
});

test('concurrent source updates cannot both pass the same revision check', { timeout: 5000 }, async () => {
  const { store } = await setup();
  const script = await create(store);
  const results = await Promise.allSettled([
    store.dispatch('scripts.update', { id: script.id, source: source('One', 'void 1;'), expectedRevision: 1 }),
    store.dispatch('scripts.update', { id: script.id, source: source('One', 'void 2;'), expectedRevision: 1 })
  ]);
  assert.equal(results.filter(item => item.status === 'fulfilled').length, 1);
  assert.equal(results.find(item => item.status === 'rejected').reason.code, 'CONFLICT');
  assert.equal(store.record(script.id).revision, 2);
});

test('dependency preparation does not block value commits or overwrite their newer state', { timeout: 5000 }, async () => {
  const entered = deferred(), release = deferred();
  const { store } = await setup({ prepare: async text => {
    if (text.includes('slow_dependency')) { entered.resolve(); await release.promise; }
    return prepare(text);
  } });
  const script = await create(store);
  const updating = store.dispatch('scripts.update', { id: script.id, source: source('One', '// slow_dependency'), expectedRevision: 1 });
  await entered.promise;
  assert.deepEqual(await store.dispatch('scripts.values.set', { id: script.id, values: { count: 7 }, expectedRevision: 0 }), { values: { count: 7 }, revision: 1 });
  release.resolve();
  const result = (await updating).script;
  assert.deepEqual(result.values, { count: 7 });
  assert.equal(result.valuesRevision, 1);
  assert.equal(result.revision, 2);
});

test('value acknowledgements and coherent reads wait for storage and reconciliation', { timeout: 5000 }, async () => {
  const registrationEntered = deferred(), registrationRelease = deferred();
  let gated = false;
  const { store, storage } = await setup({ reconcile: async db => {
    if (gated && Object.values(db.scripts).some(record => record.valuesRevision === 1)) {
      registrationEntered.resolve(); await registrationRelease.promise;
    }
  } });
  const script = await create(store);
  const writeEntered = deferred(), writeRelease = deferred();
  storage.beforeSet = async () => { writeEntered.resolve(); await writeRelease.promise; };
  const events = [];
  store.onValues = event => events.push(event);
  let settled = false, readSettled = false;
  gated = true;
  const changing = store.dispatch('values.set', { id: script.id, values: { answer: 42 }, expectedRevision: 0 }).then(value => { settled = true; return value; });
  await writeEntered.promise;
  assert.deepEqual(store.record(script.id).values, {});
  assert.equal(settled, false);
  const reading = store.dispatch('values.get', { id: script.id }).then(value => { readSettled = true; return value; });
  writeRelease.resolve();
  await registrationEntered.promise;
  assert.equal(settled, false);
  assert.equal(readSettled, false);
  assert.equal(events.length, 0);
  registrationRelease.resolve();
  assert.deepEqual(await changing, { values: { answer: 42 }, revision: 1 });
  assert.deepEqual(await reading, { values: { answer: 42 }, revision: 1 });
  assert.equal(events.length, 1);
  assert.equal(store.record(script.id).revision, 1);
  assert.equal(store.record(script.id).updatedAt, script.updatedAt);
});

test('storage failure preserves memory and does not poison the mutation queue', { timeout: 5000 }, async () => {
  const { store, storage } = await setup();
  const script = await create(store);
  storage.beforeSet = async () => { storage.beforeSet = null; throw new Error('Quota exceeded'); };
  await assert.rejects(store.dispatch('scripts.values.set', { id: script.id, values: { bad: true }, expectedRevision: 0 }), { code: 'STORAGE_FAILED' });
  assert.deepEqual(store.record(script.id).values, {});
  assert.deepEqual(storage.data[DATABASE_KEY].scripts[script.id].values, {});
  assert.deepEqual(await store.dispatch('scripts.values.set', { id: script.id, values: { good: true }, expectedRevision: 0 }), { values: { good: true }, revision: 1 });
});

test('registration failure rolls storage/cache/registrations back and emits no value event', { timeout: 5000 }, async () => {
  let fail = false;
  const reconciled = [];
  const { store, storage } = await setup({ reconcile: async db => {
    reconciled.push(structuredClone(db));
    if (fail) { fail = false; throw new Error('Registration failed'); }
  } });
  const script = await create(store);
  const events = [];
  store.onValues = event => events.push(event);
  fail = true;
  await assert.rejects(store.dispatch('scripts.values.set', { id: script.id, values: { candidate: true }, expectedRevision: 0 }), error => error.code === 'SYNC_FAILED' && error.details.persisted === false && error.details.scriptId === script.id);
  assert.deepEqual(store.record(script.id).values, {});
  assert.deepEqual(storage.data[DATABASE_KEY].scripts[script.id].values, {});
  assert.deepEqual(reconciled.at(-1).scripts[script.id].values, {});
  assert.equal(events.length, 0);
  assert.equal((await store.dispatch('scripts.toggle', { id: script.id, enabled: false, expectedRevision: 1 })).script.enabled, false);
});

test('failed registration rollback still preserves the successfully restored database', { timeout: 5000 }, async () => {
  let fail = false;
  const { store, storage } = await setup({ reconcile: async () => { if (fail) throw new Error('Cannot register'); } });
  const script = await create(store);
  fail = true;
  await assert.rejects(store.dispatch('scripts.toggle', { id: script.id, enabled: false, expectedRevision: 1 }), error => error.code === 'SYNC_FAILED' && error.details.persisted === false && /Registration rollback/.test(error.details.rollbackError));
  assert.equal(store.record(script.id).enabled, true);
  assert.equal(storage.data[DATABASE_KEY].scripts[script.id].enabled, true);
  assert.equal((await store.dispatch('scripts.get', { id: script.id })).script.revision, 1);
});

test('failed storage rollback reports persisted candidate explicitly and keeps cache aligned', { timeout: 5000 }, async () => {
  const storage = memoryStorage();
  let fail = false;
  const { store } = await setup({ storage, reconcile: async () => {
    if (fail) {
      fail = false;
      storage.beforeSet = async () => { storage.beforeSet = null; throw new Error('Rollback IO failed'); };
      throw new Error('Registration failed');
    }
  } });
  const script = await create(store);
  fail = true;
  await assert.rejects(store.dispatch('scripts.toggle', { id: script.id, enabled: false, expectedRevision: 1 }), error => error.code === 'SYNC_FAILED' && error.details.persisted === true && /Storage rollback/.test(error.details.rollbackError));
  assert.equal(store.record(script.id).enabled, false);
  assert.equal(storage.data[DATABASE_KEY].scripts[script.id].enabled, false);
  assert.equal(store.record(script.id).revision, 2);
  assert.equal((await store.dispatch('scripts.toggle', { id: script.id, enabled: true, expectedRevision: 2 })).script.revision, 3);
});

test('value revisions are independent and runtime changes preserve JSON keys and context', { timeout: 5000 }, async () => {
  const { store } = await setup();
  const script = await create(store);
  await store.dispatch('scripts.update', { id: script.id, source: source('One', 'void 1;'), expectedRevision: 1 });
  await store.dispatch('scripts.values.set', { id: script.id, values: { removeMe: 1 }, expectedRevision: 0 });
  const events = [];
  store.onValues = event => { events.push(event); throw new Error('Observer failed after commit'); };
  const patch = JSON.parse('{"__proto__":{"safe":true},"next":2}');
  const changed = await store.changeValues(script.id, patch, ['removeMe'], 'frame-context');
  assert.equal(changed.revision, 2);
  assert.equal(Object.hasOwn(changed.values, '__proto__'), true);
  assert.equal(changed.values.removeMe, undefined);
  assert.equal({}.safe, undefined);
  assert.equal(events[0].contextId, 'frame-context');
  assert.equal(store.record(script.id).revision, 2);
  await assert.rejects(store.dispatch('scripts.values.set', { id: script.id, values: {}, expectedRevision: 1 }), { code: 'CONFLICT' });
  for (const values of [{ bad: undefined }, { bad: NaN }, { bad: 1n }]) {
    await assert.rejects(store.changeValues(script.id, values), { code: 'VALIDATION_ERROR' });
  }
});

test('public records and backups omit capabilities/cached dependencies and cannot mutate the cache', { timeout: 5000 }, async () => {
  const { store } = await setup();
  const script = await create(store);
  await store.dispatch('scripts.values.set', { id: script.id, values: { nested: { count: 1 } }, expectedRevision: 0 });
  const full = (await store.dispatch('scripts.get', { id: script.id })).script;
  const list = await store.dispatch('scripts.list');
  const backup = await store.dispatch('scripts.export');
  for (const result of [full, list, backup]) {
    const text = JSON.stringify(result);
    assert.equal(text.includes(store.record(script.id).capability), false);
    assert.equal(text.includes('PRIVATE_DEPENDENCY_SNAPSHOT'), false);
    assert.equal(text.includes('PRIVATE_RESOURCE_SNAPSHOT'), false);
  }
  full.values.nested.count = 99;
  list.scripts[0].matches.push('https://mutated.test/*');
  backup.scripts[0].values.nested.count = 88;
  assert.equal(store.record(script.id).values.nested.count, 1);
  assert.equal(store.record(script.id).metadata.matches.length, 1);
  assert.deepEqual(Object.keys(backup.scripts[0]).sort(), ['enabled', 'source', 'values']);
  await store.dispatch('scripts.delete', { id: script.id, expectedRevision: 1 });
  assert.equal((await store.dispatch('scripts.export')).scripts.length, 0);
  assert.equal((await store.dispatch('scripts.export', { includeDeleted: true })).scripts.length, 1);
});

test('import prepares everything before one commit and cannot partially import a failing batch', { timeout: 5000 }, async () => {
  let failPreparation = true;
  let reconciliations = 0;
  const { store, storage } = await setup({ prepare: async text => {
    if (failPreparation && text.includes('@name Bad')) throw new Error('Dependency unavailable');
    return prepare(text);
  }, reconcile: async () => { reconciliations++; } });
  const backup = { format: 'scriptmcp-backup', version: 1, scripts: [
    { source: source('Good'), enabled: false, values: { kept: 1 } }, { source: source('Bad'), enabled: true, values: {} }
  ] };
  const writes = storage.writes.length;
  await assert.rejects(store.dispatch('scripts.import', { backup }), /Dependency unavailable/);
  assert.equal((await store.dispatch('scripts.list')).scripts.length, 0);
  assert.equal(storage.writes.length, writes);
  failPreparation = false;
  assert.deepEqual(await store.dispatch('scripts.import', { backup }), { imported: 2 });
  assert.equal(storage.writes.length, writes + 1);
  assert.equal(reconciliations, 2);
  const records = Object.values(store.db.scripts);
  assert.equal(records[0].enabled, false);
  assert.deepEqual(records[0].values, { kept: 1 });
  assert.ok(records.every(record => record.revision === 1 && record.valuesRevision === 0));
  await assert.rejects(store.dispatch('scripts.import', { backup }), { code: 'CONFLICT' });
  assert.equal(Object.keys(store.db.scripts).length, 2);
});

test('duplicate identities inside one import and injected private fields are rejected atomically', { timeout: 5000 }, async () => {
  const { store, storage } = await setup();
  const entry = { source: source(), enabled: true, values: {} };
  await assert.rejects(store.dispatch('scripts.import', { backup: { format: 'scriptmcp-backup', version: 1, scripts: [entry, entry] } }), { code: 'CONFLICT' });
  await assert.rejects(store.dispatch('scripts.import', { backup: { format: 'scriptmcp-backup', version: 1, scripts: [{ ...entry, capability: 'attacker' }] } }), { code: 'VALIDATION_ERROR' });
  assert.deepEqual(store.db.scripts, {});
  assert.equal(storage.writes.length, 1);
});

test('registration failure rolls an entire imported batch back', { timeout: 5000 }, async () => {
  let fail = false;
  const { store, storage } = await setup({ reconcile: async () => { if (fail) { fail = false; throw new Error('Registration failed'); } } });
  fail = true;
  const backup = { format: 'scriptmcp-backup', version: 1, scripts: [{ source: source('A') }, { source: source('B') }] };
  await assert.rejects(store.dispatch('scripts.import', { backup }), error => error.code === 'SYNC_FAILED' && error.details.persisted === false);
  assert.deepEqual(store.db.scripts, {});
  assert.deepEqual(storage.data[DATABASE_KEY].scripts, {});
});

test('500-record limit includes trash and a purge releases capacity', { timeout: 10000 }, async () => {
  const { store } = await setup();
  const scripts = Array.from({ length: 500 }, (_, index) => ({ source: source(`Script ${index}`), enabled: false, values: {} }));
  await store.dispatch('scripts.import', { backup: { format: 'scriptmcp-backup', version: 1, scripts } });
  const first = Object.values(store.db.scripts)[0];
  await store.dispatch('scripts.delete', { id: first.id, expectedRevision: 1 });
  await assert.rejects(create(store, 'Overflow'), { code: 'VALIDATION_ERROR' });
  await store.dispatch('scripts.purge', { id: first.id, expectedRevision: 2 });
  assert.equal((await create(store, 'Overflow')).name, 'Overflow');
  assert.equal(Object.keys(store.db.scripts).length, 500);
});

test('saved data reloads with the same identities and revisions', { timeout: 5000 }, async () => {
  const { store, storage } = await setup();
  const script = await create(store);
  await store.changeValues(script.id, { reload: true });
  const reloaded = new ScriptStore(storage, { prepare, reconcile: async () => {} });
  await reloaded.ready;
  assert.equal(reloaded.record(script.id).capability, store.record(script.id).capability);
  assert.deepEqual(await reloaded.dispatch('scripts.get', { id: script.id }), await store.dispatch('scripts.get', { id: script.id }));
});

test('queued runtime values recheck authority after an earlier disable commits', { timeout: 5000 }, async () => {
  const entered = deferred(), release = deferred();
  let gate = false;
  const { store, storage } = await setup({ reconcile: async db => {
    if (gate && Object.values(db.scripts).some(record => record.enabled && record.valuesRevision === 1)) {
      gate = false; entered.resolve(); await release.promise;
    }
  } });
  const script = await create(store);
  const originalCapability = store.record(script.id).capability;
  gate = true;
  const preceding = store.dispatch('scripts.values.set', { id: script.id, values: { acknowledged: 1 }, expectedRevision: 0 });
  await entered.promise;
  const disabling = store.dispatch('scripts.toggle', { id: script.id, enabled: false, expectedRevision: 1 });
  let guardCalls = 0;
  /** Reproduce the worker's current enabled/capability guard at commit time. @returns {void} @throws {Error} Revoked context. */
  function authorizeAtCommit() {
    guardCalls++;
    const current = store.record(script.id);
    if (!current.enabled || current.capability !== originalCapability) throw Object.assign(new Error('Context revoked'), { code: 'FORBIDDEN' });
  }
  const rejected = assert.rejects(store.changeValues(script.id, { staleWrite: true }, [], 'old-document', authorizeAtCommit), { code: 'FORBIDDEN' });
  assert.equal(guardCalls, 0);
  release.resolve();
  await Promise.all([preceding, disabling, rejected]);
  assert.equal(guardCalls, 1);
  assert.equal(store.record(script.id).enabled, false);
  assert.equal(store.record(script.id).valuesRevision, 1);
  assert.deepEqual(store.record(script.id).values, { acknowledged: 1 });
  assert.deepEqual(storage.data[DATABASE_KEY].scripts[script.id].values, { acknowledged: 1 });
});

test('source and execution-state changes rotate capability while value-only updates preserve it and data', { timeout: 5000 }, async () => {
  const { store } = await setup();
  const script = await create(store);
  const capabilities = [store.record(script.id).capability];
  await store.dispatch('scripts.values.set', { id: script.id, values: { preserved: { count: 9 } }, expectedRevision: 0 });
  assert.equal(store.record(script.id).capability, capabilities[0]);
  await store.dispatch('scripts.update', { id: script.id, source: source('One', 'void 2;'), expectedRevision: 1 });
  capabilities.push(store.record(script.id).capability);
  await store.dispatch('scripts.toggle', { id: script.id, enabled: false, expectedRevision: 2 });
  capabilities.push(store.record(script.id).capability);
  await store.dispatch('scripts.toggle', { id: script.id, enabled: true, expectedRevision: 3 });
  capabilities.push(store.record(script.id).capability);
  await store.dispatch('scripts.toggle', { id: script.id, enabled: true, expectedRevision: 4 });
  assert.equal(store.record(script.id).capability, capabilities.at(-1), 'A no-op must not revoke a working context');
  await store.dispatch('scripts.delete', { id: script.id, expectedRevision: 4 });
  capabilities.push(store.record(script.id, true).capability);
  await store.dispatch('scripts.restore', { id: script.id, expectedRevision: 5 });
  capabilities.push(store.record(script.id).capability);
  assert.equal(new Set(capabilities).size, capabilities.length);
  const result = (await store.dispatch('scripts.get', { id: script.id })).script;
  assert.deepEqual(result.values, { preserved: { count: 9 } });
  assert.equal(result.valuesRevision, 1);
  assert.equal(result.revision, 6);
  assert.equal(result.source, source('One', 'void 2;'));
});

test('trash-inclusive backups preserve deleted state and never activate trash during import', { timeout: 5000 }, async () => {
  const original = (await setup()).store;
  await create(original, 'Live');
  await original.dispatch('scripts.create', { source: source('Sleeping'), enabled: false });
  const trash = await create(original, 'Trash');
  await original.changeValues(trash.id, { retained: true });
  await original.dispatch('scripts.delete', { id: trash.id, expectedRevision: 1 });
  assert.equal((await original.dispatch('scripts.export')).scripts.length, 2);
  const backup = await original.dispatch('scripts.export', { includeDeleted: true });
  assert.equal(backup.scripts.find(entry => entry.source === source('Trash')).deleted, true);
  const activated = [];
  const restored = (await setup({ reconcile: async db => {
    activated.push(Object.values(db.scripts).filter(record => record.enabled && !record.deletedAt).map(record => record.metadata.name).sort());
  } })).store;
  assert.deepEqual(await restored.dispatch('scripts.import', { backup }), { imported: 3 });
  assert.deepEqual(activated.at(-1), ['Live']);
  assert.deepEqual((await restored.dispatch('scripts.list')).scripts.map(record => record.name).sort(), ['Live', 'Sleeping']);
  const importedTrash = Object.values(restored.db.scripts).find(record => record.metadata.name === 'Trash');
  assert.ok(importedTrash.deletedAt);
  assert.equal(importedTrash.enabled, true);
  assert.deepEqual(importedTrash.values, { retained: true });
  await restored.dispatch('scripts.restore', { id: importedTrash.id, expectedRevision: 1 });
  assert.deepEqual(activated.at(-1), ['Live', 'Trash']);
});
