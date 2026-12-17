/** Real Firefox + Chrome against one private host. Run after npm run build.
 * Override FIREFOX_PATH / GECKODRIVER_PATH for installed binaries; official geckodriver0.37.1 is supported.
 * Only a unique temporary native-host registry name is registered, then ownership-checked removal runs in finally.
 */
import { cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer as httpServer } from 'node:http';
import { createServer as netServer } from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { startDaemon } from '../server/daemon.mjs';
import { startBrowser } from './browser-support.mjs';
import { startFirefox, firefoxPoll as poll } from './firefox-support.mjs';
import { devOutput } from './dev-paths.mjs';

const root = resolve(import.meta.dirname, '..'), output = devOutput('firefox-browser');
await mkdir(output, { recursive: true }); const run = await mkdtemp(join(output, 'run-'));
const home = join(run, 'host'), nativeName = 'com.scriptmcp.test_' + randomUUID().replaceAll('-', ''), nativeDirectory = join(run, 'native');
const nativeArgs = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(root, 'scripts/install-firefox-native.ps1'), '-Home', home, '-NativeName', nativeName, '-OutputDirectory', nativeDirectory];
const report = { pass: false, artifacts: run, verdicts: {}, errors: [], cleanup: {} };
let host, fixture, firefox, chrome, dashboard, control, page, timer, nativeAttempted = false, cancelled = false;
const exec = promisify(execFile);
function active() { if (cancelled) { const error = new Error('Firefox suite cancelled'); error.code = 'TEST_CANCELLED'; throw error; } }

/** Record an actual observed result. */
function check(name, value) { report.verdicts[name] = Boolean(value); console.log((value ? 'PASS ' : 'FAIL ') + name); if (!value) report.errors.push(name); }
/** Own extension RPC, never page messaging or production host calls. */
async function manage(action, params = {}) { active(); const reply = await firefox.evaluate(control, `browser.runtime.sendMessage(${JSON.stringify({ type: 'scriptmcp:manage', action, params })})`); active(); if (!reply.ok) throw new Error(JSON.stringify(reply.error)); return reply.result; }
async function chromeManage(action, params = {}) { active(); const reply = await chrome.evaluate(chrome.dashboard.sessionId, `chrome.runtime.sendMessage(${JSON.stringify({ type: 'scriptmcp:manage', action, params })})`); active(); if (!reply.ok) throw new Error(JSON.stringify(reply.error)); return reply.result; }
const inspect = expression => { active(); return firefox.evaluate(dashboard, expression); };
// Firefox WebDriver evaluates in a separate module realm. Read this small
// rendered fixture directly rather than importing a second editor registry.
const editor = () => inspect('(()=>{const content=document.querySelector("#source-editor .cm-content");return content?{value:[...content.querySelectorAll(".cm-line")].map(line=>line.textContent).join("\\n"),readOnly:content.getAttribute("contenteditable")!=="true"}:null;})()');
const idle = () => poll(() => inspect('!document.querySelector("#refresh-library").disabled'), Boolean, 15000, 'Firefox editor idle');
async function click(selector) { await firefox.click(dashboard, selector); await idle(); }
async function replaceEditor(text) { if ((await editor()).readOnly) await click('#edit-code'); await firefox.click(dashboard, '#source-editor .cm-content'); await firefox.shortcut(dashboard, 'a'); await firefox.type(dashboard, '#source-editor .cm-content', text); await poll(editor, value => value.value === text, 10000, 'real editor typing'); }
const source = (name, tags, body) => ['// ==UserScript==', '// @name ' + name, '// @namespace firefox-browser', '// @match http://127.0.0.1/*', '// @run-at document-end', ...tags.map(tag => '// @' + tag), '// ==/UserScript==', body, ''].join('\n');

