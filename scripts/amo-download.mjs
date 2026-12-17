/**
 * Download the Mozilla-signed XPI of one ScriptMCP version from addons.mozilla.org, for a version that was uploaded
 * but never staged (sign-firefox.ps1 timed out or refused its check after the upload, and AMO accepts each version
 * only once). Then verify and stage it with `scripts/sign-firefox.ps1 -SignedXpi <file>`.
 * Usage: node scripts/amo-download.mjs <version> [outDir]. outDir defaults to deployed/firefox/downloaded.
 * Output: one JSON line (version, channel, AMO file id and status, bytes, sha256, path); AMO's own hash is checked.
 * The AMO key is decrypted by Windows PowerShell (DPAPI, the explicit Security-module import sign-firefox.ps1 uses)
 * and reaches this process through a pipe; it is never printed, logged or written. Exit 1 on any failure, with the
 * HTTP status and AMO's error text but never the key.
 */
import { execFileSync } from 'node:child_process';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isEntryPoint } from '../server/entry-point.mjs';

export const ADDON_ID = 'scriptmcp@scriptmcp.local';
const API = 'https://addons.mozilla.org/api/v5';
const POWERSHELL = 'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe';

/**
 * Decrypt the stored AMO key for the current Windows user.
 * @param {string} [path] Key file; defaults to %LOCALAPPDATA%\ScriptMCP\amo-credentials.json.
 * @returns {{iss: string, secret: string}} Issuer and secret, in memory only.
 * @throws {Error} Missing or undecryptable file (another user or machine), or values of the wrong shape.
 */
export function readAmoKey(path = join(process.env.LOCALAPPDATA ?? '', 'ScriptMCP', 'amo-credentials.json')) {
  // The path travels as an environment variable, not inside the command text, so no quoting can break it.
  const script = "Import-Module (Join-Path $PSHOME 'Modules\\Microsoft.PowerShell.Security\\Microsoft.PowerShell.Security.psd1'); " +
    '$r = Get-Content -Raw -LiteralPath $env:SCRIPTMCP_AMO_KEY_FILE | ConvertFrom-Json; ' +
    "if ($r.format -ne 'scriptmcp-amo-credentials') { throw 'Unrecognized AMO credentials file.' }; " +
    "foreach ($v in @($r.issuer, $r.secret)) { [Net.NetworkCredential]::new('', (ConvertTo-SecureString -String $v)).Password }";
  const [iss, secret] = execFileSync(POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command', script],
    { encoding: 'utf8', windowsHide: true, env: { ...process.env, SCRIPTMCP_AMO_KEY_FILE: path }, stdio: ['ignore', 'pipe', 'pipe'] }).trim().split(/\r?\n/);
  if (!/^user:\d+:\d+$/.test(iss ?? '') || !/^\S{32,}$/.test(secret ?? '')) throw new Error('The stored AMO key has an unexpected shape.');
  return { iss, secret };
}

/**
 * Build the JSON Web Token AMO's API v5 expects: HS256 over {iss, jti, iat, exp}, exp at most 5 minutes after iat.
 * @param {{iss: string, secret: string}} key AMO key. @param {number} [now] Seconds since the epoch.
 * @param {string} [jti] Unique id; AMO refuses a reused one. @returns {string} Token for "Authorization: JWT <token>".
 */
export function amoJwt({ iss, secret }, now = Math.floor(Date.now() / 1000), jti = randomUUID()) {
  /** One JWT segment: base64url (no padding) of the JSON text. @param {object} value Header or claims. @returns {string} Segment. */
  const part = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const body = part({ alg: 'HS256', typ: 'JWT' }) + '.' + part({ iss, jti, iat: now, exp: now + 120 });
  return body + '.' + createHmac('sha256', secret).update(body).digest('base64url');
}

/**
 * Authenticated GET with a fresh token per request (AMO rejects a reused jti).
 * @param {string} url Absolute URL. @param {{iss: string, secret: string}} key AMO key.
 * @returns {Promise<Response>} The successful response. @throws {Error} Non-2xx status with AMO's text (no key).
 */
async function amoGet(url, key) {
  const response = await fetch(url, { headers: { Authorization: 'JWT ' + amoJwt(key) }, redirect: 'follow' });
  if (!response.ok) throw new Error(`${response.status} ${url.split('?')[0]}: ${(await response.text()).slice(0, 300)}`);
  return response;
}

/**
 * Download one version's signed file and check it against AMO's recorded hash.
 * @param {string} version Exact version string. @param {string} outDir Destination folder (created when missing).
 * @param {{iss: string, secret: string}} [key] AMO key; read from the stored file when omitted.
 * @returns {Promise<object>} version, channel, fileId, status, bytes, sha256, path.
 * @throws {Error} Unknown version, a file that is not signed ("public"), a hash mismatch, or an HTTP failure.
 */
export async function downloadSigned(version, outDir, key = readAmoKey()) {
  const list = await (await amoGet(`${API}/addons/addon/${encodeURIComponent(ADDON_ID)}/versions/?filter=all_with_unlisted&page_size=50`, key)).json();
  const entry = list.results.find(item => item.version === version);
  if (!entry) throw new Error(`Version ${version} is not on AMO (found: ${list.results.map(item => item.version).join(', ') || 'none'}).`);
  // "public" is AMO's status for a signed file; anything else (still in review, disabled) has no valid signature.
  if (entry.file?.status !== 'public') throw new Error(`Version ${version} is not signed yet (file status ${entry.file?.status}).`);
  const bytes = Buffer.from(await (await amoGet(entry.file.url, key)).arrayBuffer());
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (entry.file.hash && entry.file.hash !== 'sha256:' + sha256) throw new Error(`Downloaded file does not match AMO's hash ${entry.file.hash}.`);
  mkdirSync(outDir, { recursive: true });
  const path = join(outDir, `scriptmcp-${version}-amo.xpi`);
  writeFileSync(path, bytes);
  return { version, channel: entry.channel, fileId: entry.file.id, status: entry.file.status, bytes: bytes.length, sha256, path };
}

if (isEntryPoint(import.meta.url)) {
  const [version, outDir = resolve(fileURLToPath(new URL('../deployed/firefox/downloaded', import.meta.url)))] = process.argv.slice(2);
  if (!/^\d+(\.\d+)*$/.test(version ?? '')) { console.error('usage: node scripts/amo-download.mjs <version> [outDir]'); process.exit(1); }
  try { console.log(JSON.stringify(await downloadSigned(version, outDir))); }
  catch (error) { console.error('amo-download: ' + error.message); process.exit(1); }
}
