/** ScriptMCP's privileged boundary: own UI, the local authoritative host, and scoped userscript ports. */
import { extensionApi as chrome, isFirefoxApi, userScriptsPermissionState, syncUserScriptConnectionListener } from './lib/platform.js';
import { VERSION, requireValid, errorData, fault, jsonValue } from './lib/common.js';
import { urlMatches } from './lib/metadata.js';
import { prepareSource, ScriptEngine, compileScript, compilePageBridge } from './lib/engine.js';
import { ScriptStore } from './lib/store.js';
import { scriptRequest } from './lib/network.js';
import { BridgeHub } from './lib/bridge.js';
import { DISCOVERY_URL } from './lib/host-config.js';
import { ScriptBadge } from './lib/badge.js';
import { DiagnosticStore } from './lib/diagnostics.js';
import { PrivilegedServices } from './lib/privileged.js';
import { effectiveScopeUrl, frameMatches, InheritedFrames } from './lib/frames.js';
import { BrowserTools } from './lib/browser-tools.js';

const engine = new ScriptEngine();
const diagnostics = new DiagnosticStore(chrome.storage.local);
let badge;
const store = new ScriptStore(chrome.storage.local, { prepare: prepareSource, reconcile: async db => {
  try { return await engine.reconcile(db); }
  finally { badge?.refresh(); }
} });
const clients = new Set();
let networkReady = false;
let adoptionAttempt = null;
const readActions = new Set(['scripts.list', 'scripts.get', 'scripts.values.get', 'scripts.export']);
const writeActions = new Set(['scripts.create', 'scripts.update', 'scripts.rename', 'scripts.toggle', 'scripts.delete', 'scripts.restore', 'scripts.purge', 'scripts.values.set', 'scripts.import', 'scripts.restoreBackup']);
const historyReads = new Set(['history.status', 'history.list', 'history.get', 'history.diff']);

/** Derive identity from the authenticated record and browser sender, never from diagnostic payloads. @param {string|null} scriptId Script. @param {object} [client] Scoped port. @param {string} [trust] Confidence label. @returns {object} Safe journal context. */
function diagnosticContext(scriptId, client, trust = 'internal') {
  const record = scriptId ? store.db?.scripts?.[scriptId] : null;
  return { scriptId, scriptName: record?.metadata.name, scriptVersion: record?.metadata.version, revision: record?.revision, sourceHash: record?.sourceHash,
    ...client?.identity, tabId: client?.sender.tab?.id, frameId: client?.sender.frameId, documentId: client?.sender.documentId,
    contextId: client?.contextId, url: client?.sender.url, trust };
}
/** Record bounded persistent diagnostics without letting logging failures break execution. @param {string} level Level. @param {string|null} scriptId Script. @param {unknown} message Text. @param {object} [detail] Stack/kind/phase. @param {object} [client] Authenticated port. @returns {Promise<void>} Persistence attempt. */
function log(level, scriptId, message, detail = {}, client) {
  return diagnostics.record({ ...detail, level, message }, diagnosticContext(scriptId, client, client?.authenticated ? 'authenticated' : 'internal'))
    .catch(() => { console.warn('[ScriptMCP] Diagnostic persistence failed.'); });
}