/** Inspect the real Firefox action panel's intrinsic browser frame, not a full-width popup.html tab. */
async function nativePopup() {
  await firefox.select(page); await firefox.context('chrome');
  try {
    await firefox.clickPoint('document.querySelector("#unified-extensions-button")');
    await poll(() => firefox.evaluate(null, '(()=>{const node=document.querySelector("#scriptmcp_scriptmcp_local-browser-action");return node&&node.getBoundingClientRect().width>0&&document.querySelector("#unified-extensions-panel")?.state==="open";})()'), Boolean, 5000, 'Firefox native extension action');
    await new Promise(resolve => setTimeout(resolve, 300));
    await firefox.clickPoint('document.querySelector("#scriptmcp_scriptmcp_local-browser-action")');
    const metrics = await poll(() => firefox.evaluate(null, '[...document.querySelectorAll("browser")].filter(node=>node.closest("panel")&&String(node.currentURI?.spec||"").includes("/ui/popup.html")).map(node=>({url:node.currentURI.spec,panel:node.closest("panel").id,width:node.getBoundingClientRect().width,height:node.getBoundingClientRect().height,clientWidth:node.clientWidth,scrollWidth:node.scrollWidth}))'), values => values.some(item => item.width >= 280 && item.height > 100), 5000, 'native Firefox popup frame');
    report.nativePopup = metrics; check('nativeFirefoxPopupUsesCompactIntrinsicWidth', metrics.some(item => item.width >= 280 && item.width <= 480 && item.height <= 800 && item.scrollWidth <= item.clientWidth));
    await firefox.screenshot(null, join(run, 'native-popup.png'));
  } catch (error) { check('nativeFirefoxPopupUsesCompactIntrinsicWidth', false); report.nativePopupProbe = error.message; report.nativePopupCandidates = await firefox.evaluate(null, '[...document.querySelectorAll("browser")].map(node=>({id:node.id,className:node.className,url:node.currentURI?.spec,panel:node.closest("panel")?.id,width:node.getBoundingClientRect().width,height:node.getBoundingClientRect().height}))').catch(() => []); }
  finally {
    await firefox.command('POST', '/actions', { actions: [{ type: 'key', id: 'popup-dismiss', actions: [{ type: 'keyDown', value: '\uE00C' }, { type: 'keyUp', value: '\uE00C' }] }] }).catch(() => {});
    await firefox.command('DELETE', '/actions').catch(() => {}); await firefox.context('content');
  }
}

