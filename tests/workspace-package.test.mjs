/** Validate immutable host compilation packages and browser replica authority without filesystem/network IO. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { sourceHash } from '../extension/lib/common.js';
import { parseMetadata } from '../extension/lib/metadata.js';
import { ScriptStore, DATABASE_KEY } from '../extension/lib/store.js';
import { workspaceExecutionHash, validateWorkspacePackage } from '../extension/lib/workspace-package.js';

const source = '// ==UserScript==\n// @name Package fixture\n// @namespace package-tests\n// @match https://example.test/*\n// @grant GM_getValue\n// @require /framework/helper.js\n// @resource theme ./theme.css\n// ==/UserScript==\nconsole.log(helper);\n';
/** Encode bytes like the host compiler. @param {string} text Text. @returns {string} Base64. */
const encode = text => Buffer.from(text).toString('base64');
/** Build a content-addressed prepared package. @param {object} [options] Source/helper/resource/compiled source. @returns {Promise<object>} Fields. */
async function prepared({ entry = source, helper = 'const helper = 1;', resource = 'body{color:red}', compiledSource } = {}) {
  const metadata = parseMetadata(entry), requires = metadata.requires.map(url => ({ url, text: helper, base64: encode(helper), type: 'text/javascript' })), resources = Object.fromEntries(metadata.resources.map(({ name, url }) => [name, { url, text: resource, base64: encode(resource), type: 'text/css' }]));
  const localFiles = [{ path: 'framework/helper.js', sourceHash: await sourceHash(helper), base64: encode(helper) }, { path: 'scripts/theme.css', sourceHash: await sourceHash(resource), base64: encode(resource) }];
  const result = { metadata, sourceHash: await sourceHash(entry), requires, resources, localFiles, ...(compiledSource === undefined ? {} : { compiledSource }) };
  result.executionHash = await workspaceExecutionHash(result); return result;
}
/** Clone-isolated store, rejecting any unexpected browser dependency fetch. @param {object} [saved] Saved database. @param {Function} [prepare] Host preparation override. @returns {Promise<object>} Store/storage. */
async function setup(saved, prepare = async () => { throw Error('Browser must not prepare authoritative packages'); }) {
  const storage = { data: saved ? structuredClone(saved) : {}, async get(key) { return { [key]: structuredClone(this.data[key]) }; }, async set(value) { Object.assign(this.data, structuredClone(value)); } };
  const store = new ScriptStore(storage, { prepare, reconcile: async () => {} }); await store.ready; return { store, storage };
}
/** Make a host snapshot record. @param {object} fields Prepared package. @param {object} [changes] State overrides. @returns {object} Public record plus internal execution fields. */
function entry(fields, changes = {}) { return { ...fields.metadata, ...fields, id: 'package-fixture', source, enabled: true, revision: 1, values: { keep: true }, valuesRevision: 0, createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z', deletedAt: null, ...changes }; }
/** Apply to an isolated browser cache. @param {ScriptStore} store Browser cache. @param {number} generation Generation. @param {object} record Record. @returns {Promise<object>} Result. */
const apply = (store, generation, record) => store.applySnapshot({ generation, scripts: [record] }, { directory: 'C:\\isolated\\scripts' });

test('authoritative packages are identical across profiles without invoking preparation, and public data omits bytes', async () => {
  const fields = await prepared({ compiledSource: 'globalThis.compiled = helper;' }), record = entry(fields), a = await setup(), b = await setup();
  await Promise.all([apply(a.store, 1, record), apply(b.store, 1, record)]);
  assert.equal(a.store.record(record.id).compiledSource, fields.compiledSource); assert.equal(a.store.record(record.id).executionHash, b.store.record(record.id).executionHash);
  assert.deepEqual(a.store.record(record.id).requires, b.store.record(record.id).requires); assert.deepEqual(a.store.record(record.id).localFiles, fields.localFiles);
  assert.notEqual(a.store.record(record.id).capability, b.store.record(record.id).capability);
  const exposed = (await a.store.dispatch('scripts.get', { id: record.id })).script;
  assert.equal(exposed.source, source); assert.equal(exposed.executionHash, fields.executionHash); assert.deepEqual(exposed.localDependencies, fields.localFiles.map(({ path, sourceHash }) => ({ path, sourceHash })));
  for (const key of ['compiledSource', 'localFiles', 'capability']) assert.equal(exposed[key], undefined);
  const restarted = await setup(a.storage.data); assert.equal(restarted.store.record(record.id).executionHash, fields.executionHash);
});

test('helper/resource changes require a source revision, rotate capability, and retain values and exact entry bytes', async () => {
  const { store } = await setup(); let record = entry(await prepared()); await apply(store, 1, record); let token = store.record(record.id).capability;
  const changed = entry(await prepared({ helper: 'const helper = 2;' }));
  await assert.rejects(apply(store, 2, changed), /without a new host revision/);
  record = { ...changed, revision: 2 }; await apply(store, 2, record); assert.notEqual(store.record(record.id).capability, token); token = store.record(record.id).capability;
  record = entry(await prepared({ helper: 'const helper = 2;', resource: 'body{color:blue}' }), { revision: 3 }); await apply(store, 3, record);
  assert.notEqual(store.record(record.id).capability, token); assert.equal(store.record(record.id).source, source); assert.deepEqual(store.record(record.id).values, { keep: true });
  token = store.record(record.id).capability; await apply(store, 4, { ...record, valuesRevision: 1, values: { keep: true, later: 2 } }); assert.equal(store.record(record.id).capability, token);
});

test('malformed metadata, bytes, hashes, paths, compiled size and resource declarations fail before changing cache', async () => {
  const fields = await prepared(), { store, storage } = await setup(); await apply(store, 1, entry(fields)); const before = structuredClone(storage.data);
  const mutations = [value => { value.metadata.grants.push('GM_setValue'); }, value => { value.sourceHash = '0'.repeat(64); }, value => { value.requires[0].text = 'injected'; }, value => { value.localFiles[0].base64 = encode('changed'); }, value => { value.executionHash = '0'.repeat(64); }, value => { value.localFiles[0].path = '../outside.js'; }, value => { value.localFiles.reverse(); }, value => { value.compiledSource = 'x'.repeat(4 * 1024 * 1024 + 1); }, value => { delete value.resources.theme; }, value => { value.resources.theme.url = './different.css'; }];
  for (const mutate of mutations) { const invalid = structuredClone(fields); mutate(invalid); await assert.rejects(apply(store, 2, entry(invalid, { revision: 2 }))); assert.deepEqual(storage.data, before); }
  const unmarked = entry(fields, { revision: 2 }); delete unmarked.executionHash; await assert.rejects(apply(store, 2, unmarked), /missing its execution package hash/);
});

test('snapshot arrays are copied before asynchronous hash checks and persisted package corruption fails startup', async () => {
  const fields = await prepared(), { store, storage } = await setup(), record = entry(fields);
  const pending = apply(store, 1, record); record.requires[0].text = 'mutated after submission'; record.localFiles[0].path = '../changed.js'; await pending;
  assert.equal(store.record(record.id).requires[0].text, 'const helper = 1;');
  const corrupted = structuredClone(storage.data); corrupted[DATABASE_KEY].scripts[record.id].compiledSource = 'injected'; await assert.rejects(setup(corrupted), /hash/);
});

test('prepared package source updates remove obsolete compiled fields when returning to classic source', async () => {
  const classic = source.replace('// @require /framework/helper.js\n', '').replace('// @resource theme ./theme.css\n', '');
  const fields = await prepared({ compiledSource: 'globalThis.bundled=true;' });
  const { store } = await setup(undefined, async text => text === source ? fields : { metadata: parseMetadata(text), sourceHash: await sourceHash(text), requires: [], resources: {} });
  const created = (await store.dispatch('scripts.create', { source })).script;
  await store.dispatch('scripts.update', { id: created.id, source: classic, expectedRevision: 1 });
  for (const key of ['executionHash', 'compiledSource', 'localFiles']) assert.equal(store.record(created.id)[key], undefined);
});

test('raw dependency snapshots keep binary bytes and reject their incorrect digest', async () => {
  const fields = await prepared(), raw = Buffer.from([0, 255, 239, 187, 191, 13, 10]);
  fields.localFiles.push({ path: 'static/binary.bin', sourceHash: createHash('sha256').update(raw).digest('hex'), base64: raw.toString('base64') }); fields.executionHash = await workspaceExecutionHash(fields);
  assert.deepEqual((await validateWorkspacePackage(source, fields)).localFiles.at(-1), fields.localFiles.at(-1));
  fields.localFiles.at(-1).sourceHash = '0'.repeat(64); fields.executionHash = await workspaceExecutionHash(fields); await assert.rejects(validateWorkspacePackage(source, fields), /hash differs/);
});

test('explicit backup and empty-host adoption carry local source bytes without capabilities or compiled code', async () => {
  const fields = await prepared({ compiledSource: 'globalThis.compiled=true;' }), { store } = await setup();
  await apply(store, 1, entry(fields, { filePath: 'C:\\isolated\\scripts\\apps\\entry.user.js' }));
  const backup = (await store.dispatch('scripts.export')).scripts[0], adopted = (await store.adoptionScripts())[0];
  for (const exported of [backup, adopted]) {
    assert.equal(exported.source, source); assert.equal(exported.filename, 'apps/entry.user.js'); assert.deepEqual(exported.localFiles, fields.localFiles);
    assert.equal(exported.compiledSource, undefined); assert.equal(exported.capability, undefined);
    exported.localFiles[0].base64 = '';
  }
  assert.deepEqual(store.record('package-fixture').localFiles, fields.localFiles);
});