/** Process a management request independently of port lifetime. @param {string} action Action. @param {object} [params] Params. @returns {Promise<object>} Result. @throws {Error} Validation/storage/engine failures. */
async function dispatch(action, params = {}) {
  requireValid(params && typeof params === 'object' && !Array.isArray(params), 'Parameters must be an object.');
  await store.ready;
  if (action === 'status') {
    await store._readBarrier();
    try { await engine.registrations(); } catch { /* Report unavailable state, not a broken dashboard. */ }
    badge.refresh();
    return { version: VERSION, engine: { ...engine.state }, bridge: hub.status(), count: Object.values(store.db.scripts).filter(item => !item.deletedAt).length, network: { available: networkReady }, diagnostics: diagnostics.status() };
  }
  if (action === 'engine.reconcile') {
    const permitted = await userScriptsPermissionState(); engine.permissionChanged(permitted);
    userScriptEvent = syncUserScriptConnectionListener(chrome, handleUserScriptConnect, userScriptEvent, permitted);
    await store._readBarrier();
    try { await engine.reconcile(store.db); } finally { badge.refresh(); }
    if (hub.connected) {
      const epoch = hub.epoch;
      // The host sends its snapshot and records our normal validated ACK. Pulling
      // one locally cannot clear the host's earlier permission/sync failure.
      await hub.request('library.resync');
      if (!hub.connected || epoch !== hub.epoch || !hub.synchronized || !engine.state.available || !engine.state.synchronized)
        throw fault('SYNC_FAILED', 'The browser could not confirm host synchronization. Resolve the execution permission or connection error and retry.');
    }
    return { ...engine.state };
  }
  if (action === 'profiles.list') return hub.request('profiles.list');
  if (['host.inputStatus', 'host.setInput', 'host.stopInput', 'host.decideInput'].includes(action)) {
    if (action === 'host.decideInput' && params.allow) {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab?.id) throw fault('UNAVAILABLE_TAB', 'Select the target tab before approving.');
      const frame = await chrome.webNavigation.getFrame({ tabId: tab.id, frameId: 0 });
      return hub.request(action, { id: params.id, allow: true, tabId: tab.id, documentId: frame?.documentId });
    }
    return hub.request(action, params);
  }
  if (action === 'bridge.setEnabled') return hub.setEnabled(params.enabled);
  if (action === 'logs.list') return diagnostics.list(params);
  if (action === 'executions.list') return diagnostics.executionList(params);
  if (action === 'menus.list') { requireValid(Number.isInteger(params.tabId), 'A tab ID is required.'); return privileged.menusForTab(params.tabId); }
  if (action === 'menus.invoke') return privileged.invokeMenu(params);
  if (historyReads.has(action)) return hub.request(action, params);
  if (action === 'scripts.openEditor' || action === 'scripts.openProblem') return hub.request(action, params);
  if (action === 'history.restore') return hostWrite(action, params);
  if (readActions.has(action)) return store.dispatch(action, params);
  if (writeActions.has(action)) return hostWrite(action, params);
  throw fault('VALIDATION_ERROR', `Unsupported management action: ${action}`);
}

/** Route every UI/GM mutation to disk; MCP Off does not disable these authenticated channels.
 * @param {string} action Host action. @param {object} params Arguments. @returns {Promise<object>} Durable host result.
 * @throws {Error} Offline, unapplied replica, revision or host persistence failure.
 */
async function hostWrite(action, params) {
  if (!hub.connected) throw fault('HOST_UNAVAILABLE', 'The local ScriptMCP host is unavailable. Existing scripts keep running; changes cannot be saved until it reconnects.');
  if (!hub.synchronized) throw fault('REPLICA_UNAVAILABLE', hub.error || 'The host library is not synchronized. Resolve the extension execution permission or library error and retry.');
  const result = await hub.request(action, params);
  const ownSync = result.synchronization?.profiles?.find(profile => profile.profileId === hub.profileId);
  if (ownSync?.syncError || !hub.synchronized) throw fault('SYNC_FAILED', 'The host saved the change, but this browser could not apply it. Resolve the synchronization error and reload before retrying.',
    { persisted: true, ...(params.id || result.script?.id ? { scriptId: params.id || result.script.id } : {}), synchronization: ownSync?.syncError || hub.error });
  return result;
}

/** Apply host snapshots without dispatching back to the host. Adoption starts after the failed snapshot reply.
 * @param {string} action Host action. @param {object} params Snapshot or diagnostic arguments.
 * @returns {Promise<object>} Replica/storage/engine acknowledgement. @throws {Error} Validation or synchronization failure.
 */
