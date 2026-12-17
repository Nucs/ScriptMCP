/** Real authenticated RPC/MCP browser APIs in disposable Chrome+Firefox profiles. */
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startParity } from './parity-support.mjs';
import { poll } from './browser-support.mjs';

const root = resolve(import.meta.dirname, '..'), report = { pass: false, checks: {}, pairedObservations: {}, errors: [], cleanup: {} };
const clients = [], transports = [], fixtures = new Map();
let env, endpoint, headers;

/** Preserve exact failures; equal-but-wrong browser behavior does not pass. */
function check(name, pass, evidence) {
  if (Object.hasOwn(report.checks, name)) throw new Error('Duplicate evaluation check: ' + name);
  report.checks[name] = { pass: Boolean(pass), ...(evidence === undefined ? {} : { evidence }) };
  const paired = /^(rpc|mcp-http)\.(chrome|firefox)\.evaluate\.(.+)$/.exec(name);
  if (paired) {
    const result = evidence?.results ? evidence : evidence?.result?.results ? evidence.result : null;
    // Native frame/document IDs, stack formatting and elapsed time differ. Keep
    // actual values, result types, error codes and outcome counts for comparison.
    const semantic = result ? { ok: result.ok, world: result.world, results: result.results.map(item => item.ok ? { ok: true, resultType: item.resultType, ...(Object.hasOwn(item, 'result') ? { result: item.result } : {}) } : { ok: false, error: item.error?.code }).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))) }
      : evidence?.accepted === false ? { accepted: false, error: evidence.error?.code } : null;
    if (semantic) (report.pairedObservations[paired[1] + '.' + paired[3]] ||= {})[paired[2]] = semantic;
  }
  console.log((pass ? 'PASS ' : 'FAIL ') + name);
}
async function group(name, run) {
  try { await run(); } catch (error) { report.errors.push({ group: name, error: String(error.stack || error) }); console.log('ERROR ' + name + ': ' + error.message); }
}
/**
 * Turn MCP access back on through the popup, the way a person can: only once the toggle is enabled again and shows Off.
 * The popup keeps the toggle disabled while a change and its status refresh are in flight, and a click on a disabled
 * button is lost; on 2026-12-17 at 94 % CPU an unguarded click in this spot left access Off and failed the next group.
 * @param {object} popup Parity adapter whose control page is the popup. @returns {Promise<void>} Resolves when the host says On.
 * @throws {Error} When the toggle never becomes clickable or the host never turns On (poll timeouts).
 */
