/** Compile exact stored sources into Chrome userScripts registrations. */
import { parse } from '../vendor/acorn.mjs';
import { VERSION, fault, requireValid, sourceHash } from './common.js';
import { parseMetadata, matchPattern, globSource, urlMatches } from './metadata.js';
import { userscriptRuntime, mainWorldDiagnostics } from './runtime.js';
import { callbackDiagnostics } from './callback-diagnostics.js';
import { pageBridgeEndpoint } from './page-bridge.js';
import { dependency } from './network.js';
import { extensionApi, isFirefoxApi } from './platform.js';

/** Check user code without eval in the extension context. @param {string} source Source. @returns {void} @throws {Error} Syntax failure with line/column. */
function checkSyntax(source) {
  try { parse(source, { ecmaVersion: 'latest', sourceType: 'script', allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true }); }
  catch (error) { throw fault('SYNTAX_ERROR', error.message, { line: error.loc?.line, column: error.loc?.column }); }
}

/** Prepare immutable metadata/hash/dependencies before entering the mutation queue.
 * @param {string} source Source. @param {object} [previous] Previous record for dependency cache reuse.
 * @returns {Promise<object>} Prepared record fields. @throws {Error} Invalid metadata/code/dependencies.
 */
export async function prepareSource(source, previous) {
  const metadata = parseMetadata(source);
  checkSyntax(source);
  const requires = [], resources = Object.create(null);
  for (const url of metadata.requires) {
    const cached = previous?.requires.find(item => item.url === url);
    const value = cached || await dependency(url);
    checkSyntax(value.text); requires.push(value);
  }
  for (const item of metadata.resources) {
    const cached = previous?.resources[item.name];
    resources[item.name] = cached?.url === item.url ? cached : await dependency(item.url);
  }
  return { metadata, sourceHash: await sourceHash(source), requires, resources };
}

/** Build one document's scoped code without changing original source bytes in storage.
 * @param {object} record Stored script. @param {object} [options] Trusted inherited-frame effectiveUrl.
 * @returns {string} Executable wrapper.
 */
export function compileScript(record, { effectiveUrl, firefox = isFirefoxApi() } = {}) {
  const executable = record.compiledSource ?? record.source;
  checkSyntax(executable); for (const item of record.requires) checkSyntax(item.text);
  const privileged = !record.metadata.grants.includes('none');
  const config = { id: record.id, version: VERSION, metadata: record.metadata, values: record.values, valuesRevision: record.valuesRevision,
    resources: record.resources, sourceHash: record.sourceHash, revision: record.revision, ...(effectiveUrl ? { callerUrl: effectiveUrl } : {}), ...(privileged ? { capability: record.capability } : {}) };
  const info = { scriptHandler: 'ScriptMCP', version: VERSION, script: record.metadata };
  const bindings = [...new Set(record.metadata.grants.filter(name => name.startsWith('GM_') && name !== 'GM_info').map(name => name.split('.')[0]))];
  const pageAccess = privileged && record.metadata.grants.includes('unsafeWindow');
  /** Embed data as JSON, preserving own __proto__ keys instead of JS object-literal prototype setters. @param {unknown} value JSON data. @returns {string} Expression. */
  function embed(value) { return `JSON.parse(${JSON.stringify(JSON.stringify(value))})`; }
  const code = [
    '(() => {',
    `const metadata = ${embed(record.metadata)};`,
    `const requireValid = ${requireValid.toString()}; const fault = ${fault.toString()};`,
    `const globSource = ${globSource.toString()}; const matchPattern = ${matchPattern.toString()}; const urlMatches = ${urlMatches.toString()};`,
    `if (!urlMatches(metadata, ${effectiveUrl ? JSON.stringify(effectiveUrl) : 'location.href'}) || (metadata.noframes && self !== top)) return;`,
    `const marker = Symbol.for(${JSON.stringify('scriptmcp.run.' + record.id)}); if (globalThis[marker]) return; globalThis[marker] = true;`,
    privileged ? `const api = (${userscriptRuntime.toString()})(${embed(config)}${firefox ? ', ' + callbackDiagnostics.toString() : ''}); const { GM, GM_info${bindings.length ? ', ' + bindings.join(', ') : ''} } = api.bindings;` :
      `const GM_info = ${embed(info)}, GM = { info: GM_info }, unsafeWindow = globalThis; const api = (${mainWorldDiagnostics.toString()})(${embed({ id: record.id, sourceHash: record.sourceHash, revision: record.revision })});`,
    ...(privileged && firefox ? ['const { setTimeout, setInterval, queueMicrotask, requestAnimationFrame, requestIdleCallback } = api.scheduling;'] : []),
    ...(pageAccess ? [`const pageBridge = (${pageBridgeEndpoint.toString()})(${JSON.stringify('scriptmcp:page:' + record.id)}, 'user', api.report); const unsafeWindow = pageBridge.root;`] : []),
    'const run = () => { api.execution("started"); (async function () {',
    ...record.requires.map(item => item.text + '\n;'),
    executable,
    '\n}).call(globalThis).then(() => api.execution("completed"), error => { api.execution("failed", error); api.report(error); }); };',
    'const scheduleRun = () => {' + (record.metadata.runAt === 'document-body' ? 'if (document.body) run(); else { const observer = new MutationObserver(() => { if (document.body) { observer.disconnect(); run(); } }); observer.observe(document, { childList: true, subtree: true }); }' : 'run();') + '};',
    pageAccess ? 'pageBridge.whenReady(scheduleRun);' : 'scheduleRun();',
    `})();\n//# sourceURL=scriptmcp://${record.id}/${encodeURIComponent(record.metadata.name)}.user.js`,
  ];
  return code.join('\n');
}

