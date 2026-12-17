/** Real Git history and crash-style recovery in isolated Chrome/private host. Run after npm run build. */
import { cp, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startDaemon } from '../server/daemon.mjs';
import { startBrowser, poll } from './browser-support.mjs';
import { devOutput } from './dev-paths.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..'), output = devOutput('history-browser');
await mkdir(output, { recursive: true });
const run = await mkdtemp(join(output, 'run-')), report = { pass: false, artifacts: run, verdicts: {}, errors: [], cleanup: {} };
let browser, host, dashboard, control, timer, dialogAccept = true;
/** Record observed behavior. @param {string} name Check. @param {boolean} pass Outcome. @returns {void} */
function verdict(name, pass) { report.verdicts[name] = Boolean(pass); if (!pass) report.errors.push({ name }); console.log((pass ? 'PASS ' : 'FAIL ') + name); }
/** Read dashboard state. @param {string} code Expression. @returns {Promise<*>} JSON result. */
const inspect = code => browser.evaluate(dashboard.sessionId, code);
/** Inspect editor without mutation. @param {string} [pane] Pane. @returns {Promise<object>} Snapshot. */
const editor = (pane = 'source') => inspect("import(chrome.runtime.getURL('vendor/code-editor.js')).then(m=>m.readEditor('#" + pane + "-editor'))");
/** Manage private fixtures/read results. @param {string} action Action. @param {object} [params] Arguments. @returns {Promise<object>} Result. */
async function manage(action, params = {}) { const result = await browser.evaluate(control.sessionId, 'chrome.runtime.sendMessage(' + JSON.stringify({ type: 'scriptmcp:manage', action, params }) + ')'); if (!result.ok) throw new Error(JSON.stringify(result.error)); return result.result; }
/** Wait for UI operation completion. @returns {Promise<void>} Idle. */
const idle = () => poll(() => inspect('!document.querySelector("#refresh-library").disabled'));
/** Click and settle. @param {string} selector Selector. @returns {Promise<void>} Settled. */
async function click(selector) { await browser.click(dashboard, selector); await idle(); }
/** Replace using actual keyboard input. @param {string} text Text. @param {string} [pane] Pane. @returns {Promise<void>} Typed. */
async function replace(text, pane = 'source') { if ((await editor(pane)).readOnly) await click('#edit-code'); await browser.click(dashboard, '#' + pane + '-editor .cm-content'); await browser.shortcut(dashboard, 'a'); await browser.type(dashboard, text); await poll(() => editor(pane), value => value.value === text); }
/** Open another manager in the same isolated profile. @returns {Promise<void>} Ready dashboard. */
async function openDashboard() { dashboard = await browser.open('chrome-extension://' + browser.extensionId + '/ui/dashboard.html#split'); await browser.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false }, dashboard.sessionId); await poll(() => inspect('!!document.querySelector("[data-script-id]")')); await idle(); }
/** Synthetic userscript. @param {string} body Code. @param {string} [name] Name. @returns {string} Source. */
const source = (body, name = 'History browser fixture') => '// ==UserScript==\n// @name ' + name + '\n// @namespace history-browser\n// @match https://example.invalid/*\n// @grant none\n// ==/UserScript==\n' + body + '\n';