async function hostDispatch(action, params) {
  if (BROWSER_ACTIONS.has(action)) {
    const connection = hub.epoch, access = hub.accessEpoch, permission = engine.permissionEpoch;
    // Actions that run code in a page (evaluate, job reads, navigate's waitUntil checks, screenshot geometry) also stop
    // when the user-scripts permission changes mid-request.
    const executes = !['browser.tabs', 'browser.activate', 'browser.network'].includes(action);
    const gate = () => {
      if (!hub.enabled || access !== hub.accessEpoch) throw fault('MCP_DISABLED', 'MCP access was disabled or changed during this browser request.');
      if (!hub.connected || connection !== hub.epoch) throw fault('HOST_DISCONNECTED', 'The host connection changed during this browser request.');
      if (executes && permission !== engine.permissionEpoch) throw fault('EXECUTION_UNAVAILABLE', 'The user scripts permission changed during browser evaluation.');
    };
    return browserTools.dispatch(action, params, gate);
  }
  if (action !== 'library.snapshot') return dispatch(action, params);
  try { return await store.applySnapshot(params, { directory: hub.directory }); }
  catch (error) {
    noteFailure(error);
    if (error.code === 'ADOPTION_REQUIRED' && adoptionAttempt !== hub.epoch) {
      const epoch = adoptionAttempt = hub.epoch;
      setTimeout(async () => {
        if (!hub.connected || epoch !== hub.epoch) return;
        try { await hub.request('library.adopt', { scripts: await store.adoptionScripts() }); }
        catch (failure) { log('error', null, 'Browser cache adoption: ' + failure.message); if (epoch === hub.epoch && !hub.synchronized) hub.error = 'Browser cache adoption: ' + failure.message; }
      }, 0);
    }
    throw error;
  } finally { sweepClients(); }
}
const hub = new BridgeHub(hostDispatch, chrome, { canSynchronize: () => engine.state.available && engine.state.synchronized });
/** Host actions served by the browser tools (everything else from the host goes to the library dispatcher). */
const BROWSER_ACTIONS = new Set(['browser.tabs', 'browser.evaluate', 'browser.job', 'browser.navigate', 'browser.activate', 'browser.screenshot', 'browser.network']);
// hostRequest lets evaluate pull file parts from the host (transfer.read) while it stages them into a page.
const browserTools = new BrowserTools(chrome, { audit: detail => { void diagnostics.record({ level: detail.ok ? 'info' : 'warning', message: JSON.stringify(detail), kind: 'mcp.evaluate' }, { trust: 'internal', tabId: detail.tabId }).catch(() => {}); },
  hostRequest: (action, params) => hub.request(action, params), isFirefox: isFirefoxApi(chrome) });
const privileged = new PrivilegedServices({ api: chrome, authorize,
  emit: (client, event) => { authorize(client); client.port.postMessage(event); },
  report: (error, client) => log('error', client?.scriptId, error?.message || String(error), { stack: error?.stack, kind: 'browser-service' }, client) });
const inheritedFrames = new InheritedFrames({ compiler: compileScript, bridgeCompiler: compilePageBridge,
  snapshot: async () => { await store.ready; await store._readBarrier(); return engine.state.available && engine.state.synchronized ? Object.values(store.db.scripts).filter(record => record.enabled && !record.deletedAt) : []; },
  report: (error, details, record) => log('warning', record?.id, `Inherited frame injection: ${error.message}`, { stack: error.stack, kind: 'injection' }, record ? { sender: { tab: { id: details.tabId }, frameId: details.frameId, documentId: details.documentId, url: details.url } } : undefined) });
inheritedFrames.start();

badge = new ScriptBadge({
  // Badge counts describe enabled scripts for the top page, not an execution receipt:
  // existing page effects still need reload after changing a script, as the library explains.
  snapshot: async () => {
    await store.ready; await store._readBarrier();
    let registrations;
    try { registrations = await engine.registrations(); } catch { return []; }
    if (!engine.state.synchronized) return [];
    const ids = new Set(registrations.map(item => item.id));
    return Object.values(store.db.scripts).filter(record => ids.has('sm-' + record.id));
  },
  onError: () => log('warning', null, 'Could not refresh toolbar script counts.')
});
badge.start();

