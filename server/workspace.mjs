/** Read and bundle a bounded userscript workspace. Source code is parsed/compiled, never evaluated. */
import { posix, resolve, relative, sep } from 'node:path';
import { realpath } from 'node:fs/promises';
import { parse } from 'acorn';
import { budgets, fault, requireBudget, requireValid, sourceHash } from '../extension/lib/common.js';
import { dependencyKind, parseMetadata } from '../extension/lib/metadata.js';
import { dependency } from '../extension/lib/network.js';
import { workspaceExecutionHash } from '../extension/lib/workspace-package.js';
import { digest, noLinks, ownedPath, readBytes, stat } from './library-files.mjs';

// The file count stays fixed; byte limits come from budgets() (dependencyBytes, dependenciesBytes, bundleBytes).
const MAX_FILES = 64;
const memo = new WeakMap();
const fileKey = path => process.platform === 'win32' ? path.toLowerCase() : path;
const types = { js: 'text/javascript', mjs: 'text/javascript', json: 'application/json', css: 'text/css', txt: 'text/plain', html: 'text/html', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', woff: 'font/woff', woff2: 'font/woff2' };

/** Apply the workspace file namespace policy after resolving relative segments. */
function localName(root, path) {
  ownedPath(root, path);
  requireValid(path.length <= 1024, 'A workspace path exceeds 1024 characters.');
  if (path.split('/').some(part => /^(?:\.git|node_modules)$/i.test(part))) throw fault('WORKSPACE_UNSUPPORTED', '.git and node_modules are outside the userscript workspace dependency namespace.');
  return path;
}

/** Resolve an explicit local specifier within the scripts root, not the process cwd.
 * @param {string} root Absolute scripts directory. @param {string} importer Canonical relative declaring file.
 * @param {string} reference ./, ../ or single-root-/ path. @returns {string} Canonical relative path.
 * @throws {Error} Escaping, malformed, unsupported or reserved path.
 */
export function workspacePath(root, importer, reference) {
  requireValid(dependencyKind(reference) === 'local', 'JavaScript imports must reference local workspace files.');
  const path = posix.normalize(reference.startsWith('/') ? reference.slice(1) : posix.join(posix.dirname(importer), reference));
  return localName(root, path);
}

/** Parse classic userscript syntax including wrapper-level await/return. @param {string} text Source. @param {string} filename Diagnostic label. @param {string} [sourceType] Parser mode. @returns {object} AST. */
function syntax(text, filename, sourceType = 'script') {
  try { return parse(text, { ecmaVersion: 'latest', sourceType, allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true }); }
  catch (error) { throw fault('SYNTAX_ERROR', `${filename}: ${error.message}`, { path: filename, line: error.loc?.line, column: error.loc?.column }); }
}

/** Validate JavaScript bytes losslessly; resource text uses ordinary TextDecoder semantics separately. @param {Buffer} bytes Source. @param {string} path Label. @returns {string} UTF-8 source. */
function javascript(bytes, path) {
  try { const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); requireValid(Buffer.from(text).equals(bytes), 'Lossy UTF-8'); return text; }
  catch { throw fault('INVALID_UTF8', `Workspace JavaScript must be valid UTF-8: ${path}`); }
}

/** Read declaration edges and disallow runtime-dependent module resolution.
 * @param {object} tree Parsed module. @param {string} path Diagnostic label. @returns {string[]} Static imports/reexports.
 */
function moduleEdges(tree, path) {
  const imports = [];
  for (const node of tree.body) if (node.type === 'ImportDeclaration' || node.type === 'ExportAllDeclaration' || node.type === 'ExportNamedDeclaration' && node.source) imports.push(node.source.value);
  const pending = [tree];
  while (pending.length) {
    const node = pending.pop();
    if (node.type === 'ImportExpression') throw fault('WORKSPACE_UNSUPPORTED', `Dynamic imports are not supported in workspace modules: ${path}`);
    if (node.type === 'MetaProperty' && node.meta.name === 'import') throw fault('WORKSPACE_UNSUPPORTED', `import.meta is not supported in workspace modules: ${path}`);
    if (node.type === 'CallExpression' && node.callee?.type === 'Identifier' && node.callee.name === 'require') throw fault('WORKSPACE_UNSUPPORTED', `Use static import declarations instead of CommonJS require(): ${path}`);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) { for (const child of value) if (child && typeof child.type === 'string') pending.push(child); }
      else if (value && typeof value.type === 'string') pending.push(value);
    }
  }
  return imports;
}

