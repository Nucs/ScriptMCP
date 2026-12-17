/**
 * ScriptMCP dashboard: local library management without executing editor contents.
 * All persistence goes through the worker's management contract. Failed or stale saves
 * preserve both buffers; only an explicit reload discards them.
 */
import { createEditor } from '../vendor/code-editor.js';
import { createWorkspace } from './workspace.js';
import { renderComparison } from './comparison.js';
import { DraftRecovery } from './drafts.js';
import { reviewBackup, backupSelection } from './backup-review.js';
import { urlMatches } from '../lib/metadata.js';
import { extensionApi as chrome, isFirefox, requestUserScriptsPermission } from '../lib/platform.js';

const NEW_SOURCE = `// ==UserScript==
// @name         New userscript
// @namespace    https://scriptmcp.local/user
// @version      0.1.0
// @description  Describe what this script changes.
// @match        https://example.com/*
// @grant        none
// @run-at       document-start
// @noframes
// ==/UserScript==

(() => {
    'use strict';

    // Your code goes here.
})();
`;

const state = {
  scripts: [],
  collection: 'library',
  pane: 'source',
  draft: null,
  busy: false,
  conflict: false,
  status: null,
  lockEditor: false,
  installing: false,
  recoveryEntries: [],
  history: null,
  rename: null,
  backup: null,
  problems: '',
  libraryKey: null,
};
const editors = {};
const workspace = createWorkspace({
  state, editors, manage, runTask, selectScript, refreshOverview, refreshRecovery, toggleMcp,
  dirty, editCode, openHistory, openSettingsPanel, announce, toggleRow, installDraft, renderLibrary,
  exportBackup, importBackup, download,
  startDraft(name,site) {
    const source = NEW_SOURCE.replace('New userscript', () => name).replace('https://example.com/*', () => site);
    newDraft(source,name,name+'.js',false);
  },
  copyDraft(name,source) { newDraft(source,name,name+'.js',false); },
});
let overviewRequest = 0;
let recoveryStore, recoveryTimer;

/** Snapshot both independent editor buffers and their loaded revisions. @returns {object|null} Recovery-only data. */
function recoverySnapshot() {
  const draft = state.draft;
  return draft ? { draftId: draft.recoveryId, scriptId: draft.id, name: draft.meta.name || 'New script', enabled: draft.meta.enabled,
    source: editors.source.getValue(), values: editors.values.getValue(), sourceBase: draft.sourceBase, valuesBase: draft.valuesBase,
    sourceRevision: draft.meta.revision || 0, sourceHash: draft.meta.sourceHash || null, valuesRevision: draft.valuesRevision, pane: state.pane,
    filename: draft.filename } : null;
}

/** Persist the current buffers only after real edits; clean panes remove only their own recovery record. @returns {Promise<void>} Durable recovery outcome. */
async function persistDraft() {
  clearTimeout(recoveryTimer); recoveryTimer = null;
  if (!recoveryStore || !state.draft || state.installing) return;
  const draft = state.draft, snapshot = recoverySnapshot();
  if (!dirty().any) {
    if (draft.recoveryWritten) { await recoveryStore.remove(draft.recoveryId); draft.recoveryWritten = false; }
    ui('recovery-state').textContent = ''; await refreshRecovery(); return;
  }
  draft.recoveryWritten = true;
  await recoveryStore.save(snapshot);
  if (state.draft === draft && editors.source.getValue() === snapshot.source && editors.values.getValue() === snapshot.values && draft.filename === snapshot.filename) ui('recovery-state').textContent = 'Recovery saved locally';
}

/** Coalesce nearby keystrokes; the label changes to saved only after storage acknowledges. @returns {void} */
function queueDraftSave() {
  if (!recoveryStore || !state.draft || state.installing) return;
  clearTimeout(recoveryTimer);
  ui('recovery-state').textContent = dirty().any ? 'Saving recovery…' : '';
  recoveryTimer = setTimeout(() => persistDraft().catch(error => { ui('recovery-state').textContent = 'Recovery failed'; announce('Draft recovery: ' + error.message, true); }), 150);
}

/** Refresh the explicit recovery picker without automatically replacing an editor. @returns {Promise<void>} Picker updated. */
async function refreshRecovery() {
  if (!recoveryStore) return;
  state.recoveryEntries = (await recoveryStore.list()).filter(entry => !(entry.owner === recoveryStore.owner && entry.draftId === state.draft?.recoveryId));
  const select = ui('recovery-select'), previous = select.value;
  select.replaceChildren(...state.recoveryEntries.map(entry => { const option = element('option', '', `${entry.name} · ${dateLabel(entry.savedAt)}`); option.value = entry.key; return option; }));
  if (state.recoveryEntries.some(entry => entry.key === previous)) select.value = previous;
  ui('recovery-panel').hidden = !state.recoveryEntries.length;
  ui('recovery-count').textContent = String(state.recoveryEntries.length);
  workspace.refresh();
}

/** Recover an unsaved source/value pair and preserve its original optimistic-concurrency bases. @returns {Promise<void>} Recovered draft, never an implicit save. */
async function recoverDraft() {
  const entry = state.recoveryEntries.find(value => value.key === ui('recovery-select').value);
  if (!entry || !canDiscard()) return;
  let saved = null;
  if (entry.scriptId) {
    try { saved = (await manage('scripts.get', { id: entry.scriptId })).script; }
    catch (error) { if (!/not.found|unknown.script/i.test(error.code + ' ' + error.message)) throw error; }
  }
  if (saved?.deletedAt) throw new Error('Restore this script from Trash before recovering its draft. The recovery copy is still saved.');
  installDraft(saved || { name: entry.name, source: entry.sourceBase, values: {}, enabled: entry.enabled, filename: entry.filename || 'new-script.js' });
  const draft = state.draft;
  state.installing = true;
  try {
    // A duplicated tab can inherit sessionStorage. Recover into a fresh key so
    // two live editors never take ownership of the same durable recovery slot.
    draft.recoveryId = crypto.randomUUID();
    draft.sourceBase = entry.sourceBase; draft.sourceDisplayBase = displaySource(entry.sourceBase); draft.sourceNewline = entry.sourceBase.includes('\r\n') ? '\r\n' : '\n';
    draft.valuesBase = entry.valuesBase; draft.valuesRevision = entry.valuesRevision;
    if (saved) draft.meta = { ...draft.meta, revision: entry.sourceRevision, sourceHash: entry.sourceHash };
    editors.source.setValue(entry.source); editors.values.setValue(entry.values);
    draft.editing = { source: !saved || entry.source !== displaySource(entry.sourceBase), values: Boolean(saved) && entry.values !== entry.valuesBase };
    state.pane = saved && entry.pane === 'values' ? 'values' : 'source';
    state.conflict = Boolean(saved && (saved.revision !== entry.sourceRevision || saved.valuesRevision !== entry.valuesRevision));
  } finally { state.installing = false; }
  workspace.editor(); renderControls(); activeEditor().requestMeasure();
  await persistDraft();
  if (recoveryStore.key(draft.recoveryId) !== entry.key) await recoveryStore.discard(entry);
  await refreshRecovery();
  announce(state.conflict ? 'Draft recovered. The saved script changed; download your recovered draft before reloading the latest version.' : 'Draft recovered locally. Review it, then Save when ready.', state.conflict);
}

/** Delete only the reviewed recovery snapshot, guarding another editor's newer write. @returns {Promise<void>} Picker updated. */
async function discardRecovery() {
  const entry = state.recoveryEntries.find(value => value.key === ui('recovery-select').value);
  if (!entry || !window.confirm(`Discard the recovery copy of “${entry.name}”? Saved script files are unchanged.`)) return;
  const removed = await recoveryStore.discard(entry); await refreshRecovery();
  announce(removed ? 'Recovery copy discarded.' : 'That recovery copy changed in another editor. Review the newer copy before discarding.', !removed);
}

