/**
 * Prove shared-host behavior with two isolated Chrome profiles and two unrelated MCP clients.
 * Usage: npm run build && node tests/host-browser.mjs. No owner profile or service is used.
 * Only the copied extension's host-port configuration changes; every behavior module is the built file.
 * Output: named verdicts and a JSON artifact in the repository's ignored development directory.
 */
import { mkdir, mkdtemp, cp, writeFile, readFile, readdir, unlink } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { resolve, join, dirname } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startDaemon } from '../server/daemon.mjs';
import { startBrowser, fixtureServer, poll } from './browser-support.mjs';
import { devOutput } from './dev-paths.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const artifacts = devOutput('host-browser');
await mkdir(artifacts, { recursive: true });
const run = await mkdtemp(join(artifacts, 'run-'));
const home = join(run, 'host'), extension = join(run, 'extension');
const browsers = [], clients = [], results = { verdicts: {}, errors: [], artifacts: run };
let host, fixture, port;

/** Record a meaningful behavior assertion. @param {string} name Check. @param {boolean} ok Outcome. @returns {void} @throws {Error} On failure. */
function check(name, ok) { results.verdicts[name] = Boolean(ok); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`); if (!ok) throw new Error(name); }
/** Build exact CRLF-bearing code that exposes only a local test marker. @param {number} version Marker. @param {string} [name] Identity. @returns {string} Userscript. */
function source(version, name = 'Shared file') {
  return ['// ==UserScript==', `// @name ${name}`, '// @namespace https://scriptmcp.test/shared-host', `// @version ${version}`, '// @match http://127.0.0.1/*', '// @grant none', '// @run-at document-start', '// ==/UserScript==', `window.__scriptmcpHostTest = ${version};`, ''].join('\r\n');
}
/** Read through a real extension-page boundary. @param {object} b Owned browser. @param {object} page Page. @param {string} action Operation. @param {object} [params] Parameters. @returns {Promise<object>} Result. @throws {Error} Worker failure. */
async function manage(b, page, action, params = {}) {
  const value = await b.evaluate(page.sessionId, `chrome.runtime.sendMessage(${JSON.stringify({ type: 'scriptmcp:manage', action, params })})`);
  if (!value?.ok) throw new Error(JSON.stringify(value)); return value.result;
}
/** Make an independent stdio client whose cwd does not locate the library. @param {string} cwd Working directory. @returns {Promise<Client>} Connected client. */
async function makeClient(cwd) {
  const transport = new StdioClientTransport({ command: process.execPath, args: [join(root, 'server/index.mjs')], cwd,
    env: { ...process.env, SCRIPTMCP_HOME: home, SCRIPTMCP_PORT: String(port) }, stderr: 'pipe' });
  const client = new Client({ name: 'scriptmcp-global-browser-test', version: '0.2.0' });
  await client.connect(transport); clients.push(client); return client;
}
/** Call and unwrap a successful MCP operation. @param {Client} client Caller. @param {string} name Tool. @param {object} [args] Arguments. @returns {Promise<object>} Exact payload. @throws {Error} Tool failure. */
async function call(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  const value = result.structuredContent ?? JSON.parse(result.content.find(c => c.type === 'text').text);
  if (result.isError) throw new Error(JSON.stringify(value)); return value;
}
/** Wait for all connected profiles to acknowledge the durable host generation. @returns {Promise<object>} Host status. */
async function synchronized() {
  return poll(() => host.status(), s => s.profiles.length === 2 && s.profiles.every(p => p.syncedGeneration === s.generation && !p.syncError), 15000, 'two synchronized profiles');
}

