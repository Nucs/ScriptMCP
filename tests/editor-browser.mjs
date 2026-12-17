/**
 * Real CodeMirror and charcoal UI regression in a disposable Chrome/profile/host.
 * Run npm run build, then node tests/editor-browser.mjs. No owner's Chrome or
 * global host is used. Only the copied extension's loopback port is changed.
 * Editor mutations use actual mouse/keyboard input; readEditor only observes.
 * PNGs and JSON verdicts remain in .test-output/editor-browser/run-*.
 * SCRIPTMCP_TEST_EXTENSION can select a preserved build for a negative control;
 * it is only read/copied, and its host port is replaced in the disposable copy.
 */
import { cp, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { startDaemon } from '../server/daemon.mjs';
import { startBrowser, poll, delay } from './browser-support.mjs';
import { devOutput } from './dev-paths.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const artifacts = devOutput('editor-browser');
await mkdir(artifacts, { recursive: true });
const run = await mkdtemp(join(artifacts, 'run-'));
const report = { pass: false, artifacts: run, verdicts: {}, measurements: {}, errors: [], cleanup: {} };
const namespace = `https://scriptmcp.test/editor/${randomUUID()}`;
let browser, daemon, dashboard, timer;
const started = Date.now();

/** Record an observable assertion. @param {string} name Verdict. @param {boolean} passed Result. @param {*} detail Failure details. @returns {void} */
function verdict(name, passed, detail) {
  report.verdicts[name] = Boolean(passed);
  console.log(`editor ${passed ? 'PASS' : 'FAIL'} ${name}`);
  if (!passed) report.errors.push({ name, detail });
}
/** Keep independent checks running after an assertion failure. @param {string} name Verdict. @param {Function} test Async observation. @returns {Promise<void>} Recorded verdict. */
async function check(name, test) {
  try { verdict(name, await test()); } catch (error) { verdict(name, false, String(error.stack || error)); }
}
/** Evaluate a read-only inspection. @param {string} expression JavaScript. @param {object} [tab] Target. @returns {Promise<*>} Observation. */
async function inspect(expression, tab = dashboard) { return browser.evaluate(tab.sessionId, expression); }
/** Read actual editor state through its observation-only export. @param {string} [mount] Editor mount. @returns {Promise<object>} Snapshot. */
async function editor(mount = '#source-editor') {
  return inspect(`import(chrome.runtime.getURL('vendor/code-editor.js')).then(m=>m.readEditor(${JSON.stringify(mount)}))`);
}
/** Observe code-view class and hidden editing affordances, without editor mutation. @returns {Promise<boolean>} Stable readonly presentation. */
async function isCodeView() {
  return inspect(`(()=>{const e=document.querySelector('#source-editor .cm-editor');return e.classList.contains('github-code-view')&&['.cm-foldGutter','.cm-lintGutter','.cm-cursorLayer'].every(s=>[...e.querySelectorAll(s)].every(n=>getComputedStyle(n).display==='none'))})()`);
}
/** Send a real management request, for fixture setup or saved-data verification. @param {string} action Action. @param {object} [params] Parameters. @returns {Promise<object>} Result. @throws {Error} Worker failure. */
async function manage(action, params = {}) {
  const response = await inspect(`chrome.runtime.sendMessage(${JSON.stringify({ type: 'scriptmcp:manage', action, params })})`);
  if (!response?.ok) throw new Error(JSON.stringify(response?.error ?? response));
  return response.result;
}
/** Make a disabled, synthetic test document. @param {string} name Name. @param {string} body JavaScript. @returns {string} Metadata plus body. */
function source(name, body) {
  return ['// ==UserScript==', `// @name ${name}`, `// @namespace ${namespace}`, '// @version 1.0.0',
    '// @description Isolated editor regression fixture.', '// @match https://example.invalid/*', '// @grant none', '// ==/UserScript==', '', body, ''].join('\n');
}
/** Click a visible point inside a possibly very tall editor, using real mouse input. @param {string} [mount] Mount. @returns {Promise<void>} Click completed. @throws {Error} Editor absent. */
async function focusEditor(mount = '#source-editor') {
  const point = await inspect(`(()=>{const e=document.querySelector(${JSON.stringify(mount)}+' .cm-scroller');e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();const c=e.querySelector('.cm-content').getBoundingClientRect();return{x:Math.max(r.left+75,c.left+15),y:Math.max(r.top+20,Math.min(r.bottom-20,innerHeight-20))}})()`);
  await browser.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point }, dashboard.sessionId);
  await browser.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point }, dashboard.sessionId);
}
/** Replace via real Ctrl+A and browser text insertion, never editor dispatch. @param {string} text New buffer. @param {string} [mount] Mount. @returns {Promise<void>} Buffer matches. */
async function replace(text, mount = '#source-editor') {
  if ((await editor(mount)).readOnly) { await browser.click(dashboard, '#edit-code'); await poll(() => editor(mount), value => !value.readOnly); }
  await focusEditor(mount); await browser.shortcut(dashboard, 'a'); await browser.type(dashboard, text);
  await poll(() => editor(mount), value => value?.value === text, 5000, 'actual editor input');
}
/** Wait for source/save controls to settle. @returns {Promise<void>} Save idle. */
async function idle() { await poll(() => inspect('!document.querySelector("#refresh-library").disabled')); }
/** Select a saved fixture through its visible library row. @param {string} id UUID. @returns {Promise<void>} Editor selection. */
async function select(id) {
  await browser.click(dashboard, '#refresh-library'); await idle();
  await poll(() => inspect(`!!document.querySelector('[data-script-id="${id}"]')`));
  await browser.click(dashboard, `[data-script-id="${id}"]`);
  await poll(() => inspect('document.querySelector("#detail-id").textContent'), value => value === id);
}
/** Answer one dialog raised by a real owned-page click. @param {string} selector Control. @param {boolean} accept Confirmation choice. @returns {Promise<void>} Dialog answered. */
async function confirmClick(selector, accept) {
  let answered = false;
  const stop = browser.cdp.subscribe(event => {
    if (event.sessionId === dashboard.sessionId && event.method === 'Page.javascriptDialogOpening') {
      browser.cdp.send('Page.handleJavaScriptDialog', { accept }, dashboard.sessionId).then(() => { answered = true; }).catch(() => {});
    }
  });
  try { await browser.click(dashboard, selector); await poll(() => answered); await idle(); } finally { stop(); }
}
/** Open the file-action menu with its real summary control. @returns {Promise<void>} Menu visible. */
async function openActions() { if (!await inspect('document.querySelector("#file-actions").open')) await browser.click(dashboard, '#file-actions-toggle'); }
/** Hold a real old periodic response across a real save and prove that it cannot regress the UI.
 * @param {string} returnId Original fixture to reselect afterward. @returns {Promise<boolean>} Save remains current and editable.
 * @throws {Error} If native requests, actual input, or the bounded periodic-response wait fails.
 */