async function suite() {
  active();
  fixture = httpServer(async (request, response) => {
    const url = new URL(request.url, 'http://fixture.invalid');
    if (url.pathname === '/api/redirect') { response.writeHead(302, { location: `http://localhost:${fixture.address().port}/api/echo` }); response.end(); }
    else if (url.pathname === '/api/echo') { response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify({ method: request.method, origin: request.headers.origin || null, referer: request.headers.referer || null })); }
    else { response.writeHead(200, { 'content-type': 'text/html' }); response.end('<!doctype html><title>Private ScriptMCP Firefox fixture</title><button id="late-write">Write stored value</button><button id="dom-error">Throw in callback</button><button id="async-dom-error">Reject in callback</button><button id="promise-error">Reject detached promise</button><div id="page-node">Page node</div><script>window.pageValue={value:5,add(n){return this.value+n},async times(n){return this.value*n},node:document.getElementById("page-node")};</script>'); }
  });
  await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve)); const origin = `http://127.0.0.1:${fixture.address().port}`;
  active();
  const reserve = netServer(); await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve)); const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
  host = await startDaemon({ home, port, scanIntervalMs: 100 });
  active(); nativeAttempted = true;
  const install = await exec('powershell.exe', nativeArgs, { windowsHide: true, timeout: 20000 }); report.native = JSON.parse(install.stdout.trim()); active();
  const extension = join(run, 'firefox-extension'); await cp(join(root, 'dist/firefox'), extension, { recursive: true });
  const platformPath = join(extension, 'lib/platform.js'), platform = await readFile(platformPath, 'utf8');
  if (!platform.includes("'com.scriptmcp.host'")) throw new Error('Native host override marker changed.');
  await writeFile(platformPath, platform.replace("'com.scriptmcp.host'", JSON.stringify(nativeName)));
  await writeFile(join(extension, 'lib/host-config.js'), `export const HOST_PORT=${port};export const DISCOVERY_URL='http://127.0.0.1:${port}/discovery';\n`);
  active(); firefox = await startFirefox({ scratchRoot: join(run, 'firefox'), extensionPath: extension }); active(); report.firefox = firefox.capabilities.browserVersion;
  dashboard = await firefox.open(firefox.origin + '/ui/dashboard.html#split'); control = await firefox.open(firefox.origin + '/ui/popup.html');
  await poll(() => manage('status'), value => value.bridge?.connected, 20000, 'Firefox private native bootstrap');
  const isolated = (await manage('status')).bridge.directory === join(home, 'scripts');
  check('nativeBootstrapTargetsOnlyPrivateHost', isolated); if (!isolated) throw new Error('Refusing writes outside the private Firefox host.');
  check('userScriptsStartsWithoutOptionalPermission', !await firefox.evaluate(control, 'browser.permissions.contains({permissions:["userScripts"]})'));
  await firefox.enableUserScripts(dashboard);
  await poll(() => manage('status'), value => value.engine.available && value.bridge.synchronized, 20000, 'Firefox engine after real permission grant');
  check('realPermissionAcknowledgementEnablesFirefoxEngine', true);
  await firefox.screenshot(dashboard, join(run, 'library-empty.png'));
  const scripts = join(home, 'scripts'); await mkdir(join(scripts, 'framework'), { recursive: true }); await mkdir(join(scripts, 'assets')); await mkdir(join(scripts, 'feature'));
  await writeFile(join(scripts, 'framework/helper.js'), 'export const sharedAnswer=17;export function strictReceiver(){return this;}');
  await writeFile(join(scripts, 'framework/classic.js'), 'const classicValue=4;'); await writeFile(join(scripts, 'assets/theme.txt'), 'resource from shared folder');
  const privilegedSource = source('Firefox privileged fixture', ['noframes', 'grant unsafeWindow', 'grant GM.getValue', 'grant GM.setValue', 'grant GM_getResourceText', 'grant GM_registerMenuCommand', 'grant GM.xmlHttpRequest', 'grant GM_log', 'connect self', 'connect localhost', 'require /framework/classic.js', 'resource theme /assets/theme.txt'],
    "import {sharedAnswer,strictReceiver} from '../framework/helper.js';\nconst page=unsafeWindow.pageValue;\nconst proof={pageRead:page.value,method:page.add(2),asyncPage:await page.times(3),year:new unsafeWindow.Date(0).getUTCFullYear(),nodeIdentity:page.node===page.node,sharedAnswer,strict:strictReceiver()===undefined,classicValue,theme:GM_getResourceText('theme'),keep:await GM.getValue('keep',null)};\npage.value=8;unsafeWindow.exportedCallback=value=>value+1;unsafeWindow.exportedAsync=async value=>{await GM.setValue('callbackValue',value);return value+2;};\nGM_registerMenuCommand('Private fixture command',()=>{document.documentElement.dataset.menuProof='ran';},{autoClose:false});\nconst response=await GM.xmlHttpRequest({url:location.origin+'/api/redirect'});proof.http=JSON.parse(response.responseText);proof.status=response.status;\ndocument.documentElement.dataset.privilegedProof=JSON.stringify(proof);\nGM_log('Firefox fixture initialized');document.getElementById('async-dom-error').addEventListener('click',async()=>{document.documentElement.dataset.asyncDomReached='yes';await Promise.resolve();throw new Error('firefox-async-dom-error-fixture');});setTimeout(async()=>{await Promise.resolve();throw new Error('firefox-async-timer-error-fixture');},100);document.getElementById('dom-error').addEventListener('click',()=>{document.documentElement.dataset.domErrorReached='yes';throw new Error('firefox-dom-error-fixture');});document.getElementById('promise-error').addEventListener('click',()=>{document.documentElement.dataset.promiseErrorReached='yes';Promise.reject(new Error('firefox-detached-rejection-fixture'));});addEventListener('unhandledrejection',()=>{document.documentElement.dataset.unhandledRejectionObserved='yes';});\ndocument.getElementById('late-write').addEventListener('click',async()=>{try{await GM.setValue('clicked',true);document.documentElement.dataset.lateWrite='saved';}catch(error){document.documentElement.dataset.lateWrite='blocked';}});\nsetTimeout(()=>{throw new Error('firefox-later-error-fixture');},80);" );
  const noneSource = source('Firefox page fixture', ['grant none'], "document.documentElement.dataset.noneProof='page';");
  await writeFile(join(scripts, 'feature/main.js'), privilegedSource); await writeFile(join(scripts, 'page.js'), noneSource);
  const records = await poll(() => manage('scripts.list'), value => value.scripts.length === 2, 20000, 'Firefox folder adoption');
  const privileged = records.scripts.find(script => script.name === 'Firefox privileged fixture'), none = records.scripts.find(script => script.name === 'Firefox page fixture');
  report.scriptIds = { privileged: privileged.id, none: none.id };
  await manage('scripts.values.set', { id: privileged.id, values: { keep: 'from Firefox' }, expectedRevision: 0 });
  page = await firefox.open(origin + '/fixture');
  const proof = JSON.parse(await poll(() => firefox.evaluate(page, 'document.documentElement.dataset.privilegedProof'), Boolean, 20000, 'Firefox privileged runtime and unsafeWindow'));
  report.proof = proof;
  check('privilegedUnsafeWindowReadsCallsPromisesConstructsAndDomIdentity', proof.pageRead === 5 && proof.method === 7 && proof.asyncPage === 15 && proof.year === 1970 && proof.nodeIdentity);
  check('hostFolderModuleRequireResourceAndStoredValuesRunInFirefox', proof.sharedAnswer === 17 && proof.strict && proof.classicValue === 4 && proof.theme === 'resource from shared folder' && proof.keep === 'from Firefox');
  check('firefoxHttpFollowsAuthorizedCrossHostRedirectWithoutForeignOrigin', proof.status === 200 && proof.http.origin === null);
  check('grantNoneRunsInMainWorldAndPrivilegedCallbackHasProtectedPrototype', await firefox.evaluate(page, '(()=>{let blocked=false;try{window.exportedCallback.constructor("return globalThis")()}catch{blocked=true}return document.documentElement.dataset.noneProof==="page"&&window.pageValue.value===8&&window.exportedCallback(5)===6&&blocked;})()'));
  check('pageCannotWalkLegacyReflectionIntoPrivilegedPrototypes', await firefox.evaluate(page, '(()=>{try{const callback=window.exportedCallback;const getter=Reflect.apply(callback.__lookupGetter__,callback,["__proto__"]);const fp=Reflect.apply(getter,callback,[]);const op=Reflect.apply(getter,fp,[]);op.firefoxReviewPolluted=true;return false;}catch{return true;}})()'));
  const callbackResult = await firefox.evaluate(page, 'window.exportedAsync(23)');
  check('pageToAsyncUserCallbackRetainsScopedGmCapability', callbackResult === 25 && (await manage('scripts.values.get', { id: privileged.id })).values.callbackValue === 23);
  await firefox.click(page, '#late-write'); await poll(() => firefox.evaluate(page, 'document.documentElement.dataset.lateWrite'), value => value === 'saved');
  check('grantedValuesPersistThroughAuthenticatedFirefoxPort', (await manage('scripts.values.get', { id: privileged.id })).values.clicked === true);
  report.permissions = await firefox.evaluate(control, 'browser.permissions.getAll()');
  report.tabs = await firefox.evaluate(control, 'browser.tabs.query({}).then(tabs=>tabs.map(({id,url,active})=>({id,url,active})))');
  const receipts = await manage('executions.list');
  const tabId = receipts.entries.find(entry => entry.scriptId === privileged.id && entry.url === origin + '/fixture')?.tabId;
  if (!Number.isInteger(tabId)) throw new Error('No browser-attested fixture tab ID was recorded.');
  const menu = await poll(() => manage('menus.list', { tabId }), value => value.commands.length === 1);
  await manage('menus.invoke', { tabId, commandId: menu.commands[0].commandId });
  check('registeredMenuInvokesTheScopedFirefoxCallback', await firefox.evaluate(page, 'document.documentElement.dataset.menuProof==="ran"'));
  const diagnostics = await manage('logs.list', { id: privileged.id });
  check('laterFirefoxErrorsPersistStackAndAuthenticatedTabContext', diagnostics.entries.some(entry => entry.message.includes('firefox-later-error-fixture') && entry.stack && entry.tabId === tabId && entry.trust === 'authenticated'));
  await firefox.click(page, '#dom-error'); await firefox.click(page, '#async-dom-error'); await firefox.click(page, '#promise-error');
  await poll(() => firefox.evaluate(page, 'document.documentElement.dataset.promiseErrorReached'), Boolean);
  report.asyncProbes = await firefox.evaluate(page, '({domReached:document.documentElement.dataset.domErrorReached,promiseReached:document.documentElement.dataset.promiseErrorReached,unhandledObserved:document.documentElement.dataset.unhandledRejectionObserved||null})');
  report.asyncProbeLogs = await poll(() => manage('logs.list', { id: privileged.id }), value => value.entries.some(entry => entry.message === 'firefox-async-dom-error-fixture'), 5000, 'Firefox async callback error');
  check('firefoxDomCallbackErrorsArePersistedWithoutDuplicates', report.asyncProbeLogs.entries.filter(entry => entry.message === 'firefox-dom-error-fixture').length === 1);
  check('firefoxAsyncTimerAndDomCallbackRejectionsArePersisted', ['firefox-async-timer-error-fixture', 'firefox-async-dom-error-fixture'].every(message => report.asyncProbeLogs.entries.some(entry => entry.message === message && entry.stack && entry.trust === 'authenticated')));
  report.platformLimitations = report.asyncProbes.unhandledObserved === null ? ['Firefox USER_SCRIPT does not deliver arbitrary detached Promise rejection events; callback-returned rejections are tracked.'] : [];
  const executions = await manage('executions.list'); check('executionReceiptsDistinguishFirefoxPrivilegedAndPageWorlds', executions.entries.some(entry => entry.scriptId === privileged.id && entry.state === 'completed' && entry.trust === 'authenticated') && executions.entries.some(entry => entry.scriptId === none.id && entry.trust === 'page-observed'));

  const frame = (await manage('scripts.create', { source: source('Firefox inherited-frame fixture', ['grant GM.setValue'], 'if(self!==top){await GM.setValue("frame:"+window.name,true);document.documentElement.dataset.frameProof="yes";}') })).script;
  await firefox.evaluate(page, `(()=>{for(const kind of ['about','srcdoc','blob','data','sandbox']){const frame=document.createElement('iframe');frame.name=kind;if(kind==='srcdoc')frame.srcdoc='<html><body>srcdoc</body></html>';else if(kind==='blob'||kind==='sandbox'){if(kind==='sandbox')frame.sandbox='allow-scripts';frame.src=URL.createObjectURL(new Blob(['<html><body>'+kind+'</body></html>'],{type:'text/html'}));}else if(kind==='data')frame.src='data:text/html,<html><body>data</body></html>';else frame.src='about:blank';document.body.append(frame);}return true;})()`);
  let frameValues;
  try { frameValues = await poll(() => manage('scripts.values.get', { id: frame.id }), value => ['about', 'srcdoc', 'blob', 'data'].every(kind => value.values['frame:' + kind]), 20000, 'Firefox inherited frames'); }
  catch (error) { report.frameWait = error.message; frameValues = await manage('scripts.values.get', { id: frame.id }); }
  report.frames = await firefox.evaluate(control, `browser.webNavigation.getAllFrames({tabId:${tabId}})`);
  report.frameValues = frameValues.values;
  check('firefoxAboutSrcdocBlobAndDataFramesRunWithScopedValues', ['about', 'srcdoc', 'blob', 'data'].every(kind => frameValues.values['frame:' + kind]));
  check('opaqueSandboxBlobDoesNotReceiveInheritedPrivileges', !frameValues.values['frame:sandbox']);
  await nativePopup();

  console.log('Starting private Chrome peer for cross-browser synchronization');
  const chromeExtension = join(run, 'chrome-extension'); await cp(join(root, 'dist/extension'), chromeExtension, { recursive: true });
  await writeFile(join(chromeExtension, 'lib/host-config.js'), `export const HOST_PORT=${port};export const DISCOVERY_URL='http://127.0.0.1:${port}/discovery';\n`);
  active(); chrome = await startBrowser({ extensionPath: chromeExtension, scratchRoot: join(run, 'chrome') }); active(); await chrome.enableUserScripts(); chrome.dashboard = await chrome.open(`chrome-extension://${chrome.extensionId}/ui/dashboard.html#split`);
  await poll(() => chromeManage('status'), value => value.bridge.synchronized, 20000, 'Chrome private peer');
  check('onePrivateHostCommunicatesWithFirefoxAndChromeProfiles', host.status().profiles.length === 2 && host.status().profiles.some(profile => profile.extensionId === 'scriptmcp@scriptmcp.local') && host.status().profiles.some(profile => profile.extensionId === chrome.extensionId));
  const values = await chromeManage('scripts.values.get', { id: privileged.id }); await chromeManage('scripts.values.set', { id: privileged.id, values: { ...values.values, keep: 'from Chrome' }, expectedRevision: values.revision });
  await firefox.reload(page); const crossProof = JSON.parse(await poll(() => firefox.evaluate(page, 'document.documentElement.dataset.privilegedProof')));
  check('chromeSaveReachesFirefoxReloadThroughSharedHost', crossProof.keep === 'from Chrome');
  await writeFile(join(scripts, 'framework/helper.js'), 'export const sharedAnswer=29;export function strictReceiver(){return this;}');
  await poll(() => manage('scripts.get', { id: privileged.id }), value => value.script.revision > privileged.revision);
  await firefox.reload(page); const changedProof = JSON.parse(await poll(() => firefox.evaluate(page, 'document.documentElement.dataset.privilegedProof')));
  check('sharedHelperEditRebuildsFirefoxWithoutChangingEntrySource', changedProof.sharedAnswer === 29 && (await manage('scripts.get', { id: privileged.id })).script.source === privilegedSource);

  await firefox.evaluate(control, 'browser.permissions.remove({permissions:["userScripts"]})');
  await poll(() => manage('status'), value => !value.engine.available, 15000, 'Firefox permission revocation');
  await firefox.click(page, '#late-write'); await poll(() => firefox.evaluate(page, 'document.documentElement.dataset.lateWrite'), value => value === 'blocked');
  check('permissionRevocationStopsFirefoxPrivilegesWithoutDisablingChrome', (await chromeManage('status')).engine.available);
  await firefox.reload(dashboard); await firefox.enableUserScripts(dashboard);
  await poll(() => manage('status'), value => value.engine.available && value.bridge.synchronized, 15000, 'Firefox permission regrant');
  await firefox.reload(page); await poll(() => firefox.evaluate(page, 'document.documentElement.dataset.privilegedProof'));
  check('realPermissionRegrantRestoresFutureFirefoxExecution', true);

  await firefox.reload(control); await poll(() => firefox.evaluate(control, '!document.querySelector("#popup-mcp-toggle").disabled'));
  await firefox.screenshot(control, join(run, 'popup.png'));
  await firefox.click(control, '#popup-mcp-toggle'); await poll(() => host.status().enabled, value => value === false);
  let blocked = false; try { await host.request('scripts.list'); } catch (error) { blocked = error.code === 'MCP_DISABLED'; }
  check('popupMcpTogglePersistsMachinePolicyAcrossBrowsers', blocked && !(await chromeManage('status')).bridge.enabled);
  const beforeRestart = host.status(), configBeforeRestart = JSON.parse(await readFile(join(home, 'config.json'), 'utf8'));
  const stateBeforeRestart = await manage('scripts.get', { id: privileged.id });
  const restartingAt = Date.now();
  await host.close(); active(); host = await startDaemon({ home, port, scanIntervalMs: 100 }); active();
  // Observe only the count of fresh native enrollments; never retain or report
  // credentials. A restarted host begins with an empty one-use ticket table.
  let nativeBootstraps = 0;
  const issueTicket = host.nativeTickets.issue.bind(host.nativeTickets);
  host.nativeTickets.issue = (...args) => { nativeBootstraps++; return issueTicket(...args); };
  const reconnected = await poll(() => host.status(), value => value.profiles.length === 2 && value.profiles.every(peer => peer.syncedGeneration === value.generation && !peer.syncError), 30000, 'automatic Firefox and Chrome host restart recovery');
  report.hostRestart = { automaticReconnectMs: Date.now() - restartingAt, daemonChanged: reconnected.daemonId !== beforeRestart.daemonId, nativeBootstraps, enabled: reconnected.enabled };
  check('FirefoxAndChromeAutomaticallyReconnectAfterHostRestart', report.hostRestart.daemonChanged && nativeBootstraps >= 1 && beforeRestart.profiles.every(previous => reconnected.profiles.some(peer => peer.profileId === previous.profileId && peer.browser === previous.browser)));
  const stateAfterRestart = await manage('scripts.get', { id: privileged.id });
  blocked = false; try { await host.request('scripts.list'); } catch (error) { blocked = error.code === 'MCP_DISABLED'; }
  check('sharedHostRestartPreservesMcpOffAndSavedState', blocked && !reconnected.enabled && JSON.parse(await readFile(join(home, 'config.json'), 'utf8')).token === configBeforeRestart.token && stateAfterRestart.script.source === stateBeforeRestart.script.source && stateAfterRestart.script.values.keep === 'from Chrome' && stateAfterRestart.script.revision === stateBeforeRestart.script.revision);
  await firefox.reload(control);
  await poll(() => firefox.evaluate(control, '({disabled:document.querySelector("#popup-mcp-toggle").disabled,checked:document.querySelector("#popup-mcp-toggle").getAttribute("aria-checked")})'), value => !value.disabled && value.checked === 'false');
  await firefox.click(control, '#popup-mcp-toggle'); await poll(() => host.status().enabled, Boolean);
  check('restartedFirefoxPopupShowsPersistedOffAndReenablesBothBrowsers', (await chromeManage('status')).bridge.enabled && (await host.request('scripts.list')).scripts.length === 3);

  await firefox.reload(dashboard); await poll(() => inspect('document.querySelectorAll("[data-script-id]").length'), value => value === 3);
  await click(`[data-script-id="${privileged.id}"]`); await click('#script-details summary'); await firefox.screenshot(dashboard, join(run, 'library-dependencies.png'));
  await click('#settings-link'); await firefox.screenshot(dashboard, join(run, 'settings.png')); await click('#settings-close');
  const editorOne = source('Firefox editor fixture', ['grant none'], 'void 101;');
  const editorRecord = (await manage('scripts.create', { source: editorOne, filename: 'Editor fixture.js', enabled: false })).script;
  await manage('scripts.values.set', { id: editorRecord.id, values: { keep: 'history value' }, expectedRevision: 0 });
  await click('#refresh-library'); await click(`[data-script-id="${editorRecord.id}"]`);
  const firstCommit = (await manage('history.list', { id: editorRecord.id })).entries[0].commit;
  const editorTwo = editorOne.replace('101', '202'); await replaceEditor(editorTwo); await firefox.screenshot(dashboard, join(run, 'editor.png')); await click('#save-editor');
  check('FirefoxCodeMirrorRealTypingAndSavePreserveExactSource', (await manage('scripts.get', { id: editorRecord.id })).script.source === editorTwo && (await editor()).readOnly);
  await click('#file-actions-toggle'); await click('#show-history'); await click(`[data-commit="${firstCommit}"]`);
  check('FirefoxHistoryShowsActualSavedDiff', await inspect('document.querySelector("#history-diff").textContent.includes("-void 101;")&&document.querySelector("#history-diff").textContent.includes("+void 202;")'));
  await firefox.screenshot(dashboard, join(run, 'history.png'));
  await firefox.click(dashboard, '#history-restore'); await firefox.command('POST', '/alert/accept', {}); await idle();
  const restored = (await manage('scripts.get', { id: editorRecord.id })).script;
  check('FirefoxHistoryRollbackCreatesNewVersionAndPreservesValues', restored.source === editorOne && restored.values.keep === 'history value' && (await manage('history.list', { id: editorRecord.id })).entries.length === 3);
  const draft = editorOne + '// unsaved Firefox draft\n'; await replaceEditor(draft); await poll(() => inspect('document.querySelector("#recovery-state").textContent'), value => value === 'Recovery saved locally');
  await firefox.closeTab(dashboard); dashboard = await firefox.open(firefox.origin + '/ui/dashboard.html#split');
  await poll(() => inspect('!document.querySelector("#recovery-panel").hidden')); await click('#recover-draft');
  check('FirefoxDraftRecoverySurvivesClosingEditorWithoutSaving', (await editor()).value === draft && (await manage('scripts.get', { id: editorRecord.id })).script.source === editorOne);
  await firefox.screenshot(dashboard, join(run, 'recovery.png'));
  await firefox.click(dashboard, '#cancel-edit'); await firefox.command('POST', '/alert/accept', {}).catch(() => {}); await idle();
  await poll(() => manage('status'), value => value.bridge.synchronized);
  report.beforeIdleLogs = await manage('logs.list');
  const idleTab = await firefox.open('about:blank'), handles = await firefox.command('GET', '/window/handles');
  for (const handle of handles) if (handle !== idleTab.handle) { await firefox.closeTab({ handle }); active(); }
  const started = Date.now(), samples = [];
  while (Date.now() - started < 45000) {
    active(); const state = host.status(), peer = state.profiles.find(profile => profile.browser === 'firefox');
    samples.push({ elapsedMs: Date.now() - started, connected: Boolean(peer), synchronized: Boolean(peer && peer.syncedGeneration === state.generation && !peer.syncError) });
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  report.idleSamples = samples;
  check('FirefoxRemainsReachableFor45SecondsWithoutUiOrScriptPorts', samples.every(sample => sample.connected && sample.synchronized));
  control = await firefox.open(firefox.origin + '/ui/popup.html');
  await poll(() => manage('status'), value => value.bridge.synchronized, 15000, 'Firefox management after idle');
}