async function turnMcpBackOn(popup) {
  await poll(() => popup.evaluate(popup.control, '(()=>{const button=document.querySelector("#popup-mcp-toggle");return !button.disabled&&button.getAttribute("aria-checked")==="false";})()'), Boolean, 20000);
  await popup.click(popup.control, '#popup-mcp-toggle');
  await poll(() => env.host.status().enabled, Boolean, 20000);
}
/** Hash built bytes before the helper substitutes private discovery configuration. */
async function inventory(directory, prefix = '') {
  const result = {};
  for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const name = prefix + entry.name, path = join(directory, entry.name);
    if (entry.isDirectory()) Object.assign(result, await inventory(path, name + '/'));
    else if (entry.isFile()) result[name] = createHash('sha256').update(await readFile(path)).digest('hex');
    else throw new Error('Unexpected linked build file: ' + path);
  }
  return result;
}
/** One deterministic page source serves both browsers. */
function handler(req, res) {
  const url = new URL(req.url, 'http://' + req.headers.host);
  if (!url.pathname.startsWith('/evaluate/')) { res.writeHead(404); res.end(); return; }
  const name = url.pathname.split('/').at(-1), allowed = ['main', 'other', 'window', 'child', 'closed'];
  if (!allowed.includes(name)) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  const frames = name === 'main' ? `<iframe name="same" src="/evaluate/child"></iframe><iframe name="cross" src="http://localhost:${url.port}/evaluate/child?cross=1"></iframe>` : '';
  res.end(`<!doctype html><html><head><meta charset="utf-8"><title>Evaluate fixture ${name} Ω</title><script>window.pageOnly='page-only';window.fixtureName=${JSON.stringify(name)};window.fixtureBoot=Date.now();</script></head><body><h1 id="heading">Evaluation fixture</h1>${frames}</body></html>`);
}
/** No browser-dispatched manage call is used for the API under test. */
async function rpc(action, params = {}) {
  const response = await fetch(endpoint + '/rpc', { method: 'POST', headers, body: JSON.stringify({ action, params }), signal: AbortSignal.timeout(30000) });
  const body = await response.json();
  return { accepted: body.ok === true, result: body.result, error: body.error, status: response.status };
}
function payload(reply) { return reply.structuredContent ?? JSON.parse(reply.content.find(item => item.type === 'text').text); }
async function mcp(client, action, params = {}) {
  const names = { 'browser.tabs': 'scriptmcp_tabs', 'browser.evaluate': 'scriptmcp_evaluate', 'scripts.list': 'scriptmcp_list' };
  const reply = await client.callTool({ name: names[action], arguments: params });
  const value = payload(reply);
  if (!isDeepStrictEqual(value, JSON.parse(reply.content.find(item => item.type === 'text').text))) throw new Error('MCP structured/text payloads differ.');
  const requestFailure = Boolean(value?.error && !value?.results && !value?.profiles);
  return { accepted: !requestFailure, result: requestFailure ? undefined : value, error: requestFailure ? value.error : undefined, mcpIsError: reply.isError === true };
}
function accepted(reply) { if (!reply.accepted) throw Object.assign(new Error(reply.error?.message || 'API request failed'), reply.error || {}); return reply.result; }
const one = result => result.results?.length === 1 ? result.results[0] : null;
const success = (result, expected) => result.ok === true && one(result)?.ok === true && one(result).resultType === 'json' && isDeepStrictEqual(one(result).result, expected);
const frameError = (result, code) => result.ok === false && result.results?.length > 0 && result.results.every(item => item.ok === false && item.error?.code === code && !Object.hasOwn(item, 'result'));

/** Read one attested tab through the API being tested, not browser internals. */
async function tabFor(call, profile, url, includeFrames = false) {
  const result = accepted(await call('browser.tabs', { profileId: profile.profileId, browser: profile.browser, includeFrames, limit: 500 }));
  return result.profiles.find(item => item.profileId === profile.profileId && item.browser === profile.browser)?.tabs.find(tab => tab.url === url);
}
/** Create only test fixtures using native extension tabs/windows APIs. */
async function prepare() {
  for (const browser of env.browsers) {
    const profile = env.host.status().profiles.find(item => item.browser === browser.name);
    const main = await browser.open(env.baseUrl + '/evaluate/main'), other = await browser.open(env.baseUrl + '/evaluate/other');
    const extra = await browser.evaluate(browser.control, `(globalThis.browser||chrome).windows.create({url:${JSON.stringify(env.baseUrl + '/evaluate/window')},focused:false,type:'normal'}).then(window=>({id:window.id,tabId:window.tabs[0].id}))`);
    const fixture = { profile, main, other, extra, mainUrl: env.baseUrl + '/evaluate/main' };
    fixtures.set(browser.name, fixture);
    fixture.tab = await poll(() => tabFor(rpc, profile, fixture.mainUrl, true), value => value?.frames?.length === 3, 15000, browser.name + ' native frame inventory');
    fixture.otherTab = await tabFor(rpc, profile, env.baseUrl + '/evaluate/other');
    check(browser.name + '.fixture.hasSecondRealWindow', fixture.tab.windowId !== extra.id && Number.isInteger(extra.tabId), { mainWindow: fixture.tab.windowId, secondWindow: extra.id });
  }
}

