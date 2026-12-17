/** Real script menus, tab data/handles, tab discard (0.9.0), cookies and bounded downloads in an isolated Chrome/profile/host.
 * Run after npm run build. Clipboard/OS notifications use the separate fake-API lifecycle suite to avoid
 * changing the owner's clipboard or displaying notifications. All native downloads stay in this run's folder.
 */
import { cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { startDaemon } from '../server/daemon.mjs';
import { startBrowser, fixtureServer, poll, delay } from './browser-support.mjs';
import { devOutput } from './dev-paths.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = devOutput('services-browser'); await mkdir(output, { recursive: true });
const run = await mkdtemp(join(output, 'run-'));
const report = { pass: false, artifacts: run, verdicts: {}, errors: [], cleanup: {} };
let browser, host, fixture, dashboard, timer;
/** Record a named behavioral check. @param {string} name Name. @param {boolean} passed Outcome. @param {unknown} [detail] Evidence. @returns {void} */
function verdict(name, passed, detail) { report.verdicts[name] = Boolean(passed); if (!passed) report.errors.push({ name, detail }); }
/** Talk to the actual background dispatcher from our own extension tab. @param {string} action Action. @param {object} [params] Params. @returns {Promise<object>} Result. @throws {Error} Worker failure. */
async function manage(action, params = {}) { const result = await browser.evaluate(dashboard.sessionId, `chrome.runtime.sendMessage(${JSON.stringify({ type: 'scriptmcp:manage', action, params })})`); if (!result.ok) throw new Error(JSON.stringify(result.error)); return result.result; }
/** Run a native service fixture without visiting any real website. @returns {Promise<void>} Observed outcomes. @throws {Error} Setup/protocol failure. */
async function suite() {
  const extension = join(run, 'extension'); await cp(join(root, 'dist/extension'), extension, { recursive: true });
  const reservation = createServer(); await new Promise((ok, bad) => { reservation.once('error', bad); reservation.listen(0, '127.0.0.1', ok); });
  const port = reservation.address().port; await new Promise(ok => reservation.close(ok));
  host = await startDaemon({ home: join(run, 'host'), port });
  await writeFile(join(extension, 'lib/host-config.js'), `export const HOST_PORT=${port};export const DISCOVERY_URL='http://127.0.0.1:${port}/discovery';\n`);
  fixture = await fixtureServer(); const downloads = join(run, 'downloads');
  browser = await startBrowser({ extensionPath: extension, scratchRoot: run, downloadDirectory: downloads }); await browser.enableUserScripts();
  dashboard = await browser.open(`chrome-extension://${browser.extensionId}/ui/dashboard.html`);
  await poll(() => manage('status'), value => value.bridge.synchronized, 15000, 'private host ready');
  // Exercise the real packaged offscreen load/message path, but never write to the
  // system clipboard shared with the owner, even from this isolated browser.
  const clipboardReady = await browser.evaluate(dashboard.sessionId, `(async()=>{await chrome.offscreen.createDocument({url:'offscreen/clipboard.html',reasons:['CLIPBOARD'],justification:'Verify the packaged clipboard service without writing clipboard data.'});return chrome.runtime.sendMessage({type:'scriptmcp:offscreen',target:'clipboard',action:'ping'});})()`);
  verdict('packagedOffscreenClipboardRespondsWithoutWriting', clipboardReady?.ok && clipboardReady.ready && clipboardReady.service === 'clipboard');
  await browser.evaluate(dashboard.sessionId, 'chrome.offscreen.closeDocument()');
  const source = ['// ==UserScript==', '// @name Browser services QA', `// @namespace https://scriptmcp.test/services/${randomUUID()}`, '// @match http://127.0.0.1/fixture/services', '// @run-at document-idle', '// @noframes',
    ...['GM.saveTab', 'GM.getTab', 'GM.getTabs', 'GM.openInTab', 'GM.registerMenuCommand', 'GM.unregisterMenuCommand', 'GM.cookie', 'GM.download'].map(grant => '// @grant ' + grant), '// ==/UserScript==',
    `const observed = {}; const publish = () => document.documentElement.setAttribute('data-service-results', JSON.stringify(observed));`,
    `try {`,
    `await GM.saveTab({marker:'session-only',counter:7}); const own=await GM.getTab(); const tabs=await GM.getTabs(); observed.tabData=own.marker==='session-only'&&Object.values(tabs).some(value=>value.counter===7); publish();`,
    `await GM.cookie.set({url:location.origin+'/',name:'scriptmcp_services_qa',value:'private-cookie',path:'/'}); const cookies=await GM.cookie.list({url:location.origin+'/'}); observed.cookiesSetRead=cookies.some(cookie=>cookie.name==='scriptmcp_services_qa'&&cookie.value==='private-cookie'); await GM.cookie.delete({url:location.origin+'/',name:'scriptmcp_services_qa'}); observed.cookiesDeleted=!(await GM.cookie.list({url:location.origin+'/'})).some(cookie=>cookie.name==='scriptmcp_services_qa'); publish();`,
    `const opened=await GM.openInTab(location.origin+'/opened',{active:false}); observed.tabHandle=typeof opened.close==='function'; opened.onclose=()=>{observed.tabClosed=true;publish();}; opened.close(); publish();`,
    `const command=await GM.registerMenuCommand('QA <command>',()=>{observed.menuClicked=true;publish();},{autoClose:false}); observed.menuRegistered=typeof command==='string'||typeof command==='number'; publish();`,
    `await GM.download({url:location.origin+'/dependency/resource.txt',name:'service-review.txt',onprogress(){observed.downloadProgress=true;publish();}}); observed.downloadCompleted=true;`,
    `} catch(error) { observed.error=error.message; } finally { observed.finished=true;publish(); }`].join('\n');
  const script = (await manage('scripts.create', { source, enabled: true })).script;
  const page = await browser.open(fixture.origin + '/fixture/services');
  const observed = await poll(() => browser.evaluate(page.sessionId, `JSON.parse(document.documentElement.getAttribute('data-service-results')||'null')`), value => value?.finished, 20000, 'native services fixture');
  report.observed = observed; report.chrome = browser.version.product;
  if (observed.error) {
    report.failureLogs = await manage('logs.list', { limit: 30 }).catch(error => ({ error: error.message }));
    report.failureExecutions = await manage('executions.list', { limit: 30 }).catch(error => ({ error: error.message }));
    report.failureTabData = await browser.evaluate(dashboard.sessionId, `chrome.storage.session.get('scriptmcp-tab-data')`).catch(error => ({ error: error.message }));
  }
  verdict('fixtureCompletedWithoutRuntimeError', !observed.error, observed.error);
  verdict('tabSessionDataRoundTrips', observed.tabData);
  verdict('cookiesSetReadAndDeleteInPrivateProfile', observed.cookiesSetRead && observed.cookiesDeleted);
  verdict('ownedTabHandleOpensAndCloses', observed.tabHandle && await poll(() => browser.evaluate(page.sessionId, `JSON.parse(document.documentElement.getAttribute('data-service-results')).tabClosed`)));
  verdict('downloadReportsProgressAndCompletion', observed.downloadProgress && observed.downloadCompleted);
  const downloaded = await readFile(join(downloads, 'service-review.txt'), 'utf8').catch(() => null); verdict('downloadBytesMatchFixture', downloaded === fixture.resourceText);
  const [tab] = await browser.evaluate(dashboard.sessionId, `chrome.tabs.query({url:${JSON.stringify(fixture.origin + '/fixture/services')}})`);
  const commands = await manage('menus.list', { tabId: tab.id }); verdict('menuRegisteredInCallingTab', commands.commands.length === 1 && commands.commands[0].scriptId === script.id && commands.commands[0].name === 'QA <command>');
  const [dashboardTab] = await browser.evaluate(dashboard.sessionId, `chrome.tabs.query({url:location.href})`);
  verdict('menuNotExposedToAnotherTab', (await manage('menus.list', { tabId: dashboardTab.id })).commands.length === 0);
  // A tab-hosted popup would otherwise make itself the active tab. This shim supplies
  // the real fixture tab exactly as a toolbar popup sees it; all management calls are real.
  const popup = await browser.open('about:blank');
  await browser.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `if(location.protocol==='chrome-extension:'){const original=chrome.tabs.query.bind(chrome.tabs);chrome.tabs.query=query=>query.active?Promise.resolve([${JSON.stringify(tab)}]):original(query);}` }, popup.sessionId);
  await browser.cdp.send('Page.navigate', { url: `chrome-extension://${browser.extensionId}/ui/popup.html` }, popup.sessionId);
  await poll(() => browser.evaluate(popup.sessionId, `document.querySelector('.popup-menu-command')?.textContent`), value => value === 'QA <command>');
  verdict('popupRendersLiteralCommandAndMatchingScript', await browser.evaluate(popup.sessionId, `document.querySelector('.popup-site-name').textContent==='Browser services QA'&&!document.querySelector('.popup-menu-command command')`));
  await browser.screenshot(popup, join(run, 'popup-services.png'));
  await browser.click(popup, '.popup-menu-command');
  verdict('actualPopupClickInvokesOriginalCallback', await poll(() => browser.evaluate(page.sessionId, `JSON.parse(document.documentElement.getAttribute('data-service-results')).menuClicked`)));
  await browser.click(popup, '.popup-site-label input');
  await poll(() => manage('scripts.get', { id: script.id }), value => !value.script.enabled);
  verdict('popupToggleDisablesScriptAndRevokesCommands', await poll(() => manage('menus.list', { tabId: tab.id }), value => value.commands.length === 0).then(() => true));
  const execution = await manage('executions.list', { tabId: tab.id, id: script.id });
  verdict('authenticatedExecutionOutcomeRecorded', execution.entries.some(entry => entry.state === 'completed' && entry.trust === 'authenticated'));
  await discardScenario();
  await delay(30);
}