async function staleOverviewAfterSave(returnId) {
  const oldSource = source('Delayed overview original', 'console.log("version one");');
  const fixture = (await manage('scripts.create', { source: oldSource, enabled: false })).script;
  try {
    await select(fixture.id);
    await inspect(`(()=>{
      const original=chrome.runtime.sendMessage,native=original.bind(chrome.runtime);
      const hold={original,armed:true,captured:false,released:false,snapshot:null,resume:null};
      hold.release=()=>{hold.released=true;hold.resume?.();};
      globalThis.__scriptmcpHeldOverview=hold;
      chrome.runtime.sendMessage=(...args)=>{
        const result=native(...args),message=args[0];
        if(!hold.armed||message?.type!=='scriptmcp:manage'||message.action!=='scripts.list'||message.params?.includeDeleted!==true)return result;
        hold.armed=false;
        return Promise.resolve(result).then(response=>{
          const script=response?.result?.scripts?.find(script=>script.id===${JSON.stringify(fixture.id)});
          hold.snapshot=script?{id:script.id,revision:script.revision,name:script.name}:null;hold.captured=true;
          if(hold.released)return response;
          return new Promise(resolve=>{hold.resume=()=>resolve(response);});
        });
      };
      return true;
    })()`);
    const captured = await poll(() => inspect('globalThis.__scriptmcpHeldOverview.captured?globalThis.__scriptmcpHeldOverview.snapshot:null'), Boolean, 9000, 'actual periodic rev1 response');
    const newSource = oldSource.replace('@name Delayed overview original', '@name Delayed overview saved').replace('"version one"', '"version two"');
    await replace(newSource); await browser.shortcut(dashboard, 's');
    const saved = await poll(() => manage('scripts.get', { id: fixture.id }), value => value.script.revision === 2 && value.script.source === newSource);
    await poll(() => editor(), value => value.readOnly); await idle();
    await inspect('globalThis.__scriptmcpHeldOverview.release();true');
    await inspect('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
    const ui = await inspect(`({conflict:!document.querySelector('#editor-conflict').hidden,name:document.querySelector('[data-script-id="${fixture.id}"] .script-item-name')?.textContent,title:document.querySelector('[data-script-id="${fixture.id}"]')?.title,revision:document.querySelector('#revision-label').textContent,canEdit:!document.querySelector('#edit-code').disabled})`);
    const document = await editor();
    report.measurements.delayedOverview = { captured, savedRevision: saved.script.revision, ...ui };
    if (captured.revision !== 1 || saved.script.revision !== 2 || saved.script.name !== 'Delayed overview saved' || document.value !== newSource || !document.readOnly || ui.conflict || ui.name !== saved.script.filename.split('/').at(-1) || !ui.title.startsWith('Delayed overview saved\n') || ui.revision !== 'Saved revision 2' || !ui.canEdit) return false;
    await browser.click(dashboard, '#edit-code'); await poll(() => editor(), value => !value.readOnly);
    const editable = (await editor()).value === newSource;
    await browser.click(dashboard, '#cancel-edit'); await poll(() => editor(), value => value.readOnly);
    return editable && (await manage('scripts.get', { id: fixture.id })).script.source === newSource;
  } finally {
    await inspect('(()=>{const hold=globalThis.__scriptmcpHeldOverview;if(hold){chrome.runtime.sendMessage=hold.original;hold.release();delete globalThis.__scriptmcpHeldOverview;}return true})()');
    const current = (await manage('scripts.get', { id: fixture.id })).script;
    const trashed = (await manage('scripts.delete', { id: fixture.id, expectedRevision: current.revision })).script;
    await manage('scripts.purge', { id: fixture.id, expectedRevision: trashed.revision });
    await select(returnId);
  }
}
/** Complete the suite with finite waits and actual editing interactions. @returns {Promise<void>} Populated report. @throws {Error} Prerequisite failure. */
async function suite() {
  const reservation = createServer();
  await new Promise((ok, bad) => { reservation.once('error', bad); reservation.listen(0, '127.0.0.1', ok); });
  const port = reservation.address().port; await new Promise(ok => reservation.close(ok));
  daemon = await startDaemon({ home: join(run, 'host'), port });
  const extension = join(run, 'extension');
  await cp(process.env.SCRIPTMCP_TEST_EXTENSION ? resolve(process.env.SCRIPTMCP_TEST_EXTENSION) : join(root, 'dist/extension'), extension, { recursive: true });
  await writeFile(join(extension, 'lib/host-config.js'), `export const HOST_PORT=${port}; export const DISCOVERY_URL='http://127.0.0.1:${port}/discovery';\n`);
  browser = await startBrowser({ extensionPath: extension, scratchRoot: run });
  report.measurements.chrome = browser.version.product; report.measurements.isolatedHostPort = port;
  await browser.enableUserScripts();
  dashboard = await browser.open(`chrome-extension://${browser.extensionId}/ui/dashboard.html#split`);
  await browser.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false }, dashboard.sessionId);
  await poll(() => manage('status'), state => state.bridge?.connected && state.bridge?.synchronized, 15000, 'isolated host connection');
  const base = source('CodeMirror feature fixture', 'function greet(name) {\n  const message = "needle_token " + name;\n  return { message, count: 42 };\n}\nconsole.log(greet("needle_token"));');
  const record = (await manage('scripts.create', { source: base, enabled: false })).script;
  await select(record.id); await poll(() => editor(), value => value?.value === base);
  verdict('savedSourceOpensReadOnlyUntilEditClicked', (await editor()).readOnly && await isCodeView() && await inspect('!document.querySelector("#edit-code").hidden'));
  await check('keyboardLibraryFocusSurvivesPeriodicRefresh', async () => {
    await browser.click(dashboard, '#script-search');
    await browser.key(dashboard, 'Tab'); await browser.key(dashboard, 'Tab'); await browser.key(dashboard, 'Tab');
    const before = await inspect('document.activeElement.dataset.scriptId');
    // Cross the real five-second refresh; do not focus the row through script.
    await delay(5400);
    const after = await inspect('document.activeElement.dataset.scriptId');
    await browser.key(dashboard, 'Tab');
    const toggle = await inspect('document.activeElement.dataset.toggleId');
    await browser.key(dashboard, 'Tab');
    return before === record.id && after === record.id && toggle === record.id && await inspect('document.activeElement.id === "import-script"');
  });
  await check('downloadMenuKeepsOcticonAndCurrentPaneLabel', async () => {
    await openActions();
    const sourceLabel = await inspect('!!document.querySelector("#download-draft .icon-download") && document.querySelector("#download-draft-label").textContent === "Download source"');
    await browser.key(dashboard, 'Escape'); await browser.click(dashboard, '#values-tab'); await openActions();
    const valuesLabel = await inspect('!!document.querySelector("#download-draft .icon-download") && document.querySelector("#download-draft-label").textContent === "Download values"');
    await browser.key(dashboard, 'Escape'); await browser.click(dashboard, '#source-tab');
    return sourceLabel && valuesLabel;
  });
  await browser.click(dashboard, '#edit-code'); await poll(() => editor(), value => !value.readOnly);
  await check('realEditableCodeMirrorWithLineNumbers', async () => inspect(`(()=>{const e=document.querySelector('#source-editor .cm-editor'),c=e.querySelector('.cm-content');return !e.classList.contains('github-code-view')&&c?.isContentEditable&&c.getAttribute('role')==='textbox'&&e.querySelectorAll('.cm-lineNumbers .cm-gutterElement').length>5&&getComputedStyle(e.querySelector('.cm-foldGutter')).display!=='none'})()`));
  await check('javascriptSyntaxUsesDistinctTokenColors', async () => {
    const colors = await inspect(`[...new Set([...document.querySelectorAll('#source-editor .cm-line span')].map(e=>getComputedStyle(e).color))]`);
    report.measurements.syntaxColors = colors; return colors.length >= 4 && (await editor()).language === 'javascript';
  });
  const draft = base + '// dirty buffer survives list refresh\n';
  await replace(draft); await browser.click(dashboard, '#refresh-library'); await idle();
  verdict('dirtySourceSurvivesLibraryRefresh', (await editor()).value === draft && /unsaved/i.test(await inspect('document.querySelector("#dirty-state").textContent')));
  await focusEditor(); await browser.shortcut(dashboard, 's');
  const saved = await poll(() => manage('scripts.get', { id: record.id }), value => value.script.source === draft);
  verdict('controlSSavesActualTypedSource', saved.script.revision === record.revision + 1);
  await poll(() => editor(), value => value.readOnly);
  await browser.click(dashboard, '#refresh-library'); await idle(); await delay(650);
  verdict('successfulSourceSaveReturnsToCodeView', (await editor()).readOnly && await isCodeView());

  await browser.click(dashboard, '#values-tab');
  verdict('savedValuesInitiallyReadOnly', (await editor('#values-editor')).readOnly);
  const valuesText = '{\n  "theme": "dark",\n  "__proto__": {"kept": true}\n}';
  await replace(valuesText, '#values-editor'); await browser.click(dashboard, '#refresh-library'); await idle();
  verdict('jsonLanguageAndDirtyValuesSurviveRefresh', (await editor('#values-editor')).language === 'json' && (await editor('#values-editor')).value === valuesText && await inspect('document.querySelector("#editor-language").textContent === "JSON"'));
  await focusEditor('#values-editor'); await browser.shortcut(dashboard, 's');
  const stored = await poll(() => manage('scripts.values.get', { id: record.id }), value => value.values.theme === 'dark');
  verdict('jsonKeyboardSavePersistsPrototypeNamedKey', Object.hasOwn(stored.values, '__proto__') && stored.values.__proto__.kept);
  await idle(); // The host write can precede completion of the editor refresh.
  await replace('{ "broken": }', '#values-editor');
  await check('jsonSyntaxErrorMarkedWithoutLosingDraft', async () => (await poll(() => editor('#values-editor'), value => value.diagnostics.length > 0)).value === '{ "broken": }');
  await browser.click(dashboard, '#save-editor'); await idle();
  verdict('invalidJsonSaveKeepsGoodStoredValues', (await manage('scripts.values.get', { id: record.id })).revision === stored.revision && (await editor('#values-editor')).value === '{ "broken": }');
  await confirmClick('#cancel-edit', true);
  verdict('cancelInvalidJsonClearsErrorAndRestoresSavedValues', (await editor('#values-editor')).readOnly && (await editor('#values-editor')).value === valuesText && await inspect('!document.querySelector("#notice").hidden && !document.querySelector("#notice").classList.contains("notice-error") && document.querySelector("#notice").textContent === "Stored value changes discarded."'));
  await browser.click(dashboard, '#source-tab');
  verdict('sourceAndJsonKeepIndependentDocuments', (await editor()).value === draft && (await editor()).language === 'javascript');

  const cancelDraft = draft + '// cancel should discard only this source draft\n';
  await replace(cancelDraft); await browser.click(dashboard, '#values-tab');
  await replace('{"otherPaneDraft": 91}', '#values-editor'); await browser.click(dashboard, '#source-tab');
  await confirmClick('#cancel-edit', false);
  verdict('rejectingCancelKeepsEditableDraft', (await editor()).value === cancelDraft && !(await editor()).readOnly);
  await confirmClick('#cancel-edit', true);
  verdict('confirmedCancelRestoresGoodSourceAndCodeView', (await editor()).value === draft && (await editor()).readOnly && (await manage('scripts.get', { id: record.id })).script.source === draft);
  await browser.click(dashboard, '#values-tab');
  verdict('sourceCancelPreservesOtherPaneDraftAndMode', (await editor('#values-editor')).value === '{"otherPaneDraft": 91}' && !(await editor('#values-editor')).readOnly);
  await confirmClick('#cancel-edit', true);
  verdict('valuesCancelRestoresGoodValuesWithoutSourceChange', (await editor('#values-editor')).readOnly && JSON.stringify(JSON.parse((await editor('#values-editor')).value)) === JSON.stringify(stored.values) && (await editor()).value === draft);
  await browser.click(dashboard, '#source-tab');

  await replace('GM_ge'); await browser.key(dashboard, ' ', { modifiers: 2, code: 'Space' });
  await check('gmCompletionVisibleAndInsertedByInput', async () => {
    const option = await poll(() => inspect(`(()=>{const e=[...document.querySelectorAll('.cm-tooltip-autocomplete [role=option]')].find(e=>e.querySelector('.cm-completionLabel')?.textContent==='GM_getValue');return e?.id})()`));
    // CodeMirror measures a new popup on a frame and guards keyboard acceptance
    // for 75 ms. Interact after that intentional settling window, as a user would.
    await delay(120);
    await browser.click(dashboard, `#${option}`); await browser.key(dashboard, 'Enter');
    return (await poll(() => editor(), value => value.value.includes('GM_getValue'))).value.includes('GM_getValue');
  });
  await browser.key(dashboard, 'Escape');
  await replace('const obj = { value: 1 };\n'); await browser.key(dashboard, 'Home', { modifiers: 2 });
  for (let step = 0; step < 13; step++) await browser.key(dashboard, 'ArrowRight');
  verdict('cursorFooterTracksRealKeyboardMovement', (await editor()).line === 1 && (await editor()).column === 14 && await inspect('document.querySelector("#editor-cursor").textContent === "Ln 1, Col 14"'));
  await check('matchingBracketsHighlightPair', () => poll(() => inspect('document.querySelectorAll("#source-editor .cm-matchingBracket").length'), value => value === 2));
  const foldText = 'function folded() {\n  const inside = 1;\n  return inside;\n}\n';
  await replace(foldText);
  await check('foldingHidesAndRestoresBodyWithoutChangingSource', async () => {
    await poll(() => inspect(`!!document.querySelector('#source-editor .cm-foldGutter [title="Fold line"]')`));
    await browser.click(dashboard, '#source-editor .cm-foldGutter [title="Fold line"]');
    await poll(() => inspect('!!document.querySelector("#source-editor .cm-foldPlaceholder")'));
    const unchanged = (await editor()).value === foldText;
    await browser.click(dashboard, '#source-editor .cm-foldPlaceholder');
    return unchanged && await inspect('!document.querySelector("#source-editor .cm-foldPlaceholder")');
  });
  await replace('const history = 1;\n'); await delay(650); await browser.key(dashboard, 'End', { modifiers: 2 });
  await browser.type(dashboard, '// undoable\n'); await browser.shortcut(dashboard, 'z');
  verdict('undoRevertsRealTypedChange', (await editor()).value === 'const history = 1;\n');
  await browser.shortcut(dashboard, 'y'); verdict('redoRestoresRealTypedChange', (await editor()).value === 'const history = 1;\n// undoable\n');
  await replace('const needle_token = "needle_token";\n'); await browser.shortcut(dashboard, 'f');
  await check('findReplaceChangesBothOccurrencesByInput', async () => {
    await poll(() => inspect('!!document.querySelector(".cm-search input[name=search]")'));
    await browser.click(dashboard, '.cm-search input[name=search]'); await browser.shortcut(dashboard, 'a'); await browser.type(dashboard, 'needle_token');
    await browser.click(dashboard, '.cm-search input[name=replace]'); await browser.type(dashboard, 'changed_token');
    await browser.click(dashboard, '.cm-search button[name=replaceAll]');
    return (await editor()).value === 'const changed_token = "changed_token";\n';
  });
  await browser.key(dashboard, 'Escape');
  await replace('const indented = true;\n'); await browser.key(dashboard, 'Home', { modifiers: 2 }); await browser.key(dashboard, 'Tab');
  verdict('tabIndentsWithoutLeavingEditor', /^ {2}const/.test((await editor()).value) && await inspect('document.activeElement.matches("#source-editor .cm-content")'));
  await browser.key(dashboard, 'Escape'); await browser.key(dashboard, 'Tab');
  verdict('escapeThenTabLeavesEditorAccessibly', !await inspect('document.activeElement.matches("#source-editor .cm-content")'));
  await replace('const broken = ;');
  await check('javascriptSyntaxDiagnosticIsVisible', async () => (await poll(() => editor(), value => value.diagnostics.length > 0)).diagnostics[0].severity === 'error');
  await replace(draft); await focusEditor(); await browser.shortcut(dashboard, 's'); await idle();
  await browser.click(dashboard, '#editor-find');
  verdict('findToolbarOpensRealSearchPanel', await inspect('!!document.querySelector(".cm-search input[name=search]")'));
  await browser.key(dashboard, 'Escape');
  const beforeWrap = await inspect('document.querySelector("#editor-wrap").getAttribute("aria-pressed")');
  await browser.click(dashboard, '#editor-wrap');
  verdict('wrapToolbarChangesLayoutNotSource', await inspect(`document.querySelector('#editor-wrap').getAttribute('aria-pressed')!=='${beforeWrap}'&&!!document.querySelector('#source-editor .cm-lineWrapping')===${beforeWrap==='false'}`) && (await editor()).value === draft);
  await browser.click(dashboard, '#editor-wrap');

  const stopDialog = browser.cdp.subscribe(event => {
    if (event.sessionId === dashboard.sessionId && event.method === 'Page.javascriptDialogOpening') browser.cdp.send('Page.handleJavaScriptDialog', { accept: true }, dashboard.sessionId).catch(() => {});
  });
  try { await openActions(); await browser.click(dashboard, '#delete-script'); await poll(() => manage('scripts.list', { includeDeleted: true }), value => value.scripts.find(script => script.id === record.id)?.deletedAt); }
  finally { stopDialog(); }
  await idle(); await browser.click(dashboard, '#show-trash'); await idle(); await select(record.id);
  await check('trashSourceIsReadOnlyUnderRealTyping', async () => {
    await poll(() => editor(), value => value.readOnly);
    const before = (await editor()).value; await focusEditor(); await browser.type(dashboard, 'SHOULD_NOT_INSERT');
    return (await editor()).value === before && await inspect('document.querySelector("#source-editor .cm-content").getAttribute("contenteditable")==="false"');
  });
  await openActions(); await browser.click(dashboard, '#restore-script'); await idle(); await browser.click(dashboard, '#edit-code'); await poll(() => editor(), value => !value.readOnly);
  verdict('restoreMakesSourceEditableAgain', await inspect('document.querySelector("#source-editor .cm-content").isContentEditable'));
  await browser.click(dashboard, '#new-script'); await poll(() => editor(), value => !value.readOnly);
  verdict('newScriptStartsDirectlyInEditableMode', await inspect('document.querySelector("#source-editor .cm-content").isContentEditable'));
  await replace(source('Never-created draft', 'void 0;')); await confirmClick('#cancel-edit', true);
  verdict('cancelNewDraftDoesNotCreateScript', await inspect('document.querySelector("#editor-content").hidden') && !(await manage('scripts.list')).scripts.some(script => script.name === 'Never-created draft'));
  await check('stalePeriodicOverviewCannotRegressCompletedSave', () => staleOverviewAfterSave(record.id));

  const large = source('Large editor fixture', Array.from({ length: 3600 }, (_, index) => `// ${String(index).padStart(4, '0')} own deterministic editor fixture ${'x'.repeat(24)}`).join('\n'));
  report.measurements.largeSourceBytes = Buffer.byteLength(large);
  const largeRecord = (await manage('scripts.create', { source: large, enabled: false })).script;
  const loadStart = Date.now(); await select(largeRecord.id); await poll(() => editor(), value => value.value === large);
  report.measurements.largeLoadMs = Date.now() - loadStart;
  const renderedLines = await inspect('document.querySelectorAll("#source-editor .cm-line").length');
  report.measurements.largeRenderedLines = renderedLines;
  verdict('largeDocumentLoadsWithVirtualizedLines', report.measurements.largeSourceBytes >= 200000 && report.measurements.largeLoadMs < 5000 && renderedLines < 300);
  await browser.click(dashboard, '#edit-code'); await poll(() => editor(), value => !value.readOnly);
  await focusEditor(); await browser.key(dashboard, 'End', { modifiers: 2 });
  const editStart = Date.now(); await browser.type(dashboard, '// large edit\n'); await poll(() => editor(), value => value.value === large + '// large edit\n');
  report.measurements.largeEditMs = Date.now() - editStart;
  verdict('largeDocumentRealInputRemainsResponsive', report.measurements.largeEditMs < 1000);
  await browser.shortcut(dashboard, 's'); await poll(() => manage('scripts.get', { id: largeRecord.id }), value => value.script.source.endsWith('// large edit\n'));
  await select(record.id);
  const palette = await inspect(`(()=>{const color=selector=>{let e=document.querySelector(selector),c;do{c=getComputedStyle(e).backgroundColor;e=e.parentElement}while(e&&c==='rgba(0, 0, 0, 0)');return c};return Object.fromEntries([['page','body'],['header','#bar'],['panel','.file-heading'],['code','.cm-editor']].map(([name,selector])=>[name,color(selector)]))})()`);
  const paletteTokens = await inspect(`Object.fromEntries(['--bg','--header','--panel'].map(token=>[token,getComputedStyle(document.body).getPropertyValue(token).trim()]))`);
  /** Convert a package color token to Chrome's computed RGB spelling. @param {string} value CSS token. @returns {string} Computed-style spelling. */
  const rgb = value => /^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(value) ? `${value.length===9?'rgba':'rgb'}(${[1,3,5].map(index=>parseInt(value.slice(index,index+2),16)).join(', ')}${value.length===9?', '+Math.round(parseInt(value.slice(7),16)/255*100)/100:''})` : value;
  report.measurements.palette = palette;
  report.measurements.paletteTokens = paletteTokens;
  verdict('workspacePaletteApplied', palette.page === rgb(paletteTokens['--bg']) && palette.header === rgb(paletteTokens['--header']) && palette.panel === rgb(paletteTokens['--panel']) && palette.code === rgb(paletteTokens['--bg']));
  await check('desktopSidebarAndEditorFitViewport', () => inspect(`(()=>{const l=document.querySelector('.library').getBoundingClientRect(),e=document.querySelector('.editor-panel').getBoundingClientRect();return l.right<=e.left&&e.right<=innerWidth&&document.documentElement.scrollWidth<=innerWidth})()`));
  await browser.screenshot(dashboard, join(run, 'dashboard-1440.png'));
  await browser.cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false }, dashboard.sessionId);
  await delay(100);
  await check('narrowLayoutStacksWithoutPageHorizontalOverflow', () => inspect(`(()=>{const l=document.querySelector('.library').getBoundingClientRect(),e=document.querySelector('.editor-panel').getBoundingClientRect();return l.bottom<=e.top&&e.width<=innerWidth&&document.documentElement.scrollWidth<=innerWidth+1})()`));
  await check('narrowEditorToolbarControlsRemainInsideViewport', async () => {
    const viewFits = await inspect(`['#edit-code','#editor-find','#editor-wrap','#values-tab'].every(s=>{const r=document.querySelector(s).getBoundingClientRect();return r.width>0&&r.left>=0&&r.right<=innerWidth})`);
    await browser.click(dashboard, '#edit-code'); await poll(() => editor(), value => !value.readOnly);
    const editFits = await inspect(`['#save-editor','#cancel-edit','#editor-find','#editor-wrap','#values-tab'].every(s=>{const r=document.querySelector(s).getBoundingClientRect();return r.width>0&&r.left>=0&&r.right<=innerWidth})`);
    await browser.click(dashboard, '#cancel-edit'); await poll(() => editor(), value => value.readOnly);
    return viewFits && editFits;
  });
  await check('narrowValidationErrorScrollsIntoViewAndKeepsDraft', async () => {
    await browser.click(dashboard, '#values-tab'); await replace('{ "narrow": }', '#values-editor');
    // Scroll the page margin, not CodeMirror's internal scroller, as a user would.
    await browser.cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 3, y: 400, deltaX: 0, deltaY: 1000 }, dashboard.sessionId);
    await delay(100); await browser.click(dashboard, '#save-editor'); await idle();
    const visible = await inspect('(()=>{const n=document.querySelector("#notice"),r=n.getBoundingClientRect();return !n.hidden&&n.classList.contains("notice-error")&&r.top>=0&&r.bottom<=innerHeight&&document.activeElement!==n})()');
    const kept = (await editor('#values-editor')).value === '{ "narrow": }';
    await confirmClick('#cancel-edit', true); await browser.click(dashboard, '#source-tab');
    return visible && kept;
  });
  await browser.screenshot(dashboard, join(run, 'dashboard-390.png'));
  await inspect('document.querySelector("#source-editor").scrollIntoView({block:"center"});new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
  const narrowEditor = await browser.cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }, dashboard.sessionId);
  await writeFile(join(run, 'editor-390.png'), Buffer.from(narrowEditor.data, 'base64'));
  const popup = await browser.open(`chrome-extension://${browser.extensionId}/ui/popup.html`);
  await browser.cdp.send('Emulation.setDeviceMetricsOverride', { width: 380, height: 650, deviceScaleFactor: 1, mobile: false }, popup.sessionId);
  await poll(() => inspect('document.querySelector("#popup-mcp-state")?.textContent', popup), value => value && !/Checking/.test(value));
  await check('popupUsesDarkPaletteAndFitsNarrowViewport', () => inspect(`getComputedStyle(document.body).backgroundColor==='rgb(13, 17, 23)'&&document.documentElement.scrollWidth<=innerWidth`, popup));
  await browser.screenshot(popup, join(run, 'popup-380.png'));
}

try { await Promise.race([suite(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Editor browser suite exceeded 180 seconds')), 180000); })]); }
catch (error) { report.errors.push({ name: 'suite', detail: String(error.stack || error) }); }
finally {
  clearTimeout(timer);
  if (browser && dashboard && report.errors.length) await browser.screenshot(dashboard, join(run, 'failure.png')).catch(() => {});
  if (browser) try { report.cleanup = await browser.close(); } catch (error) { report.errors.push({ name: 'cleanup', detail: String(error) }); }
  if (daemon) await daemon.close();
  report.measurements.elapsedMs = Date.now() - started;
  report.pass = !report.errors.length && Object.keys(report.verdicts).length >= 44 && Object.values(report.verdicts).every(Boolean) && report.cleanup.browserExited && report.cleanup.profileRemoved;
  await writeFile(join(run, 'result.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2)); process.exitCode = report.pass ? 0 : 1;
}