/** Restrict management to our extension pages, never webpage or userscript messages. */
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.type === 'scriptmcp:inherited-frame') {
    const timings = { start: ['document-start', 'document-body'], end: ['document-end'], idle: ['document-idle'] }[message.phase];
    if (sender.id !== chrome.runtime.id || !Number.isInteger(sender.tab?.id) || !(sender.frameId > 0) ||
        !sender.url?.startsWith('blob:') || typeof sender.documentId !== 'string' || !Array.isArray(timings)) { respond({ ok: false }); return; }
    inheritedFrames.inject({ tabId: sender.tab.id, frameId: sender.frameId, documentId: sender.documentId, url: sender.url }, timings)
      .then(() => respond({ ok: true }), () => respond({ ok: false }));
    return true;
  }
  if (message?.type === 'scriptmcp:page-diagnostic') {
    (async () => {
      requireValid(sender.id === chrome.runtime.id && Number.isInteger(sender.tab?.id), 'Page relay sender required.');
      await store.ready;
      const detail = message.detail;
      requireValid(detail && typeof detail === 'object' && typeof detail.scriptId === 'string', 'Invalid page diagnostic.');
      const record = store.db.scripts[detail.scriptId], effectiveUrl = await effectiveScopeUrl(sender);
      requireValid(record && record.enabled && !record.deletedAt && record.metadata.grants.includes('none') &&
        detail.sourceHash === record.sourceHash && detail.revision === record.revision && frameMatches(record.metadata, sender.url, effectiveUrl) &&
        (!record.metadata.noframes || sender.frameId === 0), 'Page diagnostic is outside the current source scope.');
      const scope = diagnosticContext(record.id, { sender }, 'page-observed');
      if (detail.kind === 'execution') await diagnostics.execution(detail.state, scope, detail);
      else if (['error', 'unhandledrejection'].includes(detail.kind)) await diagnostics.record({ level: 'error', message: detail.message, stack: detail.stack, kind: detail.kind }, scope);
      else throw fault('VALIDATION_ERROR', 'Unsupported page diagnostic.');
      return { accepted: true };
    })().then(result => respond({ ok: true, result }), () => respond({ ok: false }));
    return true;
  }
  if (message?.type !== 'scriptmcp:manage') return;
  if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(''))) { respond({ ok: false, error: { code: 'FORBIDDEN', message: 'Extension page required.' } }); return; }
  dispatch(message.action, message.params).then(result => respond({ ok: true, result }), error => respond({ ok: false, error: errorData(error) }));
  return true;
});

/** Check the per-script capability plus actual browser sender; world IDs are absent from Chrome senders.
 * @param {object} client Port client. @returns {object} Current record.
 * @throws {Error} Revoked/deleted/disabled/mismatched capability or URL.
 */
function authorize(client) {
  requireValid(!client.revoked, 'This document capability was revoked.');
  const record = store.db.scripts[client.scriptId];
  requireValid(record && !record.deletedAt && record.enabled && record.capability === client.capability, 'This userscript capability is no longer active.');
  requireValid(client.sender.id === chrome.runtime.id && Number.isInteger(client.sender.tab?.id) && frameMatches(record.metadata, client.sender.url, client.effectiveUrl || client.sender.url), 'This document is outside the script scope.');
  requireValid(!record.metadata.noframes || client.sender.frameId === 0, 'This script is restricted to the top frame.');
  return record;
}

/** Test one declared grant family. @param {object} record Script. @param {string[]} names Acceptable explicit grants. @returns {void} @throws {Error} Missing grant. */
function grant(record, names) { requireValid(names.some(name => record.metadata.grants.includes(name)), 'The required @grant is not declared.'); }

/** Execute a capability-scoped call, with no management methods exposed to pages.
 * @param {object} client Authenticated client. @param {string} operation Operation. @param {object} args Args.
 * @returns {Promise<object>} Result. @throws {Error} Invalid/grant/network/storage failure.
 */
