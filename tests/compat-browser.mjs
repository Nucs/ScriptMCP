/** Exercise real userscript compatibility in private Chrome, a private host and loopback fixtures.
 * Usage: npm run build; node tests/compat-browser.mjs. No owner profile, clipboard or notifications are used.
 * Writes only disposable fixture downloads and JSON/screenshots beneath .test-output/compat-browser.
 */
import { cp, mkdir, mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { createServer as portServer } from 'node:net';
import { startDaemon } from '../server/daemon.mjs';
import { startBrowser, poll, delay } from './browser-support.mjs';
import { devOutput } from './dev-paths.mjs';
const root = resolve(import.meta.dirname, '..'), output = devOutput('compat-browser');
await mkdir(output, { recursive: true }); const run = await mkdtemp(join(output, 'run-'));
const report = { artifacts: run, pass: false, verdicts: {}, errors: [], cleanup: {} }, requests = [];
let browser, host, fixture, dashboard, page, origin, timer;
/** Record an observed behavior. @param {string} name Check. @param {*} value Truthy success. @param {*} [detail] Evidence. @returns {void} */
function check(name, value, detail) { report.verdicts[name] = Boolean(value); if (!value) report.errors.push({ name, detail }); console.log(`${value ? 'PASS' : 'FAIL'} ${name}`); }
/** Call the real own-extension management boundary. @param {string} action Action. @param {object} [params] Params. @returns {Promise<object>} Result. */
async function manage(action, params = {}) { const reply = await browser.evaluate(dashboard.sessionId, `chrome.runtime.sendMessage(${JSON.stringify({ type: 'scriptmcp:manage', action, params })})`); if (!reply.ok) throw Error(JSON.stringify(reply.error)); return reply.result; }
/** Build a fixture source with only requested grants. @param {string} name Name. @param {string[]} grants Grants. @param {string} body Body. @param {string[]} [extra] Header additions. @returns {string} Source. */
function source(name, grants, body, extra = []) { return ['// ==UserScript==', `// @name ${name}`, '// @namespace https://scriptmcp.test/compat', '// @match http://127.0.0.1/*', '// @connect localhost', '// @run-at document-end', ...grants.map(g => '// @grant ' + g), ...extra.map(s => '// @' + s), '// ==/UserScript==', body].join('\n'); }
/** Code executed as a real privileged userscript, not as a test harness evaluation. @param {string} origin Private fixture origin. @returns {Promise<void>} DOM observations. */
async function compatibilitySource(origin) {
  if (location.pathname !== '/fixture') return;
  document.documentElement.dataset.compatProgress = 'unsafeWindow';
  const r = {};
  r.pageRead = unsafeWindow.pageSecret === 'page-only';
  r.pageMethod = unsafeWindow.pageObject.increment(2) === 5;
  unsafeWindow.pageObject.count = 9; r.pageWrite = unsafeWindow.pageObject.count === 9;
  r.callback = unsafeWindow.callCallback(value => value + 7) === 11;
  r.callbackBoundary = unsafeWindow.tryEscape(value => value + 1) === 'blocked';
  r.callbackReflectionBoundary = unsafeWindow.tryGetterEscape(value => value + 1) === 'blocked' && ({}).compatPolluted === undefined;
  r.nodeIdentity = unsafeWindow.nodeIdentity(document.body) === document.body;
  r.construct = new unsafeWindow.Date(0).getUTCFullYear() === 1970;
  r.promise = await unsafeWindow.Promise.resolve(17) === 17;
  r.asyncCallback = await unsafeWindow.callAsync(async value => { await GM.setValue('from-page-callback', value); return value + 1; }) === 13;
  document.documentElement.dataset.compatPartial = JSON.stringify(r);
  document.documentElement.dataset.compatProgress = 'tabs';
  await GM.saveTab({ count: 4 }); document.documentElement.dataset.compatProgress = 'tabs:saved';
  const ownTab = await GM.getTab(); document.documentElement.dataset.compatProgress = 'tabs:read';
  r.tabState = ownTab.count === 4 && Object.values(await GM.getTabs()).some(value => value.count === 4);
  document.documentElement.dataset.compatProgress = 'tabs:listed';
  const tab = await GM.openInTab(origin + '/child', { active: false });
  document.documentElement.dataset.compatProgress = 'tabs:opened';
  const closed = new Promise(resolve => { tab.onclose = resolve; }); tab.close(); await closed; r.tabClose = tab.closed;
  document.documentElement.dataset.compatPartial = JSON.stringify(r);
  document.documentElement.dataset.compatProgress = 'cookies';
  const menuId = GM_registerMenuCommand('Fixture action', () => { document.documentElement.dataset.menuClicked = 'yes'; GM.setValue('menu-clicked', true); }, { accessKey: 'f', autoClose: false });
  r.menuRegistered = typeof menuId === 'string';
  await GM.cookie.set({ url: origin + '/', name: 'compat-cookie', value: 'private-fixture', path: '/' });
  r.cookieSet = (await GM.cookie.list({ url: origin + '/', name: 'compat-cookie' }))[0]?.value === 'private-fixture';
  await GM.cookie.delete({ url: origin + '/', name: 'compat-cookie' }); r.cookieDeleted = !(await GM.cookie.list({ url: origin + '/', name: 'compat-cookie' })).length;
  document.documentElement.dataset.compatPartial = JSON.stringify(r);
  document.documentElement.dataset.compatProgress = 'http';
  const same = await GM.xmlHttpRequest({ url: origin + '/redirect-same#request-fragment', responseType: 'json', headers: { Authorization: 'same-origin-fixture' } });
  r.sameOriginRedirect = same.status === 200 && same.response.headers.authorization === 'same-origin-fixture';
  document.documentElement.dataset.compatProgress = 'http:same-redirect';
  const cross = await GM.xmlHttpRequest({ url: origin + '/redirect-cross', responseType: 'json', headers: { Authorization: 'do-not-leak' } });
  r.crossOriginRedirect = cross.status === 200 && !cross.response.headers.authorization && !cross.response.headers.origin;
  document.documentElement.dataset.compatProgress = 'http:cross-redirect';
  try { await GM.xmlHttpRequest({ url: origin + '/redirect-denied' }); r.deniedRedirect = false; } catch { r.deniedRedirect = true; }
  const manual = await GM.xmlHttpRequest({ url: origin + '/redirect-same', redirect: 'manual' }); r.manualRedirect = manual.status === 302;
  const form = new FormData(); form.append('text', 'hello form'); form.append('file', new Blob(['blob-body'], { type: 'text/plain' }), 'sample.txt');
  const echoed = await GM.xmlHttpRequest({ url: origin + '/echo', method: 'POST', data: form, responseType: 'json' });
  r.formBody = echoed.response.body.includes('hello form') && echoed.response.body.includes('blob-body') && echoed.response.body.includes('sample.txt');
  const blob = await GM.xmlHttpRequest({ url: origin + '/binary', responseType: 'blob' }); r.blobResponse = await blob.response.text() === 'file-download';
  const doc = await GM.xmlHttpRequest({ url: origin + '/html', responseType: 'document' }); r.documentResponse = doc.response.querySelector('h1')?.textContent === 'Document response';
  let progressed = 0; const streamed = await GM.xmlHttpRequest({ url: origin + '/chunks', onprogress: event => { progressed = Math.max(progressed, event.loaded); } }); r.progress = progressed > 0 && streamed.responseText === 'chunk-onechunk-two';
  document.documentElement.dataset.compatPartial = JSON.stringify(r);
  document.documentElement.dataset.compatProgress = 'downloads';
  const download = await GM.download({ url: origin + '/binary', name: 'compat-http.txt', saveAs: false }); r.httpDownload = download.name === 'compat-http.txt' && download.loaded === 13;
  const local = await GM.download({ url: new Blob(['local-blob-download']), name: 'compat-blob.txt', saveAs: false }); r.blobDownload = local.name === 'compat-blob.txt' && local.loaded === 19;
  document.documentElement.dataset.compat = JSON.stringify(r);
  setTimeout(() => { throw new Error('compat timer failure'); }, 50);
  setTimeout(() => { Promise.reject(new Error('compat promise failure')); }, 70);
}

/** Run integrated compatibility and diagnostic observations. @returns {Promise<void>} Completed run. */
async function suite() {
  const reservation = portServer(); await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve)); const port = reservation.address().port; await new Promise(resolve => reservation.close(resolve));
  host = await startDaemon({ home: join(run, 'host'), port });
  const extension = join(run, 'extension'); await cp(join(root, 'dist/extension'), extension, { recursive: true });
  await writeFile(join(extension, 'lib/host-config.js'), `export const HOST_PORT=${port};export const DISCOVERY_URL='http://127.0.0.1:${port}/discovery';\n`);
  fixture = createServer(async (req, res) => {
    const address = new URL(req.url, 'http://fixture.invalid'); let body = ''; for await (const chunk of req) body += chunk;
    requests.push({ host: req.headers.host, path: address.pathname, headers: req.headers, body });
    if (address.pathname === '/redirect-same' || address.pathname === '/redirect-cross' || address.pathname === '/redirect-denied') { res.writeHead(302, { location: address.pathname === '/redirect-same' ? '/echo' : address.pathname === '/redirect-cross' ? origin.replace('127.0.0.1', 'localhost') + '/echo' : 'http://denied.test/never' }); res.end(); return; }
    if (address.pathname === '/echo') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ body, headers: req.headers })); return; }
    if (address.pathname === '/binary') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('file-download'); return; }
    if (address.pathname === '/html') { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<h1>Document response</h1>'); return; }
    if (address.pathname === '/chunks') { res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '18' }); res.write('chunk-one'); setTimeout(() => res.end('chunk-two'), 120); return; }
    if (address.pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><html><head><title>Private compatibility fixture</title><script>window.pageSecret='page-only';window.pageObject={count:3,increment(n){this.count+=n;return this.count;}};window.callCallback=fn=>fn(4);window.callAsync=fn=>Promise.resolve(fn(12));window.nodeIdentity=node=>node;window.tryEscape=fn=>{try{return fn.constructor('return globalThis')();}catch{return 'blocked';}};window.tryGetterEscape=fn=>{try{const getter=Reflect.apply(fn.__lookupGetter__,fn,['__proto__']);const fp=Reflect.apply(getter,fn,[]);const op=Reflect.apply(getter,fp,[]);op.compatPolluted='from page';return 'escaped';}catch{return 'blocked';}};window.bootSawStart=!!window.compatAtStart;</script></head><body><h1>Private compatibility fixture</h1></body></html>`);
  });
  await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve)); origin = `http://127.0.0.1:${fixture.address().port}`;
  const downloads = join(run, 'downloads'); await mkdir(downloads);
  browser = await startBrowser({ extensionPath: extension, scratchRoot: run, downloadDirectory: downloads }); await browser.enableUserScripts(); report.chrome = browser.version.product;
  dashboard = await browser.open(`chrome-extension://${browser.extensionId}/ui/dashboard.html`);
  await poll(() => manage('status'), value => value.bridge.synchronized, 15000, 'private host synchronization');
  check('privateHostBoundary', (await manage('status')).bridge.directory === join(run, 'host', 'scripts'));
  const start = (await manage('scripts.create', { source: source('Page bridge at start', ['unsafeWindow'], 'unsafeWindow.compatAtStart = true;', ['noframes']).replace('@run-at document-end', '@run-at document-start') })).script;
  const record = (await manage('scripts.create', { source: source('Browser compatibility fixture', ['unsafeWindow', 'GM.setValue', 'GM.getTab', 'GM.saveTab', 'GM.getTabs', 'GM.openInTab', 'GM_registerMenuCommand', 'GM.cookie', 'GM.xmlHttpRequest', 'GM.download'], `await (${compatibilitySource.toString()})(${JSON.stringify(origin)});`, ['noframes']) })).script;
  page = await browser.open(origin + '/fixture');
  let result;
  try { result = JSON.parse(await poll(() => browser.evaluate(page.sessionId, 'document.documentElement.dataset.compat'), Boolean, 25000, 'real userscript completion')); }
  catch (error) { report.progress = await browser.evaluate(page.sessionId, 'document.documentElement.dataset.compatProgress').catch(String); report.partial = await browser.evaluate(page.sessionId, 'JSON.parse(document.documentElement.dataset.compatPartial || "{}")').catch(String); report.logs = await manage('logs.list').catch(String); throw error; }
  for (const [name, value] of Object.entries(result)) check(name, value);
  check('unsafeWindowRunsBeforePageBootAtDocumentStart', await browser.evaluate(page.sessionId, 'window.bootSawStart === true'));
  check('downloadBytesPreserved', await readFile(join(downloads, 'compat-http.txt'), 'utf8') === 'file-download' && await readFile(join(downloads, 'compat-blob.txt'), 'utf8') === 'local-blob-download');
  const tabs = await browser.evaluate(dashboard.sessionId, 'chrome.tabs.query({})'); const tab = tabs.find(item => item.url === origin + '/fixture');
  const menus = await poll(() => manage('menus.list', { tabId: tab.id }), value => value.commands.length > 0);
  await manage('menus.invoke', { tabId: tab.id, commandId: menus.commands[0].commandId });
  check('menuInvokesLivePrivilegedCallback', await poll(() => browser.evaluate(page.sessionId, 'document.documentElement.dataset.menuClicked'), value => value === 'yes'));
  const logResult = await poll(() => manage('logs.list', { id: record.id }), value => value.entries.some(entry => entry.message.includes('compat promise failure')));
  check('laterErrorsHavePersistentTrustedContext', logResult.entries.filter(entry => /compat (timer|promise) failure/.test(entry.message)).length === 2 && logResult.entries.filter(entry => /compat (timer|promise) failure/.test(entry.message)).every(entry => entry.stack && entry.tabId === tab.id && entry.trust === 'authenticated'));
  const executions = await manage('executions.list', { id: record.id }); check('initialExecutionReceiptIsConfirmed', executions.entries.some(entry => entry.state === 'completed' && entry.trust === 'authenticated'));
  const frame = (await manage('scripts.create', { source: source('Inherited frame fixture', ['GM.setValue'], 'if(self!==top){await GM.setValue("frame:"+location.protocol,true);document.documentElement.dataset.frameProof="yes";}') })).script;
  await browser.evaluate(page.sessionId, `(()=>{for(const kind of ['about','srcdoc','blob','data']){const f=document.createElement('iframe');if(kind==='srcdoc')f.srcdoc='<html><body>srcdoc</body></html>';else if(kind==='blob')f.src=URL.createObjectURL(new Blob(['<html><body>blob</body></html>'],{type:'text/html'}));else if(kind==='data')f.src='data:text/html,<html><body>data</body></html>';else f.src='about:blank';document.body.append(f);}})()`);
  let frameValues;
  try { frameValues = await poll(() => manage('scripts.values.get', { id: frame.id }), value => value.values['frame:about:'] && value.values['frame:blob:'] && value.values['frame:data:'], 20000, 'inherited frame execution'); }
  catch (error) {
    report.frames = await browser.evaluate(dashboard.sessionId, `chrome.webNavigation.getAllFrames({tabId:${tab.id}})`);
    report.frameValues = await manage('scripts.values.get', { id: frame.id });
    report.frameLogs = await manage('logs.list'); report.frameExecutions = await manage('executions.list', { id: frame.id });
    report.frameTree = await browser.cdp.send('Page.getFrameTree', {}, page.sessionId);
    report.frameElements = await browser.evaluate(page.sessionId, `Array.from(document.querySelectorAll('iframe'),frame=>{try{return{url:frame.src||'srcdoc',documentUrl:frame.contentDocument?.URL,proof:frame.contentDocument?.documentElement?.dataset.frameProof,ready:frame.contentDocument?.readyState}}catch(error){return{url:frame.src,error:String(error)}}})`);
    report.frameProbe = await browser.evaluate(dashboard.sessionId, `(async()=>{const results=await chrome.userScripts.execute({target:{tabId:${tab.id},allFrames:true},world:'MAIN',js:[{code:'location.href'}]});return Promise.all(results.map(async result=>({...result,byFrame:await chrome.webNavigation.getFrame({tabId:${tab.id},frameId:result.frameId}).catch(error=>String(error)),byDocument:await chrome.webNavigation.getFrame({documentId:result.documentId}).catch(error=>String(error))})))})()`).catch(String);
    throw error;
  }
  check('inheritedAboutBlobAndDataFramesExecuteWithScopedGM', frameValues.values['frame:about:'] && frameValues.values['frame:blob:'] && frameValues.values['frame:data:']);
  const frameReceipts = await poll(() => manage('executions.list', { id: frame.id }), value => value.entries.filter(entry => entry.state === 'completed').length >= 4, 5000, 'four completed inherited frame receipts');
  check('aboutSrcdocBlobAndDataHaveDistinctConfirmedContexts', new Set(frameReceipts.entries.map(entry => entry.frameId)).size === 4 && frameReceipts.entries.every(entry => entry.trust === 'authenticated'));
  await browser.screenshot(dashboard, join(run, 'dashboard.png'));
  report.requestCount = requests.length; report.scriptIds = [start.id, record.id, frame.id];
}
try { await Promise.race([suite(), new Promise((_, reject) => { timer = setTimeout(() => reject(Error('Compatibility suite deadline exceeded')), 100000); })]); }
catch (error) { report.errors.push({ name: 'suite', detail: String(error.stack || error) }); }
finally { clearTimeout(timer); if (browser) report.cleanup = await browser.close(); if (host) await host.close(); if (fixture) { fixture.closeAllConnections(); await new Promise(resolve => fixture.close(resolve)); } report.pass = !report.errors.length && report.cleanup.browserExited && report.cleanup.profileRemoved; await writeFile(join(run, 'result.json'), JSON.stringify(report, null, 2)); console.log(JSON.stringify(report, null, 2)); process.exitCode = report.pass ? 0 : 1; }
