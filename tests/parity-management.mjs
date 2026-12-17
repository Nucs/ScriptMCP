/** Same saved-file/editor workflow in each browser; all records live in the private shared host. */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { poll } from './browser-support.mjs';

const source = (name, body) => ['// ==UserScript==', '// @name ' + name, '// @namespace parity-management', '// @match http://127.0.0.1/ui/*', '// @grant none', '// ==/UserScript==', body, ''].join('\n');
const project = script => ({ source: script.source, values: script.values, filename: script.filename, enabled: script.enabled, trashed: Boolean(script.deletedAt) });

/** Read all profile replicas, after their acknowledged durable generation. */
async function both(env, read) { await env.settle(); const result = {}; for (const b of env.browsers) result[b.name] = await read(b); return result; }
/** Native dialogs are answered only for the owned dashboard and explicit test action. */
async function confirmedClick(b, selector) {
  if (b.name === 'chrome') {
    let answered = false;
    const stop = b.raw.cdp.subscribe(event => {
      if (event.sessionId === b.dashboard.sessionId && event.method === 'Page.javascriptDialogOpening')
        b.raw.cdp.send('Page.handleJavaScriptDialog', { accept: true }, b.dashboard.sessionId).then(() => { answered = true; }).catch(() => {});
    });
    try { await b.click(b.dashboard, selector); await poll(() => answered, Boolean, 5000, 'owned confirmation'); }
    finally { stop(); }
  } else { await b.click(b.dashboard, selector); await b.acceptDialog(b.dashboard); }
}
/** Observe the small visible CodeMirror fixture; Firefox WebDriver imports have a separate module registry. */
function editor(b) {
  return b.evaluate(b.dashboard, '(()=>{const c=document.querySelector("#source-editor .cm-content");return c?{value:[...c.querySelectorAll(".cm-line")].map(line=>line.textContent).join("\\n"),readOnly:c.getAttribute("contenteditable")!=="true"}:null})()');
}
const idle = b => poll(() => b.evaluate(b.dashboard, '!document.querySelector("#refresh-library").disabled'), Boolean, 15000, b.name + ' editor idle');
async function click(b, selector) { await b.click(b.dashboard, selector); await idle(b); }
async function replace(b, text) {
  if ((await editor(b)).readOnly) await click(b, '#edit-code');
  await b.click(b.dashboard, '#source-editor .cm-content');
  await b.shortcut(b.dashboard, 'a'); await b.type(b.dashboard, '#source-editor .cm-content', text);
  await poll(() => editor(b), value => value?.value === text, 10000, b.name + ' real editor input');
}