/** Compile the page-only half of unsafeWindow, without a capability or any GM API.
 * @param {object} record Record requiring page access. @param {object} [options] Trusted inherited URL.
 * @returns {string} MAIN registration code.
 */
export function compilePageBridge(record, { effectiveUrl } = {}) {
  return `(()=>{const metadata=JSON.parse(${JSON.stringify(JSON.stringify(record.metadata))});const requireValid=${requireValid.toString()};const fault=${fault.toString()};const globSource=${globSource.toString()};const matchPattern=${matchPattern.toString()};const urlMatches=${urlMatches.toString()};if(!urlMatches(metadata,${effectiveUrl ? JSON.stringify(effectiveUrl) : 'location.href'})||(metadata.noframes&&self!==top))return;const key=Symbol.for(${JSON.stringify('scriptmcp.page.' + record.id)});if(globalThis[key])return;globalThis[key]=true;(${pageBridgeEndpoint.toString()})(${JSON.stringify('scriptmcp:page:' + record.id)},'main');})();`;
}

/** Maintain browser registrations and truthful engine health. */
export class ScriptEngine {
  /** Initialize health only. @param {object} api Chrome namespace. */
  constructor(api = extensionApi) { this.api = api; this.tail = Promise.resolve(); this.permissionEpoch = 0; this.permissionRevoked = false; this.state = { available: false, registered: 0, synchronized: false, error: null }; }

  /** Invalidate in-flight browser acknowledgements when the optional permission changes. @param {boolean} granted Current permission. @returns {void} */
  permissionChanged(granted) {
    if (this.permissionRevoked !== !granted) this.permissionEpoch++;
    this.permissionRevoked = !granted;
    if (!granted) this.state = { available: false, registered: 0, synchronized: false, error: 'Allow user scripts to restore execution.' };
  }

  /** Refuse a completion from an earlier permission lifetime. @param {number} epoch Starting lifetime. @returns {void} */
  checkPermission(epoch) { if (this.permissionRevoked || epoch !== this.permissionEpoch) throw fault('ENGINE_UNAVAILABLE', 'The user scripts permission changed. Allow execution and retry.'); }

  /** Probe actual availability rather than a cached namespace. @returns {Promise<object[]>} Registrations. @throws {Error} User-scripts permission/toggle disabled. */
  async registrations() {
    const epoch = this.permissionEpoch;
    try {
      this.checkPermission(epoch);
      const scripts = await this.api.userScripts.getScripts();
      this.checkPermission(epoch);
      this.state.available = true; this.state.registered = scripts.filter(item => item.id.startsWith('sm-')).length;
      return scripts;
    } catch (error) {
      if (epoch !== this.permissionEpoch && !this.permissionRevoked) throw fault('ENGINE_UNAVAILABLE', 'The user scripts permission changed. Retry execution.');
      this.state = { available: false, registered: 0, synchronized: false, error: isFirefoxApi(this.api) ? 'Allow user scripts in ScriptMCP to enable execution.' : 'Enable Allow User Scripts in this extension’s Chrome details, then Retry execution.' };
      throw fault('ENGINE_UNAVAILABLE', this.state.error);
    }
  }