const running = suite();
try { await Promise.race([running, new Promise((_, reject) => { timer = setTimeout(() => { cancelled = true; reject(new Error('Firefox browser suite deadline exceeded')); }, 300000); })]); }
catch (error) { report.errors.push(String(error.stack || error)); if (host) report.hostStatus = host.status(); if (firefox && dashboard) await firefox.screenshot(dashboard, join(run, 'failure.png')).catch(() => {}); }
finally {
  clearTimeout(timer);
  cancelled = true;
  // A timed-out acquisition must settle and publish its owned handle before
  // cleanup inspects it. No new resources can pass the active() boundaries.
  await running.catch(() => {});
  const cleanup = async (name, work) => { try { report.cleanup[name] = await work(); } catch (error) { report.cleanup[name] = { error: String(error) }; report.errors.push('Cleanup ' + name + ': ' + error.message); } };
  if (firefox) {
    report.console = await firefox.consoleErrors().catch(error => [{ message: error.message }]);
    report.logs = await firefox.evaluate(control, 'browser.runtime.sendMessage({type:"scriptmcp:manage",action:"logs.list",params:{}})').then(reply => reply.result).catch(error => ({ error: error.message }));
    await cleanup('firefox', () => firefox.close());
  }
  if (chrome) await cleanup('chrome', () => chrome.close());
  if (nativeAttempted) await cleanup('native', async () => { const removed = await exec('powershell.exe', [...nativeArgs, '-Uninstall'], { windowsHide: true, timeout: 20000 }); return JSON.parse(removed.stdout.trim()); });
  if (host) await cleanup('hostClosed', async () => { await host.close(); return true; });
  if (fixture) await cleanup('fixtureClosed', async () => { fixture.closeAllConnections(); await new Promise(resolve => fixture.close(resolve)); return true; });
  report.pass = !report.errors.length && Object.values(report.verdicts).every(Boolean) && report.cleanup.firefox?.browserExited && report.cleanup.firefox?.driverExited && report.cleanup.firefox?.profileRemoved && (!chrome || report.cleanup.chrome?.browserExited && report.cleanup.chrome?.profileRemoved) && report.cleanup.native?.unregistered && report.cleanup.hostClosed === true && report.cleanup.fixtureClosed === true;
  await writeFile(join(run, 'result.json'), JSON.stringify(report, null, 2)); console.log(JSON.stringify(report, null, 2)); process.exitCode = report.pass ? 0 : 1;
}
