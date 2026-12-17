/**
 * Navigation and tab switching for ScriptMCP's browser tools (0.10.0): browser.navigate loads a URL, reloads, or goes
 * back/forward in one tab and waits for a phase or a condition; browser.activate selects a tab in its window.
 * Both change what the owner sees, so the host checks tab claims before routing them here.
 */
import { fault, requireValid } from './common.js';
import { urlMatches } from './metadata.js';

/** @param {unknown} value Candidate. @param {number} min Minimum. @param {number} max Maximum. @returns {boolean} A safe integer within range. */
const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
/** @param {unknown} value Candidate. @returns {boolean} A plain object. */
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Whether a URL matches a browser match pattern ("*://medium.com/p/*", "<all_urls>").
 * @param {string} pattern Match pattern. @param {string} url URL.
 * @returns {boolean} Match.
 * @throws {Error} VALIDATION_ERROR for an unsupported pattern.
 */
export function patternMatches(pattern, url) {
  return urlMatches({ matches: [pattern], includes: [], excludeMatches: [], excludes: [] }, url);
}

/**
 * Validate a waitUntil value.
 * @param {unknown} value 'commit' | 'domcontentloaded' | 'load' | {url} | {selector} | {expression}.
 * @param {Function} parse Acorn parse function (passed in by BrowserTools, which owns the vendored parser).
 * @returns {object} {kind, value}.
 * @throws {Error} VALIDATION_ERROR or SYNTAX_ERROR (an expression that does not parse).
 */
function waitCondition(value, parse) {
  if (value === undefined) return { kind: 'load' };
  if (['commit', 'domcontentloaded', 'load'].includes(value)) return { kind: value };
  requireValid(object(value) && Object.keys(value).length === 1, 'waitUntil must be "commit", "domcontentloaded", "load", {url}, {selector} or {expression}.');
  if (value.url !== undefined) { requireValid(typeof value.url === 'string' && value.url.length <= 8192, 'waitUntil.url must be a match pattern.'); patternMatches(value.url, 'https://example.invalid/'); return { kind: 'url', value: value.url }; }
  if (value.selector !== undefined) { requireValid(typeof value.selector === 'string' && value.selector.length > 0 && value.selector.length <= 4096, 'waitUntil.selector must be a CSS selector.'); return { kind: 'selector', value: value.selector }; }
  requireValid(typeof value.expression === 'string' && value.expression.length > 0 && value.expression.length <= 65536, 'waitUntil.expression must be a JavaScript expression.');
  try { parse('(' + value.expression + '\n)', { ecmaVersion: 'latest', sourceType: 'script' }); } catch (error) { throw fault('SYNTAX_ERROR', 'waitUntil.expression: ' + String(error.message).slice(0, 500)); }
  return { kind: 'expression', value: value.expression };
}

/**
 * Navigate one tab and wait until a phase or condition holds.
 * @param {object} tools BrowserTools instance (api, clock, runtimeCall, watchNavigation).
 * @param {object} params {tabId, url | reload:true | back:true | forward:true, bypassCache?, waitUntil?, timeoutMs? (100-300000, default 15000)}.
 * @param {Function} gate Access check.
 * @returns {Promise<object>} {ok:true, url, title, documentId, status, matched, durationMs}.
 * @throws {Error} VALIDATION_ERROR, SYNTAX_ERROR, TAB_NOT_FOUND, RESTRICTED_URL, NO_HISTORY, NAVIGATION_FAILED, TAB_CLOSED or TIMEOUT.
 */