/**
 * GM.discardTab in the real browser: refused for the tab in front; a background tab is unloaded by the browser; when
 * it is selected again the browser loads it anew at the address the page last wrote, with its sessionStorage, and the
 * script runs again. The script reacts to a DOM event so the test decides when it asks (the USER_SCRIPT world is
 * reachable only through the shared DOM).
 * @returns {Promise<void>} Verdicts recorded in the report.
 * @throws {Error} Protocol or setup failure (a refused verdict is recorded, not thrown).
 */
async function discardScenario() {
  const source = ['// ==UserScript==', '// @name Discard QA', `// @namespace https://scriptmcp.test/discard/${randomUUID()}`, '// @match http://127.0.0.1/fixture/discard*', '// @run-at document-idle', '// @noframes', '// @grant GM.discardTab', '// ==/UserScript==',
    `document.addEventListener('discard-request', async () => { let outcome; try { outcome = await GM.discardTab(); } catch (error) { outcome = { error: error.message }; } document.documentElement.setAttribute('data-discard', JSON.stringify(outcome)); });`,
    `document.documentElement.setAttribute('data-discard-ready', 'yes');`].join('\n');
  await manage('scripts.create', { source, enabled: true });
  const page = await browser.open(fixture.origin + '/fixture/discard');
  await poll(() => browser.evaluate(page.sessionId, `document.documentElement.getAttribute('data-discard-ready')`), value => value === 'yes', 15000, 'discard fixture script ready');
  await browser.cdp.send('Target.activateTarget', { targetId: page.targetId });
  await browser.evaluate(page.sessionId, `document.dispatchEvent(new Event('discard-request'))`);
  const front = await poll(() => browser.evaluate(page.sessionId, `JSON.parse(document.documentElement.getAttribute('data-discard')||'null')`), Boolean, 10000, 'front-tab discard answer');
  verdict('discardRefusesTheTabInFront', /tab in front/.test(front?.error || ''), front);
  // The address and sessionStorage the page leaves behind must be what the browser restores.
  await browser.evaluate(page.sessionId, `history.replaceState(null, '', '/fixture/discard?kept=1'); sessionStorage.setItem('qa', 'kept'); document.documentElement.removeAttribute('data-discard'); true`);
  await browser.cdp.send('Target.activateTarget', { targetId: dashboard.targetId });
  await delay(500);
  await browser.evaluate(page.sessionId, `document.dispatchEvent(new Event('discard-request'))`);
  const pattern = 'http://127.0.0.1/fixture/discard*';
  const unloaded = await poll(() => browser.evaluate(dashboard.sessionId, `chrome.tabs.query({url:${JSON.stringify(pattern)}})`), tabs => tabs.length === 1 && tabs[0].discarded, 10000, 'background tab discarded').catch(() => null);
  verdict('discardUnloadsTheBackgroundTab', unloaded?.[0]?.discarded === true, unloaded);
  if (!unloaded) return;
  await browser.evaluate(dashboard.sessionId, `chrome.tabs.update(${unloaded[0].id}, {active:true}).then(() => true)`);
  const target = await poll(async () => (await browser.cdp.send('Target.getTargets')).targetInfos.find(info => info.type === 'page' && info.url.includes('/fixture/discard')), Boolean, 10000, 'reloaded target');
  const { sessionId } = await browser.cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
  const back = await poll(() => browser.evaluate(sessionId, `({ready: document.documentElement.getAttribute('data-discard-ready'), search: location.search, kept: sessionStorage.getItem('qa'), wasDiscarded: document.wasDiscarded})`).catch(() => null), value => value?.ready === 'yes', 15000, 'reloaded discard fixture').catch(() => null);
  verdict('discardedTabReloadsAtItsAddressWithSessionStorage', back?.search === '?kept=1' && back.kept === 'kept' && back.wasDiscarded === true, back);
  verdict('discardedTabRunsTheScriptAgain', back?.ready === 'yes', back);
  report.discard = { front, unloaded, back };
}
// 150 s since 0.9.0: the GM.discardTab scenario adds a discard and a reload to the original 90 s budget.
try { await Promise.race([suite(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Service browser suite exceeded 150 seconds')), 150000); })]); }
catch (error) { report.errors.push({ name: 'suite', detail: String(error.stack || error) }); }
finally {
  clearTimeout(timer);
  if (browser) try { report.cleanup = await browser.close(); } catch (error) { report.errors.push({ name: 'cleanup', detail: String(error) }); }
  if (fixture) await fixture.close(); if (host) await host.close();
  report.pass = !report.errors.length && Object.values(report.verdicts).every(Boolean) && report.cleanup.browserExited && report.cleanup.profileRemoved;
  await writeFile(join(run, 'result.json'), JSON.stringify(report, null, 2) + '\n'); console.log(JSON.stringify(report, null, 2)); process.exitCode = report.pass ? 0 : 1;
}