async function scriptCall(client, operation, args) {
  const record = authorize(client);
  if (privileged.handles(operation)) { const result = await privileged.dispatch(record, client, operation, args); authorize(client); return result; }
  if (operation === 'values.snapshot') {
    requireValid(record.metadata.grants.some(name => name.includes('Value')), 'A value API grant is required.');
    const result = await store.dispatch('scripts.values.get', { id: record.id }); authorize(client); return result;
  }
  if (operation === 'values.change') {
    requireValid(args.patch && typeof args.patch === 'object' && !Array.isArray(args.patch) && Array.isArray(args.remove), 'Invalid value changes.');
    if (Object.keys(args.patch).length) grant(record, ['GM_setValue', 'GM.setValue', 'GM_setValues', 'GM.setValues']);
    if (args.remove.length) grant(record, ['GM_deleteValue', 'GM.deleteValue', 'GM_deleteValues', 'GM.deleteValues', 'GM_setValue', 'GM.setValue']);
    requireValid(args.remove.every(key => typeof key === 'string'), 'Removed keys must be strings.');
    const result = await hostWrite('values.change', { id: record.id, patch: jsonValue(args.patch), remove: args.remove,
      contextId: client.contextId, expectedSourceRevision: record.revision });
    authorize(client); return result;
  }
  if (operation === 'xhr' || operation === 'xhr.abort') {
    grant(record, ['GM_xmlhttpRequest', 'GM.xmlHttpRequest']);
    requireValid(typeof args.requestId === 'string' && args.requestId.length <= 128, 'Request ID required.');
    if (operation === 'xhr.abort') { client.requests.get(args.requestId)?.abort(); return { aborted: true }; }
    requireValid(networkReady, 'The extension request policy is not ready. Reload the extension.');
    requireValid(client.requests.size < 12 && !client.requests.has(args.requestId), 'Too many or duplicate requests.');
    const controller = new AbortController(); client.requests.set(args.requestId, controller);
    try { return await scriptRequest(record, client.effectiveUrl || client.sender.url, args, controller, { onProgress: data => {
      authorize(client); client.port.postMessage({ type: 'event', channel: 'xhr', id: args.requestId, kind: 'progress', data });
    } }); }
    finally { client.requests.delete(args.requestId); }
  }
  throw fault('FORBIDDEN', 'Unknown userscript operation.');
}

/** Stop old or disabled script channels and their outstanding network requests. @param {object} client Client. @returns {void} */
function revoke(client) {
  client.revoked = true; clients.delete(client);
  void privileged.disconnect(client, { revoked: true }).catch(error => log('warning', client.scriptId, error.message));
  for (const controller of client.requests.values()) controller.abort();
  try { client.port.postMessage({ type: 'revoked' }); } catch { /* Receiver already gone. */ }
  setTimeout(() => { try { client.port.disconnect(); } catch { /* Closed already. */ } }, 10);
}

/** Recheck live capabilities after every management mutation, including partial rollback. @returns {void} */
function sweepClients() { for (const client of clients) { try { authorize(client); } catch { revoke(client); } } }

/** Keep health truthful if database rollback failed but old registrations were restored. @param {Error} error Operation failure. @returns {void} */
function noteFailure(error) {
  if (error.code === 'SYNC_FAILED' && error.details?.persisted) { engine.state.synchronized = false; engine.state.error = error.message; sweepClients(); }
}