  /** Reconcile only owned registrations, using update instead of unregister/register gaps.
   * @param {object} db Desired committed store. @returns {Promise<object>} Health.
   * @throws {Error} Chrome rejected registration; caller must rollback or report it.
   */
  reconcile(db) {
    const pending = this.tail.then(() => this.reconcileNow(db));
    this.tail = pending.catch(() => {}); return pending;
  }

  /** Apply one serialized reconciliation generation. @param {object} db Desired state. @returns {Promise<object>} Engine state. @throws {Error} Registration failure. */
  async reconcileNow(db) {
    const epoch = this.permissionEpoch;
    this.state.synchronized = false;
    try {
      const current = new Map((await this.registrations()).filter(item => item.id.startsWith('sm-') || item.id.startsWith('sp-')).map(item => [item.id, item]));
      const desired = Object.values(db.scripts).filter(item => item.enabled && !item.deletedAt);
      const worlds = new Set(desired.filter(record => !record.metadata.grants.includes('none')).map(record => 'sm-' + record.id));
      const existingWorlds = new Map((await this.api.userScripts.getWorldConfigurations()).map(world => [world.worldId, world]));
      this.checkPermission(epoch);
      // Chrome also rejects reconfiguring existing worlds at its 100-world cap.
      // Free obsolete slots first and leave unchanged configurations untouched.
      for (const [id] of existingWorlds) if (id?.startsWith('sm-') && !worlds.has(id)) { await this.api.userScripts.resetWorldConfiguration(id); existingWorlds.delete(id); }
      requireValid(worlds.size + [...existingWorlds.keys()].filter(id => !worlds.has(id)).length <= 100, 'ScriptMCP supports at most 100 privileged userscript worlds. Disable another privileged script before enabling this one.');
      const csp = "script-src 'self' 'unsafe-eval'; object-src 'none'";
      for (const record of desired) {
        this.checkPermission(epoch);
        const id = 'sm-' + record.id, privileged = !record.metadata.grants.includes('none');
        if (privileged && (existingWorlds.get(id)?.messaging !== true || existingWorlds.get(id)?.csp !== csp)) {
          if (existingWorlds.has(id)) await this.api.userScripts.resetWorldConfiguration(id);
          await this.api.userScripts.configureWorld({ worldId: id, messaging: true, csp });
        }
        if (privileged && record.metadata.grants.includes('unsafeWindow')) {
          const bridgeId = 'sp-' + record.id, js = [{ code: compilePageBridge(record) }];
          const bridge = { id: bridgeId, matches: record.metadata.includes.length ? ['http://*/*', 'https://*/*', 'file:///*'] : record.metadata.matches, allFrames: !record.metadata.noframes, runAt: 'document_start', world: 'MAIN', js };
          if (!current.has(bridgeId)) await this.api.userScripts.register([bridge]);
          else if (current.get(bridgeId).js?.[0]?.code !== js[0].code) await this.api.userScripts.update([bridge]);
          current.delete(bridgeId);
        }
        const registration = { id, matches: record.metadata.includes.length ? ['http://*/*', 'https://*/*', 'file:///*'] : record.metadata.matches,
          allFrames: !record.metadata.noframes, runAt: record.metadata.runAt === 'document-body' ? 'document_start' : record.metadata.runAt.replace('-', '_'),
          world: privileged ? 'USER_SCRIPT' : 'MAIN', ...(privileged ? { worldId: id } : {}), js: [{ code: compileScript(record, { firefox: isFirefoxApi(this.api) }) }] };
        const old = current.get(id);
        // Re-register when changing worlds because omitting worldId in update would retain the old value.
        if (old && old.world !== registration.world) { await this.api.userScripts.unregister({ ids: [id] }); await this.api.userScripts.register([registration]); }
        else if (old) { if (old.js?.[0]?.code !== registration.js[0].code) await this.api.userScripts.update([registration]); }
        else await this.api.userScripts.register([registration]);
        current.delete(id);
      }
      if (current.size) await this.api.userScripts.unregister({ ids: [...current.keys()] });
      this.checkPermission(epoch);
      this.state = { available: true, registered: desired.length, synchronized: true, error: null };
      return { ...this.state };
    } catch (error) {
      this.state.synchronized = false; this.state.error = error.message;
      throw error;
    }
  }
}
