/**
 * The deep pass over ScriptMCP 0.10's agent tools, in real, disposable Chrome and Firefox profiles with a private host
 * (tests/parity-support.mjs): what tests/agent-browser.mjs proves on the happy path, pushed to its edges. 64 MiB
 * arguments and 40 MiB results through every hop, surrogate pairs split across part boundaries, JSON edge cases, 20
 * jobs in parallel, until:"event" stepping, the 500-line log cap, a cancel the code ignores, a job whose tab closes,
 * a real host restart in the middle of a job and a request watch, module errors (syntax, missing and bare imports, a
 * glob import reaching outside agentscratch), path escapes (.., UNC, device paths, a junction), navigation races and
 * timeouts, screenshot edges, the 2,000-event watch cap, method filters and early returns, claims on job cancel, the
 * toolkit on controlled inputs, shadow roots and a site's own file dialog, and a 12 MiB userscript that must reach
 * both browsers through the library snapshot's parts. Never the owner's browsers or host.
 *
 * Usage: npm run test:agent-deep   (FIREFOX_PATH may point at a copy of Firefox; ONLY=group,group runs a subset:
 * big, json, jobs, modules, paths, nav, shots, net, claims, toolkit, restart, library)
 * Writes <devOutput>/agent-deep/report-<time>.json; exit code 0 when every check passed.
 */
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { startParity } from './parity-support.mjs';
import { callHost } from '../server/daemon-client.mjs';
import { devOutput } from './dev-paths.mjs';
import { DEEP_PAGES } from './agent-deep-pages.mjs';

const MiB = 1024 * 1024;
const ONLY = process.env.ONLY ? new Set(process.env.ONLY.split(',').map(item => item.trim())) : null;
const report = { pass: false, checks: {}, observations: {}, errors: [] };
const alice = { id: 'claude:deep-test-alice', label: 'session alice', features: ['parts'] }, bob = { id: 'claude:deep-test-bob', label: 'session bob', features: ['parts'] };
let env, second;

/**
 * Record one named verdict.
 * @param {string} name Unique check name. @param {boolean} pass Verdict. @param {unknown} [evidence] What was observed.
 * @returns {void}
 * @throws {Error} For a duplicate name (a copy-paste slip must not hide a check).
 */
function check(name, pass, evidence) {
  if (Object.hasOwn(report.checks, name)) throw new Error('Duplicate check: ' + name);
  report.checks[name] = { pass: Boolean(pass), ...(evidence === undefined ? {} : { evidence }) };
  console.log((pass ? 'PASS ' : 'FAIL ') + name + (pass ? '' : ' ' + JSON.stringify(evidence)?.slice(0, 600)));
}
/**
 * Run a group of checks unless ONLY excludes it; an exception fails the group but not the run.
 * @param {string} key Group key for ONLY (big, jobs, ...). @param {string} name Display name. @param {Function} run Async body.
 * @returns {Promise<void>}
 */
async function group(key, name, run) {
  if (ONLY && !ONLY.has(key)) return;
  const started = Date.now();
  try { await run(); } catch (error) { report.errors.push({ group: name, error: String(error.stack || error) }); console.log('ERROR ' + name + ': ' + (error.code ? error.code + ' ' : '') + error.message); }
  report.observations['ms.' + name] = Date.now() - started;
}
/**
 * One RPC call as a given caller, through the real client (parts, identities).
 * @param {string} action Host action. @param {object} params Arguments. @param {object} [caller=alice] Identity.
 * @param {number} [timeout=120000] Deadline in ms.
 * @returns {Promise<object>} Result. @throws {Error} The host's refusal.
 */
function call(action, params, caller = alice, timeout = 120000) { return callHost(env.host.state, action, params, timeout, '/rpc', caller); }
/**
 * Call and capture a refusal instead of throwing.
 * @param {string} action Action. @param {object} params Arguments. @param {object} [caller=alice] Identity. @param {number} [timeout] Deadline.
 * @returns {Promise<{value?: object, error?: {code: string, message: string}}>} Outcome.
 */