async function inventoryChecks(label, call) {
  const observed = {};
  const all = accepted(await call('browser.tabs', { limit: 500 }));
  check(label + '.tabs.allProfiles', all.ok === true && all.profiles.length === 2 && ['chrome', 'firefox'].every(name => all.profiles.some(item => item.browser === name && !item.error)));
  for (const browser of env.browsers) {
    const { profile, tab, extra } = fixtures.get(browser.name), prefix = label + '.' + browser.name;
    const selected = accepted(await call('browser.tabs', { profileId: profile.profileId, browser: browser.name, title: 'eVaLuAtE fIxTuRe', includeFrames: true, limit: 500 }));
    const view = selected.profiles[0], ids = new Set(view.tabs.map(item => item.tabId));
    observed[browser.name] = { total: view.total, tabs: view.tabs.map(item => ({ title: item.title, url: item.url, frameUrls: item.frames.map(frame => frame.url).sort() })).sort((a, b) => a.title.localeCompare(b.title)) };
    check(prefix + '.tabs.allWindowsAndTitle', selected.ok === true && selected.profiles.length === 1 && view.profileId === profile.profileId && view.browser === browser.name && view.total === 3 && ids.has(tab.tabId) && ids.has(extra.tabId) && view.tabs.every(item => item.title.includes('Evaluate fixture')), view);
    const first = accepted(await call('browser.tabs', { profileId: profile.profileId, title: 'Evaluate fixture', limit: 1, offset: 0 })).profiles[0];
    const rest = accepted(await call('browser.tabs', { profileId: profile.profileId, title: 'Evaluate fixture', limit: 2, offset: first.nextOffset })).profiles[0];
    check(prefix + '.tabs.perProfilePagination', first.total === 3 && first.offset === 0 && first.tabs.length === 1 && first.nextOffset === 1 && rest.offset === 1 && rest.tabs.length === 2 && rest.nextOffset === null && new Set([...first.tabs, ...rest.tabs].map(item => item.tabId)).size === 3, { first, rest });
    const byWindow = accepted(await call('browser.tabs', { profileId: profile.profileId, windowId: extra.id, limit: 500 })).profiles[0];
    check(prefix + '.tabs.windowFilter', byWindow.total === 1 && byWindow.tabs[0].tabId === extra.tabId && byWindow.tabs[0].windowId === extra.id);
    const byTab = accepted(await call('browser.tabs', { profileId: profile.profileId, tabId: tab.tabId, includeFrames: true })).profiles[0];
    check(prefix + '.tabs.tabAndFrames', byTab.total === 1 && byTab.tabs[0].tabId === tab.tabId && byTab.tabs[0].frames.length === 3 && byTab.tabs[0].frames.every(frame => Number.isInteger(frame.frameId) && typeof frame.documentId === 'string'), byTab.tabs[0].frames);
    const byUrl = accepted(await call('browser.tabs', { profileId: profile.profileId, url: ['http://127.0.0.1/evaluate/main', 'http://127.0.0.1/evaluate/window'] })).profiles[0];
    check(prefix + '.tabs.urlAlternatives', byUrl.total === 2 && byUrl.tabs.every(item => [tab.tabId, extra.tabId].includes(item.tabId)), byUrl.tabs.map(item => item.url));
    const active = accepted(await call('browser.tabs', { profileId: profile.profileId, active: true })).profiles[0];
    check(prefix + '.tabs.activeInEveryWindow', active.tabs.some(item => item.windowId === extra.id) && active.tabs.every(item => item.active === true));
    const byBrowser = accepted(await call('browser.tabs', { browser: browser.name, tabId: tab.tabId }));
    check(prefix + '.tabs.browserFilter', byBrowser.profiles.length === 1 && byBrowser.profiles[0].browser === browser.name && byBrowser.profiles[0].profileId === profile.profileId);
  }
  check('paired.' + label + '.inventory', isDeepStrictEqual(observed.chrome, observed.firefox), observed);
}

