/** Workspace compiler tests use disposable source trees; generated fixture execution is isolated in a VM. */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { parse } from 'acorn';
import vm from 'node:vm';
import { prepareWorkspace, workspacePath } from '../server/workspace.mjs';
import { validateWorkspacePackage } from '../extension/lib/workspace-package.js';
import { setBudgets } from '../extension/lib/common.js';
import { sourceHash } from '../extension/lib/common.js';

/** @param {string} body Entry code. @param {string[]} tags Additional header lines. @returns {string} Exact fixture entry. */
function source(body = 'void 0;', tags = []) { return ['// ==UserScript==', '// @name Workspace fixture', '// @namespace workspace-tests', '// @match https://example.invalid/*', '// @grant none', ...tags.map(tag => '// @' + tag), '// ==/UserScript==', body, ''].join('\n'); }
/** @param {object} t Test context. @returns {Promise<object>} Bounded source tree and preparation helper. */
async function fixture(t) {
  const base = await fs.mkdtemp(join(tmpdir(), 'scriptmcp-workspace-')), scriptsDirectory = join(base, 'scripts'); await fs.mkdir(scriptsDirectory);
  t.after(async () => { assert.equal(dirname(resolve(base)), resolve(tmpdir())); assert.ok(base.includes('scriptmcp-workspace-')); await fs.rm(base, { recursive: true, force: true }); });
  const write = async (path, content) => { const absolute = join(scriptsDirectory, ...path.split('/')); await fs.mkdir(dirname(absolute), { recursive: true }); await fs.writeFile(absolute, content); return absolute; };
  return { base, scriptsDirectory, write, prepare: (body, previous, extra = {}) => prepareWorkspace(body, previous, { scriptsDirectory, filename: 'feature/main.user.js', ...extra }) };
}

test('classic entries keep their old prepared shape and exact source hash', async t => {
  const { prepare } = await fixture(t), text = '\uFEFF' + source('await Promise.resolve();\nreturn;').replaceAll('\n', '\r\n');
  const result = await prepare(text);
  assert.deepEqual(Object.keys(result).sort(), ['metadata', 'requires', 'resources', 'sourceHash']);
  assert.equal(result.sourceHash, await sourceHash(text)); assert.deepEqual(result.requires, []);
});

test('local require/resource snapshots preserve declared order, raw bytes, canonical inventory and package validation', async t => {
  const { write, prepare } = await fixture(t);
  await write('core/first.js', '\uFEFFconst first = 1;\r\n'); await write('feature/second.js', 'const second = first + 1;');
  const asset = Buffer.from([0, 1, 2, 255]); await write('core/icon.png', asset);
  const text = source('void second;', ['require /core/first.js', 'require ./second.js', 'resource icon ../core/icon.png']);
  const result = await prepare(text);
  assert.deepEqual(result.requires.map(item => item.url), ['/core/first.js', './second.js']);
  assert.equal(result.requires[0].text, 'const first = 1;\r\n');
  assert.equal(result.resources.icon.url, '../core/icon.png'); assert.equal(result.resources.icon.type, 'image/png');
  assert.deepEqual(Buffer.from(result.resources.icon.base64, 'base64'), asset);
  assert.deepEqual(result.localFiles.map(item => item.path), ['core/first.js', 'core/icon.png', 'feature/second.js']);
  assert.equal(result.compiledSource, undefined); await validateWorkspacePackage(text, result);
});

