/** Reserved host credentials are unreachable through GM requests or install-time dependencies. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { dependency, scriptRequest, assertNotHostEndpoint } from '../extension/lib/network.js';
import { HOST_PORT } from '../extension/lib/host-config.js';

test('normalized loopback and encoded aliases cannot access any reserved host path', async () => {
  const aliases = ['127.0.0.1', '127.1', '127.255.0.2', '2130706433', '0x7f000001', '0177.0.0.1', '%31%32%37.0.0.1', 'localhost', 'LOCALHOST.', 'x.localhost', '[::1]', '[0:0:0:0:0:0:0:1]', '[::ffff:127.0.0.1]', '0.0.0.0', '[::]'];
  const original = globalThis.fetch; let fetched = 0; globalThis.fetch = async () => { fetched++; throw new Error('must not fetch'); };
  try {
    for (const host of aliases) {
      const url = `http://${host}:${HOST_PORT}/any-path`;
      assert.throws(() => assertNotHostEndpoint(new URL(url)), { code: 'FORBIDDEN' }, host);
      await assert.rejects(dependency(url), { code: 'FORBIDDEN' }, host);
      await assert.rejects(scriptRequest({ metadata: { connect: ['*'] } }, 'https://example.test/', { url }, new AbortController()), { code: 'FORBIDDEN' }, host);
    }
    assert.equal(fetched, 0);
  } finally { globalThis.fetch = original; }
});

test('ordinary local fixture ports and remote HTTP requests retain their existing transport behavior', async () => {
  const original = globalThis.fetch, observed = [];
  globalThis.fetch = async (url, options) => { observed.push({ url, options }); return new Response('okay', { status: 200, headers: { 'content-type': 'text/plain' } }); };
  try {
    const url = `http://127.0.0.1:${HOST_PORT + 1}/fixture`;
    assert.equal((await dependency(url)).text, 'okay');
    assert.equal((await scriptRequest({ metadata: { connect: ['*'] } }, 'https://example.test/', { url, anonymous: true }, new AbortController())).responseText, 'okay');
    assert.doesNotThrow(() => assertNotHostEndpoint(new URL(`https://example.test:${HOST_PORT}/`)));
    assert.equal(observed.length, 2); assert.equal(observed[1].options.credentials, 'omit'); assert.equal(observed[1].options.redirect, 'manual');
  } finally { globalThis.fetch = original; }
});

test('redirects reauthorize each hop and remove authorization on an origin change', async () => {
  const original = globalThis.fetch, observed = [];
  globalThis.fetch = async (url, options) => { observed.push({ url, authorization: options.headers.get('authorization'), method: options.method, body: options.body }); return observed.length === 1 ? new Response(null, { status: 302, headers: { location: 'https://other.test/final' } }) : new Response('final'); };
  try {
    const result = await scriptRequest({ metadata: { connect: ['other.test'] } }, 'https://first.test/', { url: '/start', method: 'POST', data: 'body', headers: { Authorization: 'secret' } }, new AbortController());
    assert.equal(result.responseText, 'final'); assert.equal(observed.length, 2); assert.equal(observed[0].authorization, 'secret'); assert.equal(observed[1].authorization, null); assert.equal(observed[1].method, 'GET'); assert.equal(observed[1].body, undefined);
    observed.length = 0;
    await assert.rejects(scriptRequest({ metadata: { connect: [] } }, 'https://first.test/', { url: '/start' }, new AbortController()), /@connect/); assert.equal(observed.length, 1, 'Denied destination never receives a request');
  } finally { globalThis.fetch = original; }
});

test('redirect loops and reserved endpoints fail closed before another fetch', async () => {
  const original = globalThis.fetch; let fetched = 0;
  globalThis.fetch = async () => { fetched++; return new Response(null, { status: 307, headers: { location: `http://127.0.0.1:${HOST_PORT}/discovery` } }); };
  try { await assert.rejects(scriptRequest({ metadata: { connect: ['*'] } }, 'https://first.test/', { url: '/start' }, new AbortController()), { code: 'FORBIDDEN' }); assert.equal(fetched, 1); }
  finally { globalThis.fetch = original; }
});

test('FormData and binary bodies survive wire decoding and buffered progress reports actual bytes', async () => {
  const original = globalThis.fetch, progress = [];
  globalThis.fetch = async (_url, options) => { assert.ok(options.body instanceof FormData); assert.equal(options.body.get('text'), 'value'); const file = options.body.get('file'); assert.equal(file.name, 'sample.bin'); assert.deepEqual([...new Uint8Array(await file.arrayBuffer())], [1, 2, 3]); return new Response(new Uint8Array([4, 5]), { headers: { 'content-length': '2', 'content-type': 'application/octet-stream' } }); };
  try {
    const result = await scriptRequest({ metadata: { connect: [] } }, 'https://first.test/', { url: '/echo', method: 'POST', responseType: 'blob', body: { kind: 'form', entries: [{ name: 'text', value: 'value' }, { name: 'file', filename: 'sample.bin', value: { base64: 'AQID', type: 'application/octet-stream' } }] } }, new AbortController(), { onProgress: event => progress.push(event) });
    assert.equal(result.base64, 'BAU='); assert.equal(progress.at(-1).loaded, 2); assert.equal(progress[0].readyState, 2);
  } finally { globalThis.fetch = original; }
});

test('opaque redirects wait for the own-extension header event before releasing the URL capture', async () => {
  const originalFetch = globalThis.fetch, originalChrome = globalThis.chrome; let observer, fetched = 0;
  globalThis.chrome = { runtime: { getURL: () => 'chrome-extension://fixture/' }, webRequest: { onHeadersReceived: { addListener(callback) { observer = callback; } } } };
  const { scriptRequest: request } = await import('../extension/lib/network.js?late-headers');
  globalThis.fetch = async address => {
    assert.equal(new URL(address).hash, '', 'observer correlation uses the fragment-free network URL');
    if (++fetched > 1) return new Response('authorized redirect');
    observer({ initiator: 'https://wrong.test', type: 'xmlhttprequest', url: address, method: 'GET', statusCode: 302, responseHeaders: [{ name: 'Location', value: 'https://denied.test/' }] });
    setTimeout(() => observer({ initiator: 'chrome-extension://fixture', type: 'xmlhttprequest', url: address, method: 'GET', statusCode: 302, responseHeaders: [{ name: 'Location', value: '/final#redirect-fragment' }] }), 20);
    return { type: 'opaqueredirect', status: 0, headers: new Headers(), body: null };
  };
  try {
    const result = await request({ metadata: { connect: [] } }, 'https://first.test/', { url: '/start#fragment' }, new AbortController());
    assert.equal(result.responseText, 'authorized redirect'); assert.equal(fetched, 2);
  } finally { globalThis.fetch = originalFetch; if (originalChrome === undefined) delete globalThis.chrome; else globalThis.chrome = originalChrome; }
});

test('queued identical URLs honor their own timeout without releasing another requests header lock', async () => {
  const original = globalThis.fetch; let fetched = 0, release;
  globalThis.fetch = async () => { fetched++; if (fetched === 1) return new Promise(resolve => { release = () => resolve(new Response('first')); }); return new Response('third'); };
  const record = { metadata: { connect: [] } }, caller = 'https://first.test/';
  try {
    const first = scriptRequest(record, caller, { url: '/same' }, new AbortController());
    await new Promise(resolve => setTimeout(resolve, 0));
    await assert.rejects(scriptRequest(record, caller, { url: '/same', timeout: 10 }, new AbortController()), { code: 'TIMEOUT' });
    const third = scriptRequest(record, caller, { url: '/same' }, new AbortController());
    await new Promise(resolve => setTimeout(resolve, 0)); assert.equal(fetched, 1, 'cancelled waiter cannot unlock the active request');
    release(); assert.equal((await first).responseText, 'first'); assert.equal((await third).responseText, 'third'); assert.equal(fetched, 2);
  } finally { release?.(); globalThis.fetch = original; }
});

test('Firefox redirect observation accepts only its exact originUrl and preserves per-hop authorization', async () => {
  const originalFetch = globalThis.fetch, originalBrowser = globalThis.browser; let observer, fetched = 0;
  globalThis.browser = { runtime: { getURL: () => 'moz-extension://11111111-2222-4333-8444-555555555555/' }, webRequest: { onHeadersReceived: { addListener(callback) { observer = callback; } } } };
  const { scriptRequest: request } = await import('../extension/lib/network.js?firefox-headers');
  globalThis.fetch = async address => {
    if (++fetched > 1) return new Response('Firefox redirect');
    observer({ originUrl: 'moz-extension://11111111-2222-4333-8444-555555555555.evil.test/background.html', type: 'xmlhttprequest', url: address, method: 'GET', statusCode: 302, responseHeaders: [{ name: 'Location', value: 'https://denied.test/' }] });
    setTimeout(() => observer({ originUrl: 'moz-extension://11111111-2222-4333-8444-555555555555/_generated_background_page.html', type: 'xmlhttprequest', url: address, method: 'GET', statusCode: 302, responseHeaders: [{ name: 'Location', value: '/final' }] }), 10);
    return { type: 'opaqueredirect', status: 0, headers: new Headers(), body: null };
  };
  try { assert.equal((await request({ metadata: { connect: [] } }, 'https://first.test/', { url: '/start' }, new AbortController())).responseText, 'Firefox redirect'); assert.equal(fetched, 2); }
  finally { globalThis.fetch = originalFetch; if (originalBrowser === undefined) delete globalThis.browser; else globalThis.browser = originalBrowser; }
});
