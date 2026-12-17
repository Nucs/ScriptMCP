/** Shared Chrome/Firefox service fixture. No browser launch or production state access occurs here. */
import { createHash, randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { join, relative, resolve, isAbsolute, sep } from 'node:path';
import { PrivilegedServices } from '../extension/lib/privileged.js';

const BINARY = Buffer.from([0, 1, 127, 128, 255, 10, 13, 65]);
const TEXT = 'Parity text: שלום\n';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Handle only the fixture-owned /services/ routes. Returns false for other suites' routes. */
export async function serviceRoute(req, res) {
  const url = new URL(req.url, 'http://' + req.headers.host);
  if (!url.pathname.startsWith('/services/')) return false;
  const json = value => { res.writeHead(200, { 'content-type': 'application/json', 'x-parity-response': 'fixture-header' }); res.end(JSON.stringify(value)); };
  if (url.pathname === '/services/fixture') {
    const identity = url.searchParams.get('browser'), hostPort = Number(url.searchParams.get('hostPort'));
    if (!['chrome', 'firefox'].includes(identity) || !Number.isInteger(hostPort) || hostPort < 1 || hostPort > 65535) { res.writeHead(400); res.end(); return true; }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html data-browser="${identity}" data-host-port="${hostPort}"><title>Private service parity</title><button id="close-service-tabs">Close fixture tab</button><button id="unregister-service-menu">Remove fixture command</button></html>`);
  } else if (url.pathname === '/services/child') { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<!doctype html><title>Owned service child</title>Private child'); }
  else if (url.pathname === '/services/text') { res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'x-parity-response': 'fixture-header' }); res.end(TEXT); }
  else if (['/services/binary', '/services/download'].includes(url.pathname)) { res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': BINARY.length }); res.end(BINARY); }
  else if (url.pathname === '/services/document') { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<!doctype html><html><body><p id="parsed">parsed fixture</p></body></html>'); }
  else if (url.pathname === '/services/json') json({ answer: 42, text: 'שלום' });
  else if (url.pathname.startsWith('/services/redirect/')) {
    const target = new URL('/services/echo', url);
    if (url.pathname.endsWith('/cross')) target.hostname = 'localhost';
    if (url.pathname.endsWith('/denied')) target.hostname = 'denied.invalid';
    res.writeHead(url.pathname.endsWith('/same') ? 307 : 302, { location: target.href }); res.end();
  } else if (url.pathname === '/services/slow') {
    res.writeHead(200, { 'content-type': 'text/plain' }); res.write('pending');
    const timer = setTimeout(() => res.end(' completed'), 1500); res.once('close', () => clearTimeout(timer));
  } else if (url.pathname === '/services/echo') {
    const parts = []; let size = 0;
    for await (const bytes of req) { size += bytes.length; if (size > 1024 * 1024) { res.writeHead(413); res.end(); return true; } parts.push(bytes); }
    const bytes = Buffer.concat(parts), contentType = req.headers['content-type'] || '', fields = [];
    if (/^multipart\/form-data;/i.test(contentType)) {
      const form = await new Request(url, { method: 'POST', headers: { 'content-type': contentType }, body: bytes }).formData();
      for (const [name, value] of form) fields.push(typeof value === 'string' ? { name, value } : { name, filename: value.name, type: value.type, bytes: [...new Uint8Array(await value.arrayBuffer())] });
    }
    json({ method: req.method, text: fields.length ? null : bytes.toString('utf8'), bytes: fields.length ? null : [...bytes], fields,
      contentType: contentType.split(';')[0], custom: req.headers['x-parity-request'] || null,
      origin: req.headers.origin || null, referer: req.headers.referer || null, authorization: req.headers.authorization || null,
      fixtureCookie: /(?:^|;\s*)scriptmcp_service_parity=([^;]*)/.exec(req.headers.cookie || '')?.[1] || null });
  } else { res.writeHead(404); res.end('Unknown service fixture route'); }
  return true;
}

/** This exact body executes as a userscript in both browsers. Identity affects evidence labels only. */
async function serviceFixture() {
  if (location.pathname !== '/services/fixture') return;
  const out = { identity: document.documentElement.dataset.browser, cases: {}, stage: 'starting' }, bytes = [0, 1, 127, 128, 255, 10, 13, 65];
  const publish = () => document.documentElement.dataset.serviceParity = JSON.stringify(out);
  const bounded = (promise, ms = 18000) => new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error('Fixture callback deadline')), ms); promise.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); }); });
  const run = async (name, operation) => { out.stage = name; publish(); try { out.cases[name] = await bounded(Promise.resolve().then(operation)); } catch (error) { out.cases[name] = { error: String(error.message || error), ...(error.code ? { code: error.code } : {}), ...(error.details ? { details: error.details } : {}) }; } publish(); };
  const http = options => GM.xmlHttpRequest({ url: location.origin + '/services/echo', ...options });
  const denied = async (operation, pattern) => { try { await operation(); return { rejected: false, expectedReason: false }; } catch (error) { const message = String(error.message || error), expectedReason = pattern.test(message); return { rejected: true, expectedReason, ...(!expectedReason ? { message } : {}) }; } };
  await run('httpGet', async () => {
    const result = await http({ method: 'GET', headers: { 'X-Parity-Request': 'fixture-request' }, responseType: 'json' });
    return { status: result.status, readyState: result.readyState, finalPath: new URL(result.finalUrl).pathname, responseHeader: /(?:^|\r?\n)x-parity-response: fixture-header(?:\r?\n|$)/i.test(result.responseHeaders), response: result.response };
  });
  await run('httpPostText', async () => (await http({ method: 'POST', headers: { 'Content-Type': 'text/plain', 'X-Parity-Request': 'fixture-request' }, data: 'post שלום', responseType: 'json' })).response);
  await run('httpText', async () => { const result = await http({ url: location.origin + '/services/text' }); return { text: result.responseText, response: result.response, type: result.contentType }; });
  await run('httpJson', async () => (await http({ url: location.origin + '/services/json', responseType: 'json' })).response);
  await run('httpArrayBuffer', async () => [...new Uint8Array((await http({ url: location.origin + '/services/binary', responseType: 'arraybuffer' })).response)]);
  await run('httpBlob', async () => { const value = (await http({ url: location.origin + '/services/binary', responseType: 'blob' })).response; return { isBlob: value instanceof Blob, type: value.type, bytes: [...new Uint8Array(await value.arrayBuffer())] }; });
  await run('httpDocument', async () => { const value = (await http({ url: location.origin + '/services/document', responseType: 'document' })).response; return { isDocument: value instanceof Document, text: value.querySelector('#parsed').textContent }; });
  await run('httpPostBlob', async () => (await http({ method: 'POST', data: new Blob([new Uint8Array(bytes)], { type: 'application/octet-stream' }), responseType: 'json' })).response);
  await run('httpFormData', async () => { const form = new FormData(); form.append('label', 'form שלום'); form.append('asset', new Blob([new Uint8Array(bytes)], { type: 'application/octet-stream' }), 'fixture.bin'); return (await http({ method: 'POST', data: form, responseType: 'json' })).response; });
  await run('httpUrlEncoded', async () => (await http({ method: 'POST', data: new URLSearchParams({ text: 'a b', count: '2' }), responseType: 'json' })).response);
  await run('redirectSame', async () => (await http({ url: location.origin + '/services/redirect/same', method: 'POST', headers: { Authorization: 'Bearer fixture-parity', 'Content-Type': 'text/plain' }, data: 'redirect payload', responseType: 'json' })).response);
  await run('redirectCross', async () => { const result = await http({ url: location.origin + '/services/redirect/cross', method: 'POST', headers: { Authorization: 'Bearer fixture-parity', 'Content-Type': 'text/plain' }, data: 'redirect payload', responseType: 'json' }); return { finalHost: new URL(result.finalUrl).hostname, response: result.response }; });
  await run('connectDenied', () => denied(() => http({ url: 'http://denied.invalid/services/echo' }), /@connect/));
  await run('redirectDenied', () => denied(() => http({ url: location.origin + '/services/redirect/denied' }), /@connect/));
  await run('controlledHeader', () => denied(() => http({ headers: { Origin: 'https://forbidden.invalid' } }), /Controlled header/));
  await run('protectedHost', async () => {
    const result = [];
    for (const host of ['127.0.0.1', 'localhost', '127.1', '2130706433']) result.push(await denied(() => http({ url: 'http://' + host + ':' + document.documentElement.dataset.hostPort + '/rpc', method: 'POST', data: '{"action":"status","params":{}}' }), /reserved/));
    return result;
  });
  for (const kind of ['timeout', 'abort']) await run('http' + kind, async () => {
    const events = [], counts = { load: 0, error: 0, timeout: 0, abort: 0, loadend: 0 };
    const result = await bounded(new Promise(resolve => {
      const handle = GM_xmlhttpRequest({ url: location.origin + '/services/slow', timeout: kind === 'timeout' ? 50 : 5000,
        onload() { counts.load++; events.push('load'); }, onerror() { counts.error++; events.push('error'); },
        ontimeout() { counts.timeout++; events.push('timeout'); }, onabort() { counts.abort++; events.push('abort'); },
        onloadend(value) { counts.loadend++; events.push('loadend'); resolve({ counts, events, status: value.status, readyState: value.readyState }); } });
      if (kind === 'abort') setTimeout(() => handle.abort(), 30);
    }));
    await new Promise(resolve => setTimeout(resolve, 50)); return result;
  });
  await run('cookies', async () => {
    const url = location.origin + '/services/fixture', name = 'scriptmcp_service_parity';
    await GM.cookie.delete({ url, name });
    try {
      const created = await GM.cookie.set({ url, name, value: 'private-cookie', path: '/services/', httpOnly: true, secure: false, sameSite: 'lax' });
      const listed = await GM.cookie.list({ url, name });
      const legacy = await bounded(new Promise((resolve, reject) => GM_cookie.list({ url, name }, (cookies, error) => error ? reject(new Error(error)) : resolve(cookies))));
      const included = (await http({ responseType: 'json' })).response.fixtureCookie;
      const anonymous = (await http({ responseType: 'json', anonymous: true })).response.fixtureCookie;
      const removed = await GM.cookie.delete({ url, name });
      const pick = value => ({ name: value.name, value: value.value, path: value.path, domain: value.domain, httpOnly: value.httpOnly, secure: value.secure, sameSite: value.sameSite, session: value.session });
      return { created: pick(created), listed: listed.map(pick), legacy: legacy.map(pick), included, anonymous, removed, remaining: (await GM.cookie.list({ url, name })).length };
    } finally { await GM.cookie.delete({ url, name }).catch(() => {}); }
  });
  await run('cookieScopeDenied', () => denied(() => GM.cookie.list({ url: 'http://denied.invalid/' }), /@connect/));
  await run('tabs', async () => {
    const data = { marker: 'service-parity', counter: 7, nested: { retained: true } };
    await GM.saveTab(data); const own = await GM.getTab(), all = await GM.getTabs();
    const legacy = await bounded(new Promise(resolve => GM_getTab(resolve)));
    const opened = await GM.openInTab(location.origin + '/services/child', { active: false });
    let closes = 0; const closed = new Promise(resolve => { opened.onclose = () => { closes++; resolve(); }; });
    document.querySelector('#close-service-tabs').addEventListener('click', () => opened.close(), { once: true });
    out.openedTabId = opened.tabId; out.tabsReady = true; publish(); await bounded(closed);
    let legacyCloses = 0;
    const legacyClosed = new Promise(resolve => {
      const tab = GM_openInTab(location.origin + '/services/child', true);
      out.legacyHandle = typeof tab.close === 'function' && typeof tab.then === 'undefined';
      tab.onclose = () => { out.legacyOpenedTabId = tab.tabId; legacyCloses++; resolve(tab.closed); }; tab.close();
    });
    const equal = (left, right) => left === right || left !== null && right !== null && typeof left === 'object' && typeof right === 'object' && Array.isArray(left) === Array.isArray(right) && Object.keys(left).length === Object.keys(right).length && Object.keys(left).every(key => Object.hasOwn(right, key) && equal(left[key], right[key]));
    return { own, legacy, listedOwn: Object.values(all).some(item => equal(item, data)), handle: typeof opened.close === 'function', closed: opened.closed, closes, legacyHandle: out.legacyHandle, legacyClosed: await bounded(legacyClosed), legacyCloses };
  });
  await run('menus', async () => {
    const id = await GM.registerMenuCommand('Parity <service action>', event => { out.menuCallback = { clicks: (out.menuCallback?.clicks || 0) + 1, button: event.button, ctrlKey: event.ctrlKey, altKey: event.altKey, metaKey: event.metaKey, shiftKey: event.shiftKey }; publish(); }, { autoClose: false });
    document.querySelector('#unregister-service-menu').addEventListener('click', async () => { await GM.unregisterMenuCommand(id); out.menuRemoved = true; publish(); }, { once: true });
    return { idType: typeof id };
  });
  await run('downloadModern', async () => { let loads = 0, progress = 0, errors = 0; await GM.download({ url: location.origin + '/services/download', name: 'parity-services.bin', onload() { loads++; }, onprogress() { progress++; }, onerror() { errors++; } }); return { loads, progressObserved: progress > 0, errors }; });
  await run('downloadLegacy', async () => {
    let loads = 0, progress = 0, errors = 0, handle;
    await bounded(new Promise((resolve, reject) => { handle = GM_download({ url: location.origin + '/services/download', name: 'parity-legacy.bin', onload() { loads++; resolve(); }, onprogress() { progress++; }, onerror(value) { errors++; reject(Object.assign(new Error(value.error || 'Download error'), { details: value })); } }); }));
    return { loads, progressObserved: progress > 0, errors, abortHandle: typeof handle.abort === 'function' };
  });
  await run('downloadBlob', async () => { let loads = 0; await GM.download({ url: new Blob([new Uint8Array(bytes)], { type: 'application/octet-stream' }), name: 'parity-blob.bin', onload() { loads++; } }); return { loads }; });
  await run('downloadAbort', async () => {
    let aborts = 0, loads = 0, errors = 0;
    await bounded(new Promise((resolve, reject) => { const handle = GM_download({ url: location.origin + '/services/slow', name: 'parity-aborted.bin', onabort() { aborts++; resolve(); }, onload() { loads++; reject(new Error('Aborted download completed')); }, onerror(value) { errors++; reject(new Error(value.error || 'Download error')); } }); setTimeout(() => handle.abort(), 30); }));
    return { aborts, loads, errors };
  });
  await run('downloadNameDenied', () => denied(() => GM.download({ url: location.origin + '/services/download', name: '../escape.bin' }), /relative|traversal|filename|name/i));
  await run('clipboardInvalid', () => denied(() => GM.setClipboard({ invalid: true }), /clipboard|text|data/i));
  await run('notificationInvalid', () => denied(() => GM.notification({ text: '' }), /text|required/i));
  out.finished = true; out.stage = 'finished'; publish();
}

/** Small common response oracle; browser-selected headers and multipart boundaries are not part of the API contract. */
function echo(extra = {}) { return { method: 'GET', text: '', bytes: [], fields: [], contentType: '', custom: null, origin: null, referer: null, authorization: null, fixtureCookie: null, ...extra }; }
async function poll(read, accept = Boolean, timeout = 60000) { const until = Date.now() + timeout; let value, error; while (Date.now() < until) { try { value = await read(); if (accept(value)) return value; } catch (failure) { error = failure; } await sleep(50); } throw new Error('Service parity timed out: ' + (error?.message || JSON.stringify(value))); }

/** Compare exact service behavior and saved download bytes using the same entry in both browser profiles. */
export async function runServiceParity(env, check, compare) {
  const browsers = env.browsers, base = new URL(env.baseUrl), port = env.host.state.config.listeners[0].port;
  if (base.hostname !== '127.0.0.1' || Number(base.port) === port || !browsers.every(browser => ['chrome', 'firefox'].includes(browser.name))) throw new Error('Service parity requires an isolated loopback fixture distinct from the private host.');
  check('service-comparison-projection', true, { omitted: ['browser-attested tab/store/download IDs', 'user agent, Date and browser-added transport headers', 'multipart boundary spelling', 'progress callback counts and timing; at least one progress callback is required'], preserved: ['requested headers, Origin/Referer/Authorization, method/body/form fields, cookie semantics, terminal callback counts/order, exact file bytes/hash'] });
  const grants = ['GM.xmlHttpRequest', 'GM_xmlhttpRequest', 'GM.cookie', 'GM_cookie', 'GM.saveTab', 'GM.getTab', 'GM.getTabs', 'GM.openInTab', 'GM_openInTab', 'GM_getTab', 'GM.registerMenuCommand', 'GM.unregisterMenuCommand', 'GM.download', 'GM_download', 'GM.setClipboard', 'GM.notification'];
  const source = ['// ==UserScript==', '// @name Cross-browser service parity', '// @namespace https://scriptmcp.test/parity/' + randomUUID(), '// @match http://127.0.0.1/services/fixture*', '// @run-at document-end', '// @noframes', '// @connect self', '// @connect localhost', ...grants.map(value => '// @grant ' + value), '// ==/UserScript==', 'await (' + serviceFixture.toString() + ')();'].join('\n');
  const script = (await browsers[0].manage('scripts.create', { source, filename: 'parity/services.user.js' })).script;
  await env.settle();
  const observed = {}, pages = {}, nativeTabs = {}, menus = {}, files = {}, followups = [];
  for (const browser of browsers) {
    await browser.evaluate(browser.control, `(()=>{const api=globalThis.browser||chrome;window.__serviceCreatedTabs=[];window.__serviceCreatedTabListener=tab=>{if(window.__serviceCreatedTabs.length<100)window.__serviceCreatedTabs.push({id:tab.id,active:tab.active,windowId:tab.windowId});};api.tabs.onCreated.addListener(window.__serviceCreatedTabListener);return true;})()`);
    const page = pages[browser.name] = await browser.open(`${base.origin}/services/fixture?browser=${browser.name}&hostPort=${port}`);
    const read = () => browser.evaluate(page, 'JSON.parse(document.documentElement.dataset.serviceParity||"null")');
    const partial = await poll(read, value => value?.tabsReady || value?.finished);
    if (partial.tabsReady) {
      // A tab id can arrive while its initial URL is still blank. Wait for the committed URL on that exact
      // tab before parsing it. Activation is still checked against the original onCreated event.
      const childId = JSON.stringify(partial.openedTabId);
      nativeTabs[browser.name] = await poll(() => browser.evaluate(browser.control, `(async()=>{
        const child=await (globalThis.browser||chrome).tabs.get(${childId});
        if (!child.url || child.url === 'about:blank') return null;
        const created=window.__serviceCreatedTabs.find(tab=>tab.id===child.id);
        return {exists:child.id===${childId},path:new URL(child.url).pathname,
          creationEventObserved:Boolean(created),activeAtCreation:created?.active??null};
      })()`), Boolean, 5000);
      await browser.click(page, '#close-service-tabs');
    }
    observed[browser.name] = await poll(read, value => value?.finished);
    check('service-' + browser.name + '-observations-captured', true, { observed: observed[browser.name] });
    const tabEvents = await browser.evaluate(browser.control, 'window.__serviceCreatedTabs');
    check('service-' + browser.name + '-tab-creation-evidence', true, { events: tabEvents });
    const legacyEvent = tabEvents.find(tab => tab.id === observed[browser.name].legacyOpenedTabId);
    if (nativeTabs[browser.name]) Object.assign(nativeTabs[browser.name], { legacyCreationEventObserved: Boolean(legacyEvent), legacyActiveAtCreation: legacyEvent?.active ?? null });
    await browser.evaluate(browser.control, '(()=>{(globalThis.browser||chrome).tabs.onCreated.removeListener(window.__serviceCreatedTabListener);delete window.__serviceCreatedTabListener;return true;})()');
    followups.push(async () => {
    const nativeTab = await browser.evaluate(browser.control, `(async()=>{const api=globalThis.browser||chrome;const tabs=await api.tabs.query({});return tabs.find(tab=>tab.url===${JSON.stringify(`${base.origin}/services/fixture?browser=${browser.name}&hostPort=${port}`)}).id;})()`);
    const commands = await browser.manage('menus.list', { tabId: nativeTab }), own = commands.commands.filter(command => command.scriptId === script.id);
    const ownControl = await browser.evaluate(browser.control, '(globalThis.browser||chrome).tabs.getCurrent().then(tab=>tab.id)');
    const isolated = (await browser.manage('menus.list', { tabId: ownControl })).commands.every(command => command.scriptId !== script.id);
    let menuError;
    if (own.length === 1) {
      try {
        await browser.manage('menus.invoke', { tabId: nativeTab, commandId: own[0].commandId }); await poll(read, value => value?.menuCallback?.clicks === 1, 10000);
        await browser.click(page, '#unregister-service-menu'); await poll(read, value => value?.menuRemoved, 10000);
      } catch (error) { menuError = String(error.message || error); }
    }
    const afterClick = await read();
    menus[browser.name] = { count: own.length, label: own[0]?.name ?? null, isolated, callback: afterClick.menuCallback ?? null, remaining: (await browser.manage('menus.list', { tabId: nativeTab })).commands.filter(command => command.scriptId === script.id).length, ...(menuError ? { error: menuError } : {}) };
    const downloadRoot = resolve(browser.downloadDirectory), within = relative(resolve(env.run), downloadRoot);
    if (!within || isAbsolute(within) || within === '..' || within.startsWith('..' + sep)) throw new Error('Downloads must stay in the private parity run.');
    files[browser.name] = {};
    for (const name of ['parity-services.bin', 'parity-legacy.bin', 'parity-blob.bin']) { const bytes = await readFile(join(downloadRoot, name)).catch(() => null); files[browser.name][name] = bytes ? { bytes: [...bytes], sha256: hash(bytes) } : null; }
    files[browser.name].abortedAbsent = !await stat(join(downloadRoot, 'parity-aborted.bin')).catch(() => null);
    check('service-' + browser.name + '-exact-installed-source', (await browser.manage('scripts.get', { id: script.id })).script.source === source, { sha256: hash(source) });
    });
  }
  const expected = {
    httpGet: { status: 200, readyState: 4, finalPath: '/services/echo', responseHeader: true, response: echo({ custom: 'fixture-request' }) },
    httpPostText: echo({ method: 'POST', contentType: 'text/plain', custom: 'fixture-request', text: 'post שלום', bytes: [...Buffer.from('post שלום')] }),
    httpText: { text: TEXT, response: TEXT, type: 'text/plain; charset=utf-8' }, httpJson: { answer: 42, text: 'שלום' }, httpArrayBuffer: [...BINARY],
    httpBlob: { isBlob: true, type: 'application/octet-stream', bytes: [...BINARY] }, httpDocument: { isDocument: true, text: 'parsed fixture' },
    httpPostBlob: echo({ method: 'POST', contentType: 'application/octet-stream', text: BINARY.toString('utf8'), bytes: [...BINARY] }),
    httpFormData: echo({ method: 'POST', text: null, bytes: null, contentType: 'multipart/form-data', fields: [{ name: 'label', value: 'form שלום' }, { name: 'asset', filename: 'fixture.bin', type: 'application/octet-stream', bytes: [...BINARY] }] }),
    httpUrlEncoded: echo({ method: 'POST', contentType: 'application/x-www-form-urlencoded', text: 'text=a+b&count=2', bytes: [...Buffer.from('text=a+b&count=2')] }),
    redirectSame: echo({ method: 'POST', contentType: 'text/plain', text: 'redirect payload', bytes: [...Buffer.from('redirect payload')], authorization: 'Bearer fixture-parity' }),
    redirectCross: { finalHost: 'localhost', response: echo() },
    connectDenied: { rejected: true, expectedReason: true }, redirectDenied: { rejected: true, expectedReason: true }, controlledHeader: { rejected: true, expectedReason: true },
    protectedHost: Array.from({ length: 4 }, () => ({ rejected: true, expectedReason: true })),
    httptimeout: { counts: { load: 0, error: 0, timeout: 1, abort: 0, loadend: 1 }, events: ['timeout', 'loadend'], status: 0, readyState: 4 },
    httpabort: { counts: { load: 0, error: 0, timeout: 0, abort: 1, loadend: 1 }, events: ['abort', 'loadend'], status: 0, readyState: 4 },
    cookieScopeDenied: { rejected: true, expectedReason: true },
    tabs: { own: { marker: 'service-parity', counter: 7, nested: { retained: true } }, legacy: { marker: 'service-parity', counter: 7, nested: { retained: true } }, listedOwn: true, handle: true, closed: true, closes: 1, legacyHandle: true, legacyClosed: true, legacyCloses: 1 },
    menus: { idType: 'string' }, downloadModern: { loads: 1, progressObserved: true, errors: 0 }, downloadLegacy: { loads: 1, progressObserved: true, errors: 0, abortHandle: true }, downloadBlob: { loads: 1 }, downloadAbort: { aborts: 1, loads: 0, errors: 0 },
    downloadNameDenied: { rejected: true, expectedReason: true }, clipboardInvalid: { rejected: true, expectedReason: true }, notificationInvalid: { rejected: true, expectedReason: true }
  };
  const cookie = { name: 'scriptmcp_service_parity', value: 'private-cookie', path: '/services/', domain: '127.0.0.1', httpOnly: true, secure: false, sameSite: 'lax', session: true };
  expected.cookies = { created: cookie, listed: [cookie], legacy: [cookie], included: 'private-cookie', anonymous: null, removed: true, remaining: 0 };
  for (const [name, oracle] of Object.entries(expected)) compare('service-' + name, Object.fromEntries(browsers.map(browser => [browser.name, observed[browser.name]?.cases[name] ?? null])), oracle);
  compare('service-native-tab-created-in-background', nativeTabs, { exists: true, path: '/services/child', creationEventObserved: true, activeAtCreation: false, legacyCreationEventObserved: true, legacyActiveAtCreation: false });
  for (const followup of followups) await followup();
  compare('service-menu-delivery-isolation-unregister', menus, { count: 1, label: 'Parity <service action>', isolated: true, callback: { clicks: 1, button: 0, ctrlKey: false, altKey: false, metaKey: false, shiftKey: false }, remaining: 0 });
  compare('service-downloaded-files-exact-bytes', files, { ...Object.fromEntries(['parity-services.bin', 'parity-legacy.bin', 'parity-blob.bin'].map(name => [name, { bytes: [...BINARY], sha256: hash(BINARY) }])), abortedAbsent: true });
  await osContracts(env, check);
  for (const browser of browsers) await browser.closeTab(pages[browser.name]);
  const current = (await browsers[0].manage('scripts.get', { id: script.id })).script;
  await browsers[0].manage('scripts.delete', { id: script.id, expectedRevision: current.revision }); await env.settle();
}

/** Native API mocks prove validation/unsupported-option policy without changing the shared OS clipboard or notification center. */
async function osContracts(env, check) {
  const outcomes = {};
  for (const name of ['chrome', 'firefox']) {
    const calls = [], api = { runtime: { getURL: path => (name === 'firefox' ? 'moz-extension://11111111-2222-3333-4444-555555555555/' : 'chrome-extension://fixture/') + path }, notifications: { async create(id, options) {
      const allowed = ['type', 'title', 'message', 'iconUrl', ...(name === 'chrome' ? ['silent'] : [])];
      if (Object.keys(options).some(key => !allowed.includes(key)) || options.type !== 'basic' || ['title', 'message', 'iconUrl'].some(key => typeof options[key] !== 'string') || Object.hasOwn(options, 'silent') && typeof options.silent !== 'boolean') throw new Error('Unexpected native notification options in strict fixture mock.');
      calls.push(options); return id;
    }, async clear() { return true; } } };
    const record = { id: 'fixture', metadata: { name: 'Fixture', grants: ['GM_notification'], connect: [] } }, client = { scriptId: 'fixture', contextId: 'fixture', sender: { url: 'https://example.invalid/', tab: { id: 1 } } };
    const service = new PrivilegedServices({ api, authorize: () => record, emit() {} });
    try { await service.dispatch(record, client, 'notification.show', { id: 'silent', text: 'Inert mock only', silent: true }); outcomes[name] = { accepted: true, creates: calls.length, silent: calls[0]?.silent }; }
    catch (error) { outcomes[name] = { accepted: false, creates: calls.length, explicitUnsupported: /does not support silent/.test(error.message) }; }
    finally { await service.close(); }
    const guardedRecord = { ...record, metadata: { ...record.metadata, grants: ['GM_info'] } }, guarded = new PrivilegedServices({ api, authorize: () => guardedRecord, emit() {} });
    const before = calls.length, rejected = {};
    try {
      for (const [operation, args] of [['clipboard.write', { data: 'MUST NEVER REACH THE OS' }], ['notification.show', { id: 'no-grant', text: 'MUST NEVER REACH THE OS' }]]) {
        try { await guarded.dispatch(guardedRecord, client, operation, args); rejected[operation] = false; }
        catch (error) { rejected[operation] = /required @grant/i.test(error.message); }
      }
      check('service-' + name + '-native-missing-grant-guards', rejected['clipboard.write'] && rejected['notification.show'] && calls.length === before, { rejected, execution: 'inert native API mocks; no clipboard or notification API invoked' });
    } finally { await guarded.close(); }
  }
  check('service-native-silent-notification-contract', outcomes.chrome.accepted && outcomes.chrome.creates === 1 && outcomes.chrome.silent === true && !outcomes.firefox.accepted && outcomes.firefox.creates === 0 && outcomes.firefox.explicitUnsupported, { actual: outcomes, execution: 'inert native API mocks; no OS notification shown' });
  env.differences.push({ feature: 'GM_notification silent:true', chrome: 'accepted by the native API contract', firefox: 'explicitly rejected before native display', evidence: 'service-native-silent-notification-contract (inert mocks)' });
  env.untested.push('OS clipboard effects', 'OS notification effects');
}