test('local modules, reexports, top-level await and text/JSON imports bundle deterministically without executing', async t => {
  const { write, prepare, scriptsDirectory } = await fixture(t);
  await write('core/util.js', 'export const answer = 40;'); await write('shared/api.mjs', 'export {answer} from "/core/util.js";');
  await write('feature/settings.json', '{"increment":2}'); await write('feature/style.css', 'body { color: gray; }');
  const text = source('import {answer} from "../shared/api.mjs";\nimport settings from "./settings.json";\nimport css from "./style.css";\nawait Promise.resolve();\nexport const total = answer + settings.increment;\nglobalThis.__compilerNeverExecutes = [total,css];');
  const result = await prepare(text), repeated = await prepare(text);
  assert.equal(globalThis.__compilerNeverExecutes, undefined);
  assert.equal(result.compiledSource, repeated.compiledSource); assert.equal(result.executionHash, repeated.executionHash);
  assert.equal(result.compiledSource.includes(scriptsDirectory), false, 'Do not embed machine paths.');
  parse(result.compiledSource, { ecmaVersion: 'latest', sourceType: 'script', allowAwaitOutsideFunction: true });
  assert.deepEqual(result.localFiles.map(item => item.path), ['core/util.js', 'feature/settings.json', 'feature/style.css', 'shared/api.mjs']);
  assert.match(result.compiledSource, /await Promise.resolve/); assert.match(result.compiledSource, /body \{ color: gray;/);
  await validateWorkspacePackage(text, result);
});

test('compiled modules retain strict function semantics without making classic require code strict', async t => {
  const { prepare, write } = await fixture(t);
  await write('core/classic.js', 'var classicValue = 7;\nfunction classicReceiver(){ return this; }\nglobalThis.classicThisIsGlobal = classicReceiver() === globalThis;\nclassicImplicit = 9;');
  await write('feature/helper.js', 'export function receiver(){ return this; }\nexport function implicit(){ moduleImplicit = 1; }');
  const result = await prepare(source('import { receiver, implicit } from "./helper.js";\nglobalThis.moduleThisIsUndefined = receiver() === undefined;\nglobalThis.classicValueSeen = classicValue;\ntry { implicit(); } catch (error) { globalThis.moduleImplicitRejected = error.name === "ReferenceError"; }', ['require /core/classic.js']));
  const scope = {};
  // This is the engine's classic async body shape: declared requires precede
  // the compiled module wrapper. Only these fixed test fixtures are executed.
  await vm.runInNewContext('(async function(){\n' + result.requires.map(item => item.text).join('\n;\n') + '\n;\n' + result.compiledSource + '\n}).call(globalThis)', scope, { timeout: 1000 });
  assert.equal(scope.moduleThisIsUndefined, true);
  assert.equal(scope.moduleImplicitRejected, true); assert.equal(Object.hasOwn(scope, 'moduleImplicit'), false);
  assert.equal(scope.classicThisIsGlobal, true); assert.equal(scope.classicImplicit, 9); assert.equal(scope.classicValueSeen, 7);
});

test('dependency edits invalidate cached packages without changing entry source identity', async t => {
  const { write, prepare } = await fixture(t); await write('core/shared.js', 'export const value = 1;');
  const text = source('import {value} from "/core/shared.js";\nvoid value;'), previous = {};
  const first = await prepare(text, previous), cached = await prepare(text, previous);
  assert.deepEqual(cached, first);
  await write('core/shared.js', 'export const value = 2;');
  const changed = await prepare(text, previous);
  assert.equal(changed.sourceHash, first.sourceHash); assert.notEqual(changed.executionHash, first.executionHash);
});

test('cached graphs reject deleted helpers and filenames bind relative dependency resolution', async t => {
  const { write, prepare, scriptsDirectory } = await fixture(t);
  await write('feature/helper.js', 'export const value = 1;'); await write('other/helper.js', 'export const value = 2;');
  const text = source('import {value} from "./helper.js"; void value;'), previous = {};
  const first = await prepare(text, previous), moved = await prepare(text, previous, { filename: 'other/main.user.js' });
  assert.notEqual(first.executionHash, moved.executionHash); assert.equal(moved.localFiles[0].path, 'other/helper.js');
  await fs.unlink(join(scriptsDirectory, 'other/helper.js'));
  await assert.rejects(prepare(text, previous, { filename: 'other/main.user.js' }), { code: 'DEPENDENCY_NOT_FOUND' });
});

test('resolver rejects escape paths, OS locations, reserved folders, missing and linked files', async t => {
  const { prepare, base, scriptsDirectory } = await fixture(t);
  for (const address of ['../../outside.js', '/../../outside.js', 'file:///private.js', 'C:/private.js', '//server/private.js', 'node:fs', 'package', './a\\b.js', './a.js?x', './%2e%2e/x.js', '/.git/config', '/node_modules/library/index.js']) {
    await assert.rejects(prepare(source(`import ${JSON.stringify(address)};`)), undefined, address);
  }
  await assert.rejects(prepare(source('import "./missing.js";')), { code: 'DEPENDENCY_NOT_FOUND' });
  await fs.mkdir(join(base, 'outside')); await fs.writeFile(join(base, 'outside', 'helper.js'), 'export const x = 1;');
  await fs.symlink(join(base, 'outside'), join(scriptsDirectory, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(prepare(source('import "/linked/helper.js";')), { code: 'UNSAFE_PATH' });
  assert.throws(() => workspacePath(scriptsDirectory, 'main.user.js', '../outside.js'));
});

test('module cycles, dynamic imports, import.meta and CommonJS fail explicitly', async t => {
  const { prepare, write } = await fixture(t);
  await write('core/a.js', 'import "./b.js"; export const a=1;'); await write('core/b.js', 'import "./a.js";');
  await assert.rejects(prepare(source('import "/core/a.js";')), { code: 'DEPENDENCY_CYCLE' });
  for (const body of ['export const x = import("./helper.js");', 'export const x = import.meta.url;', 'export const x = require("./helper.js");']) await assert.rejects(prepare(source(body)), { code: 'WORKSPACE_UNSUPPORTED' });
  await write('core/bad.js', Buffer.from([255, 254, 0]));
  await assert.rejects(prepare(source('import "/core/bad.js";')), { code: 'INVALID_UTF8' });
});

test('trusted overlays compile missing helpers without creating files and retain path safety', async t => {
  const { prepare, scriptsDirectory } = await fixture(t), text = source('import {x} from "/core/helper.js"; void x;');
  const result = await prepare(text, undefined, { overlays: new Map([['core/helper.js', Buffer.from('export const x=7;')]]) });
  assert.equal(result.localFiles[0].path, 'core/helper.js');
  await assert.rejects(fs.stat(join(scriptsDirectory, 'core/helper.js')), { code: 'ENOENT' });
  await assert.rejects(prepare(text, undefined, { overlays: new Map([['../outside.js', Buffer.from('')]]) }));
});

test('Windows overlays resolve case aliases to the canonical archived spelling and reject ambiguous keys', { skip: process.platform !== 'win32' }, async t => {
  const { prepare } = await fixture(t), bytes = Buffer.from('export const x=7;');
  const result = await prepare(source('import {x} from "/core/helper.js"; import "/CORE/HELPER.js"; void x;'), undefined, { overlays: new Map([['Core/Helper.js', bytes]]) });
  assert.deepEqual(result.localFiles.map(item => item.path), ['Core/Helper.js']);
  assert.equal(result.compiledSource.match(/var x = 7/g).length, 1);
  await assert.rejects(prepare(source('import "/core/helper.js";'), undefined, { overlays: new Map([['Core/Helper.js', bytes], ['core/helper.js', bytes]]) }), /case aliases/);
});

test('dynamic local imports are explicit errors while legacy remote imports and classic AMD calls retain their behavior', async t => {
  const { prepare, write } = await fixture(t);
  await assert.rejects(prepare(source('void import("./helper.js");')), { code: 'WORKSPACE_UNSUPPORTED' });
  await assert.rejects(prepare(source('void import("/core/helper.js");')), { code: 'WORKSPACE_UNSUPPORTED' });
  await write('core/classic.js', 'function require(name) { return name; }\nrequire("legacy-amd");');
  const classic = await prepare(source('require("entry-amd");', ['require /core/classic.js']));
  assert.equal(classic.compiledSource, undefined); assert.equal(classic.requires.length, 1);
  await assert.rejects(prepare(source('const path="remote"; void import(path);', ['require /core/classic.js'])), { code: 'WORKSPACE_UNSUPPORTED' });
  const remote = await prepare(source('void import("https://example.invalid/legacy.js");'));
  assert.equal(remote.executionHash, undefined);
});

test('remote dependencies retain immutable cache and normal integrity behavior', async t => {
  const { prepare } = await fixture(t); let requests = 0;
  const server = createServer((req, res) => { requests++; res.setHeader('content-type', 'text/javascript'); res.end('const remote = 1;'); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => new Promise(resolve => server.close(resolve)));
  const address = `http://127.0.0.1:${server.address().port}/helper.js#sha256=${await sourceHash('const remote = 1;')}`;
  const text = source('void remote;', ['require ' + address]), first = await prepare(text), next = await prepare(text, first);
  assert.equal(requests, 1); assert.deepEqual(next, first); assert.equal(first.executionHash, undefined);
});

test('local files are bounded by individual, closure byte and graph file limits', async t => {
  // 0.10.0: byte limits are budgets. The test sets the 0.9 values (2 MiB per file, 4 MiB together) and restores the
  // defaults afterwards, proving that the configured budgets, not constants, decide.
  setBudgets({ dependencyBytes: 2 * 1024 * 1024, dependenciesBytes: 4 * 1024 * 1024 }); t.after(() => setBudgets(undefined));
  const { prepare, write } = await fixture(t);
  await write('core/large.txt', Buffer.alloc(2 * 1024 * 1024 + 1));
  await assert.rejects(prepare(source('void 0;', ['resource large /core/large.txt'])), /exceeds|exceed|budget/);
  const imports = [];
  for (let i = 0; i < 65; i++) { await write(`many/${i}.js`, `export const value${i}=${i};`); imports.push(`import "/many/${i}.js";`); }
  await assert.rejects(prepare(source(imports.join('\n'))), /64 files/);
  for (let i = 0; i < 3; i++) await write(`big/${i}.txt`, Buffer.alloc(1500000, 65));
  await assert.rejects(prepare(source('void 0;', [0,1,2].map(i => `resource asset${i} /big/${i}.txt`))), /4 MiB budget/);
});

test('Windows case aliases share one canonical module and inventory spelling', { skip: process.platform !== 'win32' }, async t => {
  const { prepare, write } = await fixture(t); await write('Shared/Utility.js', 'globalThis.__caseAliasFixture = 1; export const x=1;');
  const result = await prepare(source('import {x} from "/shared/utility.js"; import "/Shared/UTILITY.js"; void x;'));
  assert.deepEqual(result.localFiles.map(item => item.path), ['Shared/Utility.js']);
  assert.equal(result.compiledSource.match(/__caseAliasFixture/g).length, 1);
});
