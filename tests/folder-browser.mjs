/** Host-built local dependency packages in two private Chrome profiles. No owner files, profiles or host are used. */
import { cp, mkdir, mkdtemp, writeFile, readFile, unlink } from 'node:fs/promises';
import { createServer as httpServer } from 'node:http';
import { createServer as netServer } from 'node:net';
import { join, resolve } from 'node:path';
import { startDaemon } from '../server/daemon.mjs';
import { startBrowser, poll } from './browser-support.mjs';
import { devOutput } from './dev-paths.mjs';

const root = resolve(import.meta.dirname, '..'), output = devOutput('folder-browser');
await mkdir(output, { recursive: true }); const run = await mkdtemp(join(output, 'run-'));
const report = { pass: false, artifacts: run, verdicts: {}, errors: [], cleanup: [] }, browsers = [], remoteFetches = [];
let host, fixture, timer;
/** Record a concrete observed behavior. @param {string} name Check. @param {*} value Success. @returns {void} */
function check(name, value) { report.verdicts[name] = Boolean(value); if (!value) throw Error(name); console.log('PASS ' + name); }
/** Read/manage through an owned extension page. @param {object} browser Private browser. @param {string} action Action. @param {object} [params] Arguments. @returns {Promise<object>} Result. */
async function manage(browser, action, params = {}) { const reply = await browser.evaluate(browser.dashboard.sessionId, `chrome.runtime.sendMessage(${JSON.stringify({ type: 'scriptmcp:manage', action, params })})`); if (!reply.ok) throw Error(JSON.stringify(reply.error)); return reply.result; }
/** Inspect immutable bytes in a private cache; never the owner's profile. @param {object} browser Private browser. @param {string} id Script. @returns {Promise<object>} Record. */
async function cached(browser, id) { return browser.evaluate(browser.dashboard.sessionId, `chrome.storage.local.get('scriptmcp-db').then(value=>value['scriptmcp-db'].scripts[${JSON.stringify(id)}])`); }
/** Await all profile acknowledgements for the current generation. @returns {Promise<object>} Status. */
const synchronized = () => poll(() => host.status(), value => value.profiles.length === 2 && value.profiles.every(profile => profile.syncedGeneration === value.generation && !profile.syncError), 20000, 'both package replicas');
/** Read an actual userscript-produced DOM proof. @param {object} browser Private browser. @returns {Promise<object>} Proof. */
async function proof(browser) { return JSON.parse(await poll(() => browser.evaluate(browser.fixture.sessionId, 'document.documentElement.dataset.packageProof'), Boolean, 10000, 'bundled userscript execution')); }
/** Build one source with shared module imports, ordered classic dependencies, resource and top-level await. @param {string} origin HTTP fixture. @returns {string} Exact entry source. */
function entrySource(origin) {
  return ['// ==UserScript==', '// @name Folder package fixture', '// @namespace folder-browser', '// @match http://127.0.0.1/*', '// @run-at document-end', '// @noframes', '// @grant GM.getValue', '// @grant GM.setValue', '// @grant GM_getResourceText', '// @require /framework/classic.js', `// @require ${origin}/remote.js`, '// @resource theme ../../assets/theme.css', '// ==/UserScript==',
    "import { answer, moduleReceiver } from '../../framework/shared.js';", "import { alsoAnswer } from '../../framework/second.js';", 'const awaited = await Promise.resolve(answer + alsoAnswer);', 'function entryReceiver() { return this; }',
    "document.documentElement.dataset.packageProof = JSON.stringify({ answer, alsoAnswer, awaited, strictEntry: entryReceiver() === undefined, strictImported: moduleReceiver() === undefined, loads: globalThis.__packageModuleLoads, classicValue, remoteValue, theme: GM_getResourceText('theme'), saved: await GM.getValue('keep', null) });",
    "document.getElementById('late-write').addEventListener('click', async () => { try { await GM.setValue('lateWrite', true); document.documentElement.dataset.lateWrite='allowed'; } catch { document.documentElement.dataset.lateWrite='blocked'; } });", ''].join('\r\n');
}
/** Exercise host watcher and replica execution. @returns {Promise<void>} Evidence. */
async function suite() {
  fixture = httpServer((request, response) => {
    if (request.url === '/remote.js') { remoteFetches.push({ agent: request.headers['user-agent'] || '', origin: request.headers.origin || null }); response.writeHead(200, { 'content-type': 'text/javascript' }); response.end('const remoteValue = 3;'); }
    else { response.writeHead(200, { 'content-type': 'text/html' }); response.end('<!doctype html><title>Private folder fixture</title><button id="late-write">Try old script write</button>'); }
  });
  await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve)); const origin = `http://127.0.0.1:${fixture.address().port}`;
  const reservation = netServer(); await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve)); const port = reservation.address().port; await new Promise(resolve => reservation.close(resolve));
  const home = join(run, 'host'), scripts = join(home, 'scripts');
  for (const folder of ['apps/demo', 'framework', 'assets']) await mkdir(join(scripts, folder), { recursive: true });
  const entryPath = join(scripts, 'apps/demo/main.user.js'), sharedPath = join(scripts, 'framework/shared.js'), resourcePath = join(scripts, 'assets/theme.css');
  const shared = value => `globalThis.__packageModuleLoads=(globalThis.__packageModuleLoads||0)+1;export const answer=${value};export function moduleReceiver(){return this;}\n`;
  const exactSource = entrySource(origin);
  await writeFile(join(scripts, 'framework/classic.js'), 'const classicValue = 11;'); await writeFile(sharedPath, shared(7));
  await writeFile(join(scripts, 'framework/second.js'), "import {answer} from './shared.js';export const alsoAnswer=answer;\n");
  await writeFile(resourcePath, 'body{color:red}'); await writeFile(entryPath, exactSource);
  host = await startDaemon({ home, port, scanIntervalMs: 100 });
  const record = await poll(() => host.library.request('scripts.list', {}), result => result.scripts.length === 1 && result.scripts[0].executionHash, 15000, 'host module compilation').then(result => result.scripts[0]);
  report.scriptId = record.id;
  const extension = join(run, 'extension'); await cp(join(root, 'dist/extension'), extension, { recursive: true });
  await writeFile(join(extension, 'lib/host-config.js'), `export const HOST_PORT=${port};export const DISCOVERY_URL='http://127.0.0.1:${port}/discovery';\n`);
  for (let index = 0; index < 2; index++) {
    const browser = await startBrowser({ extensionPath: extension, scratchRoot: join(run, `profile-${index}`) }); browsers.push(browser); await browser.enableUserScripts();
    browser.dashboard = await browser.open(`chrome-extension://${browser.extensionId}/ui/dashboard.html#split`);
    await poll(() => manage(browser, 'status'), status => status.bridge.synchronized && status.engine.registered === 1, 20000, 'package profile ready');
  }
  await synchronized();
  const initial = await Promise.all(browsers.map(browser => cached(browser, record.id)));
  check('twoProfilesReceiveIdenticalAuthoritativePackageBytes', initial[0].executionHash === initial[1].executionHash && JSON.stringify(initial[0].localFiles) === JSON.stringify(initial[1].localFiles) && initial[0].compiledSource === initial[1].compiledSource && JSON.stringify(initial[0].requires) === JSON.stringify(initial[1].requires));
  check('browserCapabilitiesRemainProfileSpecific', initial[0].capability !== initial[1].capability);
  await manage(browsers[0], 'scripts.values.set', { id: record.id, values: { keep: 'persistent' }, expectedRevision: 0 }); await synchronized();
  for (const browser of browsers) browser.fixture = await browser.open(origin + '/fixture');
  const first = await Promise.all(browsers.map(proof));
  check('sharedModulesRunOnceWithTopLevelAwaitAndOrderedRequires', first.every(value => value.answer === 7 && value.alsoAnswer === 7 && value.awaited === 14 && value.loads === 1 && value.classicValue === 11 && value.remoteValue === 3));
  check('entryAndImportedModulesKeepStrictReceiverSemantics', first.every(value => value.strictEntry && value.strictImported));
  check('localResourceAndStoredValuesReachBothProfiles', first.every(value => value.theme === 'body{color:red}' && value.saved === 'persistent'));
  check('remoteDependencyFetchedOnlyByHost', remoteFetches.length === 1 && !/Chrome\//.test(remoteFetches[0].agent) && remoteFetches[0].origin === null);
  const browser = browsers[0]; await browser.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false }, browser.dashboard.sessionId);
  await browser.click(browser.dashboard, `[data-script-id="${record.id}"]`); await browser.click(browser.dashboard, '#script-details summary');
  const ui = await browser.evaluate(browser.dashboard.sessionId, `(async()=>({folder:!!document.querySelector('[data-folder-path="apps/demo"]'),dependencies:document.querySelector('#detail-dependencies').textContent,source:await import(chrome.runtime.getURL('vendor/code-editor.js')).then(module=>module.readEditor('#source-editor').value)}))()`);
  check('folderGroupingAndDependencyLabelsReflectRealPaths', ui.folder && ['assets/theme.css', 'framework/classic.js', 'framework/shared.js', 'framework/second.js'].every(path => ui.dependencies.includes(path)));
  check('editorAndSavedFileKeepExactOriginalEntrySource', ui.source === exactSource.replaceAll('\r\n', '\n') && (await manage(browser, 'scripts.get', { id: record.id })).script.source === exactSource && await readFile(entryPath, 'utf8') === exactSource);
  await browser.screenshot(browser.dashboard, join(run, 'folder-dependencies.png'));
  await writeFile(sharedPath, shared(9));
  await poll(() => host.library.request('scripts.get', { id: record.id }), result => result.script.revision > record.revision && result.script.executionHash !== record.executionHash, 15000, 'shared helper rebuild'); await synchronized();
  const updated = await Promise.all(browsers.map(item => cached(item, record.id)));
  check('helperOnlyEditRotatesBothCapabilitiesAndKeepsValuesAndEntryBytes', updated.every((value, index) => value.source === exactSource && value.sourceHash === initial[index].sourceHash && value.executionHash !== initial[index].executionHash && value.capability !== initial[index].capability && value.values.keep === 'persistent'));
  await browser.click(browser.fixture, '#late-write'); await poll(() => browser.evaluate(browser.fixture.sessionId, 'document.documentElement.dataset.lateWrite'), Boolean);
  check('oldPrivilegedContextCannotWriteAfterHelperChange', await browser.evaluate(browser.fixture.sessionId, 'document.documentElement.dataset.lateWrite==="blocked"') && (await manage(browser, 'scripts.values.get', { id: record.id })).values.lateWrite === undefined);
  for (const item of browsers) await item.reload(item.fixture); const next = await Promise.all(browsers.map(proof));
  check('futurePageLoadsExecuteNewSharedModuleBytes', next.every(value => value.answer === 9 && value.alsoAnswer === 9 && value.awaited === 18 && value.loads === 1 && value.saved === 'persistent'));
  await writeFile(resourcePath, 'body{color:blue}'); await poll(() => host.library.request('scripts.get', { id: record.id }), result => result.script.executionHash !== updated[0].executionHash, 15000, 'resource rebuild'); await synchronized();
  await browser.reload(browser.fixture); check('resourceOnlyEditRebuildsExecution', (await proof(browser)).theme === 'body{color:blue}');
  await unlink(sharedPath); await poll(() => host.library.request('scripts.get', { id: record.id }), result => !result.script.enabled, 15000, 'missing helper disables script'); await synchronized();
  await browser.reload(browser.fixture); check('missingHelperPreventsFutureExecutionAndRetainsSavedValues', !await browser.evaluate(browser.fixture.sessionId, 'document.documentElement.dataset.packageProof') && (await manage(browser, 'scripts.values.get', { id: record.id })).values.keep === 'persistent');
  await writeFile(sharedPath, shared(13)); await poll(() => host.library.request('scripts.get', { id: record.id }), result => result.script.enabled, 15000, 'dependency repair reenables script'); await synchronized();
  for (const item of browsers) await item.reload(item.fixture); check('repairRestoresBothProfilesWithNewBytes', (await Promise.all(browsers.map(proof))).every(value => value.answer === 13 && value.saved === 'persistent'));
  report.remoteFetchCount = remoteFetches.length; report.scriptId = record.id;
}
try { await Promise.race([suite(), new Promise((_, reject) => { timer = setTimeout(() => reject(Error('Folder browser deadline exceeded')), 150000); })]); }
catch (error) {
  report.errors.push({ name: 'suite', detail: String(error.stack || error) }); if (host) report.hostStatus = host.status();
  report.diagnostics = [];
  for (const [index, browser] of browsers.entries()) if (browser.dashboard) {
    report.diagnostics.push(await manage(browser, 'logs.list').catch(String));
    await browser.screenshot(browser.dashboard, join(run, `failure-profile-${index}.png`)).catch(() => {});
  }
}
finally { clearTimeout(timer); for (const browser of browsers) report.cleanup.push(await browser.close()); if (host) await host.close(); if (fixture) { fixture.closeAllConnections(); await new Promise(resolve => fixture.close(resolve)); } report.pass = !report.errors.length && report.cleanup.length === 2 && report.cleanup.every(value => value.browserExited && value.profileRemoved); await writeFile(join(run, 'result.json'), JSON.stringify(report, null, 2)); console.log(JSON.stringify(report, null, 2)); process.exitCode = report.pass ? 0 : 1; }