try {
  const reservation = createServer(); await new Promise((ok, bad) => { reservation.once('error', bad); reservation.listen(0, '127.0.0.1', ok); });
  port = reservation.address().port; await new Promise(ok => reservation.close(ok));
  host = await startDaemon({ home, port, scanIntervalMs: 120 });
  const originalHttp = host.http.bind(host);
  results.requests = [];
  host.http = (request, response, endpoint) => {
    if (results.requests.length < 20) results.requests.push({ method: request.method, path: request.url, origin: request.headers.origin ?? null, host: request.headers.host });
    return originalHttp(request, response, endpoint);
  };
  await cp(join(root, 'dist/extension'), extension, { recursive: true });
  await writeFile(join(extension, 'lib/host-config.js'), `export const HOST_PORT=${port}; export const DISCOVERY_URL='http://127.0.0.1:${port}/discovery';\n`);
  fixture = await fixtureServer();
  const file = join(home, 'scripts', 'shared.user.js');
  await writeFile(file, source(1));
  await poll(() => host.library.request('scripts.list', {}), x => x.scripts.length === 1, 5000, 'file watcher import');
  for (let i = 0; i < 2; i++) {
    const b = await startBrowser({ extensionPath: extension, scratchRoot: join(run, `browser-${i}`) }); browsers.push(b);
    await b.enableUserScripts();
    b.dashboard = await b.open(`chrome-extension://${b.extensionId}/ui/dashboard.html`);
    await poll(() => manage(b, b.dashboard, 'status'), x => x.bridge?.connected && x.engine?.registered === 1, 15000, 'automatic profile synchronization');
    b.fixture = await b.open(`${fixture.origin}/fixture/shared-${i}`);
  }
  await synchronized();
  check('oneHostConnectsTwoIndependentProfiles', new Set(host.status().profiles.map(p => p.profileId)).size === 2);
  check('fileRunsInBothProfiles', (await Promise.all(browsers.map(b => b.evaluate(b.fixture.sessionId, 'window.__scriptmcpHostTest')))).every(v => v === 1));
  const a = await makeClient(tmpdir()), b = await makeClient(run);
  const aStatus = await call(a, 'scriptmcp_connection'), bStatus = await call(b, 'scriptmcp_connection');
  check('anyWorkingDirectoryUsesSameDaemon', aStatus.daemonId === bStatus.daemonId && aStatus.daemonId === host.daemonId);
  check('automaticConnectionNeedsNoCode', aStatus.automatic === true && !aStatus.code);
  const created = await call(a, 'scriptmcp_create', { source: source(7, 'Created through MCP'), enabled: false });
  const record = created.script || created;
  const files = await readdir(join(home, 'scripts'));
  const bodies = await Promise.all(files.filter(n => n.endsWith('.js')).map(n => readFile(join(home, 'scripts', n), 'utf8')));
  check('mcpCreateWritesExactSourceToProfileFolder', bodies.includes(source(7, 'Created through MCP')));
  check('secondMcpClientSeesSameLibrary', (await call(b, 'scriptmcp_get', { id: record.id })).script.source === source(7, 'Created through MCP'));
  await a.close();
  check('closingOneClientLeavesSharedHostAlive', (await call(b, 'scriptmcp_status')).daemonId === host.daemonId);
  const popup = await browsers[0].open(`chrome-extension://${browsers[0].extensionId}/ui/popup.html`);
  await poll(() => browsers[0].evaluate(popup.sessionId, '!document.querySelector("#popup-mcp-toggle").disabled'));
  await browsers[0].click(popup, '#popup-mcp-toggle');
  await poll(() => host.status().enabled, value => value === false);
  check('toolbarSwitchDisablesGlobalMcp', host.status().enabled === false);
  const denied = await b.callTool({ name: 'scriptmcp_create', arguments: { source: source(8, 'Must not be created') } });
  check('mcpMutationRejectedWhileOff', denied.isError === true);
  await writeFile(file, source(2));
  await poll(() => host.library.request('scripts.list', {}), x => x.scripts.find(s => s.name === 'Shared file')?.version === '2');
  await synchronized();
  for (const browser of browsers) await browser.reload(browser.fixture);
  check('folderChangesContinueInBothProfilesWhileMcpOff', (await Promise.all(browsers.map(browser => browser.evaluate(browser.fixture.sessionId, 'window.__scriptmcpHostTest')))).every(v => v === 2));
  const configBefore = JSON.parse(await readFile(join(home, 'config.json'), 'utf8'));
  await host.close(); host = await startDaemon({ home, port, scanIntervalMs: 120 });
  await synchronized();
  check('hostRestartPreservesOffAndCredential', host.status().enabled === false && JSON.parse(await readFile(join(home, 'config.json'), 'utf8')).token === configBefore.token);
  check('bothProfilesReconnectWithoutUserInput', host.status().profiles.length === 2);
  await browsers[0].reload(popup);
  await poll(() => browsers[0].evaluate(popup.sessionId, '({disabled:document.querySelector("#popup-mcp-toggle").disabled,checked:document.querySelector("#popup-mcp-toggle").getAttribute("aria-checked")})'), x => !x.disabled && x.checked === 'false');
  check('reopenedPopupShowsPersistedOff', true);
  await browsers[0].click(popup, '#popup-mcp-toggle');
  await poll(() => host.status().enabled);
  check('toolbarSwitchReenablesExistingMcpClients', (await call(b, 'scriptmcp_list')).scripts.length === 2);
  await unlink(file);
  await poll(() => host.library.request('scripts.list', {}), x => !x.scripts.some(s => s.name === 'Shared file'));
  await synchronized(); for (const browser of browsers) await browser.reload(browser.fixture);
  check('deletedFileStopsFutureExecutionEverywhere', (await Promise.all(browsers.map(browser => browser.evaluate(browser.fixture.sessionId, 'typeof window.__scriptmcpHostTest')))).every(v => v === 'undefined'));
  await writeFile(file, source(3));
  await poll(() => host.library.request('scripts.list', {}), x => x.scripts.some(s => s.name === 'Shared file'));
  await synchronized(); for (const browser of browsers) await browser.reload(browser.fixture);
  check('restoredFileLoadsWithoutReinstall', (await Promise.all(browsers.map(browser => browser.evaluate(browser.fixture.sessionId, 'window.__scriptmcpHostTest')))).every(v => v === 3));
  await browsers[0].cdp.send('Extensions.loadUnpacked', { path: extension });
  browsers[0].dashboard = await browsers[0].open(`chrome-extension://${browsers[0].extensionId}/ui/dashboard.html`);
  await poll(() => manage(browsers[0], browsers[0].dashboard, 'status'), state =>
    state.bridge?.connected && state.bridge.synchronized && state.engine?.available && state.engine.synchronized && state.count === 2,
    15000, 'reloaded extension engine and automatic transport');
  await synchronized();
  check('extensionReloadReconnectsAndKeepsTwoProfiles', host.status().profiles.length === 2);
  await browsers[0].cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false }, browsers[0].dashboard.sessionId);
  await poll(() => browsers[0].evaluate(browsers[0].dashboard.sessionId, 'document.querySelector("#header-engine").textContent'), text => text === 'Engine ready', 7000, 'dashboard engine status after reload');
  await browsers[0].screenshot(browsers[0].dashboard, join(run, 'shared-library.png'));
  results.pass = true;
} catch (error) {
  results.pass = false; results.errors.push(String(error.stack || error));
  if (browsers[0]?.dashboard) results.discoveryProbe = await browsers[0].evaluate(browsers[0].dashboard.sessionId,
    `fetch('http://127.0.0.1:${port}/discovery',{credentials:'omit',cache:'no-store'}).then(r=>({status:r.status})).catch(e=>({error:String(e)}))`).catch(e => ({error:String(e)}));
}
finally {
  for (const client of clients) await client.close().catch(() => {});
  for (const browser of browsers) await browser.close().catch(error => results.errors.push(String(error)));
  await fixture?.close(); await host?.close();
  results.pass = results.pass && results.errors.length === 0;
  await writeFile(join(run, 'result.json'), JSON.stringify(results, null, 2) + '\n');
  console.log(JSON.stringify(results, null, 2)); process.exitCode = results.pass ? 0 : 1;
}