/** Compare management contracts, actual editor actions, durability and shared global MCP policy. */
export async function runManagementParity(env, check, compare) {
  const [chrome, firefox] = env.browsers, original = source('Parity saved file', 'void "Ω original";');
  const created = (await chrome.manage('scripts.create', { source: original, filename: 'parity/Exact name Ω.js', enabled: false })).script;
  const id = created.id;
  await firefox.manage('scripts.values.set', { id, values: { keep: 'shared', number: 7 }, expectedRevision: 0 });
  let expected = { source: original, filename: 'parity/Exact name Ω.js', values: { keep: 'shared', number: 7 }, enabled: false, trashed: false };
  compare('management.exactSourceFilenameValues', await both(env, async b => project((await b.manage('scripts.get', { id })).script)), expected);
  check('management.diskSourceIsExact', await readFile(join(env.home, 'scripts', expected.filename), 'utf8') === original);
  const updated = original.replace('original', 'updated');
  await firefox.manage('scripts.update', { id, source: updated, expectedRevision: created.revision });
  expected = { ...expected, source: updated };
  compare('management.firefoxWriteReplicates', await both(env, async b => project((await b.manage('scripts.get', { id })).script)), expected);
  compare('management.sameStaleRevisionError', await both(env, async b => {
    try { await b.manage('scripts.update', { id, source: original, expectedRevision: created.revision }); return 'accepted'; }
    catch (error) { return error.code; }
  }), 'CONFLICT');
  let saved = (await chrome.manage('scripts.get', { id })).script;
  await chrome.manage('scripts.rename', { id, filename: 'parity/Renamed Ω.js', expectedRevision: saved.revision });
  expected.filename = 'parity/Renamed Ω.js';
  compare('management.renameSameIdentityAndContents', await both(env, async b => {
    const record = (await b.manage('scripts.get', { id })).script; return { identityKept: record.id === id, ...project(record) };
  }), { identityKept: true, ...expected });
  saved = (await firefox.manage('scripts.get', { id })).script;
  await firefox.manage('scripts.delete', { id, expectedRevision: saved.revision }); expected.trashed = true;
  compare('management.trashPreservesSourceAndValues', await both(env, async b => project((await b.manage('scripts.get', { id })).script)), expected);
  saved = (await chrome.manage('scripts.get', { id })).script;
  await chrome.manage('scripts.restore', { id, expectedRevision: saved.revision }); expected.trashed = false;
  compare('management.restoreSameSavedFile', await both(env, async b => project((await b.manage('scripts.get', { id })).script)), expected);
  const backup = result => ({ format: result.format, version: result.version, scripts: result.scripts.sort((a, b) => a.filename.localeCompare(b.filename)) });
  compare('management.backupMatchesHostAuthority', await both(env, async b => backup(await b.manage('scripts.export', { includeDeleted: true }))), backup(await env.host.request('scripts.export', { includeDeleted: true })));

  const base = source('Parity editor', 'void 101;'), changed = base.replace('101', '202');
  const editId = (await chrome.manage('scripts.create', { source: base, filename: 'parity/Editor.js', enabled: false })).script.id;
  await chrome.manage('scripts.values.set', { id: editId, values: { keep: 'history' }, expectedRevision: 0 });
  const ui = {};
  for (const b of env.browsers) {
    const viewport = await b.setViewport(b.dashboard, 1440, 900);
    await env.settle();
    await click(b, '#split-view');
    await click(b, '#refresh-library'); await click(b, `[data-script-id="${editId}"]`);
    const start = await editor(b), firstCommit = (await b.manage('history.list', { id: editId })).entries[0].commit;
    const colors = await b.evaluate(b.dashboard, '({background:getComputedStyle(document.body).backgroundColor,overflow:document.documentElement.scrollWidth>innerWidth,button:Math.round(document.querySelector("#edit-code").getBoundingClientRect().height)})');
    await replace(b, changed); await b.screenshot(b.dashboard, join(env.run, 'ui-' + b.name + '-editor.png')); await click(b, '#save-editor'); await env.settle();
    const save = (await b.manage('scripts.get', { id: editId })).script, savedReadOnly = (await editor(b)).readOnly;
    await click(b, '#file-actions-toggle'); await click(b, '#show-history'); await click(b, `[data-commit="${firstCommit}"]`);
    const diff = await b.evaluate(b.dashboard, 'document.querySelector("#history-diff").textContent');
    await b.screenshot(b.dashboard, join(env.run, 'ui-' + b.name + '-history.png'));
    await confirmedClick(b, '#history-restore'); await idle(b); await env.settle();
    const restored = (await b.manage('scripts.get', { id: editId })).script;
    if (await b.evaluate(b.dashboard, 'document.querySelector("#history-dialog").open')) await click(b, '#history-close');
    const draft = base + '// recover me\n'; await replace(b, draft);
    await poll(() => b.evaluate(b.dashboard, 'document.querySelector("#recovery-state").textContent'), value => value === 'Recovery saved locally', 10000, b.name + ' draft persistence');
    await b.closeTab(b.dashboard); b.dashboard = await b.open(b.origin + '/ui/dashboard.html#split');
    await b.setViewport(b.dashboard, 1440, 900);
    await poll(() => b.evaluate(b.dashboard, '!document.querySelector("#recovery-panel").hidden'), Boolean, 10000, b.name + ' recovery available');
    await click(b, '#recover-draft'); const recovered = await editor(b);
    await b.screenshot(b.dashboard, join(env.run, 'ui-' + b.name + '-recovery.png'));
    ui[b.name] = { viewport, initialReadOnly: start.readOnly && start.value === base, savedExact: save.source === changed, savedReadOnly,
      valuesKept: save.values.keep === 'history' && restored.values.keep === 'history', diffCorrect: diff.includes('-void 101;') && diff.includes('+void 202;'),
      restoredExact: restored.source === base && restored.revision > save.revision, recoveredExact: recovered.value === draft,
      draftDidNotSave: (await b.manage('scripts.get', { id: editId })).script.source === base, dark: colors.background === 'rgb(13, 16, 22)', noOverflow: !colors.overflow, compactButton: colors.button === 28 };
    await confirmedClick(b, '#cancel-edit'); await idle(b);
  }
  compare('ui.sameEditorHistoryRecoveryWorkflow', ui, { viewport: { width: 1440, height: 900 }, initialReadOnly: true, savedExact: true, savedReadOnly: true, valuesKept: true, diffCorrect: true, restoredExact: true, recoveredExact: true, draftDidNotSave: true, dark: true, noOverflow: true, compactButton: true });

  // The actual icon menu owns the shared switch; public MCP must refuse while both own UIs still work.
  await firefox.click(firefox.control, '#popup-mcp-toggle');
  await poll(() => env.host.status().enabled, value => value === false);
  let blocked; try { await env.host.request('scripts.list'); blocked = false; } catch (error) { blocked = error.code === 'MCP_DISABLED'; }
  check('host.mcpOffRefusesPublicManagement', blocked);
  compare('host.mcpOffKeepsBothUiAndEngineReady', await both(env, async b => { const state = await b.manage('status'); return { enabled: state.bridge.enabled, connected: state.bridge.connected, engine: state.engine.available && state.engine.synchronized }; }), { enabled: false, connected: true, engine: true });
  const permissionState = await readFile(join(env.home, 'library-state.json'));
  await firefox.evaluate(firefox.control, 'browser.permissions.remove({permissions:["userScripts"]})');
  await poll(() => env.host.status().profiles.find(p => p.browser === 'firefox'), p => Boolean(p?.syncError), 15000, 'host observes Firefox permission removal');
  check('permissions.hostRecordsRevocationWithoutLibraryMutation', permissionState.equals(await readFile(join(env.home, 'library-state.json'))) && (await chrome.manage('status')).engine.available && !env.host.status().enabled);
  await firefox.reload(firefox.dashboard);
  await poll(() => firefox.evaluate(firefox.dashboard, '!document.querySelector("#open-extension-settings").hidden&&!document.querySelector("#engine-onboarding").hidden'), Boolean, 10000, 'Firefox regrant control visible');
  await firefox.raw.enableUserScripts(firefox.dashboard);
  await env.settle();
  check('permissions.regrantAcknowledgedByHostWithoutLibraryMutation', permissionState.equals(await readFile(join(env.home, 'library-state.json'))) && env.host.status().profiles.every(p => !p.syncError) && !env.host.status().enabled);
  const before = await readFile(join(env.home, 'library-state.json'));
  const previousProfiles = env.host.status().profiles.map(p => p.browser + ':' + p.profileId).sort();
  await env.restartHost();
  check('host.restartKeepsLibraryAndProfileIdentities', before.equals(await readFile(join(env.home, 'library-state.json'))) && JSON.stringify(previousProfiles) === JSON.stringify(env.host.status().profiles.map(p => p.browser + ':' + p.profileId).sort()));
  compare('host.automaticReconnectAndPersistedMcpOff', await both(env, async b => { const s = await b.manage('status'); return { connected: s.bridge.connected, synchronized: s.bridge.synchronized, enabled: s.bridge.enabled }; }), { connected: true, synchronized: true, enabled: false });
  await poll(() => chrome.evaluate(chrome.control, '(()=>{const button=document.querySelector("#popup-mcp-toggle");return !button.disabled&&button.getAttribute("aria-checked")==="false";})()'), Boolean, 15000, 'Chrome popup displays available Off state after reconnect');
  await chrome.click(chrome.control, '#popup-mcp-toggle'); await poll(() => env.host.status().enabled, Boolean);
  compare('host.chromeToggleEnablesBothProfiles', await both(env, async b => (await b.manage('status')).bridge.enabled), true);
}
