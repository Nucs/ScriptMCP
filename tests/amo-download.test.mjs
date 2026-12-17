/** amo-download.mjs contracts that need no network: AMO's JWT shape and signature, and import without side effects. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { ADDON_ID, amoJwt } from '../scripts/amo-download.mjs';

test('AMO JWT is HS256 over {iss, jti, iat, exp} with a short lifetime and verifies with the secret', () => {
  const key = { iss: 'user:12345:678', secret: 'f00d'.repeat(16) };
  const token = amoJwt(key, 1_000_000, 'jti-fixed');
  const [header, claims, signature] = token.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url')), { alg: 'HS256', typ: 'JWT' });
  const payload = JSON.parse(Buffer.from(claims, 'base64url'));
  assert.deepEqual(payload, { iss: key.iss, jti: 'jti-fixed', iat: 1_000_000, exp: 1_000_120 });
  // AMO refuses tokens living longer than 5 minutes.
  assert.ok(payload.exp - payload.iat <= 300);
  assert.equal(signature, createHmac('sha256', key.secret).update(header + '.' + claims).digest('base64url'));
  // base64url, never padded: AMO's PyJWT rejects "=" padding and "+" or "/".
  assert.doesNotMatch(token, /[=+/]/);
  // A fresh jti per token: AMO rejects a reused one.
  assert.notEqual(amoJwt(key).split('.')[1], amoJwt(key).split('.')[1]);
});

test('Importing amo-download.mjs runs nothing and names the fixed add-on ID', () => {
  // Reaching this line means the entry guard kept the download (and its PowerShell call) from running on import.
  assert.equal(ADDON_ID, 'scriptmcp@scriptmcp.local');
});