/** Read source history without changing drafts. @returns {Promise<void>} Modal and commit picker. */
async function openHistory() {
  if (!state.draft?.id) return;
  const id = state.draft.id; state.history = { id, selected: null };
  ui('history-title').textContent = 'Source history · ' + state.draft.meta.name;
  ui('history-status').textContent = 'Reading local Git history…'; ui('history-diff').replaceChildren(); ui('history-source').textContent = '';
  ui('history-restore').disabled = true; ui('history-list').replaceChildren();
  if (!ui('history-dialog').open) ui('history-dialog').showModal();
  const result = await manage('history.list', { id, limit: 50 });
  ui('history-status').textContent = result.repo + ' · source and referenced files · no remote';
  ui('history-list').replaceChildren(...result.entries.map(entry => {
    const button = element('button', 'SideNav-item history-entry', `${entry.commit.slice(0, 8)} · ${dateLabel(entry.timestamp)}`);
    button.type = 'button'; button.title = entry.message; button.dataset.commit = entry.commit;
    button.addEventListener('click', () => runTask(() => selectHistory(entry.commit)));
    return button;
  }));
  if (result.entries.length) await selectHistory(result.entries[0].commit);
  else ui('history-status').textContent = 'No saved source history yet. Git must be installed on the shared host.';
}

/** Preview exact historical source and Git's diff to the saved current source. @param {string} commit Commit SHA. @returns {Promise<void>} Preview ready. */
async function selectHistory(commit) {
  const session = state.history; if (!session) return;
  ui('history-restore').disabled = true;
  const [version, comparison] = await Promise.all([manage('history.get', { id: session.id, commit }), manage('history.diff', { id: session.id, commit })]);
  if (state.history !== session) return;
  session.selected = version; session.currentRevision = comparison.currentRevision;
  ui('history-source').textContent = version.source;
  ui('history-diff').replaceChildren(...(comparison.diff || 'No source differences from the current saved version.').split('\n').map(line => element('div', 'diff-line' + (line.startsWith('+') ? ' diff-added' : line.startsWith('-') ? ' diff-removed' : line.startsWith('@@') ? ' diff-hunk' : ''), line || ' ')));
  ui('history-restore').disabled = dirty().source || Boolean(state.draft?.meta.deletedAt) || version.sourceHash === comparison.currentSourceHash;
  if (dirty().source) ui('history-status').textContent = 'Save or discard your source draft before restoring a version.';
  for (const button of ui('history-list').children) button.setAttribute('aria-current', String(button.dataset.commit === commit));
}

/** Restore source through a normal revision-checked save; history is never reset and stored values stay untouched. @returns {Promise<void>} New saved revision. */
async function restoreHistory() {
  const history = state.history, draft = state.draft;
  if (!history?.selected || !draft || draft.id !== history.id || dirty().source) return;
  if (!window.confirm(`Restore entry source from ${history.selected.commit.slice(0, 8)}? This creates a new saved version using current shared files. Stored values are kept.${dirty().source ? ' Your unsaved source draft will be discarded.' : ''}`)) return;
  const result = await manage('history.restore', { id: draft.id, commit: history.selected.commit, expectedRevision: history.currentRevision });
  draft.meta = { ...draft.meta, ...result.script }; draft.sourceBase = result.script.source; draft.sourceDisplayBase = displaySource(result.script.source); draft.sourceNewline = result.script.source.includes('\r\n') ? '\r\n' : '\n';
  draft.editing.source = false; editors.source.setValue(result.script.source);
  state.conflict = false; ui('history-dialog').close(); state.history = null;
  await refreshOverview(); await persistDraft();
  announce(result.history?.error ? 'Source restored, but Git history needs attention: ' + result.history.error : 'Historical source restored as a new saved version.', Boolean(result.history?.error));
}

/** Read the active editor adapter. @returns {object} Persistent adapter. */
function activeEditor() { return editors[state.pane]; }

/** Update cursor status without replacing editor contents or history. @param {string} pane Editor pane. @param {object} position Cursor/language/wrap state. @returns {void} */
function renderPosition(pane, position) {
  if (pane !== state.pane) return;
  ui('editor-cursor').textContent = `Ln ${position.line}, Col ${position.column}`;
  ui('editor-language').textContent = position.language;
  ui('editor-wrap').setAttribute('aria-pressed', String(position.wrapped));
}

/** Show an editor and remeasure its previously hidden document. @param {'source'|'values'} pane Pane. @returns {void} */
function selectPane(pane) { ui('file-actions').open = false; state.pane = pane; renderControls(); activeEditor().requestMeasure(); }

/** Enter the current pane's editor without disturbing the other draft. @returns {void} */
function editCode() {
  if (!state.draft || state.draft.meta.deletedAt || state.conflict) return;
  state.draft.editing[state.pane] = true;
  renderControls(); activeEditor().requestMeasure(); activeEditor().focus();
}

/** Discard only this pane after confirmation; new unsaved scripts close without creating a record. @returns {void} */
function cancelEdit() {
  const draft = state.draft, pane = state.pane;
  if (!draft || !draft.editing[pane]) return;
  const unsaved = dirty()[pane];
  if (unsaved && !window.confirm(`Discard your unsaved ${pane === 'source' ? 'source' : 'stored-value'} changes? The other editor draft will be kept.`)) return;
  if (!draft.id) { installDraft(null); workspace.home(); announce('New script discarded.'); setTimeout(() => ui('new-script').focus(), 0); return; }
  draft.editing[pane] = false;
  editors[pane].setValue(pane === 'source' ? draft.sourceDisplayBase : draft.valuesBase);
  announce(unsaved ? `${pane === 'source' ? 'Source' : 'Stored value'} changes discarded.` : `Showing saved ${pane === 'source' ? 'source' : 'stored values'}.`);
  renderControls(); setTimeout(() => ui('edit-code').focus({ preventScroll: true }), 0);
  queueDraftSave();
}

/** Use only the actual host filename; metadata names remain the fallback for unsaved/imported drafts. @param {object} script Metadata. @returns {string} Display title. */
function fileName(script) { return script.filename || (typeof script.filePath === 'string' ? script.filePath.split(/[\\/]/).filter(Boolean).at(-1) || script.name : script.name || 'New userscript'); }

/** Show the current saved filename without replacing either editor buffer. @returns {void} */
function openRename() {
  const draft = state.draft;
  if (!draft?.id || draft.meta.deletedAt || state.conflict) return;
  state.rename = { draft, id: draft.id };
  ui('rename-filename').value = fileName(draft.meta);
  ui('rename-error').textContent = ''; ui('rename-error').hidden = true;
  ui('rename-dialog').showModal();
  setTimeout(() => { if (state.rename?.draft === draft) { ui('rename-filename').focus(); ui('rename-filename').select(); } }, 0);
}

/** Rename only the saved file; source/value buffers, baselines and undo history stay intact. @returns {Promise<void>} Updated path and source revision. */
async function renameFile() {
  const session = state.rename, draft = state.draft;
  if (!session || session.draft !== draft || state.conflict) return;
  const filename = ui('rename-filename').value;
  try {
    const result = await manage('scripts.rename', { id: session.id, filename, expectedRevision: draft.meta.revision });
    draft.meta = { ...draft.meta, ...result.script };
    draft.filename = fileName(draft.meta);
    ui('rename-dialog').close(); state.rename = null;
    await refreshOverview(); await persistDraft();
    announce(result.history?.error ? 'File renamed, but Git history needs attention: ' + result.history.error : `Renamed to ${draft.filename}. Your editor drafts were kept.`, Boolean(result.history?.error));
  } catch (error) {
    ui('rename-error').textContent = error.message; ui('rename-error').hidden = false; throw error;
  }
}

/** Open the authoritative disk file in the host editor without saving or discarding drafts. @returns {Promise<void>} Native editor launch acknowledged. */
async function openEditor() {
  const draft = state.draft;
  if (!draft?.id || draft.meta.deletedAt) return;
  const result = await manage('scripts.openEditor', { id: draft.id });
  announce(`Opening ${result.filePath || fileName(draft.meta)} in Visual Studio Code…${dirty().any ? ' It contains the saved disk content; your unsaved drafts are still here.' : ''}`);
}

