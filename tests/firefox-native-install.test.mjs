/** The Windows registry fixture is a unique test name; production registration/home are never touched. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, writeFile, rm, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
const exec = promisify(execFile), installer = fileURLToPath(new URL('../scripts/install-firefox-native.ps1', import.meta.url));

test('Firefox native installer registers only a uniquely named owned manifest and refuses unrelated replacement', { skip: process.platform !== 'win32', timeout: 20000 }, async t => {
  const base = await mkdtemp(join(tmpdir(), 'scriptmcp-firefox-install-')), home = join(base, 'home'), output = join(base, 'native'), nativeName = 'com.scriptmcp.test_' + randomUUID().replaceAll('-', '');
  const invoke = (...extra) => exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', installer, '-Home', home, '-NativeName', nativeName, '-OutputDirectory', output, ...extra], { windowsHide: true, timeout: 10000 });
  t.after(async () => {
    await invoke('-Uninstall');
    assert.equal(dirname(resolve(base)), resolve(tmpdir())); assert.ok(base.includes('scriptmcp-firefox-install-')); await rm(base, { recursive: true, force: true });
  });
  const installed = JSON.parse((await invoke()).stdout), manifest = JSON.parse(await readFile(installed.manifestPath, 'utf8'));
  assert.equal(installed.registered, true); assert.equal(manifest.name, nativeName); assert.equal(manifest.type, 'stdio');
  assert.deepEqual(manifest.allowed_extensions, ['scriptmcp@scriptmcp.local']); assert.equal(manifest.path, installed.launcherPath);
  const launcher = await readFile(installed.launcherPath, 'utf8');
  assert.ok(launcher.includes('set "SCRIPTMCP_HOME=' + home + '"')); assert.match(launcher, /native-host\.mjs" %\*/);
  assert.equal(launcher.includes('--token'), false);
  await assert.rejects(stat(join(home, 'config.json')), { code: 'ENOENT' }, 'Registration must not start/init the shared daemon.');
  assert.equal(JSON.parse((await invoke()).stdout).registered, true, 'Owned reinstall is supported.');
  const foreign = join(base, 'foreign');
  await assert.rejects(exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', installer, '-Home', home, '-NativeName', nativeName, '-OutputDirectory', foreign], { windowsHide: true, timeout: 10000 }), /unrelated native host registration/);
  const original = await readFile(installed.manifestPath);
  await writeFile(installed.manifestPath, JSON.stringify({ ...manifest, allowed_extensions: ['other@example'] }));
  try { await assert.rejects(invoke(), /Existing native manifest/); }
  finally { await writeFile(installed.manifestPath, original); }
  const removed = JSON.parse((await invoke('-Uninstall')).stdout); assert.equal(removed.unregistered, true);
  assert.equal(JSON.parse((await invoke('-Uninstall')).stdout).unregistered, false);
});