/** Keep legacy browser imports alone, but never mistake a local dynamic import for a bundled helper. */
function rejectLocalDynamicImports(tree, path, localWorkspace) {
  const pending = [tree];
  while (pending.length) {
    const node = pending.pop();
    if (node.type === 'ImportExpression' && (localWorkspace || typeof node.source?.value === 'string' && /^(?:\.\.?\/|\/(?!\/))/.test(node.source.value))) {
      throw fault('WORKSPACE_UNSUPPORTED', `Local workspace imports must use static import declarations: ${path}`);
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) { for (const child of value) if (child && typeof child.type === 'string') pending.push(child); }
      else if (value && typeof value.type === 'string') pending.push(value);
    }
  }
}

/** Prepare immutable dependency bytes and a deterministic optional module bundle.
 * @param {string} source Exact entry userscript source. @param {object} [previous] Prior immutable record.
 * @param {object} context Host-owned workspace binding.
 * @param {string} context.scriptsDirectory Absolute root. @param {string} context.filename Entry relative filename.
 * @param {Map<string,Buffer>} [context.overlays] Trusted hypothetical import bytes; no files are written.
 * @returns {Promise<object>} Existing prepared fields plus executionHash/localFiles/compiledSource when workspace-backed.
 * @throws {Error} Invalid metadata/code, unsafe/missing dependencies, cycles, or bounded compiler failure.
 */