/** Find a required UI element. @param {string} id Element ID. @returns {HTMLElement} The element. @throws {Error} If the UI contract is incomplete. */
function ui(id) {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing interface element: ${id}`);
  return node;
}

/** Create a text-only element. @param {string} tag Tag name. @param {string} className CSS classes. @param {string} text Visible text. @returns {HTMLElement} New element. */
function element(tag, className = '', text = '') {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

/** Call the worker. @param {string} action Management action. @param {object} params Action parameters. @returns {Promise<object>} Action result. @throws {Error} On transport or worker failure, retaining the worker error code. */
async function manage(action, params = {}) {
  const response = await chrome.runtime.sendMessage({ type: 'scriptmcp:manage', action, params });
  if (!response?.ok) {
    const error = new Error(response?.error?.message || 'The extension did not respond. Try again.');
    error.code = response?.error?.code || 'NO_RESPONSE';
    error.details = response?.error?.details;
    error.isRevisionConflict = Object.hasOwn(params, 'expectedRevision') && (action === 'scripts.rename'
      ? Number.isSafeInteger(error.details?.actualRevision) || /^(Source file changed on disk|File changed during validation):/i.test(error.message)
      : /conflict|revision|stale/i.test(error.code + ' ' + error.message));
    throw error;
  }
  return response.result;
}

/** Announce an operation result without rendering HTML. @param {string} message Message. @param {boolean} isError Whether it is an error. @returns {void} */
function announce(message, isError = false) {
  const notice = ui(ui('connection').open ? 'settings-notice' : 'notice');
  delete notice.dataset.refreshed;
  notice.textContent = message;
  notice.classList.toggle('notice-error', isError);
  notice.setAttribute('role', isError ? 'alert' : 'status');
  notice.hidden = !message;
  // An error raised from controls below the fold must be visible, without moving keyboard focus.
  if (isError && message) notice.scrollIntoView({ block: 'nearest' });
}

/** Run one user operation and retain draft contents on failure. @param {() => Promise<unknown>} work Operation. @param {object} [options] Operation policy. @param {boolean} [options.lockEditor=false] Freeze typing during a document replacement, never ordinary Save. @returns {Promise<void>} Settles after reporting any error. */
async function runTask(work, { lockEditor = false } = {}) {
  if (state.busy) return;
  // A poll begun before this operation must not judge its later saved revision or selection.
  // Invalidate only overview responses; neither editor document nor in-flight typing is touched.
  overviewRequest++;
  state.busy = true;
  state.lockEditor = lockEditor;
  renderControls();
  try {
    await work();
  } catch (error) {
    if (state.draft?.id && (error?.isRevisionConflict || (error?.details?.persisted && error?.details?.scriptId === state.draft.id))) {
      state.conflict = true;
    }
    announce(error?.message || String(error), true);
  } finally {
    state.busy = false;
    state.lockEditor = false;
    renderControls();
  }
}

/** Read the two current buffers' dirty state. @returns {{source:boolean,values:boolean,any:boolean}} Unsaved state. */
function dirty() {
  if (!state.draft) return { source: false, values: false, any: false };
  const source = !state.draft.id || displaySource(editors.source.getValue()) !== state.draft.sourceDisplayBase;
  const values = Boolean(state.draft.id) && editors.values.getValue() !== state.draft.valuesBase;
  return { source, values, any: source || values };
}

/** Match editor newline normalization without changing the stored source. @param {string} source Exact source or displayed buffer. @returns {string} LF-normalized display text. */
function displaySource(source) {
  return source.replace(/\r\n?/g, '\n');
}

/** Preserve unchanged bytes; serialize edits using the draft's chosen newline style. @returns {string} Source for save/download, or empty without a draft. */
function editorSource() {
  const draft = state.draft;
  if (!draft) return '';
  const displayed = displaySource(editors.source.getValue());
  // The display document uses LF. Keep the untouched original bytes separately,
  // including for new file drafts, and normalize to one style only after an actual edit.
  if (displayed === draft.sourceDisplayBase) return draft.sourceBase;
  return draft.sourceNewline === '\r\n' ? displayed.replace(/\n/g, '\r\n') : displayed;
}

/** Ask before discarding buffers. @returns {boolean} Whether navigation may proceed. */
function canDiscard() {
  return !dirty().any || window.confirm('Discard your unsaved source and stored-value changes? Download your draft first if you want to keep a copy.');
}

/** Display a timestamp safely. @param {string|number} value Timestamp. @returns {string} Local date/time, or a fallback. */
function dateLabel(value) {
  const date = new Date(value);
  return value && !Number.isNaN(date.valueOf()) ? date.toLocaleString() : 'Not saved yet';
}

/** Set an accessible status badge. @param {HTMLElement} node Badge. @param {string} text Status. @param {string} kind good, warning, error or empty. @returns {void} */
function setPill(node, text, kind = '') {
  node.textContent = text;
  node.className = `IssueLabel status-pill${kind ? ` is-${kind}` : ''}`;
}

/** Surface folder errors even before the user opens Settings. Keep the last good source separate
 * from a broken file on disk. @param {object} bridge Fresh host diagnostics. */
function renderProblems(bridge) {
  const errors = [...(bridge.errors || []), ...(bridge.warnings || [])];
  if (bridge.error) errors.unshift(bridge.error);
  const key = JSON.stringify(errors);
  if (state.problems === key) return;
  state.problems = key;
  if (errors.length && ui('notice').dataset.refreshed) ui('notice').hidden = true;
  const summary = ui('issue-summary'), list = ui('host-error');
  ui('library-issues').hidden = list.hidden = ui('problem-section').hidden = !errors.length;
  summary.textContent = errors.length ? errors.length + (errors.length === 1 ? ' library issue' : ' library issues') +
    (errors[0]?.path ? ' · ' + errors[0].path : '') : '';
  list.replaceChildren(...errors.map(item => {
    const row = element('div', 'problem-row');
    const label = item.path || 'Library';
    let message = typeof item === 'string' ? item : item.message || item.code || 'Unknown error';
    if (message.startsWith(label + ': ')) message = message.slice(label.length + 2);
    const info = element('div','problem-info');
    info.append(element('strong','',label),element('div','',message));
    row.append(info);
    if (item.path && /\.js$/i.test(item.path) && bridge.errors?.includes(item)) {
      const open = element('button','btn btn-sm','Open in VS Code');
      open.type = 'button';
      open.addEventListener('click', () => runTask(() => manage('scripts.openProblem',{path:item.path})));
      row.append(open);
    }
    return row;
  }));
}

/** Render status and onboarding without touching draft buffers. @param {object} status Worker status. @returns {void} */
function renderStatus(status) {
  state.status = status;
  const engine = status.engine || {};
  const ready = engine.available && engine.synchronized;
  const synchronizing = engine.available && !engine.synchronized && !engine.error;
  setPill(ui('header-engine'), ready ? 'Engine ready' : synchronizing ? 'Synchronizing' : engine.available ? 'Engine needs attention' : 'Setup needed', ready ? 'good' : 'warning');
  ui('app-version').textContent = status.version ? `v${status.version}` : '';
  ui('engine-onboarding').hidden = Boolean(ready);
  ui('onboarding-heading').textContent = synchronizing ? 'Synchronizing your scripts' : engine.available ? 'Bring your scripts up to date' : 'Allow your scripts to run';
  ui('onboarding-message').textContent = synchronizing ? 'Applying your saved library. This status updates automatically.' : engine.available
    ? 'The engine could not synchronize every script. Retry to apply your saved library.' + (engine.error ? ` ${typeof engine.error === 'string' ? engine.error : engine.error.message || ''}` : '')
    : isFirefox ? 'Enable user scripts to run the scripts from your shared folder in Firefox.'
      : 'Open this extension’s details in Chrome and enable Allow User Scripts. Then retry here.';
  ui('open-extension-settings').textContent = isFirefox ? 'Enable user scripts' : 'Open Chrome settings';
  ui('open-extension-settings').hidden = Boolean(engine.available);
  const bridge = status.bridge || {};
  setPill(ui('connection-status'), bridge.connected ? 'Host connected' : 'Host unavailable', bridge.connected ? 'good' : 'warning');
  const access = bridge.connected ? Boolean(bridge.enabled) : null;
  setPill(ui('header-mcp'), access === null ? 'MCP offline' : access ? 'MCP on' : 'MCP off', access ? 'good' : 'warning');
  ui('mcp-toggle').setAttribute('aria-checked', String(access === true));
  ui('mcp-state').textContent = bridge.connected ? bridge.enabled ? 'On' : 'Off' : 'Unavailable';
  ui('scripts-directory').textContent = bridge.directory || 'Waiting for the local host…';
  renderProblems(bridge);
  renderControls();
}

/** Fetch only engine/connection status. @returns {Promise<void>} Updated status. @throws {Error} If the worker request fails. */
async function refreshStatus() {
  renderStatus(await manage('status'));
}

/** Refresh library metadata without overwriting editor contents. @returns {Promise<void>} Updated overview. @throws {Error} If either request fails. */
async function refreshOverview() {
  const request = ++overviewRequest;
  const [status, library] = await Promise.all([manage('status'), manage('scripts.list', { includeDeleted: true })]);
  // Newer refreshes and user operations take precedence over delayed polling replies.
  if (request !== overviewRequest) return;
  state.scripts = library.scripts || [];
  if (state.draft?.id) {
    const latest = state.scripts.find((script) => script.id === state.draft.id);
    if (!latest || latest.revision !== state.draft.meta.revision) state.conflict = true;
  }
  renderStatus(status);
  renderLibrary();
  workspace.refresh();
  renderControls();
}

/** Keep desktop list widths local to this browser. Arrow keys and Home/End also work on the separator. */
function bindLibraryWidth() {
  const area = document.querySelector('.workspace'), handle = ui('library-resize');
  const key = 'scriptmcp-list-width', min = 244;
  let preferred = Number(localStorage.getItem(key)) || 396;
  function resize(width) {
    // The library starts hidden on the Scripts page. Keep the saved width for the first visible frame.
    const max = area.clientWidth ? Math.max(min, Math.min(680, area.clientWidth - 492)) : 680;
    const size = Math.max(min, Math.min(max, Math.round(width ?? preferred)));
    if (width !== undefined) preferred = size;
    handle.setAttribute('aria-valuemin', min);
    handle.setAttribute('aria-valuemax', max);
    handle.setAttribute('aria-valuenow', size);
    handle.setAttribute('aria-valuetext', size + ' pixels');
    area.style.setProperty('--library-width', size + 'px');
  }
  function remember() { localStorage.setItem(key, String(preferred)); }
  handle.addEventListener('pointerdown', event => {
    if (event.button || !event.isPrimary) return;
    handle.setPointerCapture(event.pointerId);
    handle.focus({ preventScroll: true });
  });
  handle.addEventListener('pointermove', event => {
    if (handle.hasPointerCapture(event.pointerId)) resize(event.clientX - area.getBoundingClientRect().left);
  });
  handle.addEventListener('lostpointercapture', remember);
  handle.addEventListener('dblclick', () => { resize(396); remember(); });
  handle.addEventListener('keydown', event => {
    const size = Number(handle.getAttribute('aria-valuenow'));
    const next = { ArrowLeft: size - 24, ArrowRight: size + 24, Home: min, End: 680 };
    if (!Object.hasOwn(next, event.key)) return;
    event.preventDefault(); resize(next[event.key]); remember();
  });
  new ResizeObserver(() => resize()).observe(area);
  resize();
}

/** Change the row's saved state without selecting it or replacing an independent draft. */
async function toggleRow(script) {
  if (state.draft?.id === script.id) {
    if (state.conflict) throw new Error('Reload the saved version before changing this script.');
    await toggleScript(!script.enabled);
    return;
  }
  try {
    await manage('scripts.toggle', { id:script.id, enabled:!script.enabled, expectedRevision:script.revision });
  } catch (error) {
    // A conflict in a different row must not mark the editor as conflicted.
    error.isRevisionConflict = false;
    throw error;
  } finally { await refreshOverview(); }
  announce(script.name + (script.enabled ? ' disabled. Reload open pages to remove its effects.' : ' enabled for matching page loads.'));
}

/** Render script entries grouped by their real folder while retaining keyboard focus. @returns {void} */
function renderLibrary() {
  const list = ui('script-list');
  // Periodic and visibility refreshes must not replace a button between pointer down and up.
  const key = JSON.stringify([state.collection, state.draft?.id, ui('script-search').value,
    state.scripts.map(s => [s.id, s.revision, s.enabled, s.deletedAt, s.filename])]);
  if (state.libraryKey === key) return;
  const focusedToggle = document.activeElement.dataset.toggleId;
  const focusedIndex = [...list.querySelectorAll('[data-script-id]')].indexOf(document.activeElement);
  const focusedId = focusedIndex < 0 ? null : document.activeElement.dataset.scriptId;
  const active = state.scripts.filter((script) => !script.deletedAt);
  const trash = state.scripts.filter((script) => script.deletedAt);
  ui('script-count').textContent = String(active.length);
  ui('active-count').textContent = String(active.length);
  ui('trash-count').textContent = String(trash.length);
  ui('show-library').setAttribute('aria-pressed', String(state.collection === 'library'));
  ui('show-trash').setAttribute('aria-pressed', String(state.collection === 'trash'));
  ui('show-library').setAttribute('aria-selected', String(state.collection === 'library'));
  ui('show-trash').setAttribute('aria-selected', String(state.collection === 'trash'));
  const search = ui('script-search').value.trim().toLocaleLowerCase();
  const collection = state.collection === 'trash' ? trash : active;
  const scripts = search ? collection.filter(script =>
    [script.name, script.filename, script.filePath, script.namespace, script.description,
      ...script.matches, ...script.includes].some(value => String(value || '').toLocaleLowerCase().includes(search)) ||
    (/^https?:\/\//.test(search) && urlMatches(script, ui('script-search').value.trim()))) : [...collection];
  ui('search-results').hidden = !search || !scripts.length;
  ui('search-results').textContent = search ? scripts.length + ' of ' + collection.length + ' · Enter opens the first result' : '';
  const folder = script => { const name = fileName(script); return name.includes('/') ? name.slice(0, name.lastIndexOf('/')) : ''; };
  scripts.sort((a, b) => folder(a).localeCompare(folder(b)) || fileName(a).localeCompare(fileName(b)));
  const children = [], rows = []; let currentFolder = null;
  for (const script of scripts) {
    const path = folder(script);
    if (path && path !== currentFolder) {
      const heading = element('div', 'script-folder'); heading.dataset.folderPath = path;
      heading.setAttribute('role', 'heading'); heading.setAttribute('aria-level', '3'); heading.title = path;
      const icon = element('span', 'octicon icon-file-directory'); icon.setAttribute('aria-hidden', 'true');
      heading.append(icon, element('span', 'script-folder-name', path)); children.push(heading);
    }
    currentFolder = path;
    const kind = script.deletedAt ? 'trash' : script.enabled ? '' : 'disabled';
    const row = element('button', `SideNav-item script-item${kind ? ` is-${kind}` : ''}`);
    row.type = 'button';
    row.dataset.scriptId = script.id;
    row.setAttribute('aria-current', String(script.id === state.draft?.id));
    row.title = [script.name, fileName(script), script.filePath, script.description || script.namespace].filter(Boolean).join('\n');
    const icon = element('span', 'octicon icon-file-code'); icon.setAttribute('aria-hidden', 'true');
    row.append(icon, element('span', 'script-item-name', fileName(script).split('/').at(-1) || script.name || 'Untitled script'));
    row.addEventListener('click', () => runTask(() => selectScript(script.id), { lockEditor: true }));
    const line = element('div','script-row');
    line.append(row);
    if (script.deletedAt) {
      line.append(element('span','IssueLabel script-badge is-trash','Trash'));
    } else {
      const toggle = element('button','btn btn-sm switch-button script-badge',script.enabled ? 'On' : 'Off');
      toggle.type = 'button';
      toggle.dataset.toggleId = script.id;
      toggle.setAttribute('role','switch');
      toggle.setAttribute('aria-label',script.name + ' enabled');
      toggle.setAttribute('aria-checked',String(script.enabled));
      toggle.title = (script.enabled ? 'Disable ' : 'Enable ') + fileName(script);
      toggle.addEventListener('click', async () => {
        await runTask(() => toggleRow(script));
        if (document.activeElement === document.body) list.querySelector('[data-toggle-id="' + CSS.escape(script.id) + '"]')?.focus({preventScroll:true});
      });
      line.append(toggle);
    }
    rows.push(row); children.push(line);
  }
  list.replaceChildren(...children);
  state.libraryKey = key;
  // Polling rebuilds these buttons. Keep keyboard navigation on the same script,
  // or its nearest surviving row when removed; never take focus from another control.
  if (focusedIndex >= 0) (rows.find(row => row.dataset.scriptId === focusedId) ||
    rows[Math.min(focusedIndex, rows.length - 1)] || ui('script-search')).focus({ preventScroll: true });
  if (focusedToggle) list.querySelector('[data-toggle-id="' + CSS.escape(focusedToggle) + '"]')?.focus({preventScroll:true});
  ui('list-empty').hidden = rows.length > 0;
  ui('list-empty').textContent = search ? 'No scripts match your search.' : state.collection === 'trash' ? 'Trash is empty.' : 'Your library is ready for its first script.';
}

/** Render editor chrome without replacing either document or its undo history. @returns {void} */
function renderControls() {
  workspace.controls();
  for (const id of ['new-script', 'empty-new-script', 'refresh-library', 'show-library', 'show-trash', 'import-script', 'import-backup', 'export-backup', 'retry-engine', 'refresh-logs']) {
    ui(id).disabled = state.busy;
  }
  ui('mcp-toggle').disabled = state.busy || !state.status?.bridge?.connected;
  for (const id of ['recover-draft', 'discard-recovery', 'recovery-select']) ui(id).disabled = state.busy;
  ui('show-history').disabled = state.busy || !state.draft?.id || !state.status?.bridge?.connected;
  const savedFileUnavailable = state.busy || !state.draft?.id || Boolean(state.draft?.meta.deletedAt) || !state.status?.bridge?.connected;
  ui('open-in-vscode').disabled = savedFileUnavailable;
  ui('rename-file').disabled = savedFileUnavailable || state.conflict;
  ui('rename-submit').disabled = state.busy || state.conflict || !state.status?.bridge?.connected;
  ui('rename-filename').disabled = state.busy;
  ui('rename-cancel').disabled = state.busy;
  document.querySelectorAll('[data-script-id], [data-toggle-id]').forEach(button => {
    button.disabled = state.busy || Boolean(button.dataset.toggleId && state.conflict && state.draft?.id === button.dataset.toggleId);
  });
  ui('settings-close').disabled = state.busy;
  ui('backup-cancel').disabled = state.busy;
  if (state.backup) renderBackupSelection();
  const draft = state.draft;
  ui('editor-empty').hidden = Boolean(draft);
  ui('editor-content').hidden = !draft;
  if (!draft) return;
  const meta = draft.meta;
  const trashed = Boolean(meta.deletedAt);
  const unsaved = dirty();
  const editing = draft.editing[state.pane] && !trashed;
  ui('selected-name').textContent = fileName(meta);
  ui('selected-name').hidden = !draft.id;
  ui('selected-name').title = meta.filePath || meta.name || 'New userscript';
  ui('new-filename-field').hidden = Boolean(draft.id);
  if (ui('new-filename').value !== draft.filename) ui('new-filename').value = draft.filename;
  ui('new-filename').disabled = state.busy;
  ui('external-editor-note').hidden = !unsaved.any;
  ui('open-in-vscode').title = unsaved.any ? 'Open the saved disk file in Visual Studio Code. Unsaved drafts stay in this editor.' : 'Open the saved file in Visual Studio Code';
  ui('selected-script-name').textContent = meta.name || 'New userscript';
  ui('selected-description').textContent = meta.description || (draft.id ? meta.namespace || '' : 'Edit the metadata and code, then create the script.');
  ui('editor-kind').textContent = trashed ? 'Trash' : draft.id ? 'Userscript' : 'New draft';
  ui('script-enabled').checked = Boolean(meta.enabled);
  ui('script-enabled').disabled = state.busy || trashed || state.conflict;
  ui('enabled-label').textContent = trashed ? 'In Trash' : meta.enabled ? 'Enabled' : 'Disabled';
  for (const pane of ['source', 'values']) {
    const viewing = trashed || !draft.editing[pane];
    editors[pane].setReadOnly(viewing || state.lockEditor);
    editors[pane].setViewing?.(viewing);
  }
  ui('editor-content').classList.toggle('is-editing', Boolean(editing));
  ui('editor-content').dataset.mode = editing ? 'edit' : 'view';
  ui('edit-code').hidden = editing || trashed;
  ui('edit-code').disabled = state.busy || state.conflict;
  ui('edit-code').title = state.pane === 'source' ? 'Edit this file' : 'Edit stored values';
  ui('cancel-edit').hidden = !editing;
  ui('cancel-edit').disabled = state.busy;
  ui('save-editor').hidden = !editing;
  ui('editor-mode').textContent = trashed ? 'Trash · read-only' : editing ? 'Editing' : 'Read-only';
  ui('source-tab').setAttribute('aria-pressed', String(state.pane === 'source'));
  ui('values-tab').setAttribute('aria-pressed', String(state.pane === 'values'));
  ui('values-tab').disabled = !draft.id;
  ui('source-tab').disabled = state.busy;
  ui('values-tab').disabled ||= state.busy;
  ui('source-tab').setAttribute('aria-selected', String(state.pane === 'source'));
  ui('values-tab').setAttribute('aria-selected', String(state.pane === 'values'));
  ui('source-panel').hidden = state.pane !== 'source';
  ui('values-panel').hidden = state.pane !== 'values';
  renderPosition(state.pane, activeEditor().position());
  ui('editor-find').disabled = state.busy;
  ui('editor-wrap').disabled = state.busy;
  ui('editor-conflict').hidden = !state.conflict;
  ui('trash-banner').hidden = !trashed;
  ui('dirty-state').textContent = !draft.id ? 'Not created yet' : unsaved.source && unsaved.values ? 'Source & values unsaved' : unsaved.source ? 'Source unsaved' : unsaved.values ? 'Values unsaved' : 'Saved';
  ui('dirty-state').classList.toggle('is-dirty', unsaved.any);
  ui('save-editor').textContent = !draft.id ? 'Create script' : state.pane === 'values' ? 'Save values' : 'Save changes';
  ui('save-editor').title = 'Save the current editor · Ctrl+S or Command+S';
  ui('save-editor').disabled = state.busy || trashed || state.conflict || !(state.pane === 'source' ? unsaved.source : unsaved.values);
  ui('reload-script').disabled = state.busy || !draft.id;
  ui('conflict-reload').disabled = state.busy || !draft.id;
  ui('download-draft').disabled = state.busy;
  ui('download-draft-label').textContent = state.pane === 'source' ? 'Download source' : 'Download values';
  ui('format-values').hidden = state.pane !== 'values' || !editing;
  ui('format-values').disabled = state.busy || trashed || !editing;
  ui('delete-script').hidden = !draft.id || trashed;
  ui('restore-script').hidden = !trashed;
  ui('purge-script').hidden = !trashed;
  for (const id of ['delete-script', 'restore-script', 'purge-script']) ui(id).disabled = state.busy || state.conflict;
  ui('revision-label').textContent = draft.id ? `Saved revision ${meta.revision}` : 'Unsaved draft';
  ui('editor-help').textContent = editing ? `Changes apply on the next page load · ${draft.sourceNewline === '\r\n' ? 'CRLF' : 'LF'}` : 'Read-only · Select Edit to make changes';
  ui('editor-shortcuts').hidden = !editing;
  ui('script-details').hidden = !draft.id;
  ui('detail-namespace').textContent = meta.namespace || '—';
  ui('detail-version').textContent = meta.version || '—';
  ui('detail-updated').textContent = dateLabel(meta.updatedAt);
  ui('detail-id').textContent = draft.id || '—';
  ui('detail-hash').textContent = meta.sourceHash || '—';
  ui('detail-file').textContent = meta.filePath || fileName(meta);
  const localDependencies = Array.isArray(meta.localDependencies) ? meta.localDependencies : [];
  ui('detail-dependencies-row').hidden = !localDependencies.length;
  ui('detail-dependencies').replaceChildren(...localDependencies.map(item => {
    const row = element('li', '', item.path); row.title = item.sourceHash || ''; return row;
  }));
}

/** Replace the editor only after its caller has checked unsaved work. @param {object|null} script Full script, or null for an empty editor. @returns {void} */
function installDraft(script) {
  clearTimeout(recoveryTimer); recoveryTimer = null;
  const previous = state.draft;
  if (previous?.recoveryWritten) void recoveryStore.remove(previous.recoveryId).then(refreshRecovery).catch(error => announce('Could not discard recovery copy: ' + error.message, true));
  state.installing = true;
  ui('file-actions').open = false;
  ui('script-details').open = false;
  state.conflict = false;
  state.pane = 'source';
  if (!script) {
    state.draft = null;
  } else {
    const valuesText = JSON.stringify(script.values || {}, null, 2);
    const source = script.source || '';
    state.draft = {
      id: script.id || null,
      meta: { ...script },
      filename: script.filename || (script.id ? fileName(script) : 'new-script.js'),
      sourceBase: source,
      sourceDisplayBase: displaySource(source),
      sourceNewline: source.includes('\r\n') ? '\r\n' : '\n',
      valuesBase: valuesText,
      valuesRevision: script.valuesRevision ?? 0,
      editing: { source: !script.id, values: false },
      recoveryId: crypto.randomUUID(), recoveryWritten: false,
    };
    editors.source.setValue(source);
    editors.values.setValue(valuesText);
  }
  state.installing = false;
  ui('recovery-state').textContent = '';
  renderLibrary();
  renderControls();
  if (script) activeEditor().requestMeasure();
  queueDraftSave();
}

/** Load one saved script with explicit dirty-buffer protection. @param {string} id Script identity. @param {boolean} force Skip the already-selected short circuit, not the discard question. @returns {Promise<void>} Loaded editor. @throws {Error} If reading fails. */
async function selectScript(id, force = false) {
  if (!force && id === state.draft?.id) return true;
  if (!canDiscard()) return false;
  const result = await manage('scripts.get', { id });
  installDraft(result.script);
  ui('selected-name').focus({ preventScroll: true });
  return true;
}

/** Start an unsaved new script. @param {string} source Initial source. @param {string} name Draft title. @param {string} filename Exact requested filename. @returns {void} */
function newDraft(source = NEW_SOURCE, name = 'New userscript', filename = 'new-script.js', enabled = true) {
  if (!canDiscard()) return;
  state.collection = 'library';
  installDraft({ name, source, filename, enabled, values: {} });
  workspace.editor();
  const draft = state.draft;
  setTimeout(() => { if (state.draft === draft && !draft.id) { ui('new-filename').focus(); ui('new-filename').select(); } }, 0);
  announce('Choose a filename, review the source, then create the script.');
}

/** Switch collections, retaining drafts unless the user explicitly discards. @param {'library'|'trash'} collection Collection. @returns {Promise<void>} Updated selection. @throws {Error} If reading fails. */
async function switchCollection(collection) {
  if (state.collection === collection || !canDiscard()) return;
  state.collection = collection;
  installDraft(null);
  const first = state.scripts.find((script) => Boolean(script.deletedAt) === (collection === 'trash'));
  if (first) await selectScript(first.id);
}

/** Parse the JSON values editor as an object. @returns {object} Parsed values. @throws {Error} If invalid JSON or not an object. */
function parseValues() {
  let values;
  try { values = JSON.parse(editors.values.getValue()); }
  catch (error) { throw new Error(`Stored values must be valid JSON. ${error.message}`); }
  if (!values || typeof values !== 'object' || Array.isArray(values)) throw new Error('Stored values must be a JSON object, such as {"theme": "dark"}.');
  return values;
}

/** Save only the visible editor, using the revision originally loaded. @returns {Promise<void>} Saved state. @throws {Error} On validation/conflict/persistence failure. */
async function saveEditor() {
  const draft = state.draft, pane = state.pane;
  if (!draft || draft.meta.deletedAt || state.conflict || !draft.editing[pane]) return;
  const unsaved = dirty();
  if (pane === 'values') {
    if (!unsaved.values) return;
    const submitted = editors.values.getValue();
    const result = await manage('scripts.values.set', { id: draft.id, values: parseValues(), expectedRevision: draft.valuesRevision });
    draft.valuesBase = submitted;
    draft.valuesRevision = result.revision;
    announce('Stored values saved.');
  } else {
    if (!unsaved.source) return;
    const source = editorSource();
    const wasNew = !draft.id;
    const result = draft.id
      ? await manage('scripts.update', { id: draft.id, source, expectedRevision: draft.meta.revision })
      : await manage('scripts.create', { source, enabled: draft.meta.enabled, filename: draft.filename });
    draft.id = result.script.id;
    draft.meta = { ...draft.meta, ...result.script };
    draft.filename = fileName(draft.meta);
    draft.sourceBase = result.script.source ?? source;
    draft.sourceDisplayBase = displaySource(draft.sourceBase);
    // A source save must not adopt a newer values revision behind an independently edited buffer.
    if (wasNew && result.script.valuesRevision !== undefined) draft.valuesRevision = result.script.valuesRevision;
    state.collection = 'library';
    announce(result.history?.error ? 'Script saved, but Git history needs attention: ' + result.history.error : 'Script saved. Changes apply when a matching page next loads.', Boolean(result.history?.error));
  }
  if (editors[pane].getValue() === (pane === 'source' ? draft.sourceDisplayBase : draft.valuesBase)) draft.editing[pane] = false;
  await refreshOverview();
  await persistDraft();
}

/** Enable or disable the selected script without discarding its source draft. @param {boolean} enabled Requested state, captured before busy controls render. @returns {Promise<void>} Updated metadata. @throws {Error} On conflict or persistence failure. */
async function toggleScript(enabled) {
  const draft = state.draft;
  if (!draft) return;
  if (!draft.id) {
    draft.meta.enabled = enabled;
    renderControls();
    return;
  }
  const result = await manage('scripts.toggle', { id: draft.id, enabled, expectedRevision: draft.meta.revision });
  draft.meta = { ...draft.meta, ...result.script };
  await refreshOverview();
  announce(enabled ? 'Script enabled for matching page loads.' : 'Script disabled for future page loads. Reload open pages to remove its effects.');
}

/** Move the selected script to Trash after confirmation. @returns {Promise<void>} Refreshed library. @throws {Error} On conflict or persistence failure. */
async function deleteScript() {
  const draft = state.draft;
  if (!draft?.id) return;
  if (!window.confirm(`Move “${draft.meta.name}” to Trash? You can restore it later.${dirty().any ? ' Your unsaved source and value edits will be discarded.' : ''}`)) return;
  await manage('scripts.delete', { id: draft.id, expectedRevision: draft.meta.revision });
  installDraft(null);
  await refreshOverview();
  workspace.home();
  announce('Script moved to Trash. Reload open pages to remove its existing effects.');
}

/** Restore the selected trashed script. @returns {Promise<void>} Restored editor. @throws {Error} On conflict or persistence failure. */
async function restoreScript() {
  const draft = state.draft;
  if (!draft?.id) return;
  await manage('scripts.restore', { id: draft.id, expectedRevision: draft.meta.revision });
  const result = await manage('scripts.get', { id: draft.id });
  state.collection = 'library';
  installDraft(result.script);
  await refreshOverview();
  announce('Script restored to your library.');
}

/** Permanently remove one trashed script after explicit confirmation. @returns {Promise<void>} Updated library. @throws {Error} On conflict or persistence failure. */
async function purgeScript() {
  const draft = state.draft;
  if (!draft?.id) return;
  if (!window.confirm(`Permanently delete “${draft.meta.name}” and its stored values from the library? Local Git history retains earlier source versions.`)) return;
  await manage('scripts.purge', { id: draft.id, expectedRevision: draft.meta.revision });
  installDraft(null);
  await refreshOverview();
  workspace.home();
  announce('Script permanently deleted.');
}

/** Download generated text through a temporary local Blob URL. @param {string} name Filename. @param {string} text Bytes as a string. @param {string} type MIME type. @returns {void} */
function download(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = element('a');
  link.href = url;
  link.download = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-');
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

/** Download the current buffer, including unsaved work. @returns {void} */
function downloadDraft() {
  if (!state.draft) return;
  const name = state.draft.meta.name || 'userscript';
  if (state.pane === 'values') download(`${name}.values.json`, editors.values.getValue(), 'application/json;charset=utf-8');
  else download(state.draft.filename?.split('/').at(-1) || `${name}.js`, editorSource(), 'text/javascript;charset=utf-8');
}

/** Export the authoritative saved library; drafts are deliberately untouched. @returns {Promise<void>} Download started. @throws {Error} If export fails. */
async function exportBackup() {
  const backup = await manage('scripts.export');
  download(`scriptmcp-backup-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(backup, null, 2), 'application/json;charset=utf-8');
  announce(dirty().any ? 'Backup downloaded from saved scripts. Your unsaved editor draft is not included.' : 'Library backup downloaded.');
}

