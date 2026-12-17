/** Local CodeMirror editor entry. Build to vendor/code-editor.js; never evaluate the edited document. */
import { basicSetup } from 'codemirror';
import { Compartment, EditorState } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { indentWithTab } from '@codemirror/commands';
import { closeCompletion } from '@codemirror/autocomplete';
import { javascript, javascriptLanguage } from '@codemirror/lang-javascript';
import { json, jsonParseLinter } from '@codemirror/lang-json';
import { HighlightStyle, syntaxHighlighting, syntaxTree, indentUnit, unfoldAll } from '@codemirror/language';
import { openSearchPanel, closeSearchPanel } from '@codemirror/search';
import { linter, lintGutter, forEachDiagnostic } from '@codemirror/lint';
import { tags } from '@lezer/highlight';
import { parse } from 'acorn';
import { SUPPORTED_GRANTS } from '../lib/metadata.js';

const instances = new WeakMap();
const theme = EditorView.theme({
  '&': { height: '100%', minHeight: '0', backgroundColor: 'var(--bgColor-default, #0d1117)', color: 'var(--fgColor-default, #e6edf3)', fontSize: '12px' },
  '&.cm-focused': { outline: '2px solid #4493f8', outlineOffset: '-2px' },
  '.cm-scroller': { fontFamily: 'ui-monospace, SFMono-Regular, Consolas, "Liberation Mono", monospace', lineHeight: '20px', overflow: 'auto' },
  '.cm-content': { padding: '8px 0', caretColor: '#e6edf3' },
  '.cm-line': { padding: '0 12px 0 8px' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: '#e6edf3' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': { backgroundColor: '#264f78' },
  '.cm-gutters': { backgroundColor: 'var(--bgColor-default, #0d1117)', color: 'var(--fgColor-muted, #8b949e)', borderRight: '0', paddingRight: '8px', minWidth: '40px' },
  '.cm-activeLineGutter': { color: '#e6edf3', backgroundColor: '#161b22' },
  '.cm-activeLine': { backgroundColor: '#161b2288' },
  '.cm-matchingBracket': { color: '#e6edf3', backgroundColor: '#30363d', outline: '1px solid #8b949e' },
  '.cm-nonmatchingBracket': { color: '#ff7b72', outline: '1px solid #f85149' },
  '.cm-foldPlaceholder': { backgroundColor: '#21262d', color: '#c9d1d9', borderColor: '#484f58' },
  '.cm-selectionMatch': { backgroundColor: '#388bfd26', outline: '1px solid #388bfd66' },
  '.cm-searchMatch': { backgroundColor: '#9e6a0344', outline: '1px solid #d2992255' },
  '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: '#9e6a0399' },
  '.cm-panels, .cm-tooltip': { backgroundColor: '#161b22', color: '#e6edf3', borderColor: '#30363d' },
  '.cm-panels-bottom': { borderTop: '1px solid #30363d' },
  '.cm-search': { padding: '6px 8px', display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '4px' },
  '.cm-search label': { display: 'inline-flex', alignItems: 'center', gap: '5px' },
  '.cm-search input, .cm-search button': { fontFamily: 'inherit', fontSize: '13px' },
  '.cm-textfield': { backgroundColor: '#0d1117', color: '#e6edf3', border: '1px solid #484f58', borderRadius: '6px', padding: '3px 8px', minHeight: '28px' },
  '.cm-button': { backgroundImage: 'none', backgroundColor: '#21262d', color: '#e6edf3', border: '1px solid #484f58', borderRadius: '6px', padding: '3px 8px', minHeight: '28px' },
  '.cm-button:hover': { backgroundColor: '#30363d' },
  '.cm-tooltip-autocomplete': { maxWidth: 'calc(100vw - 32px)' },
  '.cm-tooltip-autocomplete ul': { maxHeight: '264px' },
  '.cm-tooltip-autocomplete ul li': { padding: '3px 8px', minHeight: '28px', boxSizing: 'border-box' },
  '.cm-tooltip-autocomplete ul li[aria-selected]': { backgroundColor: '#30363d', color: '#ffffff' },
  '.cm-completionDetail': { color: '#9da7b3', marginLeft: '12px' },
  '.cm-tooltip-lint': { maxWidth: 'min(520px, 90vw)' },
  '.cm-diagnostic-error': { borderLeftColor: '#f85149' },
  '&.github-code-view .cm-activeLine, &.github-code-view .cm-activeLineGutter': { backgroundColor: 'transparent' },
  // The upstream gutter base uses flex !important; hide only editing gutters in file view.
  '&.github-code-view .cm-foldGutter, &.github-code-view .cm-lintGutter': { display: 'none !important' },
  '&.github-code-view .cm-cursorLayer': { display: 'none' },
  '&.github-code-view .cm-lintRange-error, &.github-code-view .cm-lintRange-warning': { backgroundImage: 'none' },
}, { dark: true });
const highlighting = HighlightStyle.define([
  { tag: tags.keyword, color: '#ff7b72' },
  { tag: [tags.name, tags.deleted, tags.character, tags.macroName], color: '#e6edf3' },
  { tag: [tags.propertyName, tags.number, tags.bool, tags.null, tags.atom], color: '#79c0ff' },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: '#d2a8ff' },
  { tag: [tags.string, tags.special(tags.string), tags.regexp], color: '#a5d6ff' },
  { tag: [tags.className, tags.typeName, tags.definition(tags.typeName)], color: '#ffa657' },
  { tag: [tags.comment, tags.meta], color: '#8b949e' },
  { tag: [tags.operator, tags.punctuation, tags.bracket], color: '#c9d1d9' },
  { tag: tags.invalid, color: '#ff7b72', textDecoration: 'underline' },
]);
const globals = ['window', 'document', 'console', 'location', 'navigator', 'globalThis', 'JSON', 'Math', 'Object', 'Array', 'String', 'Number', 'Boolean', 'Map', 'Set', 'Promise', 'Date', 'RegExp', 'URL', 'URLSearchParams', 'MutationObserver', 'AbortController', 'fetch', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame', 'addEventListener', 'removeEventListener'];
const members = {
  GM: [...SUPPORTED_GRANTS].filter(name => name.startsWith('GM.')).map(name => name.slice(3)),
  console: ['log', 'info', 'warn', 'error', 'debug', 'table', 'time', 'timeEnd', 'assert'],
  document: ['querySelector', 'querySelectorAll', 'getElementById', 'createElement', 'createTextNode', 'addEventListener', 'removeEventListener', 'body', 'documentElement', 'readyState'],
  window: ['addEventListener', 'removeEventListener', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame', 'innerWidth', 'innerHeight', 'location'],
  JSON: ['parse', 'stringify'],
  Math: ['abs', 'ceil', 'floor', 'round', 'min', 'max', 'random', 'sqrt', 'pow', 'trunc', 'PI'],
  Object: ['keys', 'values', 'entries', 'fromEntries', 'assign', 'hasOwn', 'freeze', 'create'],
  Array: ['from', 'isArray', 'of'],
  Promise: ['all', 'allSettled', 'race', 'any', 'resolve', 'reject'],
};

/** Static API hints plus CodeMirror's JavaScript local-symbol completion; never introspect/evaluate user expressions.
 * @param {object} context Completion context. @returns {object|null} Completion options.
 */
function scriptCompletion(context) {
  const node = syntaxTree(context.state).resolveInner(context.pos, -1);
  if (/Comment|String|RegExp/.test(node.name)) return null;
  const member = context.matchBefore(/\b(?:GM|console|document|window|JSON|Math|Object|Array|Promise)\.[$\w]*$/);
  if (member) {
    const dot = member.text.indexOf('.'), owner = member.text.slice(0, dot);
    return { from: member.from + dot + 1, options: members[owner].map(label => ({ label, type: 'function', detail: owner === 'GM' ? 'ScriptMCP · declare @grant' : owner })), validFor: /^[$\w]*$/ };
  }
  const word = context.matchBefore(/[$\w]+/);
  if (!word && !context.explicit) return null;
  return { from: word?.from ?? context.pos, options: [
    ...[...SUPPORTED_GRANTS].filter(name => name.startsWith('GM_')).map(label => ({ label, type: label === 'GM_info' ? 'variable' : 'function', detail: 'ScriptMCP · declare @grant' })),
    { label: 'GM', type: 'namespace', detail: 'ScriptMCP APIs' },
    ...globals.map(label => ({ label, type: 'variable', detail: 'JavaScript / browser' })),
  ], validFor: /^[$\w]*$/ };
}

/** Parse with the same Acorn options as the execution engine, without running the source.
 * @param {EditorView} view Editor. @returns {object[]} First syntax diagnostic, if present.
 */
function javascriptLint(view) {
  const source = view.state.doc.toString(), options = { ecmaVersion: 'latest', allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true };
  try { parse(source, { ...options, sourceType: 'script' }); return []; }
  catch (error) {
    // Module entries are bundled by the host; syntax checking never loads imports.
    try { parse(source, { ...options, sourceType: 'module' }); return []; }
    catch (moduleError) { if (/sourceType: module/.test(error.message)) error = moduleError; }
    const from = Math.min(view.state.doc.length, Math.max(0, error.pos || 0));
    return [{ from, to: Math.min(from + 1, view.state.doc.length), severity: 'error', source: 'JavaScript', message: error.message }];
  }
}

/** Build a persistent editor. Loading another script resets history; typing, save/status refresh and pane switching do not.
 * @param {HTMLElement} parent Mount. @param {object} options Language, accessible label and change/selection callbacks.
 * @returns {object} Narrow document/focus/configuration adapter. @throws {Error} Invalid mount/language or editor initialization failure.
 */
export function createEditor(parent, { language = 'javascript', label = 'Code editor', onChange = () => {}, onSelection = () => {} } = {}) {
  if (!(parent instanceof HTMLElement) || instances.has(parent) || !['javascript', 'json'].includes(language)) throw new Error('Invalid or occupied editor mount.');
  const access = new Compartment(), wrapping = new Compartment();
  let readOnly = false, wrapped = false, changing = false;
  /** Set editing semantics while retaining copy, search and keyboard focus in Trash. @returns {object[]} Extensions. */
  function accessExtensions() { return [EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly),
    // CodeMirror owns its root class list; a facet survives setState and reconfiguration.
    EditorView.editorAttributes.of({ class: readOnly ? 'github-code-view' : '' }),
    EditorView.contentAttributes.of({ 'aria-label': label, 'aria-describedby': 'editor-shortcuts', 'aria-readonly': String(readOnly), tabindex: '0', spellcheck: 'false', autocapitalize: 'off', autocorrect: 'off' })]; }
  /** Obtain cursor details without exposing a writable view. @returns {object} Position. */
  function position() { const head = view.state.selection.main.head, line = view.state.doc.lineAt(head); return { line: line.number, column: head - line.from + 1, language: language === 'json' ? 'JSON' : 'JavaScript', wrapped }; }
  /** Create one script's document/history. @param {string} doc LF-normalized text. @returns {EditorState} State. */
  function makeState(doc) { return EditorState.create({ doc, extensions: [
    basicSetup, theme, syntaxHighlighting(highlighting), EditorState.tabSize.of(2), indentUnit.of('  '),
    keymap.of([indentWithTab]), access.of(accessExtensions()), wrapping.of(wrapped ? EditorView.lineWrapping : []),
    language === 'json' ? json() : [javascript(), javascriptLanguage.data.of({ autocomplete: scriptCompletion })],
    linter(language === 'json' ? jsonParseLinter() : javascriptLint, { delay: 500 }), lintGutter(),
    EditorView.updateListener.of(update => { if (changing) return; if (update.docChanged) onChange(); if (update.docChanged || update.selectionSet || update.focusChanged) onSelection(position()); }),
  ] }); }
  const view = new EditorView({ state: makeState(''), parent });
  instances.set(parent, { view, language });
  return {
    /** Read displayed LF text; the dashboard separately owns exact original source bytes. @returns {string} Document. */
    getValue() { return view.state.doc.toString(); },
    /** Load a script or apply an undoable formatting edit. @param {string} value Text. @param {object} options Reset history on explicit document loads. @returns {void} */
    setValue(value, { resetHistory = true } = {}) {
      const doc = String(value).replace(/\r\n?/g, '\n');
      changing = true;
      try { if (resetHistory) view.setState(makeState(doc)); else if (doc !== view.state.doc.toString()) view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: doc } }); }
      finally { changing = false; }
      onChange(); onSelection(position());
    },
    /** Update Trash state without resetting history. @param {boolean} value Read-only state. @returns {void} */
    setReadOnly(value) {
      if (readOnly === Boolean(value)) return;
      readOnly = Boolean(value);
      // File view exposes complete code; editing-only controls return on Edit.
      closeCompletion(view); closeSearchPanel(view);
      if (readOnly) unfoldAll(view);
      view.dispatch({ effects: access.reconfigure(accessExtensions()) });
    },
    /** Focus the actual contenteditable or read-only document. @returns {void} */
    focus() { view.focus(); },
    /** Recalculate dimensions after a hidden editor becomes visible. @returns {void} */
    requestMeasure() { view.requestMeasure(); onSelection(position()); },
    /** Open CodeMirror's local find/replace panel. @returns {void} */
    find() { openSearchPanel(view); },
    /** Toggle wrapping without modifying text or history. @returns {boolean} New state. */
    toggleWrap() { wrapped = !wrapped; view.dispatch({ effects: wrapping.reconfigure(wrapped ? EditorView.lineWrapping : []) }); onSelection(position()); return wrapped; },
    /** Read cursor/language/wrap status. @returns {object} Position. */
    position,
  };
}

/** Inspect an editor read-only for diagnostics and browser regression assertions; exposes no view or mutation API.
 * @param {HTMLElement|string} mount Editor mount or selector. @returns {object|null} Text, selection, lint and accessibility state.
 */
export function readEditor(mount) {
  const entry = instances.get(typeof mount === 'string' ? document.querySelector(mount) : mount);
  if (!entry) return null;
  const { view, language } = entry, diagnostics = [], head = view.state.selection.main.head, line = view.state.doc.lineAt(head);
  forEachDiagnostic(view.state, (diagnostic, from, to) => diagnostics.push({ from, to, severity: diagnostic.severity, message: diagnostic.message }));
  return { value: view.state.doc.toString(), language, readOnly: view.state.readOnly, line: line.number, column: head - line.from + 1,
    selection: view.state.selection.ranges.map(range => ({ anchor: range.anchor, head: range.head })), diagnostics };
}