export async function prepareWorkspace(source, previous, { scriptsDirectory, filename, overlays } = {}) {
  requireValid(typeof scriptsDirectory === 'string' && typeof filename === 'string', 'A workspace root and entry filename are required.');
  const root = resolve(scriptsDirectory); localName(root, filename);
  await noLinks(root); requireValid((await stat(root))?.isDirectory(), 'The scripts workspace must be a directory.');
  requireValid(overlays === undefined || overlays instanceof Map, 'Workspace overlays must be a trusted map.');
  const overlayFiles = new Map();
  if (overlays) for (const [path, bytes] of overlays) {
    localName(root, path); requireValid(Buffer.isBuffer(bytes), 'Invalid workspace overlay bytes.'); requireBudget('dependencyBytes', bytes.length, 'A workspace file');
    requireValid(!overlayFiles.has(fileKey(path)), 'Conflicting case aliases in workspace overlays.');
    overlayFiles.set(fileKey(path), { path, bytes });
  }
  const metadata = parseMetadata(source), entryHash = await sourceHash(source), cached = previous && memo.get(previous);
  let bytesRead = 0;
  const files = new Map();
  /** Read once per normalized file; the inventory preserves exact bytes for Git and replica verification. */
  async function local(path) {
    const key = fileKey(path); if (files.has(key)) return files.get(key);
    const absolute = ownedPath(root, path); await noLinks(absolute, true);
    const existing = await stat(absolute);
    requireValid(!existing || existing.isFile(), `Workspace dependency is not an ordinary file: ${path}`);
    const overlay = overlayFiles.get(key), bytes = overlay ? Buffer.from(overlay.bytes) : await readBytes(absolute, budgets().dependencyBytes);
    if (bytes === null) throw fault('DEPENDENCY_NOT_FOUND', `Workspace dependency is missing: ${path}`, { path });
    bytesRead += bytes.length;
    requireValid(files.size < MAX_FILES, 'Workspace dependencies exceed 64 files.'); requireBudget('dependenciesBytes', bytesRead, 'Workspace dependencies');
    const canonical = existing ? relative(root, await realpath(absolute)).split(sep).join('/') : overlay?.path ?? path;
    ownedPath(root, canonical);
    const item = { path: canonical, sourceHash: digest(bytes), base64: bytes.toString('base64'), bytes };
    files.set(key, item); return item;
  }
  if (!overlays && cached && cached.root === root && cached.filename === filename && cached.sourceHash === entryHash) {
    let same = true;
    for (const file of cached.result.localFiles || []) if ((await local(file.path)).sourceHash !== file.sourceHash) same = false;
    if (same) { const result = structuredClone(cached.result); result.resources = Object.assign(Object.create(null), result.resources); return result; }
    // A changed graph is rebuilt from its current declarations, not the stale inventory.
    files.clear(); bytesRead = 0;
  }
  let entryTree, module = false;
  try { entryTree = syntax(source, filename); }
  catch (classicError) {
    try { entryTree = syntax(source, filename, 'module'); module = entryTree.body.some(node => /^(Import|Export)/.test(node.type)); }
    catch { throw classicError; }
    if (!module) throw classicError;
  }
  const localWorkspace = [...metadata.requires, ...metadata.resources.map(item => item.url)].some(address => dependencyKind(address) === 'local');
  if (!module) rejectLocalDynamicImports(entryTree, filename, localWorkspace);
  const requires = [], resources = Object.create(null);
  /** Resolve declared resource/require bytes while retaining declaration spelling and remote caching. */
  async function declared(address, cachedItem) {
    if (dependencyKind(address) === 'remote') return cachedItem?.url === address ? structuredClone(cachedItem) : dependency(address);
    const path = workspacePath(root, filename, address);
    requireValid(fileKey(path) !== fileKey(filename), 'An entry cannot require itself.');
    const item = await local(path);
    return { url: address, text: new TextDecoder().decode(item.bytes), base64: item.base64, type: types[path.split('.').at(-1).toLowerCase()] || 'application/octet-stream' };
  }
  for (const address of metadata.requires) {
    const item = await declared(address, previous?.requires?.find(item => item.url === address));
    if (dependencyKind(address) === 'local') javascript(Buffer.from(item.base64, 'base64'), address);
    const tree = syntax(item.text, address);
    if (dependencyKind(address) === 'local') rejectLocalDynamicImports(tree, address, true);
    requires.push(item);
  }
  for (const item of metadata.resources) resources[item.name] = await declared(item.url, previous?.resources?.[item.name]);
  let compiledSource;
  if (module) {
    const modules = new Map([[fileKey(filename), { path: filename, text: source, tree: entryTree, loader: 'js' }]]), active = new Set(), done = new Set();
    /** Build the complete acyclic local graph before esbuild sees any source. */
    async function visit(path) {
      const key = fileKey(path);
      if (active.has(key)) throw fault('DEPENDENCY_CYCLE', `Workspace import cycle includes ${path}.`);
      if (done.has(key)) return;
      active.add(key);
      let item = modules.get(key);
      if (!item) {
        requireValid(/\.(?:m?js|json|css|txt|html)$/i.test(path), 'Imports require an explicit .js, .mjs, .json, .css, .txt or .html filename; use @resource for binary assets.');
        const file = await local(path), text = javascript(file.bytes, path);
        const loader = /\.(?:m?js)$/i.test(path) ? 'js' : /\.json$/i.test(path) ? 'json' : 'text';
        item = { path: file.path, text, tree: loader === 'js' ? syntax(text, file.path, 'module') : null, loader }; modules.set(key, item);
      }
      for (const address of item.tree ? moduleEdges(item.tree, item.path) : []) await visit(workspacePath(root, item.path, address));
      active.delete(key); done.add(key);
    }
    await visit(filename);
    const { build } = await import('esbuild');
    try {
      const result = await build({
        entryPoints: ['scriptmcp-entry'], bundle: true, write: false, format: 'esm', platform: 'browser', target: 'esnext', treeShaking: false,
        sourcemap: false, legalComments: 'inline', charset: 'utf8', logLevel: 'silent', tsconfigRaw: {},
        plugins: [{ name: 'scriptmcp-owned-workspace', setup(builder) {
          builder.onResolve({ filter: /.*/ }, args => {
            if (args.kind === 'entry-point') return { path: 'virtual-entry', namespace: 'scriptmcp-entry' };
            if (args.namespace === 'scriptmcp-entry') return { path: filename, namespace: 'scriptmcp-module' };
            requireValid(args.kind === 'import-statement', 'Only static local JavaScript imports are supported.');
            const path = workspacePath(root, args.importer, args.path), item = modules.get(fileKey(path));
            requireValid(Boolean(item), `Unresolved workspace module: ${path}`);
            return { path: item.path, namespace: 'scriptmcp-module' };
          });
          builder.onLoad({ filter: /.*/, namespace: 'scriptmcp-entry' }, () => ({ contents: `import ${JSON.stringify('./' + filename)};`, loader: 'js' }));
          builder.onLoad({ filter: /.*/, namespace: 'scriptmcp-module' }, args => { const item = modules.get(fileKey(args.path)); return { contents: item.text, loader: item.loader }; });
        } }]
      });
      requireValid(result.outputFiles.length === 1, 'Workspace compilation must produce one script.');
      // Native ESM is strict. Keep that semantic inside the module scope while
      // preserving the surrounding classic @require code's existing behavior.
      compiledSource = `await (async () => {\n'use strict';\n${result.outputFiles[0].text}\n})();`;
      requireBudget('bundleBytes', Buffer.byteLength(compiledSource), 'The compiled workspace');
      syntax(compiledSource, filename + ' (compiled)');
    } catch (error) { if (error.code) throw error; throw fault('WORKSPACE_COMPILE_ERROR', error.errors?.[0]?.text || error.message); }
  }
  const prepared = { metadata, sourceHash: entryHash, requires, resources };
  if (files.size || module) {
    if (compiledSource !== undefined) prepared.compiledSource = compiledSource;
    prepared.localFiles = [...files.values()].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0).map(({ path, sourceHash, base64 }) => ({ path, sourceHash, base64 }));
    prepared.executionHash = await workspaceExecutionHash(prepared);
  }
  if (previous && !overlays) memo.set(previous, { root, filename, sourceHash: entryHash, result: structuredClone(prepared) });
  return prepared;
}
