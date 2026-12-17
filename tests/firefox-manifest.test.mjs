/** Firefox package identity, permission consent and background lifetime contracts. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { FIREFOX_DATA_COLLECTION, firefoxManifest } from '../scripts/firefox-manifest.mjs';
import { FIREFOX_EXTENSION_ID } from '../server/config.mjs';

test('Firefox package retains common capabilities and requires a user gesture for execution', async () => {
  const source = JSON.parse(await readFile(new URL('../extension/manifest.json', import.meta.url), 'utf8'));
  const before = structuredClone(source), firefox = firefoxManifest(source);
  assert.deepEqual(source, before);
  assert.equal(firefox.version, source.version);
  assert.equal(firefox.key, undefined);
  assert.equal(firefox.minimum_chrome_version, undefined);
  assert.deepEqual(firefox.background, { scripts: ['background.js'], type: 'module' });
  assert.deepEqual(firefox.optional_permissions, ['userScripts']);
  assert.ok(firefox.permissions.includes('nativeMessaging'));
  assert.ok(!firefox.permissions.includes('userScripts'));
  assert.ok(!firefox.permissions.includes('offscreen'));
  for (const permission of source.permissions.filter(item => !['userScripts', 'offscreen'].includes(item))) assert.ok(firefox.permissions.includes(permission));
  assert.deepEqual(firefox.browser_specific_settings.gecko, { id: FIREFOX_EXTENSION_ID, strict_min_version: '153.0',
    data_collection_permissions: { required: ['browsingActivity', 'websiteContent'] } });
  assert.deepEqual(firefox.host_permissions, source.host_permissions);
  assert.deepEqual(firefox.content_scripts, source.content_scripts);
  assert.equal(firefox.incognito, 'not_allowed');
});

test('Firefox data-collection declaration satisfies addons.mozilla.org signing and stays isolated per manifest', () => {
  const source = { manifest_version: 3, name: 'ScriptMCP', version: '1.0.0', permissions: ['storage'] };
  const first = firefoxManifest(source), second = firefoxManifest(source);
  const declared = first.browser_specific_settings.gecko.data_collection_permissions;
  // AMO rejects "none" mixed with categories, and refuses technicalAndInteraction as a required category.
  assert.ok(declared.required.length > 0 && !declared.required.includes('none'));
  assert.ok(!declared.required.includes('technicalAndInteraction'));
  assert.equal(declared.optional, undefined);
  // The Chrome source manifest has no Firefox-only key; the generator must not leak it back.
  assert.equal(source.browser_specific_settings, undefined);
  // Each generated manifest owns its array, so a caller's edit cannot change the next build's declaration.
  declared.required.push('searchTerms');
  assert.deepEqual(second.browser_specific_settings.gecko.data_collection_permissions.required, ['browsingActivity', 'websiteContent']);
  assert.deepEqual(FIREFOX_DATA_COLLECTION.required, ['browsingActivity', 'websiteContent']);
  assert.ok(Object.isFrozen(FIREFOX_DATA_COLLECTION) && Object.isFrozen(FIREFOX_DATA_COLLECTION.required));
});

test('Firefox generation refuses an unrelated or invalid source manifest', () => {
  for (const source of [null, {}, { manifest_version: 2, name: 'ScriptMCP', permissions: [] }, { manifest_version: 3, name: 'Other', permissions: [] }]) assert.throws(() => firefoxManifest(source), /Invalid/);
});
