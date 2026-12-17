/**
 * sign-firefox.ps1 refusal contracts: every check that runs before anything is uploaded to addons.mozilla.org.
 * Each case runs a byte-identical copy of the script inside a private temporary project layout, so the real
 * dist/, deployed/ and %LOCALAPPDATA%\ScriptMCP\amo-credentials.json are never read or written. No case supplies
 * a decryptable key of the right shape, so no case can reach npx/web-ext or the network.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';

const exec = promisify(execFile);
const signer = fileURLToPath(new URL('../scripts/sign-firefox.ps1', import.meta.url));
const ID = 'scriptmcp@scriptmcp.local';

/** A Firefox manifest as scripts/firefox-manifest.mjs emits it, with overridable gecko settings and version.
 * @param {object} [gecko] Replacement browser_specific_settings.gecko. @param {string} [version] Manifest version.
 * @returns {string} JSON text. */
function firefoxManifest(gecko = { id: ID, strict_min_version: '153.0', data_collection_permissions: { required: ['browsingActivity', 'websiteContent'] } }, version = '1.2.3') {
  return JSON.stringify({ manifest_version: 3, name: 'ScriptMCP', version, browser_specific_settings: { gecko } });
}

/** Protect a value with DPAPI for the current user, exactly as save-amo-credentials.ps1 does, including its explicit
 * module import: under a PowerShell 7 parent, Windows PowerShell cannot autoload ConvertTo-SecureString otherwise.
 * @param {string} value Plain text without quotes (test data only). @returns {Promise<string>} DPAPI hex string.
 * @throws {Error} PowerShell failure. */
async function protect(value) {
  const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    `Import-Module (Join-Path $PSHOME 'Modules\\Microsoft.PowerShell.Security\\Microsoft.PowerShell.Security.psd1'); ` +
    `ConvertTo-SecureString -String '${value}' -AsPlainText -Force | ConvertFrom-SecureString`], { windowsHide: true, timeout: 15000 });
  return stdout.trim();
}

test('Firefox signing refuses stale, undeclared, already-signed or keyless builds before any upload', { skip: process.platform !== 'win32', timeout: 120000 }, async t => {
  const base = await mkdtemp(join(tmpdir(), 'scriptmcp-firefox-sign-'));
  t.after(async () => {
    // Remove only the private layout this test created under the system temporary folder.
    assert.equal(dirname(resolve(base)), resolve(tmpdir())); assert.ok(base.includes('scriptmcp-firefox-sign-'));
    await rm(base, { recursive: true, force: true });
  });
  const dist = join(base, 'dist', 'firefox'), deployed = join(base, 'deployed'), credentials = join(base, 'amo-credentials.json');
  await mkdir(join(base, 'scripts'), { recursive: true }); await mkdir(join(base, 'extension'), { recursive: true });
  await copyFile(signer, join(base, 'scripts', 'sign-firefox.ps1'));
  await writeFile(join(base, 'extension', 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'ScriptMCP', version: '1.2.3' }));
  /** Run the copied signer; resolves only on exit 0, which no case below may reach. */
  const sign = () => exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(base, 'scripts', 'sign-firefox.ps1'), '-CredentialsPath', credentials], { windowsHide: true, timeout: 20000 });

  await assert.rejects(sign(), /dist\\firefox is missing/, 'No build: refuse before reading anything else.');

  await mkdir(dist, { recursive: true }); await writeFile(join(dist, 'background.js'), 'export {};\n');
  await writeFile(join(dist, 'manifest.json'), firefoxManifest({ id: 'other@example', strict_min_version: '153.0', data_collection_permissions: { required: ['none'] } }));
  await assert.rejects(sign(), /add-on ID 'other@example'/, 'A foreign ID would register a different add-on on AMO.');

  await writeFile(join(dist, 'manifest.json'), firefoxManifest({ id: ID, strict_min_version: '153.0' }));
  await assert.rejects(sign(), /lacks data_collection_permissions/, 'AMO refuses new add-ons without the declaration.');

  await writeFile(join(dist, 'manifest.json'), firefoxManifest(undefined, '1.2.2'));
  await assert.rejects(sign(), /is version 1\.2\.2 but the source is 1\.2\.3/, 'A stale build must be rebuilt, not signed.');

  await writeFile(join(dist, 'manifest.json'), firefoxManifest());
  await mkdir(join(deployed, 'firefox'), { recursive: true });
  await writeFile(join(deployed, 'firefox-state.json'), JSON.stringify({ version: '1.2.3', xpi: 'x.xpi' }));
  await assert.rejects(sign(), /Version 1\.2\.3 is already signed/, 'AMO signs a version once; the receipt says it happened.');
  await rm(join(deployed, 'firefox-state.json'));
  await writeFile(join(deployed, 'firefox', 'scriptmcp-1.2.3.xpi'), 'staged');
  await assert.rejects(sign(), /already staged/, 'A staged XPI is never overwritten.');
  await rm(join(deployed, 'firefox', 'scriptmcp-1.2.3.xpi'));

  await assert.rejects(sign(), /No AMO API key at .*save-amo-credentials\.ps1 first/, 'Missing key: point at the dialog.');
  await writeFile(credentials, JSON.stringify({ format: 'other', version: 1 }));
  await assert.rejects(sign(), /Unrecognized AMO credentials file/);
  await writeFile(credentials, JSON.stringify({ format: 'scriptmcp-amo-credentials', version: 1, issuer: 'not-dpapi', secret: 'not-dpapi' }));
  await assert.rejects(sign(), /cannot be decrypted by this Windows user/, 'A copied or foreign file must not be guessed at.');
  // Decryptable but the wrong shape: still refused, so a mis-paste never reaches AMO as a failed login.
  await writeFile(credentials, JSON.stringify({ format: 'scriptmcp-amo-credentials', version: 1, issuer: await protect('pasted-label'), secret: await protect('short') }));
  await assert.rejects(sign(), /unexpected shape/);
});