export async function navigate(tools, params, gate) {
  requireValid(object(params) && Object.keys(params).every(key => ['tabId', 'url', 'reload', 'back', 'forward', 'bypassCache', 'waitUntil', 'timeoutMs'].includes(key)), 'Unknown or invalid navigation parameters.');
  requireValid(integer(params.tabId, 0, 2147483647), 'tabId must be a native nonnegative integer.');
  const actions = ['url', 'reload', 'back', 'forward'].filter(key => params[key] !== undefined && params[key] !== false);
  requireValid(actions.length === 1, 'Give exactly one of url, reload, back or forward.');
  const action = actions[0];
  if (action === 'url') requireValid(typeof params.url === 'string' && /^(https?:|file:)/.test(params.url) && params.url.length <= 8192, 'url must be an http, https or file URL.');
  else requireValid(params[action] === true, `${action} must be true.`);
  requireValid(params.bypassCache === undefined || typeof params.bypassCache === 'boolean', 'bypassCache must be boolean.');
  const condition = waitCondition(params.waitUntil, tools.parse), timeoutMs = params.timeoutMs ?? 15000;
  requireValid(integer(timeoutMs, 100, 300000), 'timeoutMs must be 100 to 300000.');
  const { api } = tools, startedAt = tools.clock(), deadline = startedAt + timeoutMs;
  let tab;
  try { tab = await api.tabs.get(params.tabId); } catch { throw fault('TAB_NOT_FOUND', 'The requested tab is no longer available.'); }
  if (action !== 'url') requireValid(/^(https?:|file:)/.test(tab.url || ''), 'This tab shows a browser page; navigate it to a web address first.');
  gate();

  // Listeners are armed before the navigation starts, so a fast commit cannot be missed.
  const state = { commits: [], dom: null, loaded: null, error: null, sameDocument: null, closed: false };
  /** Wakes the wait loop; replaced by each changed() call with that wait's resolver. @returns {void} */
  let wake = () => {};
  /** @returns {Promise<void>} Resolves on the next navigation event (or after 250 ms, to re-check the deadline). */
  const changed = () => new Promise(resolve => { wake = resolve; setTimeout(resolve, 250); });
  /** @param {object} details webNavigation event. @returns {boolean} Whether it concerns this tab's top frame. */
  const mine = details => details.tabId === params.tabId && details.frameId === 0;
  const listeners = {
    onCommitted: details => { if (mine(details)) { state.commits.push(details); state.dom = null; state.loaded = null; state.error = null; wake(); } },
    onDOMContentLoaded: details => { if (mine(details)) { state.dom = details; wake(); } },
    onCompleted: details => { if (mine(details)) { state.loaded = details; wake(); } },
    onErrorOccurred: details => { if (mine(details)) { state.error = details.error || 'navigation error'; wake(); } },
    onReferenceFragmentUpdated: details => { if (mine(details)) { state.sameDocument = details; wake(); } },
    onHistoryStateUpdated: details => { if (mine(details)) { state.sameDocument = details; wake(); } }
  };
  /** @param {number} tabId Closed tab. @returns {void} */
  const onRemoved = tabId => { if (tabId === params.tabId) { state.closed = true; wake(); } };
  for (const [event, listener] of Object.entries(listeners)) api.webNavigation[event]?.addListener?.(listener);
  api.tabs.onRemoved?.addListener?.(onRemoved);
  try {
    // Firefox's tabs.goBack/goForward resolve without error when there is nowhere to go (measured 2026-12-17, Firefox
    // 162: the call then waited for a load that never came, until its timeout), while Chrome rejects. So ask the page
    // first where the Navigation API answers (navigation.canGoBack / canGoForward), in ScriptMCP's isolated world so
    // page scripts cannot answer for it; a page without the API falls back to the no-commit check in the loop below.
    if (action === 'back' || action === 'forward') {
      const top = (await api.webNavigation.getAllFrames({ tabId: params.tabId }).catch(() => [])).find(frame => frame.frameId === 0);
      if (top?.documentId) {
        const property = action === 'back' ? 'canGoBack' : 'canGoForward';
        // The same configured world as evaluate's USER_SCRIPT (no messaging, strict CSP), also when no evaluate ran yet.
        await tools.isolatedWorld(tools.clock() + 3000, gate).catch(() => {});
        // The Navigation API lists only same-origin entries next to the current one, so canGoBack is false on a page
        // reached from another site although Back works there. Its answer counts only when it sees the whole history
        // (history.length equals its entry count); otherwise the probe answers null and the navigation is attempted.
        const probe = await tools.runtimeCall(params.tabId, top, 'USER_SCRIPT', `JSON.stringify((() => { try { if (typeof navigation !== 'object' || navigation === null || !(${JSON.stringify(property)} in navigation)) return null; return history.length === navigation.entries().length ? navigation.${property} : null; } catch { return null; } })())`, { deadline: tools.clock() + 3000, gate }).catch(() => null);
        if (probe?.kind === 'value' && probe.value === false) throw fault('NO_HISTORY', `There is no page to go ${action} to.`);
      }
    }
    try {
      if (action === 'url') await api.tabs.update(params.tabId, { url: params.url });
      else if (action === 'reload') await api.tabs.reload(params.tabId, { bypassCache: Boolean(params.bypassCache) });
      else if (action === 'back') await api.tabs.goBack(params.tabId);
      else await api.tabs.goForward(params.tabId);
    } catch (error) {
      const message = String(error?.message || error);
      if (/history|next page|previous page/i.test(message)) throw fault('NO_HISTORY', `There is no page to go ${action} to.`);
      throw fault('NAVIGATION_FAILED', message.slice(0, 500));
    }
    let matched = null;
    while (!matched) {
      gate();
      if (state.closed) throw fault('TAB_CLOSED', 'The tab was closed during navigation.');
      const last = state.commits.at(-1);
      // A load cancelled by the next navigation (net::ERR_ABORTED, e.g. a script redirect) is not a failure: the next
      // commit clears the error. Any other error (DNS, refused connection) ends the call.
      if (state.error && !/ERR_ABORTED/.test(state.error)) throw fault('NAVIGATION_FAILED', `The navigation failed: ${state.error}`);
      // Firefox fires no webNavigation events when history returns to a tab's initial about: document (going back to
      // the about:blank a new tab starts with timed out, measured 2026-12-17), so for about: pages the tab's own state
      // decides: a different address than before the call, fully loaded, counts as committed and loaded.
      if (!state.loaded && ['commit', 'domcontentloaded', 'load'].includes(condition.kind) && !(last && !/^about:/.test(last.url || ''))) {
        const current = await api.tabs.get(params.tabId).catch(() => null);
        if (current && /^about:/.test(current.url || '') && current.url !== tab.url && current.status === 'complete') { state.dom = state.loaded = { url: current.url }; state.commits.push({ url: current.url, tabId: params.tabId, frameId: 0 }); }
      }
      const reached = { commit: Boolean(state.commits.at(-1) || state.sameDocument), domcontentloaded: Boolean(state.dom || state.sameDocument), load: Boolean(state.loaded || state.sameDocument) };
      if (['commit', 'domcontentloaded', 'load'].includes(condition.kind) && reached[condition.kind]) matched = condition.kind;
      else if (condition.kind === 'url') { const urls = [...state.commits.map(item => item.url), state.sameDocument?.url].filter(Boolean); if (urls.some(url => patternMatches(condition.value, url))) matched = 'url'; }
      else if ((condition.kind === 'selector' || condition.kind === 'expression') && reached.domcontentloaded) {
        const frames = await api.webNavigation.getAllFrames({ tabId: params.tabId }).catch(() => []);
        const top = frames.find(frame => frame.frameId === 0);
        if (top?.documentId) {
          const nav = tools.watchNavigation(params.tabId, [{ frameId: 0, documentId: top.documentId }]);
          try {
            const remaining = Math.max(100, deadline - tools.clock());
            const check = condition.kind === 'selector' ? `() => document.querySelector(${JSON.stringify(condition.value)})` : `() => (${condition.value}\n)`;
            const outcome = await tools.runtimeCall(params.tabId, top, 'MAIN', `R.sm.waitFor(${check}, { timeout: ${remaining}, throws: false }).then(value => JSON.stringify(Boolean(value)))`, { deadline: deadline + 2000, gate, nav });
            if (outcome.kind === 'value' && outcome.value === true) matched = condition.kind;
            else if (outcome.kind === 'error') {
              // Closing the tab under a running check surfaces in Chrome as the check's own error ("Frame with ID 0
              // was removed", measured 2026-12-17) before tabs.onRemoved arrives: say TAB_CLOSED, as Firefox does.
              const alive = await api.tabs.get(params.tabId).then(() => true, () => false);
              if (!alive || state.closed) throw fault('TAB_CLOSED', 'The tab was closed during navigation.');
              // The document went away under the check (a further navigation): check the next one, like navigated.
              if (!/frame .*(removed|not found)|no frame|document.*(gone|removed|unloaded)/i.test(outcome.message)) throw fault('NAVIGATION_FAILED', `The waitUntil check failed: ${outcome.message}`);
            }
            // A navigated outcome loops: the next document is checked again until the deadline.
          } finally { nav.dispose(); }
        }
      }
      if (matched) break;
      // The fallback for pages without the Navigation API: a back/forward that committed nothing for 3 s while the tab
      // stays fully loaded at its old address went nowhere (a navigation still under way shows status "loading").
      if ((action === 'back' || action === 'forward') && !state.commits.length && !state.sameDocument && tools.clock() - startedAt > 3000) {
        const current = await api.tabs.get(params.tabId).catch(() => null);
        if (current && current.url === tab.url && current.status === 'complete') throw fault('NO_HISTORY', `There is no page to go ${action} to.`);
      }
      if (tools.clock() >= deadline) throw fault('TIMEOUT', `The navigation did not reach ${condition.kind}${condition.value ? ' ' + JSON.stringify(condition.value) : ''} within ${timeoutMs} ms.`);
      await changed();
    }
    const now = await api.tabs.get(params.tabId);
    const frames = await api.webNavigation.getAllFrames({ tabId: params.tabId }).catch(() => []);
    return { ok: true, url: now.url, title: now.title, documentId: frames.find(frame => frame.frameId === 0)?.documentId ?? null, status: now.status, matched, durationMs: Math.max(0, tools.clock() - startedAt) };
  } finally {
    for (const [event, listener] of Object.entries(listeners)) api.webNavigation[event]?.removeListener?.(listener);
    api.tabs.onRemoved?.removeListener?.(onRemoved);
  }
}