/** Exercise history/recovery without touching the owner. @returns {Promise<void>} Evidence collected. */
async function suite() {
  const extension = join(run, 'extension'); await cp(join(root, 'dist/extension'), extension, { recursive: true });
  const reservation = createServer(); await new Promise(ok => reservation.listen(0, '127.0.0.1', ok));
  const port = reservation.address().port; await new Promise(ok => reservation.close(ok));
  host = await startDaemon({ home: join(run, 'host'), port });
  await writeFile(join(extension, 'lib/host-config.js'), 'export const HOST_PORT=' + port + ';export const DISCOVERY_URL="http://127.0.0.1:' + port + '/discovery";\n');
  browser = await startBrowser({ extensionPath: extension, scratchRoot: run }); await browser.enableUserScripts();
  browser.cdp.subscribe(event => { if (event.method === 'Page.javascriptDialogOpening') void browser.cdp.send('Page.handleJavaScriptDialog', { accept: dialogAccept }, event.sessionId); });
  control = await browser.open('chrome-extension://' + browser.extensionId + '/ui/popup.html');
  await poll(() => manage('status'), value => value.bridge?.synchronized, 15000);
  if ((await manage('status')).bridge.directory !== join(run, 'host', 'scripts')) throw new Error('Private host boundary mismatch.');
  const original = source('console.log("version one");'), second = source('console.log("version two");');
  let record = (await manage('scripts.create', { source: original, enabled: false })).script;
  await manage('scripts.values.set', { id: record.id, values: { keep: 'yes' }, expectedRevision: 0 });
  const firstCommit = (await manage('history.list', { id: record.id })).entries[0].commit;
  record = (await manage('scripts.update', { id: record.id, source: second, expectedRevision: record.revision })).script;
  const secondCommit = (await manage('history.list', { id: record.id })).entries[0].commit;
  await openDashboard(); await click('#file-actions-toggle'); await click('#show-history');
  verdict('historyOpensWithLocalGitCommits', await inspect('document.querySelector("#history-dialog").open&&document.querySelectorAll("#history-list button").length===2'));
  await click('[data-commit="' + firstCommit + '"]');
  const preview = await inspect('({diff:document.querySelector("#history-diff").textContent,source:document.querySelector("#history-source").textContent})');
  verdict('selectedVersionShowsActualGitDiffAndExactSource', preview.diff.includes('-console.log("version one");') && preview.diff.includes('+console.log("version two");') && preview.source === original);
  await browser.screenshot(dashboard, join(run, 'history-diff.png'));
  dialogAccept = false; await click('#history-restore');
  verdict('cancelledRollbackDoesNotChangeSavedSource', (await manage('scripts.get', { id: record.id })).script.source === second);
  dialogAccept = true; await click('#history-restore');
  const restored = (await manage('scripts.get', { id: record.id })).script, after = (await manage('history.list', { id: record.id })).entries;
  verdict('rollbackCreatesNewCommitAndPreservesStoredValues', restored.source === original && restored.values.keep === 'yes' && after.length === 3 && ![firstCommit, secondCommit].includes(after[0].commit));
  verdict('rollbackReturnsReadOnlySavedView', (await editor()).readOnly && await inspect('document.querySelector("#dirty-state").textContent==="Saved"'));
  const recoveredSource = original + '// unsaved recovered source\n';
  await replace(recoveredSource); await click('#values-tab'); await replace('{unfinished values', 'values');
  await poll(() => inspect('document.querySelector("#recovery-state").textContent'), value => value === 'Recovery saved locally');
  // Closing this target prevents this test from reading/retyping the lost document.
  await browser.cdp.send('Target.closeTarget', { targetId: dashboard.targetId }); await openDashboard();
  verdict('closedEditorOffersDurableRecovery', await inspect('!document.querySelector("#recovery-panel").hidden'));
  await click('#recover-draft');
  verdict('recoveryRestoresIndependentSourceAndInvalidValuesWithoutSaving', (await editor()).value === recoveredSource && (await editor('values')).value === '{unfinished values' && (await manage('scripts.get', { id: record.id })).script.source === original && (await manage('scripts.get', { id: record.id })).script.values.keep === 'yes');
  await browser.screenshot(dashboard, join(run, 'recovered-draft.png'));
  await poll(() => inspect('document.querySelector("#recovery-state").textContent'), value => value === 'Recovery saved locally');
  await browser.cdp.send('Target.closeTarget', { targetId: dashboard.targetId });
  const current = (await manage('scripts.get', { id: record.id })).script;
  await manage('scripts.update', { id: record.id, source: original + '// newer external source\n', expectedRevision: current.revision });
  await openDashboard(); await click('#recover-draft');
  verdict('staleRecoveryKeepsDraftAndRequiresExplicitConflictResolution', (await editor()).value === recoveredSource && await inspect('!document.querySelector("#editor-conflict").hidden&&document.querySelector("#save-editor").disabled'));
  await click('#conflict-reload');
  const other = (await manage('scripts.create', { source: source('void 0;', 'Second history fixture'), enabled: false })).script;
  await click('#refresh-library'); await click('#edit-code');
  await inspect("(()=>{const send=chrome.runtime.sendMessage.bind(chrome.runtime);globalThis.__historyLoad={captured:false};chrome.runtime.sendMessage=async function(message){const result=await send(message);if(message.action==='scripts.get'&&message.params.id===" + JSON.stringify(other.id) + "&&!globalThis.__historyLoad.captured){globalThis.__historyLoad.captured=true;return new Promise(resolve=>{globalThis.__historyLoad.release=()=>resolve(result);});}return result;};})()");
  await browser.click(dashboard, '[data-script-id="' + other.id + '"]'); await poll(() => inspect('globalThis.__historyLoad.captured'));
  const beforeLoad = (await editor()).value;
  await browser.click(dashboard, '#source-editor .cm-content'); await browser.type(dashboard, 'SHOULD_NOT_INSERT');
  const blocked = (await editor()).readOnly && (await editor()).value === beforeLoad;
  await inspect('globalThis.__historyLoad.release()'); await idle();
  verdict('loadingAnotherScriptCannotDiscardNewTyping', blocked && (await editor()).value === other.source);
  verdict('recoveredDiscardDoesNotLeaveStaleCopy', (await browser.evaluate(control.sessionId, 'chrome.storage.local.get(null).then(x=>Object.keys(x).filter(k=>k.startsWith("scriptmcp-recovery-v1:")))')).length === 0);
}
try { await Promise.race([suite(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('History browser suite exceeded 120 seconds')), 120000); })]); }
catch (error) { report.errors.push({ name: 'suite', detail: String(error.stack || error) }); if (browser && dashboard) await browser.screenshot(dashboard, join(run, 'failure.png')).catch(() => {}); }
finally { clearTimeout(timer); if (browser) report.cleanup = await browser.close(); if (host) { await host.close(); report.cleanup.hostClosed = true; } report.pass = !report.errors.length && Object.values(report.verdicts).every(Boolean) && report.cleanup.browserExited && report.cleanup.profileRemoved; await writeFile(join(run, 'result.json'), JSON.stringify(report, null, 2)); console.log(JSON.stringify(report, null, 2)); if (!report.pass) process.exitCode = 1; }