/** A minimal stored (uncompressed) zip, enough for System.IO.Compression to read like an XPI.
 * @param {Array<[string, Buffer|string]>} entries Name and content per file, in archive order.
 * @returns {Buffer} The archive bytes. */
function zipStored(entries) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const [name, content] of entries) {
    const data = Buffer.from(content), file = Buffer.from(name), crc = crc32(data);
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50); local.writeUInt16LE(20, 4); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(file.length, 26);
    const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(file.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, file, data); centrals.push(central, file);
    offset += 30 + file.length + data.length;
  }
  const directory = Buffer.concat(centrals), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

test('Firefox signing stages an already-signed XPI only when it is the build: AMO\'s dropped manifest newline is the one tolerated difference', { skip: process.platform !== 'win32', timeout: 120000 }, async t => {
  const base = await mkdtemp(join(tmpdir(), 'scriptmcp-firefox-signed-'));
  t.after(async () => {
    // Remove only the private layout this test created under the system temporary folder.
    assert.equal(dirname(resolve(base)), resolve(tmpdir())); assert.ok(base.includes('scriptmcp-firefox-signed-'));
    await rm(base, { recursive: true, force: true });
  });
  const dist = join(base, 'dist', 'firefox'), deployed = join(base, 'deployed');
  await mkdir(join(base, 'scripts'), { recursive: true }); await mkdir(join(base, 'extension'), { recursive: true }); await mkdir(join(dist, 'lib'), { recursive: true });
  await copyFile(signer, join(base, 'scripts', 'sign-firefox.ps1'));
  await writeFile(join(base, 'extension', 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'ScriptMCP', version: '1.2.3' }));
  const manifestText = firefoxManifest() + '\n', build = { 'manifest.json': manifestText, 'background.js': 'export {};\n', 'lib/b.js': 'b\n', 'lib/B2.js': 'B\n' };
  for (const [name, content] of Object.entries(build)) await writeFile(join(dist, name), content);
  // web-ext's bookkeeping file in the source folder is not part of the build and must not count as one.
  await writeFile(join(dist, '.amo-upload-uuid'), 'not-a-build-file');
  const signature = [['META-INF/cose.sig', 'sig'], ['META-INF/manifest.mf', 'mf']];
  /** Write a fake signed XPI into the private layout and run the copied signer on it with -SignedXpi (no key is read).
   * @param {Array<[string, string]>} entries Archive entries as [name, content]. @returns {Promise<{stdout: string}>} The run's output.
   * @throws {Error} When the signer exits non-zero (its stderr is in the message). */
  const stageSigned = async entries => {
    const xpi = join(base, 'signed.xpi');
    await writeFile(xpi, zipStored(entries));
    return exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(base, 'scripts', 'sign-firefox.ps1'), '-SignedXpi', xpi, '-CredentialsPath', join(base, 'never-read.json')], { windowsHide: true, timeout: 20000 });
  };
  const good = [['manifest.json', manifestText.replace(/\n$/, '')], ['background.js', build['background.js']], ['lib/b.js', build['lib/b.js']], ['lib/B2.js', build['lib/B2.js']], ...signature];

  // Refusals first (nothing may be staged by them): a changed byte, a real manifest change, a missing, extra or
  // case-renamed file, and no Mozilla signature.
  const refusals = [
    [good.map(([n, c]) => n === 'background.js' ? [n, 'export {}; \n'] : [n, c]), /differs from the build in background\.js/],
    [good.map(([n, c]) => n === 'manifest.json' ? [n, c.replace('"ScriptMCP"', '"ScriptMCP "')] : [n, c]), /differs from the build in manifest\.json/],
    [good.filter(([n]) => n !== 'lib/b.js'), /lacks a build file: lib\/b\.js/],
    [[...good, ['lib/extra.js', 'x']], /holds a file the build does not have: lib\/extra\.js/],
    [good.map(([n, c]) => n === 'background.js' ? ['Background.js', c] : [n, c]), /holds a file the build does not have: Background\.js/],
    [good.filter(([n]) => !n.startsWith('META-INF/')), /carries no Mozilla signature/],
  ];
  for (const [entries, message] of refusals) {
    await assert.rejects(stageSigned(entries), message);
    await assert.rejects(stat(join(deployed, 'firefox-state.json')), { code: 'ENOENT' }, 'A refused XPI writes no receipt.');
    await assert.rejects(stat(join(deployed, 'firefox', 'scriptmcp-1.2.3.xpi')), { code: 'ENOENT' }, 'A refused XPI is never staged.');
  }

  const result = JSON.parse((await stageSigned(good)).stdout);
  assert.equal(result.origin, 'file'); assert.equal(result.manifest, 'final newline dropped by AMO'); assert.equal(result.files, 4);
  const staged = await readFile(join(deployed, 'firefox', 'scriptmcp-1.2.3.xpi'));
  assert.equal(result.xpiSha256, createHash('sha256').update(staged).digest('hex'));
  const receipt = JSON.parse(await readFile(join(deployed, 'firefox-state.json'), 'utf8'));
  // Ordinal order puts "lib/B2.js" before "lib/b.js"; a culture-aware sort would not.
  assert.deepEqual(Object.keys(receipt.fileHashes), ['background.js', 'lib/B2.js', 'lib/b.js', 'manifest.json']);
  assert.deepEqual(receipt.signature, ['META-INF/cose.sig', 'META-INF/manifest.mf']);
  /** Lower-case hex SHA-256 of a string's UTF-8 bytes, the receipt's hash form. @param {string} text Content. @returns {string} Digest. */
  const sha = text => createHash('sha256').update(text).digest('hex');
  assert.equal(receipt.buildManifestSha256, sha(manifestText));
  assert.equal(receipt.fileHashes['manifest.json'], sha(manifestText.replace(/\n$/, '')), 'Receipt hashes describe what Firefox installs.');
  const snapshot = Object.keys(receipt.fileHashes).map(name => { const text = name === 'manifest.json' ? manifestText.replace(/\n$/, '') : build[name]; return [name, Buffer.byteLength(text), sha(text)]; });
  assert.equal(receipt.snapshotHash, sha(JSON.stringify(snapshot)), 'snapshotHash follows the Chrome receipt formula.');
  await assert.rejects(stageSigned(good), /Version 1\.2\.3 is already signed/, 'The receipt then blocks a second staging of the version.');
});