/** Preview a file without modifying the library or replacing an editor buffer. */
async function importBackup(file) {
  let backup;
  try { backup = JSON.parse(await file.text()); }
  catch { throw new Error('This file is not valid JSON. Choose a ScriptMCP backup.'); }
  await refreshOverview();
  const rows = await reviewBackup(backup, state.scripts, async id => (await manage('scripts.get', { id })).script);
  const protectedIds = new Set(state.recoveryEntries.map(d => d.scriptId));
  if (dirty().any) protectedIds.add(state.draft.id);
  for(const row of rows) {
    if(row.kind==='Changed' && row.target && protectedIds.has(row.target.id)) {
      row.kind='Conflict'; row.detail='Save or discard the local draft before replacing this script.';
    }
  }
  state.backup = rows;
  ui('backup-error').hidden = true;
  ui('backup-summary').textContent = ['New','Changed','Unchanged','Conflict'].map(kind => {
    const count = rows.filter(row => row.kind === kind).length;
    return count + ' ' + kind.toLowerCase() + (kind === 'Conflict' && count !== 1 ? 's' : '');
  }).join(' · ');
  ui('backup-entries').replaceChildren(...rows.map(row => {
    const item = element('section','backup-row');
    const label = element('label','backup-choice');
    const pick = element('input');
    pick.type = 'checkbox';
    pick.disabled = !['New','Changed'].includes(row.kind);
    pick.addEventListener('change', () => { row.selected = pick.checked; renderBackupSelection(); });
    const info = element('span','backup-info');
    info.append(element('strong','',row.name),element('span','fine-print',row.detail));
    const badge = element('span','IssueLabel status-pill',row.kind);
    if (row.kind === 'Conflict') badge.classList.add('is-warning');
    if (row.kind === 'New') badge.classList.add('is-good');
    label.append(pick,info,badge); item.append(label);
    if (!pick.disabled) {
      const compare = element('details','backup-compare');
      compare.append(element('summary','',row.target ? 'Compare source' : 'Review source'));
      compare.addEventListener('toggle', () => {
        if (!compare.open || compare.childElementCount > 1) return;
        renderComparison(compare, row);
      });
      item.append(compare);
    }
    return item;
  }));
  ui('backup-review').showModal();
  setTimeout(() => { if (ui('backup-review').open) ui('backup-cancel').focus({preventScroll:true}); }, 0);
  ui('backup-review').querySelector('.settings-content').scrollTop = 0;
}

