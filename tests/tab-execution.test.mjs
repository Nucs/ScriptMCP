/** Popup must distinguish a current initialization from a stale version or a different document. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { tabExecution } from '../extension/lib/tab-execution.js';

const saved = { id: 's', enabled: true, revision: 3, version: '2', sourceHash: 'new' };
const current = { scriptId: 's', tabId: 4, frameId: 0, documentId: 'now', state: 'completed', revision: 3,
  scriptVersion: '2', sourceHash: 'new', trust: 'page-observed' };

test('popup requires the active top document, correct tab, script and a source receipt', () => {
  for (const change of [{ tabId: 5 }, { frameId: 1 }, { scriptId: 'other' }, { documentId: 'old' }, { sourceHash: undefined }]) {
    assert.doesNotMatch(tabExecution(saved, [{ ...current, ...change }], 4, 'now').text, /completed/);
  }
  assert.doesNotMatch(tabExecution(saved, [current], 4, null).text, /completed/);
  assert.match(tabExecution(saved, [{ ...current, documentId: 'old' }, current], 4, 'now').text, /completed.*page-observed/);
});

test('popup detects changed bytes or revision even without a version bump', () => {
  for (const change of [{ revision: 2 }, { sourceHash: 'old' }]) {
    const result = tabExecution(saved, [{ ...current, ...change }], 4, 'now');
    assert.equal(result.tone, 'is-stale');
    assert.match(result.text, /Reload needed/);
    assert.doesNotMatch(result.text, /completed/);
  }
  assert.match(tabExecution({ ...saved, enabled: false }, [current], 4, 'now').text, /Disabled/);
  assert.equal(tabExecution(saved, [{ ...current, state: 'failed' }], 4, 'now').tone, 'is-failed');
});