/** Handle a new less-trusted userscript port; capabilities never cross the MAIN page world. */
function handleUserScriptConnect(port) {
  if (port.name !== 'scriptmcp:script') { port.disconnect(); return; }
  const client = { port, sender: port.sender, scriptId: null, capability: null, contextId: null, requests: new Map(), pending: new Set(), authenticated: false };
  const deadline = setTimeout(() => { if (!client.authenticated) port.disconnect(); }, 8000);
  port.onDisconnect.addListener(() => { clearTimeout(deadline); clients.delete(client); for (const controller of client.requests.values()) controller.abort(); void privileged.disconnect(client, { revoked: Boolean(client.revoked) }).catch(error => log('warning', client.scriptId, error.message)); });
  port.onMessage.addListener(async message => {
    try {
      if (client.revoked) return;
      await store.ready;
      if (!client.authenticated) {
        requireValid(message?.type === 'hello' && typeof message.scriptId === 'string' && typeof message.capability === 'string' && typeof message.contextId === 'string', 'Invalid userscript handshake.');
        Object.assign(client, { scriptId: message.scriptId, capability: message.capability, contextId: message.contextId });
        client.effectiveUrl = await effectiveScopeUrl(client.sender);
        const record = authorize(client);
        client.identity = { scriptName: record.metadata.name, scriptVersion: record.metadata.version, revision: record.revision, sourceHash: record.sourceHash };
        client.authenticated = true; clearTimeout(deadline); clients.add(client);
        port.postMessage({ type: 'ready', values: record.values, revision: record.valuesRevision }); return;
      }
      if (message?.type === 'log') { authorize(client); await log(message.kind === 'log' ? 'info' : 'error', client.scriptId, message.message, { stack: message.stack, kind: message.kind, phase: message.phase }, client); return; }
      if (message?.type === 'execution') { authorize(client); await diagnostics.execution(message.state, diagnosticContext(client.scriptId, client, 'authenticated'), message).catch(() => {}); return; }
      requireValid(message?.type === 'request' && typeof message.id === 'string' && message.id.length <= 128 && typeof message.operation === 'string' && message.args && typeof message.args === 'object', 'Invalid userscript request.');
      requireValid(client.pending.size < 64 && !client.pending.has(message.id), 'Too many or duplicate pending calls.');
      client.pending.add(message.id);
      try { port.postMessage({ type: 'response', id: message.id, ok: true, result: await scriptCall(client, message.operation, message.args) }); }
      catch (error) { noteFailure(error); port.postMessage({ type: 'response', id: message.id, ok: false, error: errorData(error) }); }
      finally { client.pending.delete(message.id); }
    } catch (error) { log('error', client.scriptId, error.message); revoke(client); }
  });
}
let userScriptEvent = syncUserScriptConnectionListener(chrome, handleUserScriptConnect);
chrome.permissions?.onAdded?.addListener(change => {
  if (!change.permissions?.includes('userScripts')) return;
  engine.permissionChanged(true);
  userScriptEvent = syncUserScriptConnectionListener(chrome, handleUserScriptConnect, userScriptEvent);
  dispatch('engine.reconcile').catch(error => log('warning', null, error.message));
});
/** Revoke local capabilities immediately, then let a real negative snapshot ACK inform the host. @param {object} change Removed permissions. @returns {void} */
function handleUserScriptsRemoved(change) {
  if (!change.permissions?.includes('userScripts')) return;
  userScriptEvent = syncUserScriptConnectionListener(chrome, handleUserScriptConnect, userScriptEvent, false);
  for (const client of [...clients]) revoke(client);
  engine.permissionChanged(false);
  hub.synchronized = false; hub.error = engine.state.error;
  badge.refresh();
  if (hub.connected) hub.request('library.resync').catch(error => log('warning', null, error.message));
}
chrome.permissions?.onRemoved?.addListener(handleUserScriptsRemoved);

store.onValues = event => {
  for (const client of clients) if (client.scriptId === event.id) {
    try { authorize(client); client.port.postMessage({ type: 'values', values: event.values, revision: event.revision, contextId: event.contextId }); }
    catch { revoke(client); }
  }
};

/** Remove foreign Origin/Referer only from this extension's own fetches, not webpage traffic. @returns {Promise<void>} Rules installed or health log. */
async function configureNetwork() {
  try {
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [1, 2], addRules: [{ id: 1, priority: 1,
      condition: { initiatorDomains: [new URL(chrome.runtime.getURL('')).hostname], resourceTypes: ['xmlhttprequest'] },
      action: { type: 'modifyHeaders', requestHeaders: [{ header: 'origin', operation: 'remove' }, { header: 'referer', operation: 'remove' }] } },
    { id: 2, priority: 2, condition: { regexFilter: '^' + DISCOVERY_URL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$',
      initiatorDomains: [new URL(chrome.runtime.getURL('')).hostname], resourceTypes: ['xmlhttprequest'], requestMethods: ['post'] }, action: { type: 'allow' } }] });
    networkReady = true;
  } catch (error) { log('error', null, 'Request policy: ' + error.message); }
}

store.ready.catch(error => log('error', null, error.message));
configureNetwork().then(() => hub.init()).catch(error => log('error', null, error.message));
chrome.runtime.onInstalled.addListener(() => { dispatch('engine.reconcile').catch(error => log('warning', null, error.message)); });
chrome.runtime.onStartup.addListener(() => { dispatch('engine.reconcile').catch(error => log('warning', null, error.message)); });