/** Make the choice explicit even when a whole backup is identical. */
function renderBackupSelection() {
  const rows = state.backup;
  const count = rows.filter(row => row.selected).length;
  const available = rows.some(row => row.kind === 'Changed' || row.kind === 'New');
  ui('backup-selected').textContent = available ? count + ' selected' : rows.some(row => row.kind === 'Conflict')
    ? 'Resolve the listed conflicts before restoring.' : 'Nothing to restore.';
  ui('backup-apply').disabled = state.busy || !count;
  ui('backup-entries').inert = state.busy;
}

/** The host checks every selected target again before one atomic commit. */
async function applyBackup() {
  if (!state.backup) return;
  const selection = backupSelection(state.backup);
  const count = selection.targets.length, existing = selection.targets.filter(Boolean).length;
  if (!count || !window.confirm('Restore ' + count + ' selected ' + (count === 1 ? 'script' : 'scripts') + '? ' +
      (existing ? existing + (existing === 1 ? ' saved entry' : ' saved entries') + ' will be replaced, including stored values. ' : '') + 'Enabled scripts can run on matching pages.')) return;
  const errorBox = ui('backup-error');
  try {
    const result = await manage('scripts.restoreBackup',selection);
    ui('backup-review').close();
    const selected = state.draft?.id;
    if (selected && selection.targets.some(target => target?.id === selected)) {
      if (dirty().any || state.draft.editing.source || state.draft.editing.values) state.conflict = true;
      else installDraft((await manage('scripts.get',{id:selected})).script);
    }
    await refreshOverview();
    announce('Backup complete. Added ' + result.imported + ' and restored ' + result.restored + '. ' +
      (state.conflict ? 'Editor drafts were kept. Review the saved copy before editing.' : 'Reload matching pages to apply changes.'));
  } catch (error) {
    if (!ui('backup-review').open) throw error;
    errorBox.hidden = false;
    errorBox.textContent = error.message + ' Close this preview and review the latest library before trying again.';
    errorBox.scrollIntoView({block:'nearest'});
    // Never replay an uncertain or stale request from this preview.
    state.backup = null;
    ui('backup-apply').disabled = true;
    ui('backup-selected').textContent = 'Review required';
  }
}