async function evaluationChecks(label, call, browser) {
  const fixture = fixtures.get(browser.name), { profile } = fixture, prefix = label + '.' + browser.name;
  let tab = await tabFor(call, profile, fixture.mainUrl, true);
  const target = { profileId: profile.profileId, browser: browser.name, tabId: tab.tabId };
  const evaluate = async extra => accepted(await call('browser.evaluate', { ...target, ...extra }));
  const initial = await evaluate({ code: 'return {page:window.pageOnly,name:window.fixtureName,title:document.title,gm:typeof GM};' });
  check(prefix + '.evaluate.mainWorldAndRouting', success(initial, { page: 'page-only', name: 'main', title: 'Evaluate fixture main Ω', gm: 'undefined' }) && initial.profileId === profile.profileId && initial.browser === browser.name && initial.tabId === tab.tabId && initial.world === 'MAIN' && Number.isFinite(initial.durationMs) && typeof one(initial).documentId === 'string', initial);
  const isolated = await evaluate({ world: 'USER_SCRIPT', code: 'return {hidden:typeof globalThis.pageOnly,gm:typeof GM,dom:document.querySelector("#heading").textContent};' });
  check(prefix + '.evaluate.isolatedWorld', success(isolated, { hidden: 'undefined', gm: 'undefined', dom: 'Evaluation fixture' }) && isolated.world === 'USER_SCRIPT', isolated);
  const weird = JSON.parse('{"__proto__":{"marker":"kept"},"constructor":"constructor value","prototype":"prototype value","text":"שלום Ω 😀"}');
  const args = await evaluate({ args: [weird, 7], code: 'await new Promise(resolve=>setTimeout(resolve,10));return {object:args[0],number:args[1],ownProto:Object.hasOwn(args[0],"__proto__"),polluted:({}).marker===undefined};' });
  check(prefix + '.evaluate.asyncUnicodeAndPrototypeKeys', success(args, { object: weird, number: 7, ownProto: true, polluted: true }), args);
  const undefinedResult = await evaluate({ code: 'void 0;' });
  check(prefix + '.evaluate.undefinedExplicit', undefinedResult.ok === true && one(undefinedResult)?.ok === true && one(undefinedResult).resultType === 'undefined' && !Object.hasOwn(one(undefinedResult), 'result'), undefinedResult);
  for (const [name, code] of [['throw', 'throw new Error("evaluation fixture throw");'], ['reject', 'await Promise.reject(new Error("evaluation fixture rejection"));']]) {
    const result = await evaluate({ code });
    check(prefix + '.evaluate.' + name, frameError(result, 'EXECUTION_ERROR') && result.results.every(item => item.error.message.includes('evaluation fixture') && typeof item.error.stack === 'string'), result);
  }
  const syntax = await call('browser.evaluate', { ...target, code: 'return (' });
  check(prefix + '.evaluate.syntaxError', !syntax.accepted && syntax.error?.code === 'SYNTAX_ERROR', syntax);
  for (const [name, code] of [['bigint', 'return 1n;'], ['nestedUndefined', 'return {missing:undefined};'], ['nan', 'return NaN;'], ['cycle', 'const value={};value.self=value;return value;'], ['dom', 'return document.body;'], ['function', 'return ()=>1;']]) {
    const result = await evaluate({ code }); check(prefix + '.evaluate.nonJson.' + name, frameError(result, 'SERIALIZATION_ERROR'), result);
  }
  // 0.10.0 is sizeless: maxResultBytes is accepted for compatibility, the whole result comes back.
  const oversized = await evaluate({ code: 'return "x".repeat(4000);', maxResultBytes: 1024 });
  check(prefix + '.evaluate.resultNotBounded', success(oversized, 'x'.repeat(4000)), oversized);
  // A body that outlives its wait becomes a running job (no TIMEOUT); scriptmcp_job then returns its result.
  const start = Date.now(), timed = await evaluate({ code: 'await new Promise(resolve=>setTimeout(resolve,500));return "late";', timeoutMs: 100 });
  check(prefix + '.evaluate.runningJobAfterWait', timed.state === 'running' && /^j-/.test(timed.jobId) && timed.executionMayContinue === true && Date.now() - start < 3000, timed);
  const child = tab.frames.find(frame => frame.frameId !== 0 && frame.url.includes('cross=1'));
  const frame = await evaluate({ frameIds: [child.frameId], code: 'return {frame:window.name,host:location.hostname};' });
  check(prefix + '.evaluate.exactCrossOriginFrame', success(frame, { frame: 'cross', host: 'localhost' }) && one(frame).frameId === child.frameId && one(frame).documentId === child.documentId, frame);
  const document = await evaluate({ documentIds: [child.documentId], code: 'return window.name;' });
  check(prefix + '.evaluate.exactDocument', success(document, 'cross') && one(document).documentId === child.documentId, document);
  const all = await evaluate({ allFrames: true, code: 'return {top:self===top,path:location.pathname};' });
  check(prefix + '.evaluate.allFrames', all.ok === true && all.results.length === 3 && all.results.every(item => item.ok && item.documentId) && all.results.filter(item => item.result.top).length === 1, all);
  const partialReply = await call('browser.evaluate', { ...target, allFrames: true, code: 'if(self!==top)throw new Error("child fixture failure");return "parent success";' });
  const partial = accepted(partialReply);
  check(prefix + '.evaluate.partialFailureVisible', partial.ok === false && partial.results.length === 3 && partial.results.filter(item => item.ok === true && item.result === 'parent success').length === 1 && partial.results.filter(item => item.ok === false && item.error?.code === 'EXECUTION_ERROR').length === 2 && (!label.startsWith('mcp') || partialReply.mcpIsError === true), partialReply);
  const oldDocument = tab.frames.find(item => item.frameId === 0).documentId;
  await browser.reload(fixture.main);
  tab = await poll(() => tabFor(call, profile, fixture.mainUrl, true), value => value?.frames?.length === 3 && value.frames.find(item => item.frameId === 0)?.documentId !== oldDocument, 10000, prefix + ' document replacement');
  const stale = await call('browser.evaluate', { ...target, documentIds: [oldDocument], code: 'document.documentElement.dataset.staleExecuted="yes";return true;' });
  check(prefix + '.evaluate.staleDocumentNeverRetargeted', (stale.accepted ? frameError(stale.result, 'TARGET_NOT_FOUND') : stale.error?.code === 'TARGET_NOT_FOUND') && await browser.evaluate(fixture.main, '!document.documentElement.dataset.staleExecuted'), stale);
  const restrictedTab = await tabFor(call, profile, browser.origin + '/ui/popup.html');
  const restricted = await call('browser.evaluate', { ...target, tabId: restrictedTab.tabId, code: 'return true;' });
  check(prefix + '.evaluate.restrictedExtensionPage', restricted.accepted ? frameError(restricted.result, 'RESTRICTED_URL') : restricted.error?.code === 'RESTRICTED_URL', restricted);
  const closed = await browser.open(env.baseUrl + '/evaluate/closed'), closedId = (await tabFor(call, profile, env.baseUrl + '/evaluate/closed')).tabId;
  await browser.closeTab(closed);
  const gone = await call('browser.evaluate', { ...target, tabId: closedId, code: 'return true;' });
  check(prefix + '.evaluate.closedTab', !gone.accepted && gone.error?.code === 'TAB_NOT_FOUND', gone);
}

