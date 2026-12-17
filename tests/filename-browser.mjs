/** Filename/recovery/rename/editor controls in private Chrome and a private host. No OS editor is launched. */
import { cp, mkdir, mkdtemp, writeFile, readFile, access } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { startDaemon } from '../server/daemon.mjs';
import { startBrowser, poll } from './browser-support.mjs';
import { devOutput } from './dev-paths.mjs';

const root = resolve(import.meta.dirname, '..'), output = devOutput('filename-browser');
await mkdir(output, { recursive: true }); const run = await mkdtemp(join(output, 'run-'));
const report = { pass: false, artifacts: run, verdicts: {}, errors: [], cleanup: {} }, launches = [];
let browser, host, dashboard, control, timer, holdLaunch = false, releaseLaunch;
/** Record an observed behavior. @param {string} name Check. @param {*} value Success. @returns {void} */
function check(name, value) { report.verdicts[name] = Boolean(value); if (!value) report.errors.push({ name }); console.log(`${value ? 'PASS' : 'FAIL'} ${name}`); }
/** Inspect the private dashboard. @param {string} expression JavaScript. @returns {Promise<*>} Result. */
const inspect = expression => browser.evaluate(dashboard.sessionId, expression);
/** Read CodeMirror without replacing its document. @param {string} [pane] Source/values. @returns {Promise<object>} State. */
const editor = (pane = 'source') => inspect(`import(chrome.runtime.getURL('vendor/code-editor.js')).then(module=>module.readEditor('#${pane}-editor'))`);
/** Call actual private management. @param {string} action Action. @param {object} [params] Arguments. @returns {Promise<object>} Result. */
async function manage(action, params = {}) { const reply = await browser.evaluate(control.sessionId, `chrome.runtime.sendMessage(${JSON.stringify({ type: 'scriptmcp:manage', action, params })})`); if (!reply.ok) throw Error(JSON.stringify(reply.error)); return reply.result; }
/** Await UI completion. @returns {Promise<*>} Idle. */
const idle = () => poll(() => inspect('!document.querySelector("#refresh-library").disabled'));
/** Real click and UI settlement. @param {string} selector Element. @returns {Promise<void>} Settled. */
async function click(selector) { await browser.click(dashboard, selector); await idle(); }
/** Replace a field with real input. @param {string} selector Input. @param {string} text New value. @returns {Promise<void>} Typed. */
async function input(selector, text) { await browser.click(dashboard, selector); await browser.shortcut(dashboard, 'a'); await browser.type(dashboard, text); }
/** Replace a code editor using real keyboard input. @param {string} text New text. @param {string} [pane] Source/values. @returns {Promise<void>} Typed. */
async function replace(text, pane = 'source') { if ((await editor(pane)).readOnly) await click('#edit-code'); await input(`#${pane}-editor .cm-content`, text); await poll(() => editor(pane), value => value.value === text); }
/** Open the actual file menu. @returns {Promise<void>} Open. */
async function actions() { if (!await inspect('document.querySelector("#file-actions").open')) await click('#file-actions-toggle'); }
/** Open a new dashboard in the same isolated profile. @returns {Promise<void>} Ready. */
async function openDashboard() { dashboard = await browser.open(`chrome-extension://${browser.extensionId}/ui/dashboard.html#split`); await browser.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false }, dashboard.sessionId); await poll(() => inspect('document.querySelector("#connection-status").textContent'), text => text === 'Host connected'); await idle(); }
/** Test actual controls and host requests with a trusted launcher recorder. @returns {Promise<void>} Evidence. */
async function suite() {
  const reservation = createServer(); await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve)); const port = reservation.address().port; await new Promise(resolve => reservation.close(resolve));
  host = await startDaemon({ home: join(run, 'host'), port, openEditor: async ({ filePath }) => { launches.push({ filePath, source: await readFile(filePath, 'utf8') }); if (holdLaunch) await new Promise(resolve => { releaseLaunch = resolve; }); return { launched: true, editor: 'Visual Studio Code', filePath }; } });
  const extension = join(run, 'extension'); await cp(join(root, 'dist/extension'), extension, { recursive: true });
  await writeFile(join(extension, 'lib/host-config.js'), `export const HOST_PORT=${port};export const DISCOVERY_URL='http://127.0.0.1:${port}/discovery';\n`);
  browser = await startBrowser({ extensionPath: extension, scratchRoot: run }); await browser.enableUserScripts();
  browser.cdp.subscribe(event => { if (event.method === 'Page.javascriptDialogOpening') void browser.cdp.send('Page.handleJavaScriptDialog', { accept: true }, event.sessionId); });
  control = await browser.open(`chrome-extension://${browser.extensionId}/ui/popup.html`);
  await poll(() => manage('status'), value => value.bridge.synchronized, 15000);
  if ((await manage('status')).bridge.directory !== join(run, 'host', 'scripts')) throw Error('Private host boundary mismatch.');
  await openDashboard();
  await click('#new-script');
  check('newFilenameDefaultsToPlainJs', await inspect('document.querySelector("#new-filename").value==="new-script.js"'));
  const original = ['// ==UserScript==', '// @name Filename browser fixture', '// @namespace filename-browser', '// @match https://example.invalid/*', '// @grant none', '// ==/UserScript==', 'void 0;', ''].join('\r\n');
  const importedName = 'Exact imported Ω.js', importedPath = join(run, importedName); await writeFile(importedPath, original);
  const document = await browser.cdp.send('DOM.getDocument', {}, dashboard.sessionId), file = await browser.cdp.send('DOM.querySelector', { nodeId: document.root.nodeId, selector: '#script-file-input' }, dashboard.sessionId);
  await browser.cdp.send('DOM.setFileInputFiles', { nodeId: file.nodeId, files: [importedPath] }, dashboard.sessionId); await idle();
  await poll(() => inspect('document.querySelector("#new-filename").value'), value => value === importedName);
  check('importPreservesExactFilename', await inspect(`document.querySelector('#new-filename').value===${JSON.stringify(importedName)}`));
  check('newDraftCannotRenameOrOpenExternalEditor', await inspect('document.querySelector("#rename-file").disabled&&document.querySelector("#open-in-vscode").disabled'));
  const chosenName = 'Recovery filename Ω.js'; await input('#new-filename', chosenName);
  await poll(() => inspect('document.querySelector("#recovery-state").textContent'), text => text === 'Recovery saved locally');
  await browser.cdp.send('Target.closeTarget', { targetId: dashboard.targetId }); await openDashboard();
  await poll(() => inspect('!document.querySelector("#recovery-panel").hidden')); await click('#recover-draft');
  check('crashRecoveryRetainsChosenFilenameAndSource', await inspect(`document.querySelector('#new-filename').value===${JSON.stringify(chosenName)}`) && (await editor()).value === original.replaceAll('\r\n', '\n'));
  await browser.screenshot(dashboard, join(run, 'recovered-filename.png'));
  await click('#save-editor'); const id = await inspect('document.querySelector("#detail-id").textContent'); let saved = (await manage('scripts.get', { id })).script;
  const firstPath = join(run, 'host', 'scripts', chosenName);
  check('createUsesChosenDiskFilenameWithoutGuid', saved.filename === chosenName && saved.filePath === firstPath && await readFile(firstPath, 'utf8') === original);
  check('savedHeadingShowsActualFilename', await inspect(`document.querySelector('#selected-name').textContent===${JSON.stringify(chosenName)}&&document.querySelector('#detail-file').textContent===${JSON.stringify(firstPath)}`));
  await manage('scripts.create', { source: original.replace('Filename browser fixture', 'Occupied filename fixture'), filename: 'occupied.js', enabled: false });
  await manage('scripts.values.set', { id, values: { keep: 'saved' }, expectedRevision: 0 }); await actions(); await click('#reload-script');
  const unsavedSource = original.replaceAll('\r\n', '\n') + '// unsaved source stays here\n', unsavedValues = '{unfinished values';
  await replace(unsavedSource); await click('#values-tab'); await replace(unsavedValues, 'values'); await actions();
  check('externalEditorHasIconAndSavedContentExplanation', await inspect('!document.querySelector("#external-editor-note").hidden&&getComputedStyle(document.querySelector("#open-in-vscode .octicon")).maskImage.includes("file-code-16.svg")'));
  await browser.screenshot(dashboard, join(run, 'external-editor-menu.png')); await click('#open-in-vscode');
  check('externalEditorOpensSavedFileAndKeepsBothDrafts', launches.length === 1 && launches[0].filePath === firstPath && launches[0].source === original && (await editor()).value === unsavedSource && (await editor('values')).value === unsavedValues);
  await actions(); await click('#rename-file');
  check('renameDialogStartsWithCurrentFilename', await inspect(`document.querySelector('#rename-dialog').open&&document.querySelector('#rename-filename').value===${JSON.stringify(chosenName)}`));
  await input('#rename-filename', '../outside.user.js'); await click('#rename-submit');
  check('invalidRenameStaysReviewableAndPreservesDrafts', await inspect('document.querySelector("#rename-dialog").open&&!document.querySelector("#rename-error").hidden') && (await editor()).value === unsavedSource && (await editor('values')).value === unsavedValues && (await manage('scripts.get', { id })).script.filename === chosenName);
  await input('#rename-filename', 'occupied.js'); await click('#rename-submit');
  check('filenameCollisionCanBeCorrectedWithoutFalseRevisionConflict', await inspect('document.querySelector("#rename-dialog").open&&!document.querySelector("#rename-error").hidden&&!document.querySelector("#rename-submit").disabled&&document.querySelector("#editor-conflict").hidden') && (await manage('scripts.get', { id })).script.filename === chosenName);
  const renamed = 'Readable renamed.js'; await input('#rename-filename', renamed); await browser.screenshot(dashboard, join(run, 'rename-file-dialog.png')); await click('#rename-submit');
  saved = (await manage('scripts.get', { id })).script; const renamedPath = join(run, 'host', 'scripts', renamed);
  check('renameMovesSavedFileWithoutChangingIdentitySourceOrValues', saved.id === id && saved.filename === renamed && await readFile(renamedPath, 'utf8') === original && await access(firstPath).then(() => false, () => true) && saved.values.keep === 'saved');
  check('renamePreservesBothDraftsAndAdoptsNewSourceRevision', (await editor()).value === unsavedSource && (await editor('values')).value === unsavedValues && await inspect(`document.querySelector('#revision-label').textContent==='Saved revision ${saved.revision}'&&document.querySelector('#editor-conflict').hidden`));
  await poll(() => inspect('document.querySelector("#recovery-state").textContent'), text => text === 'Recovery saved locally');
  const recovery = await inspect(`chrome.storage.local.get(null).then(items=>Object.values(items).find(item=>item?.scriptId===${JSON.stringify(id)}&&item?.source===${JSON.stringify(unsavedSource)}))`);
  check('renameRefreshesRecoveryRevisionWithoutOverwritingValuesBase', recovery.filename === renamed && recovery.sourceRevision === saved.revision && recovery.values === unsavedValues && recovery.valuesRevision === 1);
  holdLaunch = true; await actions(); await browser.click(dashboard, '#open-in-vscode'); await poll(() => Boolean(releaseLaunch));
  check('busyExternalEditorAndRenameControlsAreDisabled', await inspect('document.querySelector("#open-in-vscode").disabled&&document.querySelector("#rename-file").disabled'));
  releaseLaunch(); holdLaunch = false; await idle(); check('externalEditorUsesRenamedAbsolutePath', launches.at(-1).filePath === renamedPath && launches.at(-1).source === original);
  // Saving the source after rename must use its new source revision, while invalid values remain untouched.
  await click('#source-tab'); await click('#save-editor'); saved = (await manage('scripts.get', { id })).script;
  check('sourceSaveAfterRenameUsesCurrentRevisionAndKeepsValuesDraft', saved.source === unsavedSource.replaceAll('\n', '\r\n') && saved.filename === renamed && (await editor('values')).value === unsavedValues);
  await actions(); await click('#delete-script'); await click('#show-trash'); await click(`[data-script-id="${id}"]`);
  check('trashedFileCannotRenameOrOpenExternalEditor', await inspect('document.querySelector("#rename-file").disabled&&document.querySelector("#open-in-vscode").disabled'));
  await actions(); await click('#restore-script');
  check('restoredFileCanOpenExternalEditor', await inspect('!document.querySelector("#open-in-vscode").disabled'));
  await host.close(); host = null; await click('#refresh-library');
  check('offlineExternalEditorIsDisabled', await inspect('document.querySelector("#open-in-vscode").disabled&&document.querySelector("#rename-file").disabled'));
  report.launchCount = launches.length;
}
try { await Promise.race([suite(), new Promise((_, reject) => { timer = setTimeout(() => reject(Error('Filename browser deadline exceeded')), 120000); })]); }
catch (error) { report.errors.push({ name: 'suite', detail: String(error.stack || error) }); if (browser && dashboard) await browser.screenshot(dashboard, join(run, 'failure.png')).catch(() => {}); }
finally { clearTimeout(timer); if (browser) report.cleanup = await browser.close(); if (host) await host.close(); report.pass = !report.errors.length && report.cleanup.browserExited && report.cleanup.profileRemoved; await writeFile(join(run, 'result.json'), JSON.stringify(report, null, 2)); console.log(JSON.stringify(report, null, 2)); process.exitCode = report.pass ? 0 : 1; }