/** Change machine-wide MCP access without interrupting scripts or file synchronization. @returns {Promise<void>} Persisted host state. @throws {Error} Host/storage failure. */
async function toggleMcp() {
  await manage('bridge.setEnabled', { enabled: !state.status?.bridge?.enabled });
  await refreshStatus();
  // The switch and header always describe the latest shared state. No sticky success banner.
  ui('settings-notice').hidden = true;
  setTimeout(() => { if (ui('connection').open) ui('mcp-toggle').focus({ preventScroll: true }); }, 0);
}

/** Read and render bounded recent activity as text. @returns {Promise<void>} Activity rendered. @throws {Error} If reading fails. */
async function refreshLogs() {
  const [result, executionResult] = await Promise.all([manage('logs.list'), manage('executions.list')]);
  const entries = (result.entries || []).slice(0, 100);
  ui('diagnostics-persistence').textContent = result.error ? 'Local history could not be saved: ' + result.error : 'Saved locally across browser restarts';
  ui('diagnostics-persistence').classList.toggle('color-fg-danger', Boolean(result.error));
  ui('activity-empty').hidden = entries.length > 0;
  ui('activity-list').replaceChildren(...entries.map((entry) => {
    const row = element('li', `activity-entry${entry.level === 'error' ? ' is-error' : ''}`);
    const time = element('time', '', dateLabel(entry.timestamp));
    const date = new Date(entry.timestamp);
    if (!Number.isNaN(date.valueOf())) time.dateTime = date.toISOString();
    const name = entry.scriptName || state.scripts.find((script) => script.id === entry.scriptId)?.name;
    const message = `${name ? `${name} · ` : ''}${String(entry.message || '')}`;
    const copy = element('div', 'activity-message'); copy.append(element('div', '', message));
    const context = [Number.isInteger(entry.tabId) ? `Tab ${entry.tabId}` : '', Number.isInteger(entry.frameId) ? `Frame ${entry.frameId}` : '',
      entry.trust === 'page-observed' ? 'Page observation' : entry.trust === 'authenticated' ? 'Script runtime' : '', entry.url || ''].filter(Boolean).join(' · ');
    if (context) copy.append(element('div', 'diagnostic-context', context));
    if (entry.stack) { const detail = element('details', 'diagnostic-stack'); detail.append(element('summary', '', 'Stack trace'), element('pre', '', entry.stack)); copy.append(detail); }
    row.append(time, element('span', 'activity-level', String(entry.level || 'info')), copy);
    return row;
  }));
  const executions = (executionResult.entries || []).slice(0, 100);
  ui('execution-empty').hidden = executions.length > 0;
  ui('execution-list').replaceChildren(...executions.map(entry => {
    const row = element('li', 'activity-entry' + (entry.state === 'failed' ? ' is-error' : ''));
    const name = entry.scriptName || state.scripts.find(script => script.id === entry.scriptId)?.name || entry.scriptId;
    const copy = element('div', 'activity-message', name + ' · Initial body ' + entry.state);
    copy.append(element('div', 'diagnostic-context', [entry.trust === 'authenticated' ? 'Confirmed by script runtime' : 'Observed from page; not authenticated',
      `Tab ${entry.tabId ?? '—'}`, `Frame ${entry.frameId ?? '—'}`, entry.url || ''].filter(Boolean).join(' · ')));
    if (entry.lastError) copy.append(element('div', 'color-fg-danger', entry.lastError));
    row.append(element('time', '', dateLabel(entry.updatedAt)), element('span', 'activity-level', entry.state), copy); return row;
  }));
}