try {
  const [chromeBuild, firefoxBuild] = await Promise.all([inventory(join(root, 'dist/extension')), inventory(join(root, 'dist/firefox'))]);
  report.packages = { chrome: chromeBuild, firefox: firefoxBuild, comparisonExcludes: ['manifest.json: browser-specific declaration'], privateCopyOverrides: ['lib/host-config.js: private host port in both copies', 'lib/platform.js: unique private Firefox native host name'] };
  const shared = files => Object.fromEntries(Object.entries(files).filter(([name]) => name !== 'manifest.json'));
  check('packages.identicalSharedBuiltBytes', isDeepStrictEqual(shared(chromeBuild), shared(firefoxBuild)));
  env = await startParity({ handler }); report.artifacts = env.run;
  const config = JSON.parse(await readFile(join(env.home, 'config.json'), 'utf8'));
  endpoint = `http://127.0.0.1:${config.listeners[0].port}`;
  headers = { Authorization: 'Bearer ' + config.token, 'Content-Type': 'application/json' };
  report.browsers = Object.fromEntries(env.browsers.map(browser => [browser.name, browser.version]));
  const initialState = await readFile(join(env.home, 'library-state.json'));
  const httpTransport = new StreamableHTTPClientTransport(new URL(endpoint + '/mcp'), { requestInit: { headers: { Authorization: headers.Authorization } } });
  const httpClient = new Client({ name: 'scriptmcp-private-evaluate-http', version: '1.0.0' });
  clients.push(httpClient); transports.push(httpTransport); await httpClient.connect(httpTransport);
  const stdioTransport = new StdioClientTransport({ command: process.execPath, args: [join(root, 'server/index.mjs')], cwd: tmpdir(), env: { ...process.env, SCRIPTMCP_HOME: env.home, SCRIPTMCP_PORT: String(config.listeners[0].port) }, stderr: 'pipe' });
  const stdioClient = new Client({ name: 'scriptmcp-private-evaluate-stdio', version: '1.0.0' });
  clients.push(stdioClient); transports.push(stdioTransport); await stdioClient.connect(stdioTransport); report.stdioPid = stdioTransport.pid;
  const tools = (await httpClient.listTools()).tools, evaluateTool = tools.find(tool => tool.name === 'scriptmcp_evaluate'), tabsTool = tools.find(tool => tool.name === 'scriptmcp_tabs');
  check('mcp.tools.schemasAndMutability', Boolean(evaluateTool && tabsTool && evaluateTool.annotations?.readOnlyHint === false && tabsTool.annotations?.readOnlyHint === true && ['profileId', 'tabId'].every(key => evaluateTool.inputSchema.required.includes(key)) && ['code', 'codeFile', 'files', 'waitMs', 'resultFile'].every(key => evaluateTool.inputSchema.properties[key]) && evaluateTool.inputSchema.properties.timeoutMs.maximum === 300000
    && ['scriptmcp_job', 'scriptmcp_navigate', 'scriptmcp_activate', 'scriptmcp_claim', 'scriptmcp_screenshot', 'scriptmcp_network'].every(name => tools.some(tool => tool.name === name))), { evaluate: evaluateTool, tabs: tabsTool });
  const connection = payload(await stdioClient.callTool({ name: 'scriptmcp_connection', arguments: {} }));
  check('mcp-stdio.connectsOnlyPrivateHost', connection.home === env.home && connection.daemonId === env.host.daemonId && connection.browserApi?.codeFormat === 'async-function-body' && connection.browserApi.timeoutCancelsExecution === false);
  let rejectedSchema = false;
  try { const invalid = await httpClient.callTool({ name: 'scriptmcp_evaluate', arguments: { profileId: 'invalid-schema-fixture', tabId: 0, code: 'return true;', unknown: true } }); rejectedSchema = invalid.isError === true && invalid.content.some(item => item.type === 'text' && /unknown|unrecognized/i.test(item.text)); }
  catch (error) { rejectedSchema = /unknown|unrecognized|invalid.*param/i.test(error.message); }
  check('mcp.tools.rejectUnknownInputBeforeExecution', rejectedSchema);
  await prepare();
  for (const [label, call] of [['rpc', rpc], ['mcp-http', (action, params) => mcp(httpClient, action, params)]]) {
    await group(label + '.inventory', () => inventoryChecks(label, call));
    for (const browser of env.browsers) await group(label + '.' + browser.name + '.evaluation', () => evaluationChecks(label, call, browser));
  }
  await group('stdio', async () => {
    const all = accepted(await mcp(stdioClient, 'browser.tabs', { title: 'Evaluate fixture main' }));
    check('mcp-stdio.anyCwdSeesBothProfiles', all.ok === true && all.profiles.length === 2 && all.profiles.every(profile => profile.total === 1));
    for (const browser of env.browsers) {
      const { profile } = fixtures.get(browser.name), tab = await tabFor(rpc, profile, env.baseUrl + '/evaluate/main');
      const reply = await mcp(stdioClient, 'browser.evaluate', { profileId: profile.profileId, browser: browser.name, tabId: tab.tabId, args: ['stdio Ω'], code: 'return args[0];' });
      check('mcp-stdio.' + browser.name + '.evaluation', reply.accepted && !reply.mcpIsError && success(reply.result, 'stdio Ω'), reply);
      const failure = await mcp(stdioClient, 'browser.evaluate', { profileId: profile.profileId, browser: browser.name, tabId: tab.tabId, code: 'throw new Error("stdio fixture");' });
      check('mcp-stdio.' + browser.name + '.explicitFailure', failure.accepted && failure.mcpIsError === true && frameError(failure.result, 'EXECUTION_ERROR'), failure);
    }
  });
  await group('authorization', async () => {
    for (const [name, extraHeaders] of [['missing-token', {}], ['website-origin', { ...headers, Origin: env.baseUrl }]]) {
      const response = await fetch(endpoint + '/rpc', { method: 'POST', headers: { 'Content-Type': 'application/json', ...extraHeaders }, body: JSON.stringify({ action: 'browser.tabs', params: {} }) });
      check('authorization.' + name, response.status === (name === 'missing-token' ? 401 : 403));
    }
    const { profile, tab } = fixtures.get('chrome');
    const missingProfile = await rpc('browser.evaluate', { tabId: tab.tabId, code: 'return true;' });
    check('authorization.explicitProfileRequired', !missingProfile.accepted, missingProfile);
    const wrongBrowser = await rpc('browser.evaluate', { profileId: profile.profileId, browser: 'firefox', tabId: tab.tabId, code: 'return true;' });
    check('authorization.browserCannotRerouteProfile', !wrongBrowser.accepted, wrongBrowser);
    for (const [name, invalid] of [['mixed-targets', { frameIds: [0], allFrames: true }], ['nonarray-args', { args: { value: 1 } }], ['too-many-targets', { frameIds: Array.from({ length: 33 }, (_, index) => index) }], ['timeout-bound', { timeoutMs: 300001 }]]) {
      const response = await rpc('browser.evaluate', { profileId: profile.profileId, tabId: tab.tabId, code: 'return true;', ...invalid });
      check('validation.' + name, !response.accepted, response);
    }
    const popup = env.browsers[0];
    await poll(() => popup.evaluate(popup.control, '!document.querySelector("#popup-mcp-toggle").disabled'));
    await popup.click(popup.control, '#popup-mcp-toggle'); await poll(() => env.host.status().enabled, value => value === false);
    try {
      for (const [name, call] of [['rpc', rpc], ['mcp-http', (action, params) => mcp(httpClient, action, params)], ['mcp-stdio', (action, params) => mcp(stdioClient, action, params)]]) {
        for (const action of ['browser.tabs', 'browser.evaluate']) {
          const response = await call(action, action === 'browser.tabs' ? {} : { profileId: profile.profileId, tabId: tab.tabId, code: 'document.documentElement.dataset.mcpOffExecuted="yes";return true;' });
          check('authorization.mcpOff.' + name + '.' + action, !response.accepted && response.error?.code === 'MCP_DISABLED', response);
        }
      }
      check('authorization.mcpOffNeverExecuted', await popup.evaluate(fixtures.get('chrome').main, '!document.documentElement.dataset.mcpOffExecuted'));
    } finally { await turnMcpBackOn(popup); }
  });
  await group('pending-access-change', async () => {
    const pending = env.browsers.map(browser => {
      const { profile, tab } = fixtures.get(browser.name);
      // The body stays busy 4 s so the Off/On flip lands while it is pending even on a loaded machine (2 s was tight at
      // 90 %+ CPU); the evaluation then outlives nothing the test waits for.
      return { browser, promise: rpc('browser.evaluate', { profileId: profile.profileId, browser: browser.name, tabId: tab.tabId, timeoutMs: 10000,
        code: 'document.documentElement.dataset.pendingStarted="yes";await new Promise(resolve=>setTimeout(resolve,4000));document.documentElement.dataset.pendingRuns=String(Number(document.documentElement.dataset.pendingRuns||0)+1);return "completed once";' }) };
    });
    const popup = env.browsers[0];
    try {
      for (const { browser } of pending) await poll(() => browser.evaluate(fixtures.get(browser.name).main, 'document.documentElement.dataset.pendingStarted'), value => value === 'yes', 5000, browser.name + ' pending evaluation started');
      await popup.click(popup.control, '#popup-mcp-toggle'); await poll(() => env.host.status().enabled, value => value === false);
      await poll(() => popup.evaluate(popup.control, '(()=>{const button=document.querySelector("#popup-mcp-toggle");return !button.disabled&&button.getAttribute("aria-checked")==="false";})()'));
      await popup.click(popup.control, '#popup-mcp-toggle'); await poll(() => env.host.status().enabled, Boolean);
      for (const { browser, promise } of pending) {
        const response = await promise;
        check('authorization.pendingOffOn.' + browser.name, !response.accepted && response.error?.code === 'MCP_DISABLED', response);
        const count = await poll(() => browser.evaluate(fixtures.get(browser.name).main, 'document.documentElement.dataset.pendingRuns'), Boolean, 15000, browser.name + ' already-dispatched effect');
        check('authorization.pendingWasNotRetried.' + browser.name, count === '1', { count });
      }
    } finally {
      if (!env.host.status().enabled) await turnMcpBackOn(popup);
      await Promise.allSettled(pending.map(item => item.promise));
    }
  });
  for (const [name, observed] of Object.entries(report.pairedObservations)) check('paired.' + name, Object.hasOwn(observed, 'chrome') && Object.hasOwn(observed, 'firefox') && isDeepStrictEqual(observed.chrome, observed.firefox));
  check('evaluation.neverInstallsPersistentScript', initialState.equals(await readFile(join(env.home, 'library-state.json'))) && accepted(await rpc('scripts.list')).scripts.length === 0 && (await readdir(join(env.home, 'scripts'))).every(name => !name.endsWith('.js')));
} catch (error) {
  report.errors.push({ error: String(error.stack || error) }); report.artifacts ||= error.parityRun; report.cleanup.environment = error.parityCleanup;
} finally {
  report.cleanup.clients = [];
  for (const client of clients) { try { await client.close(); report.cleanup.clients.push({ closed: true }); } catch (error) { report.cleanup.clients.push({ closed: false, error: String(error) }); } }
  if (report.stdioPid) {
    try { await poll(() => { try { process.kill(report.stdioPid, 0); return false; } catch { return true; } }, Boolean, 5000, 'private stdio exit'); report.cleanup.stdioExited = true; }
    catch (error) { report.cleanup.stdioExited = false; report.errors.push({ cleanup: 'stdio', error: String(error) }); }
  }
  if (env) report.cleanup.environment = await env.close();
  report.pass = report.errors.length === 0 && Object.values(report.checks).every(item => item.pass) && report.cleanup.clients.every(item => item.closed) && report.cleanup.environment?.pass === true && (!report.stdioPid || report.cleanup.stdioExited);
  report.counts = { checks: Object.keys(report.checks).length, pairedComparisons: Object.keys(report.checks).filter(name => name.startsWith('paired.')).length };
  if (report.artifacts) await writeFile(join(report.artifacts, 'evaluate-result.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ pass: report.pass, counts: report.counts, failed: Object.entries(report.checks).filter(([, item]) => !item.pass).map(([name]) => name), errors: report.errors, cleanup: report.cleanup, artifacts: report.artifacts }, null, 2));
  process.exitCode = report.pass ? 0 : 1;
}
