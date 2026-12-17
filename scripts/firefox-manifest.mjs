/** Browser-specific manifest generation; the source manifest remains Chrome's stable installation identity. */
import { FIREFOX_EXTENSION_ID } from '../server/config.mjs';

/**
 * Firefox's built-in data-collection declaration (`browser_specific_settings.gecko.data_collection_permissions`).
 * addons.mozilla.org refuses to sign a new add-on without it since 2025-11-03, and once a signed version carries it
 * every later version must too, so removing it breaks signing (`npm run sign:firefox`) for good.
 * Mozilla counts data "handled outside the add-on or the local browser" as transmitted. ScriptMCP hands tab addresses
 * and titles (browsing activity) and page results, logs and GM values (website content) to the ScriptMCP host, a
 * separate program on this computer that serves them to MCP clients, so both are declared as required. Firefox shows
 * them in the install prompt and in about:addons; installing is the consent. Desktop Firefox 140+ reads the key, below
 * the 153 floor set here, so no older-version fallback is needed.
 */
export const FIREFOX_DATA_COLLECTION = Object.freeze({ required: Object.freeze(['browsingActivity', 'websiteContent']) });

/** Derive the desktop Firefox manifest without changing the source object.
 * Firefox 153 supplies exact-document execution/sender identity required by the frame safety checks.
 * The data-collection declaration is copied, so callers may mutate the result without touching the frozen constant.
 * @param {object} chromeManifest Source manifest. @returns {object} Firefox MV3 manifest.
 * @throws {Error} Invalid source manifest.
 */
export function firefoxManifest(chromeManifest) {
  if (chromeManifest?.manifest_version !== 3 || chromeManifest.name !== 'ScriptMCP' || !Array.isArray(chromeManifest.permissions)) throw new Error('Invalid ScriptMCP source manifest.');
  const manifest = structuredClone(chromeManifest);
  delete manifest.key;
  delete manifest.minimum_chrome_version;
  manifest.background = { scripts: ['background.js'], type: 'module' };
  manifest.permissions = manifest.permissions.filter(permission => !['userScripts', 'offscreen'].includes(permission));
  manifest.permissions.push('nativeMessaging');
  manifest.optional_permissions = ['userScripts'];
  manifest.browser_specific_settings = { gecko: { id: FIREFOX_EXTENSION_ID, strict_min_version: '153.0',
    data_collection_permissions: { required: [...FIREFOX_DATA_COLLECTION.required] } } };
  return manifest;
}