/** Request execution permission directly from a gesture, or open Chrome's details. @returns {Promise<void>} Setup requested. @throws {Error} Permission/engine failure. */
async function openSettings() {
  if (isFirefox) {
    if (!await requestUserScriptsPermission()) throw new Error('User scripts permission was not granted. You can enable it here when ready.');
    await manage('engine.reconcile');
    await refreshStatus();
    return;
  }
  await chrome.tabs.create({ url: `chrome://extensions/?id=${chrome.runtime.id}` });
}

/** Bind a button to an error-reporting user operation. @param {string} id Button ID. @param {() => Promise<unknown>|void} operation Action. @param {object} [options] runTask policy. @returns {void} */
function action(id, operation, options = {}) {
  ui(id).addEventListener('click', () => {
    if (ui('file-actions').contains(ui(id))) ui('file-actions').open = false;
    runTask(operation, options);
  });
}

/** Install manager commands; CodeMirror supplies editing keys and Escape-then-Tab focus escape. @returns {void} */
function bindEvents() {
  action('new-script', () => newDraft(), { lockEditor: true });
  action('empty-new-script', () => newDraft(), { lockEditor: true });
  action('refresh-library', async () => {
    await refreshOverview();
    announce(ui('library-issues').hidden ? 'Library refreshed. Editor drafts were kept.' : '');
    ui('notice').dataset.refreshed = 'true';
  });
  action('review-issues', () => { openSettingsPanel(); ui('problem-title').focus(); });
  action('show-library', () => switchCollection('library'), { lockEditor: true });
  action('show-trash', () => switchCollection('trash'), { lockEditor: true });
  action('save-editor', saveEditor);
  action('edit-code', editCode);
  action('cancel-edit', cancelEdit);
  action('reload-script', () => selectScript(state.draft.id, true), { lockEditor: true });
  action('conflict-reload', () => selectScript(state.draft.id, true), { lockEditor: true });
  action('download-draft', downloadDraft);
  action('open-in-vscode', openEditor);
  action('rename-file', openRename);
  ui('rename-form').addEventListener('submit', event => { event.preventDefault(); runTask(renameFile); });
  ui('rename-cancel').addEventListener('click', () => ui('rename-dialog').close());
  ui('rename-dialog').addEventListener('cancel', event => { if (state.busy) event.preventDefault(); });
  ui('rename-dialog').addEventListener('close', () => { state.rename = null; });
  ui('new-filename').addEventListener('input', () => { if (!state.draft || state.draft.id) return; state.draft.filename = ui('new-filename').value; queueDraftSave(); });
  action('delete-script', deleteScript, { lockEditor: true });
  action('restore-script', restoreScript, { lockEditor: true });
  action('purge-script', purgeScript, { lockEditor: true });
  action('recover-draft', recoverDraft, { lockEditor: true });
  action('discard-recovery', discardRecovery);
  action('show-history', async () => { try { await openHistory(); } catch (error) { ui('history-status').textContent = error.message; throw error; } });
  action('history-restore', async () => { try { await restoreHistory(); } catch (error) { ui('history-status').textContent = error.message; throw error; } }, { lockEditor: true });
  ui('history-close').addEventListener('click', () => ui('history-dialog').close());
  ui('history-dialog').addEventListener('close', () => { state.history = null; });
  action('format-values', () => { editors.values.setValue(JSON.stringify(parseValues(), null, 2), { resetHistory: false }); });
  action('editor-find', () => activeEditor().find());
  action('editor-wrap', () => workspace.toggleWrap());
  // Firefox requires the permission request inside this click. A startup
  // refresh can still be fetching history when the onboarding UI appears.
  ui('open-extension-settings').addEventListener('click', async () => {
    const control = ui('open-extension-settings');
    if (control.disabled) return;
    control.disabled = true;
    try { await openSettings(); }
    catch (error) { announce(error.message, true); }
    finally { control.disabled = false; }
  });
  action('retry-engine', async () => { await manage('engine.reconcile'); await refreshStatus(); announce('Engine synchronization requested.'); });
  action('mcp-toggle', toggleMcp);
  action('export-backup', exportBackup);
  action('refresh-logs', refreshLogs);
  ui('source-tab').addEventListener('click', () => selectPane('source'));
  ui('values-tab').addEventListener('click', () => selectPane('values'));
  ui('script-search').addEventListener('input', renderLibrary);
  ui('script-search').addEventListener('keydown', event => {
    if (event.isComposing || state.busy || !['Enter','ArrowDown'].includes(event.key)) return;
    const row = ui('script-list').querySelector('[data-script-id]');
    if (!row) return;
    event.preventDefault();
    if (event.key === 'Enter') row.click();
    else row.focus();
  });
  ui('script-enabled').addEventListener('change', () => {
    const enabled = ui('script-enabled').checked;
    runTask(() => toggleScript(enabled));
  });
  ui('import-script').addEventListener('click', () => ui('script-file-input').click());
  ui('import-backup').addEventListener('click', () => ui('backup-file-input').click());
  ui('script-file-input').addEventListener('change', (event) => {
    const file = event.target.files[0];
    event.target.value = '';
    if (file) runTask(async () => newDraft(await file.text(), file.name.replace(/\.user\.js$|\.js$/i, ''), file.name, false), { lockEditor: true });
  });
  ui('backup-file-input').addEventListener('change', (event) => {
    const file = event.target.files[0];
    event.target.value = '';
    if (file) runTask(() => importBackup(file));
  });
  ui('activity').addEventListener('toggle', () => { if (ui('activity').open) runTask(refreshLogs); });
  ui('settings-link').addEventListener('click', event => {
    event.preventDefault();
    openSettingsPanel();
  });
  ui('settings-close').addEventListener('click', () => ui('connection').close());
  ui('connection').addEventListener('close', () => {
    if (location.hash === '#connection') history.replaceState(null, '', location.pathname + location.search);
    ui('settings-notice').hidden = true;
  });
  ui('connection').addEventListener('cancel', event => { if (state.busy) event.preventDefault(); });
  ui('backup-cancel').addEventListener('click', () => ui('backup-review').close());
  ui('backup-review').addEventListener('cancel', event => { if (state.busy) event.preventDefault(); });
  ui('backup-review').addEventListener('close', () => { state.backup = null; ui('backup-entries').replaceChildren(); });
  action('backup-apply', applyBackup);
  bindLibraryWidth();
  document.addEventListener('keydown', (event) => {
    if (ui('rename-dialog').open) {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') { event.preventDefault(); ui('rename-form').requestSubmit(); }
      return;
    }
    if (document.querySelector('dialog[open]') || !workspace.activeEditor()) {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') event.preventDefault();
      return;
    }
    if (event.key === 'Escape' && ui('file-actions').open) { ui('file-actions').open = false; ui('file-actions-toggle').focus(); event.preventDefault(); return; }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      runTask(saveEditor);
    }
  });
  window.addEventListener('beforeunload', (event) => {
    void persistDraft().catch(() => {});
    if (dirty().any) { event.preventDefault(); event.returnValue = ''; }
  });
  window.addEventListener('hashchange', focusConnection);
}

