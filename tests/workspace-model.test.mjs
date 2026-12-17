import assert from 'node:assert/strict';
import test from 'node:test';
import {
  defaults,
  preferences,
  changeBatch,
  summarize,
  matches,
  domains,
} from '../extension/ui/workspace-model.js';
import { changes } from '../extension/ui/comparison.js';

test('site search respects URL exclusions, file names and literal domain search', () => {
  const s = {
    name: 'Reader',
    filename: 'Accessibility/Reader.js',
    matches: ['https://*.example.org/*'],
    includes: [],
    excludeMatches: ['https://private.example.org/*'],
    excludes: [],
  };
  assert(matches(s, 'accessibility/'));
  assert(matches(s, 'example.org'));
  assert(matches(s, 'https://www.example.org/a'));
  assert(!matches(s, 'https://private.example.org/a'));
  assert(!matches(s, 'https://notexample.org/'));
  assert.deepEqual(domains(s), ['*.example.org']);
});
test('only local UI preferences can be loaded and fonts stay in bounds', () => {
  assert.deepEqual(
    preferences({ enabled: true, native: true, large: 'yes', accent: '<img>', theme: 'purple', font: 900 }),
    { ...defaults, font: 24 },
  );
  assert.deepEqual(preferences(null), defaults);
});
test('activity uses the most recent report per script and only retained reports inside seven local dates', () => {
  const t = new Date(2026, 11, 17, 10).valueOf();
  const entries = [
    { scriptId: 'x', updatedAt: new Date(t).toISOString() },
    { scriptId: 'x', updatedAt: new Date(t - 86400000).toISOString() },
    { scriptId: 'y', updatedAt: new Date(t - 8 * 86400000).toISOString() },
  ];
  const s = summarize(entries, t);
  assert.equal(s.byId.get('x').time, t);
  assert.equal(s.byId.get('x').count, 2);
  assert.deepEqual(
    s.daily.map((d) => d.count),
    [0, 0, 0, 0, 0, 1, 1],
  );
});
test('bulk writes carry original revisions, report partial failures and stop on an uncertain outcome', async () => {
  const scripts = ['a', 'b', 'c', 'd'].map((id, i) => ({ id, name: id, revision: i + 2 }));
  const seen = [];
  const { ok, failed } = await changeBatch('Trash', scripts, async (operation, params) => {
    assert.equal(operation, 'scripts.delete');
    seen.push(params);
    if (params.id === 'b') throw Error('Revision conflict');
    if (params.id === 'c') throw Object.assign(Error('Lost response'), { code: 'HOST_TIMEOUT' });
    return { script: { revision: params.expectedRevision + 1 } };
  });
  assert.equal(ok.length, 1);
  assert.equal(ok[0].revision, 3);
  assert.equal(failed.length, 3);
  assert.deepEqual(seen, [
    { id: 'a', expectedRevision: 2 },
    { id: 'b', expectedRevision: 3 },
    { id: 'c', expectedRevision: 4 },
  ]);
});
test('diff preview keeps the replacement direction and bounds large pastes', () => {
  assert.deepEqual(changes('one\ntwo\nthree', 'one\nnew\nthree'), [
    { kind: 'minus', line: 2, text: 'two' },
    { kind: 'plus', line: 2, text: 'new' },
  ]);
  assert.equal(changes('x\n'.repeat(900), 'y'), null);
});
