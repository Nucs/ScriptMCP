/**
 * save-amo-credentials.ps1 -FromStdin contracts, with fake keys in a private temporary folder: the stored file holds
 * only DPAPI strings that decrypt back to the input for this Windows user, refused input never reaches stderr or the
 * file, and a refusal leaves the previous key in place. The real %LOCALAPPDATA%\ScriptMCP file is never touched.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const saver = fileURLToPath(new URL('../scripts/save-amo-credentials.ps1', import.meta.url));

/** Run Windows PowerShell with the given arguments and standard input.
 * @param {string[]} args Arguments after the common PowerShell switches. @param {string} input Standard input text.
 * @returns {Promise<{code:number, stdout:string, stderr:string}>} Exit code and captured output.
 * @throws {Error} When PowerShell cannot be started or exceeds 20 seconds. */
function powershell(args, input) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', ...args], { windowsHide: true });
    let stdout = '', stderr = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('PowerShell timed out')); }, 20000);
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => { clearTimeout(timer); resolvePromise({ code, stdout, stderr }); });
    child.stdin.end(input);
  });
}

/** Decrypt a stored key file the way sign-firefox.ps1 does (same explicit module import).
 * @param {string} path Key file. @returns {Promise<string[]>} [issuer, secret] plain text (fake test values only). */
async function decrypt(path) {
  const script = "Import-Module (Join-Path $PSHOME 'Modules\\Microsoft.PowerShell.Security\\Microsoft.PowerShell.Security.psd1'); " +
    `$r = Get-Content -Raw -LiteralPath '${path}' | ConvertFrom-Json; ` +
    "foreach ($v in @($r.issuer, $r.secret)) { [Net.NetworkCredential]::new('', (ConvertTo-SecureString -String $v)).Password }";
  const { code, stdout, stderr } = await powershell(['-Command', script], '');
  assert.equal(code, 0, stderr);
  return stdout.trim().split(/\r?\n/);
}

test('AMO key from standard input is stored DPAPI-encrypted, and refused input is neither echoed nor stored', { skip: process.platform !== 'win32', timeout: 90000 }, async t => {
  const base = await mkdtemp(join(tmpdir(), 'scriptmcp-amo-key-'));
  t.after(async () => {
    // Remove only the private folder this test created under the system temporary folder.
    assert.equal(dirname(resolve(base)), resolve(tmpdir())); assert.ok(base.includes('scriptmcp-amo-key-'));
    await rm(base, { recursive: true, force: true });
  });
  const target = join(base, 'nested', 'amo-credentials.json');
  const issuer = 'user:12345:678', secret = 'f00d'.repeat(16);

  const saved = await powershell(['-File', saver, '-FromStdin', '-Path', target], `  ${issuer}  \r\n${secret}\n`);
  assert.equal(saved.code, 0, saved.stderr);
  assert.deepEqual(JSON.parse(saved.stdout), { saved: true, path: target });
  const text = await readFile(target, 'utf8'), record = JSON.parse(text);
  assert.equal(record.format, 'scriptmcp-amo-credentials'); assert.equal(record.version, 1);
  assert.ok(!text.includes(secret) && !text.includes(issuer), 'Only DPAPI strings may reach the file.');
  assert.deepEqual(await decrypt(target), [issuer, secret], 'Surrounding spaces are trimmed; the values round-trip.');

  for (const [input, field] of [['a pasted label\n' + secret + '\n', 'issuer'], [issuer + '\nshort-secret\n', 'secret'], ['', 'issuer']]) {
    const refused = await powershell(['-File', saver, '-FromStdin', '-Path', target], input);
    assert.equal(refused.code, 2);
    assert.match(refused.stderr, new RegExp('Standard input: The JWT ' + field));
    assert.equal(refused.stdout.trim(), '');
    for (const value of input.split('\n').filter(Boolean)) assert.ok(!refused.stderr.includes(value), 'A refusal never repeats the input.');
    assert.equal(await readFile(target, 'utf8'), text, 'A refusal leaves the stored key unchanged.');
  }
});