/** Open a modal without moving or rebuilding either CodeMirror view. */
function openSettingsPanel() {
  const dialog = ui('connection');
  if (!dialog.open) dialog.showModal();
  dialog.querySelector('.settings-content').scrollTop = 0;
  if (!state.busy) refreshOverview().catch(error => announce(error.message, true));
}

/** Honor the popup's existing direct link. */
function focusConnection() {
  if (location.hash === '#connection') openSettingsPanel();
}

/** Initialize the dashboard and lightweight status polling. @returns {Promise<void>} Initial load completed or reported. */
async function initialize() {
  const changed = () => { renderControls(); queueDraftSave(); };
  editors.source = createEditor(ui('source-editor'), { language: 'javascript', label: 'Userscript source', onChange: changed, onSelection: position => renderPosition('source', position) });
  editors.values = createEditor(ui('values-editor'), { language: 'json', label: 'Stored values JSON', onChange: changed, onSelection: position => renderPosition('values', position) });
  let owner = sessionStorage.getItem('scriptmcp-recovery-session');
  if (!/^[a-f\d-]{36}$/i.test(owner || '')) { owner = crypto.randomUUID(); sessionStorage.setItem('scriptmcp-recovery-session', owner); }
  recoveryStore = new DraftRecovery(chrome.storage.local, owner);
  bindEvents();
  renderControls();
  await runTask(async () => {
    try {
      await refreshOverview();
      const first = state.scripts.find((script) => !script.deletedAt);
      if (first) await selectScript(first.id);
      await refreshRecovery();
    } finally {
      // Keep navigation and local preferences available even when the host starts late.
      await workspace.start();
    }
  });
  focusConnection();
  const poll = () => {
    if (!document.hidden && !state.busy) refreshOverview().then(()=>workspace.poll()).catch(() => {
      state.status = null; workspace.refresh();
      setPill(ui('header-engine'), 'Worker unavailable', 'error');
      setPill(ui('header-mcp'), 'MCP offline', 'warning');
      ui('mcp-state').textContent = 'Unavailable';
      ui('mcp-toggle').disabled = true;
    });
  };
  document.addEventListener('visibilitychange', poll);
  setInterval(poll, 5000);
}

initialize();
