/** Browser-owned inherited-frame scope checks; no live browser or source execution. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { effectiveScopeUrl, frameMatches, InheritedFrames } from '../extension/lib/frames.js';
import { parseMetadata } from '../extension/lib/metadata.js';
const metadata = parseMetadata('// ==UserScript==\n// @name Frame test\n// @match https://example.test/private/*\n// @grant GM_getValue\n// ==/UserScript==\n');
/** @param {object} frames Browser frame map. @returns {object} Isolated browser API. */
function apiFor(frames) { return { webNavigation: { getFrame: async ({ frameId }) => frames[frameId] || null } }; }
const sender = { tab: { id: 4 }, frameId: 2, documentId: 'child', url: 'about:srcdoc' };
const parentFrames = { 2: { documentId: 'child', parentFrameId: 0, parentDocumentId: 'parent', url: 'about:srcdoc' }, 0: { documentId: 'parent', parentFrameId: -1, url: 'https://example.test/private/page' } };

test('inherited child scope uses browser parent identity and preserves path restrictions', async () => {
  const url = await effectiveScopeUrl(sender, apiFor(parentFrames));
  assert.equal(url, 'https://example.test/private/page');
  assert.equal(frameMatches(metadata, sender.url, url), true);
  assert.equal(frameMatches(metadata, sender.url, 'https://example.test/public/'), false);
});
test('changed child/parent documents and mismatched blob creators fail closed', async () => {
  assert.equal(await effectiveScopeUrl({ ...sender, documentId: 'old-child' }, apiFor(parentFrames)), null);
  assert.equal(await effectiveScopeUrl(sender, apiFor({ ...parentFrames, 0: { ...parentFrames[0], documentId: 'new-parent' } })), null);
  assert.equal(await effectiveScopeUrl({ ...sender, url: 'blob:https://foreign.test/uuid' }, apiFor(parentFrames)), null);
  assert.equal(await effectiveScopeUrl({ ...sender, frameId: 0 }, apiFor(parentFrames)), null);
});
test('actual inherited URL exclusions remain effective', () => {
  assert.equal(frameMatches({ ...metadata, excludes: ['about:*'] }, 'about:srcdoc', 'https://example.test/private/page'), false);
});

test('blob fallback accepts only browser-executed scope from the exact document and creator origin', async () => {
  const blob = { ...sender, url: 'blob:https://example.test/id' }, api = apiFor({}), requests = [];
  let result = { documentId: 'child', frameId: 2, result: { actual: blob.url, effective: 'https://example.test/private/page' } };
  api.userScripts = { execute: async request => { requests.push(request); return [result]; } };
  assert.equal(await effectiveScopeUrl(blob, api), 'https://example.test/private/page');
  assert.equal(requests[0].world, 'USER_SCRIPT'); assert.deepEqual(requests[0].target, { tabId: 4, documentIds: ['child'] });
  result = { ...result, documentId: 'reused-frame' }; assert.equal(await effectiveScopeUrl(blob, api), null);
  result = { ...result, documentId: 'child', frameId: 3 }; assert.equal(await effectiveScopeUrl(blob, api), null);
  result = { ...result, frameId: 2, result: { actual: blob.url, effective: 'https://foreign.test/private/page' } }; assert.equal(await effectiveScopeUrl(blob, api), null);
  result = { ...result, result: null }; assert.equal(await effectiveScopeUrl(blob, api), null);
});
test('fallback injection targets documentId and installs page bridge before privileged code', async () => {
  const api = apiFor(parentFrames), calls = [];
  api.userScripts = { execute: async request => { calls.push(request); return []; } };
  const record = { id: 'id', revision: 2, enabled: true, metadata: { ...metadata, grants: ['GM_getValue', 'unsafeWindow'], runAt: 'document-start', noframes: false } };
  const injector = new InheritedFrames({ api, snapshot: async () => [record], compiler: (_r, options) => 'source:' + options.effectiveUrl, bridgeCompiler: () => 'bridge' });
  await injector.inject({ tabId: 4, frameId: 2, documentId: 'child', url: 'about:srcdoc' }, ['document-start']);
  assert.equal(calls.length, 2); assert.equal(calls[0].world, 'MAIN'); assert.equal(calls[1].world, 'USER_SCRIPT');
  assert.deepEqual(calls[1].target, { tabId: 4, documentIds: ['child'] });
  assert.equal(calls[1].worldId, 'sm-id'); assert.ok(calls[1].js[0].code.endsWith('/private/page'));
  calls.length = 0; record.metadata.noframes = true;
  await injector.inject({ tabId: 4, frameId: 2, documentId: 'child', url: 'about:srcdoc' }, ['document-start']);
  assert.equal(calls.length, 0);
});