async function attempt(action, params, caller = alice, timeout = 120000) { try { return { value: await call(action, params, caller, timeout) }; } catch (error) { return { error: { code: error.code, message: error.message } }; } }
/** @param {string|Buffer} value Text or bytes. @returns {string} SHA-256 hex of the UTF-8 bytes. */
function sha256(value) { return createHash('sha256').update(value).digest('hex'); }
/** @param {number} ms Delay. @returns {Promise<void>} Resolves after ms. */
function pause(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

/**
 * The browser's profile id and the tab id for an exact URL, through the API under test.
 * @param {object} browser Parity adapter. @param {string} url Exact URL.
 * @returns {Promise<{profileId: string, browser: string, tabId: number}>} Identity.
 * @throws {Error} When the tab is not listed.
 */
async function tabFor(browser, url) {
  const profile = env.host.status().profiles.find(item => item.browser === browser.name);
  const listed = await call('browser.tabs', { profileId: profile.profileId, browser: browser.name, limit: 500 });
  const tab = listed.profiles[0].tabs.find(item => item.url === url);
  if (!tab) throw new Error(browser.name + ': no tab ' + url);
  return { profileId: profile.profileId, browser: browser.name, tabId: tab.tabId };
}
/**
 * Open a page in a new tab and return the adapter handle with the API's identity.
 * @param {object} browser Parity adapter. @param {string} path Path under the fixture server, query included.
 * @returns {Promise<{handle: object, tab: object}>} Native handle (for closeTab/click) and API identity.
 */
async function openTab(browser, path) {
  const url = env.baseUrl + path, handle = await browser.open(url);
  return { handle, tab: await tabFor(browser, url) };
}

try {
  env = await startParity({ handler: (req, res) => {
    const url = new URL(req.url, 'http://' + req.headers.host);
    if (url.pathname === '/deep/api') {
      // Request watches count these; the body is drained so POSTs complete.
      req.on('data', () => {}); req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end('{"ok":true}'); });
      return;
    }
    const page = DEEP_PAGES[url.pathname];
    if (!page) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(page);
  } });
  // A second origin (another port) for history across sites, which the Navigation API cannot see.
  second = createServer((req, res) => { const page = DEEP_PAGES[new URL(req.url, 'http://127.0.0.1').pathname]; res.writeHead(page ? 200 : 404, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }); res.end(page || ''); });
  await new Promise(resolve => second.listen(0, '127.0.0.1', resolve));
  const secondOrigin = `http://127.0.0.1:${second.address().port}`;
  const scratch = join(env.home, 'agentscratch');
  await mkdir(join(scratch, 'deep'), { recursive: true });
  // A junction inside agentscratch that leads to the host's home (config.json, the token): must never be followed.
  await symlink(env.home, join(scratch, 'junction-out'), 'junction');
  const tabsByBrowser = {};

  for (const browser of env.browsers) {
    const name = browser.name;
    const plain = (await openTab(browser, '/deep/plain')).tab, toolkit = (await openTab(browser, '/deep/toolkit')).tab, tall = (await openTab(browser, '/deep/tall')).tab;
    const navOpened = await openTab(browser, '/deep/next?nav=0'), nav = navOpened.tab;
    tabsByBrowser[name] = { plain, toolkit, tall, nav };

    await group('big', name + '.big', async () => {
      const big = 'abcdefgh'.repeat(8 * MiB);
      const t0 = Date.now();
      const echoed = await call('browser.evaluate', { ...plain, args: [big], waitMs: 240000, code: 'const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(args[0])); return { length: args[0].length, sha256: Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("") };' }, alice, 600000);
      report.observations[name + '.args64MiB.ms'] = Date.now() - t0;
      check(name + '.big.args64MiB', echoed.results[0].result?.length === big.length && echoed.results[0].result.sha256 === sha256(big), { ms: Date.now() - t0, result: echoed.results[0].result, error: echoed.results[0].error });
      const target = join(scratch, 'deep', name + '-40mib.json'), t1 = Date.now();
      const written = await call('browser.evaluate', { ...plain, waitMs: 240000, resultFile: target, code: 'return "q".repeat(40 * 1024 * 1024);' }, alice, 600000);
      report.observations[name + '.result40MiB.ms'] = Date.now() - t1;
      const fromFile = JSON.parse(await readFile(target, 'utf8')).results[0].result;
      check(name + '.big.result40MiBToResultFile', written.resultFile === target && fromFile.length === 40 * MiB && fromFile === 'q'.repeat(40 * MiB), { bytes: written.bytes, length: fromFile.length, ms: Date.now() - t1 });
      for (const [variant, prefix] of [['even', ''], ['odd', 'a']]) {
        // 5 Mi UTF-16 units of pairs: the RPC/WebSocket parts (2 Mi), the page stage (4 Mi) and the result slices (8 Mi)
        // all cut somewhere; with both parities of the start offset, some cut falls inside a pair.
        const text = prefix + '😀'.repeat(2.5 * MiB);
        const back = await call('browser.evaluate', { ...plain, args: [text], waitMs: 120000, resultInline: true, code: 'return { twice: args[0] + args[0], wellFormed: typeof args[0].isWellFormed === "function" ? args[0].isWellFormed() : null };' }, alice, 300000);
        const value = back.results[0].result;
        check(`${name}.big.surrogatesAcrossParts.${variant}`, value?.twice === text + text && value.wellFormed !== false, { length: value?.twice?.length, expected: text.length * 2, wellFormed: value?.wellFormed, error: back.results[0].error });
      }
      const small = await call('browser.evaluate', { ...plain, code: 'return "s".repeat(250000);' });
      const over = await call('browser.evaluate', { ...plain, code: 'return "s".repeat(270000);' });
      check(name + '.big.inlineBoundary', !small.spilled && small.results?.[0]?.result?.length === 250000 && over.spilled === true && typeof over.resultFile === 'string', { small: Boolean(small.spilled), over: over.spilled });
    });

    await group('json', name + '.json', async () => {
      const keyed = JSON.parse('[{"__proto__":{"x":1},"constructor":{"y":2},"nested":{"__proto__":[1,2]}}]');
      const echoed = await call('browser.evaluate', { ...plain, args: keyed, code: 'return args[0];' });
      check(name + '.json.protoKeysRoundTrip', JSON.stringify(echoed.results[0].result) === JSON.stringify(keyed[0]), echoed.results[0].result);
      const cases = { undefinedDeep: ['return { a: [1, { b: undefined }] };', '$.a[1].b'], nan: ['return { n: NaN };', '$.n'], date: ['return { d: new Date(0) };', '$.d'], bigint: ['return { big: 10n };', '$.big'], cycle: ['const o = { k: 1 }; o.self = o; return o;', '$.self'] };
      for (const [label, [code, path]] of Object.entries(cases)) {
        const result = await call('browser.evaluate', { ...plain, code });
        const error = result.results[0].error;
        check(`${name}.json.${label}Refused`, result.results[0].ok === false && error?.code === 'SERIALIZATION_ERROR' && error.message.includes(path), error);
      }
      const array = await call('browser.evaluate', { ...plain, waitMs: 60000, resultInline: true, code: 'return Array.from({ length: 500000 }, (_, i) => i);' });
      check(name + '.json.halfMillionArray', array.results[0].result?.length === 500000 && array.results[0].result[499999] === 499999, { ok: array.results[0].ok, error: array.results[0].error });
    });

    await group('jobs', name + '.jobs', async () => {
      const started = await Promise.all(Array.from({ length: 20 }, (_, i) => call('browser.evaluate', { ...plain, waitMs: 100, code: `await sm.sleep(${800 + i * 20}); return ${i};` })));
      const finished = await Promise.all(started.map(item => call('browser.job', { jobId: item.jobId, waitMs: 20000 })));
      check(name + '.jobs.twentyInParallel', started.every(item => item.state === 'running') && new Set(started.map(item => item.jobId)).size === 20 && finished.every((item, i) => item.state === 'done' && item.results[0].result === i), { started: started.map(item => item.state), results: finished.map(item => item.results[0].result) });
      const stepping = await call('browser.evaluate', { ...plain, waitMs: 100, code: 'for (let i = 1; i <= 3; i++) { await sm.sleep(400); job.log("step " + i); } return "end";' });
      // The first answer may already carry step 1 (it waited 100 ms), so its events count too.
      const logs = (stepping.events || []).map(event => event.log); let since = stepping.lastSeq ?? 0, last = stepping, reads = 0;
      while (last.state === 'running' && reads < 20) { last = await call('browser.job', { jobId: stepping.jobId, since, until: 'event', waitMs: 5000 }); reads++; for (const event of last.events || []) logs.push(event.log); since = last.lastSeq ?? since; }
      check(name + '.jobs.untilEventSteps', last.state === 'done' && last.results[0].result === 'end' && logs.join('|') === 'step 1|step 2|step 3' && reads >= 3, { logs, reads, state: last.state });
      const chatty = await call('browser.evaluate', { ...plain, code: 'for (let i = 1; i <= 600; i++) job.log("line " + i); return 1;' });
      check(name + '.jobs.logKeepsLast500', chatty.events?.length === 500 && chatty.events[0].log === 'line 101' && chatty.lastSeq === 600, { count: chatty.events?.length, first: chatty.events?.[0]?.log, lastSeq: chatty.lastSeq });
      const stubborn = await call('browser.evaluate', { ...plain, waitMs: 100, code: 'await new Promise(resolve => setTimeout(resolve, 1500)); return "finished anyway";' });
      const asked = await call('browser.job', { jobId: stubborn.jobId, cancel: true, waitMs: 0 });
      const ended = await call('browser.job', { jobId: stubborn.jobId, waitMs: 10000 });
      check(name + '.jobs.cancelIgnoredRunsToItsEnd', asked.state === 'running' && asked.results[0].cancelRequested === true && ended.state === 'done' && ended.results[0].result === 'finished anyway', { asked: asked.state, cancelRequested: asked.results[0].cancelRequested, ended: ended.state, result: ended.results[0].result });
      const failing = await call('browser.evaluate', { ...plain, waitMs: 100, code: 'await sm.sleep(300); throw new Error("boom after wait");' });
      const failedRead = await call('browser.job', { jobId: failing.jobId, waitMs: 10000 });
      check(name + '.jobs.failureAfterWait', failing.state === 'running' && failedRead.state === 'failed' && failedRead.results[0].error?.code === 'EXECUTION_ERROR' && /boom after wait/.test(failedRead.results[0].error.message), failedRead.results[0]);
      const closing = await openTab(browser, '/deep/plain?closing=1');
      const longJob = await call('browser.evaluate', { ...closing.tab, waitMs: 100, code: 'await sm.sleep(30000); return 1;' });
      await browser.closeTab(closing.handle); await pause(500);
      const afterClose = await attempt('browser.job', { jobId: longJob.jobId, waitMs: 3000 });
      check(name + '.jobs.closedTabAnswersTabClosed', afterClose.value?.results?.[0]?.error?.code === 'TAB_CLOSED', afterClose);
    });

    await group('modules', name + '.modules', async () => {
      const dir = join(scratch, 'deepmod'); await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'broken.mjs'), 'export default async () => { return 1 +; };\n');
      const broken = await attempt('browser.evaluate', { ...plain, codeFile: join(dir, 'broken.mjs') });
      check(name + '.modules.syntaxErrorReported', broken.error?.code === 'VALIDATION_ERROR' && /codeFile module/.test(broken.error.message), broken.error);
      await writeFile(join(dir, 'missing.mjs'), "import { x } from './nope.mjs'; export default () => x;\n");
      const missing = await attempt('browser.evaluate', { ...plain, codeFile: join(dir, 'missing.mjs') });
      check(name + '.modules.missingImportRefused', Boolean(missing.error) && /nope\.mjs/.test(missing.error.message), missing.error);
      await writeFile(join(dir, 'glob.mjs'), "export default async () => { const n = 'config'; return (await import(`../../${n}.json`)).default; };\n");
      const glob = await attempt('browser.evaluate', { ...plain, codeFile: join(dir, 'glob.mjs') });
      check(name + '.modules.globEscapeRefused', glob.error?.code === 'PATH_NOT_ALLOWED' && !glob.error.message.includes(env.host.state.config.token), glob.error);
      await writeFile(join(dir, 'bare.mjs'), "import lodash from 'lodash'; export default () => lodash;\n");
      const bare = await attempt('browser.evaluate', { ...plain, codeFile: join(dir, 'bare.mjs') });
      check(name + '.modules.bareImportRefused', bare.error?.code === 'VALIDATION_ERROR' && /Bare imports/.test(bare.error.message), bare.error);
      await writeFile(join(dir, 'changing.mjs'), 'export default () => "first";\n');
      const first = await call('browser.evaluate', { ...plain, codeFile: join(dir, 'changing.mjs') });
      await writeFile(join(dir, 'changing.mjs'), 'export default () => "second";\n');
      const second = await call('browser.evaluate', { ...plain, codeFile: join(dir, 'changing.mjs') });
      check(name + '.modules.editedFileRebundled', first.results[0].result === 'first' && second.results[0].result === 'second', { first: first.results[0].result, second: second.results[0].result });
    });

    await group('paths', name + '.paths', async () => {
      await writeFile(join(scratch, 'deep', 'inside.txt'), 'inside');
      await writeFile(join(env.home, 'outside.js'), 'return "outside";');
      const cases = {
        relative: { codeFile: 'deepmod/changing.mjs' },
        dotdot: { files: { x: join(scratch, '..', 'config.json') } },
        devicePath: { files: { x: '\\\\?\\' + join(scratch, 'deep', 'inside.txt') } },
        uncShare: { files: { x: '\\\\localhost\\c$\\Windows\\win.ini' } },
        junction: { files: { x: join(scratch, 'junction-out', 'config.json') } },
        // Through the junction to a file that really lies outside (in the home): refused. (The same junction to a file
        // that really is inside agentscratch is accepted: the check is on real paths, not on spellings.)
        junctionModule: { codeFile: join(scratch, 'junction-out', 'outside.js') },
        resultIntoScripts: { resultFile: join(env.home, 'scripts', 'x.json') },
        resultOutside: { resultFile: join(env.home, 'x.json') },
        resultThroughJunction: { resultFile: join(scratch, 'junction-out', 'y.json') }
      };
      const outcomes = {};
      for (const [label, extra] of Object.entries(cases)) {
        const outcome = await attempt('browser.evaluate', { ...plain, ...(extra.codeFile ? {} : { code: 'return 1' }), ...extra });
        outcomes[label] = outcome.error?.code || 'ACCEPTED';
      }
      check(name + '.paths.escapesRefused', Object.values(outcomes).every(code => ['PATH_NOT_ALLOWED', 'INVALID_PARAMS', 'VALIDATION_ERROR'].includes(code)), outcomes);
      const inside = await call('browser.evaluate', { ...plain, files: { x: join(scratch, 'deep', 'inside.txt') }, code: 'return await files.x.text();' });
      check(name + '.paths.insideAccepted', inside.results[0].result === 'inside', inside.results[0]);
    });

    await group('nav', name + '.nav', async () => {
      const restricted = await attempt('browser.navigate', { ...nav, url: name === 'chrome' ? 'chrome://settings/' : 'about:config', timeoutMs: 5000 });
      check(name + '.nav.restrictedRefused', Boolean(restricted.error), restricted);
      const t0 = Date.now();
      const throwing = await attempt('browser.navigate', { ...nav, url: env.baseUrl + '/deep/next?x=1', waitUntil: { expression: '(() => { throw new Error("not yet"); })()' }, timeoutMs: 1500 });
      check(name + '.nav.throwingExpressionTimesOut', throwing.error?.code === 'TIMEOUT' && Date.now() - t0 < 10000, { error: throwing.error, ms: Date.now() - t0 });
      const racing = attempt('browser.navigate', { ...nav, url: env.baseUrl + '/deep/next?race=a', waitUntil: { selector: '#ready' }, timeoutMs: 10000 });
      await pause(60);
      const second = await attempt('browser.navigate', { ...nav, url: env.baseUrl + '/deep/next?race=b', waitUntil: 'load', timeoutMs: 10000 });
      const first = await racing;
      check(name + '.nav.secondNavigationWinsFirstSettles', second.value?.ok === true && /race=b/.test(second.value.url) && Boolean(first.value || first.error), { first: first.value?.url || first.error, second: second.value?.url || second.error });
      const fresh = await openTab(browser, '/deep/plain?fresh=1');
      const t1 = Date.now(), back = await attempt('browser.navigate', { ...fresh.tab, back: true, timeoutMs: 5000 });
      const afterBack = (await call('browser.tabs', { profileId: fresh.tab.profileId, browser: name, tabId: fresh.tab.tabId })).profiles[0].tabs[0];
      report.observations[name + '.nav.backOnFreshTab'] = { outcome: back.error || { url: back.value?.url }, tabAfter: afterBack && { url: afterBack.url, status: afterBack.status } };
      check(name + '.nav.backOnFreshTabSettlesQuickly', Date.now() - t1 < 6000 && (back.error?.code === 'NO_HISTORY' || back.value?.ok === true), { back, ms: Date.now() - t1 });
      // Back to a page of another origin: the Navigation API does not list it, so its "cannot go back" must not count.
      const cross = await openTab(browser, '/deep/plain?origin=a');
      await browser.click(cross.handle, '#title');
      await call('browser.navigate', { ...cross.tab, url: secondOrigin + '/deep/next?origin=b', waitUntil: 'load' });
      const crossBack = await attempt('browser.navigate', { ...cross.tab, back: true, waitUntil: 'load', timeoutMs: 10000 });
      check(name + '.nav.backAcrossOriginsWorks', crossBack.value?.ok === true && /origin=a/.test(crossBack.value.url), crossBack);
      const waiting = attempt('browser.navigate', { ...fresh.tab, url: env.baseUrl + '/deep/plain?closing=2', waitUntil: { selector: '#never' }, timeoutMs: 20000 });
      await pause(800); await browser.closeTab(fresh.handle);
      const t2 = Date.now(), closed = await waiting;
      check(name + '.nav.tabClosedEndsTheWait', closed.error?.code === 'TAB_CLOSED' && Date.now() - t2 < 8000, { error: closed.error, ms: Date.now() - t2 });
    });

    await group('shots', name + '.shots', async () => {
      await call('browser.activate', { ...plain });
      const missing = await attempt('browser.screenshot', { ...plain, selector: '#nope' });
      check(name + '.shots.selectorMissingReported', Boolean(missing.error) && !/^INVALID_PROFILE_RESPONSE$/.test(missing.error.code), missing.error);
      const jpeg = await call('browser.screenshot', { ...plain, format: 'jpeg', quality: 40 });
      const bytes = await readFile(jpeg.file);
      check(name + '.shots.jpegWithQuality', bytes[0] === 0xff && bytes[1] === 0xd8 && jpeg.format === 'jpeg', { format: jpeg.format, size: bytes.length });
      if (name === 'firefox') {
        const whole = await call('browser.screenshot', { ...tall, fullPage: true, format: 'jpeg', quality: 30 });
        check('firefox.shots.fullPageTruncatedAt32000', whole.truncated === true && whole.height <= 32000 && whole.height >= 30000, { height: whole.height, truncated: whole.truncated });
        const half = await call('browser.screenshot', { ...plain, scale: 0.5 });
        check('firefox.shots.scaleHalf', Math.abs(half.width - jpeg.width / 2) <= 2, { half: half.width, full: jpeg.width });
      } else {
        await call('browser.claim', { ...tall, label: 'deep claim' }, bob);
        const refused = await attempt('browser.screenshot', { ...tall, activate: true }, alice);
        await call('browser.claim', { ...tall, release: true }, bob);
        check('chrome.shots.activateRespectsClaims', refused.error?.code === 'TAB_CLAIMED', refused.error);
      }
    });

    await group('net', name + '.net', async () => {
      const watch = await call('browser.network', { action: 'start', ...plain, urls: ['*://127.0.0.1/deep/api*'] });
      await call('browser.evaluate', { ...plain, waitMs: 180000, code: 'for (let b = 0; b < 21; b++) await Promise.all(Array.from({ length: 100 }, (_, i) => fetch("/deep/api?n=" + (b * 100 + i)))); return 1;' }, alice, 300000);
      await pause(1500);
      // 2,000 events are about 300 KB, over the 256 KiB inline budget: ask for the answer inline instead of a file.
      const all = await call('browser.network', { action: 'read', watchId: watch.watchId, max: 2000, resultInline: true });
      check(name + '.net.capsAt2000WithDropped', all.events.length === 2000 && all.dropped >= 100, { events: all.events.length, dropped: all.dropped, more: all.more });
      await call('browser.network', { action: 'stop', watchId: watch.watchId });
      const posts = await call('browser.network', { action: 'start', ...plain, urls: ['*://127.0.0.1/deep/api*'], methods: ['POST'] });
      await call('browser.evaluate', { ...plain, code: 'await fetch("/deep/api?m=get"); await fetch("/deep/api?m=post", { method: "POST", body: "x" }); return 1;' });
      const filtered = await call('browser.network', { action: 'read', watchId: posts.watchId, waitMs: 3000 });
      check(name + '.net.methodFilter', filtered.events.length >= 1 && filtered.events.every(event => event.method === 'POST'), filtered.events.map(event => event.method + ' ' + event.url));
      const t0 = Date.now();
      const waiting = call('browser.network', { action: 'read', watchId: posts.watchId, since: filtered.lastSeq, waitMs: 8000 });
      await pause(400);
      await call('browser.evaluate', { ...plain, code: 'await fetch("/deep/api?m=late", { method: "POST", body: "y" }); return 1;' });
      const early = await waiting;
      check(name + '.net.readReturnsOnNewEvent', early.events.some(event => event.url.includes('m=late')) && Date.now() - t0 < 5000, { ms: Date.now() - t0, events: early.events.length });
      await call('browser.network', { action: 'stop', watchId: posts.watchId });
    });

    await group('claims', name + '.claims', async () => {
      const job = await call('browser.evaluate', { ...plain, waitMs: 100, code: 'await new Promise((resolve, reject) => job.signal.addEventListener("abort", () => reject(job.signal.reason))); return 1;' }, alice);
      await call('browser.claim', { ...plain, label: 'bob holds it' }, bob);
      const aliceCancel = await attempt('browser.job', { jobId: job.jobId, cancel: true, waitMs: 0 }, alice);
      const aliceRead = await attempt('browser.job', { jobId: job.jobId, waitMs: 0 }, alice);
      const bobCancel = await call('browser.job', { jobId: job.jobId, cancel: true, waitMs: 5000 }, bob);
      await call('browser.claim', { ...plain, release: true }, bob);
      check(name + '.claims.cancelNeedsTheClaim', aliceCancel.error?.code === 'TAB_CLAIMED' && aliceRead.value?.state === 'running' && bobCancel.state === 'cancelled', { aliceCancel: aliceCancel.error, aliceRead: aliceRead.value?.state, bob: bobCancel.state });
    });

    await group('toolkit', name + '.toolkit', async () => {
      const main = await call('browser.evaluate', { ...toolkit, waitMs: 20000, code: `
        document.getElementById('name').value = '';
        const typed = await sm.type('Ada', { into: '#name' });
        const open = sm.find({ role: 'button', name: 'Deep open' }), closed = sm.find({ role: 'button', name: 'Deep closed' });
        const dialog = sm.nextFileInput({ timeout: 3000 });
        await sm.click('#upload');
        const input = await dialog;
        sm.setFiles(input, [new File(['12345'], 'pick.txt', { type: 'text/plain' })]);
        await sm.waitFor(() => document.getElementById('picked').textContent !== 'none', { timeout: 3000 });
        const nothing = await sm.waitFor(() => false, { timeout: 200, throws: false });
        return { via: typed.via, controlled: window.controlled, open: open && open.id, closed: closed ? closed.id : null, picked: document.getElementById('picked').textContent, nothing };` });
      const value = main.results[0].result || {};
      check(name + '.toolkit.typeReachesControlledInput', value.controlled === 'Ada', { value, error: main.results[0].error });
      check(name + '.toolkit.findPiercesOpenShadowOnly', value.open === 'inner-open' && value.closed === null, value);
      check(name + '.toolkit.nextFileInputCatchesSiteDialog', value.picked === 'pick.txt/5', value);
      check(name + '.toolkit.waitForWithoutThrowReturnsNull', value.nothing === null, value);
      const isolated = await call('browser.evaluate', { ...toolkit, world: 'USER_SCRIPT', waitMs: 20000, code: `
        document.getElementById('name').value = '';
        const typed = await sm.type('Ada', { into: '#name' });
        const open = sm.find({ role: 'button', name: 'Deep open' });
        return { via: typed.via, value: document.getElementById('name').value, open: open && open.id, page: typeof controlled };` });
      const readBack = await call('browser.evaluate', { ...toolkit, code: 'return window.controlled;' });
      const iso = isolated.results[0].result || {};
      check(name + '.toolkit.isolatedWorldTypesIntoThePage', iso.value === 'Ada' && iso.open === 'inner-open' && iso.page === 'undefined' && readBack.results[0].result === 'Ada', { iso, controlled: readBack.results[0].result, error: isolated.results[0].error });
    });
  }

  await group('restart', 'restart', async () => {
    const jobs = {}, watches = {};
    for (const browser of env.browsers) {
      const { plain } = tabsByBrowser[browser.name];
      jobs[browser.name] = await call('browser.evaluate', { ...plain, waitMs: 100, code: 'await sm.sleep(8000); return "survived";' });
      watches[browser.name] = await call('browser.network', { action: 'start', ...plain, urls: ['*://127.0.0.1/deep/api*'] });
    }
    const t0 = Date.now();
    await env.restartHost();
    report.observations['restart.ms'] = Date.now() - t0;
    for (const browser of env.browsers) {
      const { plain } = tabsByBrowser[browser.name];
      await call('browser.evaluate', { ...plain, code: 'await fetch("/deep/api?after=restart"); return 1;' });
      const read = await attempt('browser.job', { jobId: jobs[browser.name].jobId, waitMs: 20000 });
      const net = await attempt('browser.network', { action: 'read', watchId: watches[browser.name].watchId, waitMs: 5000 });
      check(browser.name + '.restart.jobAndWatchFoundAgain', read.value?.state === 'done' && read.value.results[0].result === 'survived' && net.value?.events?.some(event => event.url.includes('after=restart')), { job: read.value?.state || read.error, watch: net.value ? net.value.events.length : net.error });
      if (net.value) await call('browser.network', { action: 'stop', watchId: watches[browser.name].watchId });
    }
  });

  await group('library', 'library', async () => {
    const BIG = 12 * MiB;
    const source = '// ==UserScript==\n// @name         Deep big script\n// @namespace    https://example.test/deep-test\n// @version      1\n// @match        http://127.0.0.1/deep/lib*\n// @grant        none\n// @run-at       document-end\n// ==/UserScript==\n'
      + `const BIG = "${'x'.repeat(BIG)}";\ndocument.documentElement.dataset.deepBig = String(BIG.length);\n`;
    const file = join(scratch, 'deep', 'big-script.js'); await writeFile(file, source);
    const t0 = Date.now();
    // The answer carries the whole 12 MiB source back (over the inline budget), so it is asked for inline.
    const created = await call('scripts.create', { sourceFile: file, resultInline: true }, alice, 300000);
    await env.settle(120000);
    report.observations['library.createAndSync.ms'] = Date.now() - t0;
    const seen = {};
    for (const browser of env.browsers) {
      const { tab } = await openTab(browser, '/deep/lib');
      let marker = null;
      for (let i = 0; i < 40 && !marker; i++) { marker = (await call('browser.evaluate', { ...tab, code: 'return document.documentElement.dataset.deepBig || null;' })).results[0].result; if (!marker) await pause(250); }
      seen[browser.name] = marker;
    }
    check('library.bigScriptSyncsAndRuns', created.script.sourceHash === sha256(source) && Object.values(seen).length === 2 && Object.values(seen).every(value => value === String(BIG)), { sourceHash: created.script.sourceHash === sha256(source), seen });
  });

  report.pass = Object.values(report.checks).every(item => item.pass) && !report.errors.length && Object.keys(report.checks).length > 0;
} catch (error) {
  report.errors.push({ group: 'setup', error: String(error.stack || error) });
  console.log('ERROR setup: ' + error.message);
} finally {
  if (env) report.cleanup = await env.close().catch(error => ({ error: String(error) }));
  if (second) { second.closeAllConnections(); await new Promise(resolve => second.close(() => resolve())); }
  const output = devOutput('agent-deep'); await mkdir(output, { recursive: true });
  const file = join(output, `report-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  await writeFile(file, JSON.stringify(report, null, 2));
  const total = Object.keys(report.checks).length, passed = Object.values(report.checks).filter(item => item.pass).length;
  console.log(`${passed}/${total} checks passed, ${report.errors.length} errors; cleanup ${report.cleanup?.pass ? 'ok' : 'FAILED'}; report ${file}`);
  process.exitCode = report.pass && report.cleanup?.pass ? 0 : 1;
}
