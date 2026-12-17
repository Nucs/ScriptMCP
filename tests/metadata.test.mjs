/** Tests for execution scopes, declared capabilities and lossless JSON/source handling. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { keptFixtureFiles } from './kept-fixtures.mjs';
import { parseMetadata, urlMatches, connectedUrl, dependencyKind } from '../extension/lib/metadata.js';
import { jsonValue, valueObject, sourceHash } from '../extension/lib/common.js';
import { keptUserscriptsDirectory } from './dev-paths.mjs';

/** Build a small test header. @param {string[]} tags Additional tags. @returns {string} Source. */
function source(tags = []) { return ['// ==UserScript==', '// @name בדיקה', '// @namespace test', '// @match https://example.com/*', ...tags.map(tag => '// @' + tag), '// ==/UserScript==', 'void 0;', ''].join('\n'); }

test('all nine kept userscripts parse without copying or changing them', async () => {
  const directory = pathToFileURL(keptUserscriptsDirectory() + sep);
  const files = keptFixtureFiles;
  assert.equal(files.length, 9);
  for (const file of files) {
    const body = await readFile(new URL(file, directory), 'utf8');
    const metadata = parseMetadata(body);
    assert.ok(metadata.name); assert.equal(metadata.noframes, true);
    assert.match(await sourceHash(body), /^[a-f0-9]{64}$/);
  }
});
test('preserves Unicode metadata and hashes exact newline bytes', async () => {
  const body = source(); assert.equal(parseMetadata(body).name, 'בדיקה');
  assert.notEqual(await sourceHash(body), await sourceHash(body.replaceAll('\n', '\r\n')));
});
test('match boundaries exclude suffix lookalikes, other schemes and wrong paths', () => {
  const metadata = parseMetadata(source(['match https://*.test.example/path*']));
  assert.equal(urlMatches(metadata, 'https://example.com/a?b=1'), true);
  assert.equal(urlMatches(metadata, 'https://sub.test.example/path?q=1'), true);
  for (const address of ['https://notexample.com/', 'http://example.com/', 'https://test.example/no', 'https://example.com.evil.invalid/']) assert.equal(urlMatches(metadata, address), false, address);
});
test('include is union with match, while exclusions override both', () => {
  const metadata = parseMetadata(source(['include https://other.example/*', 'exclude *private*', 'exclude-match https://example.com/no*']));
  assert.equal(urlMatches(metadata, 'https://other.example/yes'), true);
  assert.equal(urlMatches(metadata, 'https://example.com/no'), false);
  assert.equal(urlMatches(metadata, 'https://other.example/private'), false);
});
test('regex include works and malformed expressions/patterns fail', () => {
  const metadata = parseMetadata(source(['include /^https:\/\/alternate\.example\/ok$/']));
  assert.equal(urlMatches(metadata, 'https://alternate.example/ok'), true);
  assert.throws(() => parseMetadata(source(['include /[/'])));
  assert.throws(() => parseMetadata(source(['match https://bad*host.example/*'])));
  assert.throws(() => parseMetadata(source(['match javascript://*/*'])));
});
test('unsupported grants and execution clauses never silently degrade', () => {
  for (const tag of ['grant GM_audio', 'run-at context-menu', 'sandbox raw', 'unwrap']) assert.throws(() => parseMetadata(source([tag])), /not supported|Unsupported/);
  assert.throws(() => parseMetadata(source(['grant none', 'grant GM_setValue'])), /cannot be mixed/);
});
test('extended declared browser APIs and granular cookies are accepted without inventing grants', () => {
  const grants = ['unsafeWindow', 'GM_registerMenuCommand', 'GM.openInTab', 'GM_getTab', 'GM_saveTab', 'GM.getTabs', 'GM_discardTab', 'GM.discardTab', 'GM_setClipboard', 'GM.download', 'GM_notification', 'GM_cookie.list', 'GM.cookie.set'];
  assert.deepEqual(parseMetadata(source(grants.map(value => 'grant ' + value))).grants, grants);
});
test('missing names/scopes and duplicate resources are rejected', () => {
  assert.throws(() => parseMetadata(source().replace('// @name בדיקה', '')));
  assert.throws(() => parseMetadata(source().replace('// @match https://example.com/*', '')));
  assert.throws(() => parseMetadata(source(['resource a https://example.com/a', 'resource a https://example.com/b'])));
});

test('dependency declarations accept explicit workspace paths and preserve spaces and remote integrity URLs', () => {
  const metadata = parseMetadata(source(['require ../shared/My helper.js', 'require /core/global.js', 'resource style ./theme/dark gray.css', 'require https://example.com/library.js#sha256=abc']));
  assert.deepEqual(metadata.requires, ['../shared/My helper.js', '/core/global.js', 'https://example.com/library.js#sha256=abc']);
  assert.deepEqual(metadata.resources, [{ name: 'style', url: './theme/dark gray.css' }]);
  assert.equal(dependencyKind('./same folder.js'), 'local'); assert.equal(dependencyKind('https://example.com/a?b=1'), 'remote');
  for (const path of ['bare-package', 'file:///C:/private.js', 'C:/private.js', '//server/share.js', '\\\\server\\share.js', './a\\b.js', './a.js?query', './a.js#part', './%2e%2e/private.js', 'https://user:password@example.com/a.js']) {
    assert.throws(() => parseMetadata(source(['require ' + path])), undefined, path);
    assert.throws(() => parseMetadata(source(['resource file ' + path])), undefined, path);
  }
});
test('@connect allows declared hosts and same origin, never URL lookalikes', () => {
  const metadata = parseMetadata(source(['connect API.Example.ORG']));
  assert.equal(connectedUrl(metadata, '/relative', 'https://example.com/').href, 'https://example.com/relative');
  assert.equal(connectedUrl(metadata, 'https://api.example.org/data', 'https://example.com/').hostname, 'api.example.org');
  for (const address of ['https://api.example.org.evil.invalid/data', 'file:///etc/passwd', 'https://user:password@api.example.org/']) assert.throws(() => connectedUrl(metadata, address, 'https://example.com/'));
});
test('JSON validation rejects silent loss and preserves prototype-named own values', () => {
  for (const value of [NaN, Infinity, undefined, 1n, new Date(), { nested: undefined }, Array(2)]) assert.throws(() => jsonValue(value));
  const cyclic = {}; cyclic.self = cyclic; assert.throws(() => jsonValue(cyclic));
  const object = valueObject(JSON.parse('{"__proto__":{"safe":true},"constructor":42}'));
  assert.equal(Object.hasOwn(object, '__proto__'), true); assert.equal(object.constructor, 42);
  assert.equal({}.safe, undefined);
});
