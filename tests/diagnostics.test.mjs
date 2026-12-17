/** Diagnostic persistence/lifecycle tests use only private in-memory storage. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DiagnosticStore, DIAGNOSTICS_KEY } from '../extension/lib/diagnostics.js';

/** @returns {object} Isolated asynchronous storage adapter. */
function memory() { let data = {}; return { get: async () => structuredClone(data), set: async value => { data = structuredClone({ ...data, ...value }); }, read: () => data }; }
const scope = { scriptId: 'one', scriptName: 'Example', revision: 2, tabId: 7, frameId: 0, documentId: 'doc', url: 'https://example.test/page', trust: 'authenticated' };

test('diagnostics and initial-body receipts survive a worker instance restart', async () => {
  const storage = memory(), first = new DiagnosticStore(storage);
  await first.execution('started', scope);
  await first.execution('completed', scope);
  await first.record({ message: 'Later callback failed', stack: 'Error\n at example:3', kind: 'callback' }, scope);
  const second = new DiagnosticStore(storage);
  const logs = await second.list(), runs = await second.executionList();
  assert.equal(logs.entries[0].stack, 'Error\n at example:3');
  assert.equal(logs.entries[0].tabId, 7);
  assert.equal(runs.entries[0].state, 'completed');
  assert.equal(runs.entries[0].errors, 1);
  assert.equal(runs.entries[0].trust, 'authenticated');
});

test('raw diagnostic fields cannot override trusted identity or store arbitrary secrets', async () => {
  const journal = new DiagnosticStore(memory());
  await journal.record({ message: 'x'.repeat(5000), stack: 'y'.repeat(20000), scriptId: 'forged', capability: 'secret', trust: 'authenticated' }, { ...scope, trust: 'page-observed' });
  const entry = (await journal.list()).entries[0];
  assert.equal(entry.scriptId, 'one'); assert.equal(entry.trust, 'page-observed');
  assert.equal(entry.message.length, 2000); assert.equal(entry.stack.length, 12000);
  assert.equal(Object.hasOwn(entry, 'capability'), false);
});

test('record caps and byte caps drop old data without an unbounded journal', async () => {
  let time = 0; const storage = memory(), journal = new DiagnosticStore(storage, { maxEntries: 3, maxExecutions: 2, maxBytes: 1400, clock: () => ++time * 2000 });
  for (let i = 0; i < 10; i++) await journal.record({ message: 'q'.repeat(300) + i }, scope);
  const result = await journal.list();
  assert.ok(result.entries.length <= 3); assert.ok(result.dropped > 0);
  assert.ok(Buffer.byteLength(JSON.stringify(storage.read()[DIAGNOSTICS_KEY])) <= 1400);
});

test('failed storage remains visible and a later successful write preserves the memory backlog', async () => {
  const storage = memory(); const original = storage.set; let fail = true;
  storage.set = async value => { if (fail) throw new Error('Storage full'); await original(value); };
  const journal = new DiagnosticStore(storage);
  await assert.rejects(journal.record({ message: 'first' }, scope), /Storage full/);
  assert.equal((await journal.list()).persistent, false);
  fail = false; await journal.record({ message: 'second' }, scope);
  assert.deepEqual((await new DiagnosticStore(storage).list()).entries.map(e => e.message), ['second', 'first']);
  assert.equal(journal.status().persistent, true);
});

test('terminal initialization receipts cannot be reset by duplicate started messages', async () => {
  const journal = new DiagnosticStore(memory());
  await journal.execution('started', scope); await journal.execution('completed', scope); await journal.execution('started', scope);
  const runs = (await journal.executionList()).entries;
  assert.equal(runs.length, 1); assert.equal(runs[0].state, 'completed');
  await journal.execution('started', { ...scope, documentId: 'next-document' });
  assert.equal((await journal.executionList()).entries.length, 2);
});

test('simultaneous appends are serialized and page reports stay clearly distinguished', async () => {
  const journal = new DiagnosticStore(memory());
  await Promise.all(Array.from({ length: 20 }, (_, i) => journal.record({ message: String(i) }, { ...scope, trust: 'page-observed' })));
  const result = await journal.list(); assert.equal(result.entries.length, 20);
  assert.ok(result.entries.every(item => item.trust === 'page-observed'));
});

test('persisted URL context omits credentials and common token query fields', async () => {
  const journal = new DiagnosticStore(memory());
  await journal.record({ message: 'request failed' }, { ...scope, url: 'https://user:password@example.test/page?access_token=secret&view=wide#private-fragment' });
  const url = (await journal.list()).entries[0].url;
  assert.ok(url.includes('view=wide')); assert.ok(url.includes('%5Bredacted%5D'));
  assert.ok(!url.includes('secret') && !url.includes('password') && !url.includes('private-fragment'));
});

test('many documents cannot create an unbounded queue while storage is stalled', async () => {
  const storage = memory(), original = storage.set;
  let release; const gate = new Promise(resolve => { release = resolve; });
  storage.set = async value => { await gate; await original(value); };
  const journal = new DiagnosticStore(storage, { maxPendingWrites: 12 });
  const pending = Array.from({ length: 400 }, (_, index) => journal.record({ message: 'queued ' + index, stack: 'x'.repeat(12000) }, { ...scope, documentId: String(index) }));
  assert.equal(journal.status().pendingWrites, 12); assert.equal(journal.status().dropped, 388);
  release(); await Promise.all(pending);
  assert.equal(journal.status().pendingWrites, 0); assert.equal((await journal.list()).entries.length, 12);
});
