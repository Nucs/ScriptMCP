/** Small browser boundary shared by extension pages and the background context. */
export const extensionApi = globalThis.browser || globalThis.chrome;
// Kept in one module so isolated Firefox tests can replace only their copied host name.
export const NATIVE_HOST_NAME = 'com.scriptmcp.host';

/** Identify the actual extension scheme, without user-agent guesses. @param {object} [api] Extension API. @returns {boolean} Firefox extension context. */
export function isFirefoxApi(api = extensionApi) {
  try { return api?.runtime?.getURL('')?.startsWith('moz-extension:') === true; } catch { return false; }
}
export const isFirefox = isFirefoxApi();

/** Read Firefox's optional userscript permission; Chrome's separate execution opt-in is probed by the engine. @param {object} [api] Extension API. @returns {Promise<boolean>} Permission granted. */
export function userScriptsPermissionState(api = extensionApi) {
  if (isFirefoxApi(api)) return api.permissions.contains({ permissions: ['userScripts'] });
  return Promise.resolve(Boolean(api?.userScripts));
}

/** Call directly from a user gesture: permissions.request is invoked before yielding. @param {object} [api] Extension API. @returns {Promise<boolean>} User permission decision. */
export function requestUserScriptsPermission(api = extensionApi) {
  if (!isFirefoxApi(api)) return userScriptsPermissionState(api);
  return api.permissions.request({ permissions: ['userScripts'] });
}

/** Refresh a permission-gated runtime event without retaining a revoked namespace.
 * @param {object} api Extension API. @param {Function} listener Port listener. @param {object|null} [previous] Previously attached event.
 * @param {boolean} [enabled] Permission permits attachment. @returns {object|null} Current attached event.
 */
export function syncUserScriptConnectionListener(api, listener, previous = null, enabled = true) {
  let current = null;
  if (enabled) try { current = api.runtime.onUserScriptConnect || null; } catch { /* Optional permission has not been granted. */ }
  if (previous !== current) {
    try { previous?.removeListener(listener); } catch { /* Revocation can invalidate the old event object. */ }
    current?.addListener(listener);
  }
  return current;
}
