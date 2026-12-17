/**
 * ScriptMCP 0.10.0 in real, disposable Chrome and Firefox profiles with a private host (tests/parity-support.mjs):
 * automatic jobs, sizeless arguments/results/files, codeFile modules, navigation-aware evaluate, navigate, activate,
 * the page toolkit (also in a background tab), screenshots, network watches and tab claims, all through the real RPC
 * path (daemon-client callHost, with two caller identities). Never the owner's browsers or host.
 *
 * Usage: npm run test:agent-browser   (FIREFOX_PATH may point at a copy of Firefox; see AGENTS.md about updates)
 * Writes <devOutput>/agent-browser/report-<time>.json; exit code 0 when every check passed.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startParity } from './parity-support.mjs';
import { callHost } from '../server/daemon-client.mjs';
import { devOutput } from './dev-paths.mjs';

const report = { pass: false, checks: {}, observations: {}, errors: [] };
const alice = { id: 'claude:agent-test-alice', label: 'session alice', features: ['parts'] }, bob = { id: 'claude:agent-test-bob', label: 'session bob', features: ['parts'] };
let env;

/**
 * Record one named verdict.
 * @param {string} name Unique check name. @param {boolean} pass Verdict. @param {unknown} [evidence] What was observed.
 * @returns {void}
 * @throws {Error} For a duplicate name (a copy-paste slip must not hide a check).
 */
function check(name, pass, evidence) {
  if (Object.hasOwn(report.checks, name)) throw new Error('Duplicate check: ' + name);
  report.checks[name] = { pass: Boolean(pass), ...(evidence === undefined ? {} : { evidence }) };
  console.log((pass ? 'PASS ' : 'FAIL ') + name + (pass ? '' : ' ' + JSON.stringify(evidence)?.slice(0, 400)));
}
/**
 * Run a group of checks; an exception fails the group but not the run.
 * @param {string} name Group. @param {Function} run Async body. @returns {Promise<void>}
 */
async function group(name, run) {
  try { await run(); } catch (error) { report.errors.push({ group: name, error: String(error.stack || error) }); console.log('ERROR ' + name + ': ' + (error.code ? error.code + ' ' : '') + error.message); }
}
/**
 * One RPC call as a given caller.
 * @param {string} action Host action. @param {object} params Arguments. @param {object} [caller=alice] Identity. @param {number} [timeout=120000] Deadline.
 * @returns {Promise<object>} Result. @throws {Error} The host's refusal.
 */
function call(action, params, caller = alice, timeout = 120000) { return callHost(env.host.state, action, params, timeout, '/rpc', caller); }
/**
 * Call and capture a refusal instead of throwing.
 * @param {string} action Action. @param {object} params Arguments. @param {object} [caller] Identity.
 * @returns {Promise<{value?: object, error?: object}>} Outcome.
 */
async function attempt(action, params, caller = alice) { try { return { value: await call(action, params, caller) }; } catch (error) { return { error: { code: error.code, message: error.message } }; } }

/** Pages for one fixture server shared by both browsers. */
const PAGES = {
  '/agent/editor': `<!doctype html><meta charset="utf-8"><title>Agent editor</title>
<div id="ed" contenteditable="true" style="border:1px solid #888;min-height:40px">start</div>
<button id="press" type="button">Press</button><input id="pick" type="file"><span id="placed">none</span>
<script>
  window.log = [];
  const ed = document.getElementById('ed');
  ed.addEventListener('beforeinput', e => log.push('beforeinput:' + e.inputType));
  ed.addEventListener('input', e => log.push('input:' + e.inputType));
  ed.addEventListener('keydown', e => { log.push('keydown:' + e.key); if (e.key === 'Enter') e.preventDefault(); });
  let down = false;
  const press = document.getElementById('press');
  press.addEventListener('mousedown', () => { down = true; });
  press.addEventListener('mouseup', () => { if (down) log.push('press-complete'); down = false; });
  document.getElementById('pick').addEventListener('change', e => log.push('files:' + [...e.target.files].map(f => f.name + '/' + f.size).join(',')));
  window.placeLater = () => requestAnimationFrame(() => { document.getElementById('placed').textContent = 'placed'; });
</script>`,
  '/agent/tall': '<!doctype html><meta charset="utf-8"><title>Agent tall</title><body style="margin:0">' + Array.from({ length: 50 }, (_, i) => `<div style="height:100px;background:hsl(${i * 7},70%,50%)">band ${i}</div>`).join('') + '</body>',
  '/agent/next': '<!doctype html><meta charset="utf-8"><title>Agent next</title><h1 id="ready">next page</h1>',
  '/agent/redirect': '<!doctype html><meta charset="utf-8"><title>Agent redirect</title><script>setTimeout(() => location.href = "/agent/next?from=redirect", 200)</script>',
  '/agent/other': '<!doctype html><meta charset="utf-8"><title>Agent other</title><p>other</p>'
};