/**
 * Select a tab in its window (what the owner sees changes); optionally bring the window forward.
 * @param {object} tools BrowserTools instance. @param {object} params {tabId, focusWindow?=false}. @param {Function} gate Access check.
 * @returns {Promise<object>} {ok:true, activeTabId, previousTabId, windowId, focusedWindow}.
 * @throws {Error} VALIDATION_ERROR, TAB_NOT_FOUND, or the browser's refusal.
 */
export async function activate(tools, params, gate) {
  requireValid(object(params) && Object.keys(params).every(key => ['tabId', 'focusWindow'].includes(key)) && integer(params.tabId, 0, 2147483647) && (params.focusWindow === undefined || typeof params.focusWindow === 'boolean'), 'activate needs tabId and an optional boolean focusWindow.');
  const { api } = tools;
  let tab;
  try { tab = await api.tabs.get(params.tabId); } catch { throw fault('TAB_NOT_FOUND', 'The requested tab is no longer available.'); }
  gate();
  const previous = (await api.tabs.query({ active: true, windowId: tab.windowId }))[0];
  await api.tabs.update(params.tabId, { active: true });
  if (params.focusWindow) await api.windows.update(tab.windowId, { focused: true });
  return { ok: true, activeTabId: params.tabId, previousTabId: previous && previous.id !== params.tabId ? previous.id : null, windowId: tab.windowId, focusedWindow: Boolean(params.focusWindow) };
}
