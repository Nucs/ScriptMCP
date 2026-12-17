/** Real startup/later-error receipts, page-report trust and worker-restart persistence in a private Chrome/profile/host. */
import { cp, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startDaemon } from '../server/daemon.mjs';
import { startBrowser, fixtureServer, poll, delay } from './browser-support.mjs';
import { devOutput } from './dev-paths.mjs';
const root = fileURLToPath(new URL('../', import.meta.url)), output = devOutput('diagnostics-browser');
await mkdir(output, { recursive: true }); const run = await mkdtemp(join(output, 'run-'));
const report = { pass: false, artifacts: run, verdicts: {}, errors: [], cleanup: {} };
let browser, host, fixture, dashboard, timer;
/** @param {string} name Check. @param {boolean} pass Result. @param {unknown} [detail] Failure evidence. @returns {void} */
function verdict(name, pass, detail) { report.verdicts[name] = Boolean(pass); if (!pass) report.errors.push({ name, detail }); }
/** @param {string} action Management read/setup. @param {object} [params] Arguments. @returns {Promise<object>} Real worker reply. */
async function manage(action, params = {}) { const result = await browser.evaluate(dashboard.sessionId, `chrome.runtime.sendMessage(${JSON.stringify({ type: 'scriptmcp:manage', action, params })})`); if (!result?.ok) throw new Error(JSON.stringify(result?.error)); return result.result; }
/** Run only synthetic pages and private disk state. @returns {Promise<void>} Collected checks. */
async function suite() {
  const extension = join(run, 'extension'); await cp(join(root, 'dist/extension'), extension, { recursive: true });
  const reservation = createServer(); await new Promise((ok, bad) => { reservation.once('error', bad); reservation.listen(0, '127.0.0.1', ok); });
  const port = reservation.address().port; await new Promise(ok => reservation.close(ok));
  host = await startDaemon({ home: join(run, 'host'), port });
  await writeFile(join(extension, 'lib/host-config.js'), `export const HOST_PORT=${port};export const DISCOVERY_URL='http://127.0.0.1:${port}/discovery';\n`);
  fixture = await fixtureServer(); browser = await startBrowser({ extensionPath: extension, scratchRoot: run }); await browser.enableUserScripts();
  dashboard = await browser.open(`chrome-extension://${browser.extensionId}/ui/dashboard.html#split`);
  const status = await poll(() => manage('status'), item => item.bridge?.synchronized, 15000, 'private host');
  if (status.bridge.directory !== join(run, 'host', 'scripts')) throw new Error('Private host boundary mismatch.');
  const source = (name, grants, body) => `// ==UserScript==\n// @name ${name}\n// @namespace diagnostic-review\n// @match http://127.0.0.1/fixture/diagnostics\n// @run-at document-start\n${grants.map(x => '// @grant ' + x).join('\n')}\n// ==/UserScript==\n${body}\n`;
  const main = (await manage('scripts.create', { source: source('MAIN lifecycle', ['none'], `document.documentElement?.setAttribute('data-main-started','1'); setTimeout(()=>{throw new Error('later MAIN <b>literal</b>');},150);`) })).script;
  const granted = (await manage('scripts.create', { source: source('Privileged lifecycle', ['GM_getValue', 'GM_log'], `GM_log('informational GM_log'); setTimeout(()=>{throw new Error('later privileged callback');},150); setTimeout(()=>Promise.reject(new Error('later privileged rejection')),200);`) })).script;
  const page = await browser.open(fixture.origin + '/fixture/diagnostics');
  const receipts = await poll(() => manage('executions.list'), value => value.entries.some(e => e.scriptId === main.id && e.state === 'completed') && value.entries.some(e => e.scriptId === granted.id && e.state === 'completed'), 12000, 'initialization receipts');
  verdict('mainLifecycleExplicitlyPageObserved', receipts.entries.some(e => e.scriptId === main.id && e.trust === 'page-observed'));
  verdict('privilegedLifecycleAuthenticated', receipts.entries.some(e => e.scriptId === granted.id && e.trust === 'authenticated'));
  const logs = await poll(() => manage('logs.list'), value => value.entries.some(e => e.message.includes('later privileged rejection')) && value.entries.some(e => e.message.includes('later MAIN')), 10000, 'asynchronous errors');
  const error = logs.entries.find(e => e.message.includes('later privileged callback'));
  verdict('laterCallbackErrorHasStackAndBrowserContext', Boolean(error?.stack.includes('scriptmcp://') && Number.isInteger(error.tabId) && error.frameId === 0 && error.documentId && error.url.endsWith('/fixture/diagnostics')));
  verdict('unhandledRejectionCaptured', logs.entries.some(e => e.kind === 'unhandledrejection' && e.message.includes('later privileged rejection')));
  verdict('gmLogIsInformational', logs.entries.some(e => e.message === 'informational GM_log' && e.level === 'info'));
  const originalRuns = receipts.entries.map(e => e.id).sort();
  await browser.evaluate(page.sessionId, `document.dispatchEvent(new CustomEvent('scriptmcp:page-diagnostic',{detail:JSON.stringify(${JSON.stringify({ scriptId: granted.id, sourceHash: granted.sourceHash, revision: granted.revision, kind: 'error', message: 'forged privileged error', trust: 'authenticated' })})}));`);
  await delay(150);
  verdict('pageCannotForgePrivilegedDiagnostics', !(await manage('logs.list')).entries.some(e => e.message === 'forged privileged error'));
  const workerUrl = `chrome-extension://${browser.extensionId}/background.js`;
  const oldWorker = await poll(async () => (await browser.cdp.send('Target.getTargets')).targetInfos.find(target => target.url === workerUrl && target.type === 'service_worker'));
  await browser.cdp.send('ServiceWorker.enable', {}, dashboard.sessionId); await browser.cdp.send('ServiceWorker.stopAllWorkers', {}, dashboard.sessionId);
  await poll(async () => !(await browser.cdp.send('Target.getTargets')).targetInfos.some(target => target.targetId === oldWorker.targetId), Boolean, 5000, 'old worker target removed');
  const after = await poll(() => manage('logs.list'), value => value.entries.some(e => e.id === error.id), 12000, 'persisted diagnostics after worker restart');
  const afterRuns = await manage('executions.list');
  const newWorker = await poll(async () => (await browser.cdp.send('Target.getTargets')).targetInfos.find(target => target.url === workerUrl && target.type === 'service_worker'));
  verdict('workerActuallyRestarted', oldWorker.targetId !== newWorker.targetId);
  verdict('logsPersistAcrossWorkerRestart', after.entries.some(e => e.id === error.id && e.stack === error.stack));
  verdict('receiptsPersistWithoutDuplicateInitialization', originalRuns.every(id => afterRuns.entries.some(e => e.id === id)) && afterRuns.entries.length === originalRuns.length);
  await browser.click(dashboard, '#settings-link'); await browser.click(dashboard, '#activity > summary');
  await poll(() => browser.evaluate(dashboard.sessionId, 'document.querySelectorAll("#activity-list .diagnostic-stack").length'), value => value > 0);
  verdict('activityShowsStacksAndInitializationReports', await browser.evaluate(dashboard.sessionId, 'document.querySelectorAll("#execution-list li").length>=2&&document.querySelector("#diagnostics-persistence").textContent.includes("Saved locally")'));
  verdict('errorTextCannotCreateHtml', await browser.evaluate(dashboard.sessionId, 'document.querySelector("#activity-list").textContent.includes("<b>literal</b>")&&!document.querySelector("#activity-list b")'));
  await browser.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false }, dashboard.sessionId);
  await browser.screenshot(dashboard, join(run, 'diagnostics.png'));
}
try { await Promise.race([suite(), new Promise((_, bad) => { timer = setTimeout(() => bad(new Error('Diagnostic browser suite exceeded 120s')), 120000); })]); }
catch (error) { report.errors.push({ name: 'suite', detail: String(error.stack || error) }); }
finally {
  clearTimeout(timer);
  if (browser) try { report.cleanup = await browser.close(); } catch (error) { report.errors.push({ name: 'cleanup', detail: String(error) }); }
  if (fixture) await fixture.close(); if (host) await host.close();
  report.pass = !report.errors.length && Object.values(report.verdicts).every(Boolean) && report.cleanup.browserExited && report.cleanup.profileRemoved;
  await writeFile(join(run, 'result.json'), JSON.stringify(report, null, 2) + '\n'); console.log(JSON.stringify(report, null, 2)); process.exitCode = report.pass ? 0 : 1;
}