/**
 * The browser's profile id and a tab id for a URL, through the API under test.
 * @param {object} browser Parity adapter. @param {string} url Exact URL.
 * @returns {Promise<{profileId: string, tabId: number}>} Identity.
 * @throws {Error} When the tab is not listed.
 */
async function tabFor(browser, url) {
  const profile = env.host.status().profiles.find(item => item.browser === browser.name);
  const listed = await call('browser.tabs', { profileId: profile.profileId, browser: browser.name, limit: 500 });
  const tab = listed.profiles[0].tabs.find(item => item.url === url);
  if (!tab) throw new Error(browser.name + ': no tab ' + url);
  return { profileId: profile.profileId, browser: browser.name, tabId: tab.tabId };
}

try {
  env = await startParity({ handler: (req, res) => {
    const url = new URL(req.url, 'http://' + req.headers.host);
    if (url.pathname === '/agent/api') { let body = ''; req.on('data', chunk => { body += chunk; }); req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(JSON.stringify({ got: body.length }))) }); res.end(JSON.stringify({ got: body.length })); }); return; }
    const page = PAGES[url.pathname];
    if (!page) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(page);
  } });
  const scratch = join(env.home, 'agentscratch');
  await mkdir(join(scratch, 'mod'), { recursive: true });
  await writeFile(join(scratch, 'mod', 'helper.mjs'), 'export const twice = value => value * 2;\n');
  await writeFile(join(scratch, 'mod', 'entry.mjs'), "import { twice } from './helper.mjs';\nlet calls = 0;\nexport default async function (args, { sm, job, files }) { calls++; job.progress({ calls }); return { doubled: twice(args[0]), calls, toolkit: typeof sm.click }; }\n");
  const fileBytes = Buffer.alloc(5 * 1024 * 1024 + 123); for (let i = 0; i < fileBytes.length; i++) fileBytes[i] = i * 31 % 251;
  await writeFile(join(scratch, 'blob.bin'), fileBytes);
  const fileHash = createHash('sha256').update(fileBytes).digest('hex');

  for (const browser of env.browsers) {
    const name = browser.name;
    await browser.open(env.baseUrl + '/agent/editor'); await browser.open(env.baseUrl + '/agent/tall'); const otherHandle = await browser.open(env.baseUrl + '/agent/other');
    const editor = await tabFor(browser, env.baseUrl + '/agent/editor'), tall = await tabFor(browser, env.baseUrl + '/agent/tall'), other = await tabFor(browser, env.baseUrl + '/agent/other');

    await group(name + '.jobs', async () => {
      const quick = await call('browser.evaluate', { ...editor, code: 'return { title: document.title, sm: typeof sm.waitFor, job: typeof job.progress };' });
      check(name + '.evaluate.quickIsDone', quick.state === 'done' && quick.results[0].result.title === 'Agent editor' && quick.results[0].result.sm === 'function' && quick.results[0].result.job === 'function', quick);
      const started = await call('browser.evaluate', { ...editor, waitMs: 300, code: 'job.progress({step: 1}); job.log("begin"); await sm.sleep(1500); job.progress({step: 2}); return 42;' });
      check(name + '.job.runningAfterWait', started.state === 'running' && /^j-/.test(started.jobId) && started.progress?.step === 1 && started.events?.[0]?.log === 'begin', started);
      const finished = await call('browser.job', { jobId: started.jobId, waitMs: 10000 });
      check(name + '.job.doneThroughJob', finished.state === 'done' && finished.results[0].result === 42 && finished.progress?.step === 2, finished);
      const blocked = await call('browser.evaluate', { ...editor, waitMs: 200, code: 'await new Promise((resolve, reject) => job.signal.addEventListener("abort", () => reject(job.signal.reason))); return 1;' });
      const cancelled = await call('browser.job', { jobId: blocked.jobId, cancel: true, waitMs: 5000 });
      check(name + '.job.cancel', cancelled.state === 'cancelled' && cancelled.results[0].error.code === 'CANCELLED', cancelled);
    });

    await group(name + '.sizeless', async () => {
      const text = 'ab界'.repeat(2 * 1024 * 1024);
      const echoed = await call('browser.evaluate', { ...editor, args: [text], resultInline: true, waitMs: 60000, code: 'return { length: args[0].length, back: args[0] + args[0] };' });
      check(name + '.sizeless.argsAndResultInline', echoed.results[0].result.length === text.length && echoed.results[0].result.back === text + text, { length: echoed.results[0].result?.length });
      const spilled = await call('browser.evaluate', { ...editor, waitMs: 60000, code: 'return "z".repeat(3 * 1024 * 1024);' });
      const spilledText = spilled.resultFile ? JSON.parse(await readFile(spilled.resultFile, 'utf8')).results[0].result : null;
      check(name + '.sizeless.largeResultToAgentscratch', spilled.spilled === true && spilledText?.length === 3 * 1024 * 1024, { resultFile: spilled.resultFile, bytes: spilled.bytes });
      const file = await call('browser.evaluate', { ...editor, waitMs: 60000, files: { blob: join(scratch, 'blob.bin') }, code: 'const f = files.blob; const digest = await crypto.subtle.digest("SHA-256", await f.arrayBuffer()); return { size: (await f.blob()).size, name: f.file().name, sha256: Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("") };' });
      check(name + '.sizeless.fileExactBytes', file.results[0].result.size === fileBytes.length && file.results[0].result.sha256 === fileHash && file.results[0].result.name === 'blob.bin', file.results[0]);
      const refused = await attempt('browser.evaluate', { ...editor, files: { secret: join(env.home, 'config.json') }, code: 'return 1' });
      check(name + '.sizeless.pathOutsideAgentscratchRefused', refused.error?.code === 'PATH_NOT_ALLOWED', refused);
    });

    await group(name + '.modules', async () => {
      const first = await call('browser.evaluate', { ...editor, codeFile: join(scratch, 'mod', 'entry.mjs'), args: [21] });
      const second = await call('browser.evaluate', { ...editor, codeFile: join(scratch, 'mod', 'entry.mjs'), args: [5] });
      check(name + '.module.bundledWithImport', first.results[0].result.doubled === 42 && first.results[0].result.toolkit === 'function', first.results[0]);
      check(name + '.module.cachedPerPage', second.results[0].result.calls === first.results[0].result.calls + 1, { first: first.results[0].result, second: second.results[0].result });
    });

    await group(name + '.toolkit', async () => {
      await call('browser.activate', { ...other });
      const result = await call('browser.evaluate', { ...editor, waitMs: 20000, code: `
        const t0 = performance.now(); await sm.sleep(60); const slept = performance.now() - t0;
        const vis = await sm.visible();
        const stop = sm.keepRendering(); placeLater(); await sm.waitFor(() => document.getElementById('placed').textContent === 'placed', { timeout: 3000 }); stop();
        await sm.click('#press');
        sm.select('#ed', 'end'); await sm.type(' typed');
        const enter = await sm.key('Enter');
        sm.setFiles('#pick', new File(['hello'], 'hello.txt', { type: 'text/plain' }));
        const button = sm.find({ role: 'button', name: 'Press' });
        const shot = sm.snapshot(document.body, { depth: 1 });
        return { slept: Math.round(slept), hidden: vis.hidden, fps: vis.fps, placed: document.getElementById('placed').textContent, log, text: document.getElementById('ed').textContent, enterHandled: enter.handled, button: button && button.id, snapshotTag: shot.tag, kids: (shot.children || []).length };` });
      const value = result.results[0].result || {};
      report.observations[name + '.backgroundTab'] = { slept: value.slept, hidden: value.hidden, fps: value.fps };
      check(name + '.toolkit.sleepNotClampedInBackground', value.slept >= 55 && value.slept < 700, value);
      check(name + '.toolkit.keepRenderingRunsFrames', result.results[0].ok && value.placed === 'placed', result.results[0].error || value);
      check(name + '.toolkit.clickHasMousedownThenMouseup', value.log?.includes('press-complete'), value.log);
      check(name + '.toolkit.typeOffersBeforeinputThenInserts', value.text?.endsWith(' typed') && value.log?.includes('beforeinput:insertText') && value.log?.includes('input:insertText') && value.text.split('typed').length === 2, value);
      check(name + '.toolkit.keyHandledByPage', value.enterHandled === true && value.log?.includes('keydown:Enter'), value);
      check(name + '.toolkit.setFilesFiresChange', value.log?.includes('files:hello.txt/5'), value.log);
      check(name + '.toolkit.findAndSnapshot', value.button === 'press' && value.snapshotTag === 'BODY' && value.kids >= 3, value);
    });

    await group(name + '.navigation', async () => {
      const t0 = Date.now();
      const replaced = await call('browser.evaluate', { ...other, waitMs: 20000, code: 'setTimeout(() => { location.href = "/agent/next?by=script"; }, 150); await new Promise(() => {});' });
      check(name + '.evaluate.navigatedEndsAtOnce', replaced.state === 'navigated' && replaced.results[0].error.code === 'NAVIGATED' && Date.now() - t0 < 8000, { state: replaced.state, ms: Date.now() - t0, error: replaced.results[0].error });
      const loaded = await call('browser.navigate', { ...other, url: env.baseUrl + '/agent/redirect', waitUntil: { url: '*://127.0.0.1/agent/next*' }, timeoutMs: 15000 });
      check(name + '.navigate.waitUntilUrlFollowsRedirect', loaded.ok && loaded.matched === 'url' && /from=redirect/.test(loaded.url), loaded);
      const reloaded = await call('browser.navigate', { ...other, reload: true, waitUntil: { selector: '#ready' } });
      check(name + '.navigate.reloadWaitsForSelector', reloaded.ok && reloaded.matched === 'selector' && typeof reloaded.documentId === 'string', reloaded);
      // Chrome skips history entries of pages that never had a user gesture (its history-manipulation intervention,
      // measured 2026-12-16 also for extension navigations), so step 1 gets a real (CDP/WebDriver) click before it is left.
      await call('browser.navigate', { ...other, url: env.baseUrl + '/agent/next?step=1', waitUntil: { selector: '#ready' } });
      await browser.click(otherHandle, '#ready');
      await call('browser.navigate', { ...other, url: env.baseUrl + '/agent/next?step=2' });
      const back = await call('browser.navigate', { ...other, back: true, waitUntil: 'load' });
      const forward = await call('browser.navigate', { ...other, forward: true, waitUntil: 'load' });
      check(name + '.navigate.backAndForward', back.ok && /step=1$/.test(back.url) && forward.ok && /step=2$/.test(forward.url), { back: back.url, forward: forward.url });
      const failed = await attempt('browser.navigate', { ...other, url: 'http://127.0.0.1:1/', timeoutMs: 10000 });
      check(name + '.navigate.failureIsReported', failed.error && ['NAVIGATION_FAILED', 'TIMEOUT'].includes(failed.error.code), failed);
      await call('browser.navigate', { ...other, url: env.baseUrl + '/agent/other' });
    });

    await group(name + '.activate', async () => {
      const first = await call('browser.activate', { ...tall });
      const back = await call('browser.activate', { ...editor });
      check(name + '.activate.reportsPrevious', first.activeTabId === tall.tabId && back.previousTabId === tall.tabId, { first, back });
    });

    await group(name + '.screenshot', async () => {
      await call('browser.activate', { ...editor });
      if (name === 'firefox') {
        const shot = await call('browser.screenshot', { ...tall, fullPage: true });
        const png = await readFile(shot.file);
        check('firefox.screenshot.backgroundFullPage', shot.height >= 4900 && png.subarray(1, 4).toString() === 'PNG' && typeof shot.preview?.data === 'string', { width: shot.width, height: shot.height, file: shot.file, preview: shot.preview && { width: shot.preview.width, height: shot.preview.height } });
      } else {
        const refused = await attempt('browser.screenshot', { ...tall });
        check('chrome.screenshot.backgroundRefusedWithoutActivate', refused.error?.code === 'TAB_NOT_VISIBLE', refused);
        const switched = await call('browser.screenshot', { ...tall, activate: true });
        const listed = await call('browser.tabs', { profileId: tall.profileId, browser: 'chrome', active: true });
        const activeAfter = listed.profiles[0].tabs.map(tab => tab.tabId);
        check('chrome.screenshot.activateSwitchesBack', switched.activated === true && activeAfter.includes(editor.tabId) && !activeAfter.includes(tall.tabId), { activated: switched.activated, activeAfter });
        const front = await call('browser.screenshot', { ...editor, selector: '#press' });
        check('chrome.screenshot.selectorCrop', front.width > 10 && front.width < 400 && (await readFile(front.file)).subarray(1, 4).toString() === 'PNG', { width: front.width, height: front.height });
      }
    });

    await group(name + '.network', async () => {
      const started = await call('browser.network', { action: 'start', ...editor, urls: ['*://127.0.0.1/agent/api*'] });
      await call('browser.evaluate', { ...editor, code: 'await fetch("/agent/api?n=1", { method: "POST", body: "abcdef" }); return 1;' });
      const read = await call('browser.network', { action: 'read', watchId: started.watchId, waitMs: 5000 });
      const event = read.events.find(item => item.method === 'POST');
      check(name + '.network.postSeen', event && event.status === 200 && event.url.includes('/agent/api?n=1') && typeof event.durationMs === 'number', read.events);
      await call('browser.navigate', { ...editor, reload: true });
      await call('browser.evaluate', { ...editor, code: 'await fetch("/agent/api?n=2"); return 1;' });
      const again = await call('browser.network', { action: 'read', watchId: started.watchId, since: read.lastSeq, waitMs: 5000 });
      check(name + '.network.survivesReload', again.events.some(item => item.url.includes('n=2') && item.method === 'GET'), again.events);
      const stopped = await call('browser.network', { action: 'stop', watchId: started.watchId });
      check(name + '.network.stop', stopped.stopped === true, stopped);
    });

    await group(name + '.claims', async () => {
      const claimed = await call('browser.claim', { ...editor, label: 'agent test draft' }, alice);
      const refused = await attempt('browser.evaluate', { ...editor, code: 'return 1' }, bob);
      const forced = await call('browser.evaluate', { ...editor, code: 'return 2', force: true }, bob);
      const mine = await call('browser.evaluate', { ...editor, code: 'return 3' }, alice);
      const shown = (await call('browser.tabs', { profileId: editor.profileId, browser: name, tabId: editor.tabId }, bob)).profiles[0].tabs[0].claim;
      const released = await call('browser.claim', { ...editor, release: true }, alice);
      check(name + '.claims.enforcedAndShown', claimed.claim.owner === 'session alice' && refused.error?.code === 'TAB_CLAIMED' && forced.results[0].result === 2 && mine.results[0].result === 3 && shown?.owner === 'session alice' && shown.mine === false && released.released === true, { refused, shown });
    });
  }
  report.pass = Object.values(report.checks).every(item => item.pass) && !report.errors.length && Object.keys(report.checks).length > 0;
} catch (error) {
  report.errors.push({ group: 'setup', error: String(error.stack || error) });
  console.log('ERROR setup: ' + error.message);
} finally {
  if (env) report.cleanup = await env.close().catch(error => ({ error: String(error) }));
  const output = devOutput('agent-browser'); await mkdir(output, { recursive: true });
  const file = join(output, `report-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  await writeFile(file, JSON.stringify(report, null, 2));
  const total = Object.keys(report.checks).length, passed = Object.values(report.checks).filter(item => item.pass).length;
  console.log(`${passed}/${total} checks passed, ${report.errors.length} errors; cleanup ${report.cleanup?.pass ? 'ok' : 'FAILED'}; report ${file}`);
  process.exitCode = report.pass && report.cleanup?.pass ? 0 : 1;
}
