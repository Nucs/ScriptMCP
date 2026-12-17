/**
 * Prove ScriptMCP's per-tab toolbar count through real Chrome action APIs.
 * Usage: npm run build, then node tests/badge-browser.mjs (Node 22+).
 * Uses an isolated daemon/library, copied built extension, loopback fixtures and a hidden Chrome
 * profile. Only the copy's host-port configuration changes; the owner's browser and host are untouched.
 * Named verdicts and a JSON report are saved under .test-output/badge-browser/run-*.
 * The badge counts enabled, registered scripts eligible for the current top-level URL, including
 * existing-tab changes before reload; it does not claim that an old page's code has been undone.
 * Exit 0 requires every assertion and browser cleanup to pass; exit 1 reports the failure evidence.
 */
import { mkdir, mkdtemp, cp, writeFile, readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startDaemon } from '../server/daemon.mjs';
import { startBrowser, fixtureServer, poll } from './browser-support.mjs';
import { devOutput } from './dev-paths.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const scratch = devOutput('badge-browser');
await mkdir(scratch, { recursive: true });
const run = await mkdtemp(join(scratch, 'run-'));
const extension = join(run, 'extension'), home = join(run, 'host');
const report = { pass: false, artifacts: run, verdicts: {}, measurements: {}, errors: [], cleanup: {} };
let host, browser, fixture, dashboard;

/** Record an assertion and stop dependent work on failure.
 * @param {string} name Stable verdict. @param {*} ok Outcome. @param {*} [detail] Failure evidence.
 * @returns {void} @throws {Error} On a false result. */
function check(name, ok, detail) {
    report.verdicts[name] = Boolean(ok);
    console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
    if (!ok) throw new Error(`${name}: ${JSON.stringify(detail)}`);
}

/** Read or mutate only this test's extension through its normal management boundary.
 * @param {string} action Operation. @param {object} [params={}] Parameters.
 * @returns {Promise<object>} Response. @throws {Error} Rejected management call. */
async function manage(action, params = {}) {
    const value = await browser.evaluate(dashboard.sessionId,
        `chrome.runtime.sendMessage(${JSON.stringify({ type: 'scriptmcp:manage', action, params })})`);
    if (!value?.ok) throw new Error(JSON.stringify(value));
    return value.result;
}

/** Unwrap a canonical script descriptor. @param {object} result Management result. @returns {object} Script. */
function scriptOf(result) { return result.script ?? result; }

/** Create a script with a harmless independent execution marker.
 * @param {string} name Identity suffix. @param {string[]} tags Matching clauses. @param {string} marker Global marker.
 * @returns {string} Exact script source. */
function source(name, tags, marker) {
    return ['// ==UserScript==', `// @name Badge ${name}`, '// @namespace https://scriptmcp.test/badge',
        '// @version 1.0.0', ...tags.map(tag => '// ' + tag), '// @run-at document-start', '// @grant none',
        '// ==/UserScript==', `window.${marker} = true;`, ''].join('\n');
}

/** Resolve Chrome's actual tab ID from a permitted fixture URL.
 * @param {string} url Exact URL. @returns {Promise<number>} Chrome tab ID.
 * @throws {Error} Missing/ambiguous tab or timeout. */
async function tabId(url) {
    return poll(() => browser.evaluate(dashboard.sessionId, `(async()=>{
        const tabs=(await chrome.tabs.query({})).filter(tab=>tab.url===${JSON.stringify(url)});
        return tabs.length===1?tabs[0].id:null;
    })()`), Number.isInteger, 5000, 'Chrome tab identity');
}

/** Read the browser-owned badge and tooltip, not implementation state.
 * @param {number} id Chrome tab ID. @returns {Promise<object>} Badge text/title. */
async function badge(id) {
    return browser.evaluate(dashboard.sessionId, `(async()=>({
        text:await chrome.action.getBadgeText({tabId:${id}}),
        title:await chrome.action.getTitle({tabId:${id}})
    }))()`);
}

/** Wait for a real badge to reach the expected value.
 * @param {string} name Verdict name. @param {number} id Chrome tab ID. @param {string} expected Badge text.
 * @returns {Promise<object>} Observed badge. @throws {Error} Deadline/assertion failure. */
async function expectBadge(name, id, expected) {
    try {
        const value = await poll(() => badge(id), state => state.text === expected, 7000, name);
        check(name, value.text === expected, value);
        return value;
    } catch (error) {
        report.verdicts[name] = false;
        throw error;
    }
}

/** Activate a real tab and verify Chrome acknowledged the switch.
 * @param {number} id Chrome tab ID. @returns {Promise<void>} Active tab confirmed. */
async function activate(id) {
    await browser.evaluate(dashboard.sessionId, `chrome.tabs.update(${id},{active:true})`);
    await poll(() => browser.evaluate(dashboard.sessionId, `chrome.tabs.get(${id}).then(tab=>tab.active)`), Boolean);
}

/** Navigate an existing target and wait for the new document.
 * @param {object} page CDP target. @param {string} url Destination. @returns {Promise<void>} Complete load. */
async function navigate(page, url) {
    await browser.cdp.send('Page.navigate', { url }, page.sessionId);
    await poll(() => browser.evaluate(page.sessionId, '({url:location.href,ready:document.readyState})'),
        value => value.url === url && value.ready === 'complete', 7000, 'fixture navigation');
}

/** Run all assertions with production extension bytes and independent fixture execution markers.
 * @returns {Promise<void>} Completed suite. @throws {Error} Setup or assertion failure. */
async function suite() {
    const reservation = createServer();
    await new Promise((ok, bad) => { reservation.once('error', bad); reservation.listen(0, '127.0.0.1', ok); });
    const port = reservation.address().port;
    await new Promise(ok => reservation.close(ok));
    host = await startDaemon({ home, port });
    await cp(join(root, 'dist/extension'), extension, { recursive: true });
    await writeFile(join(extension, 'lib/host-config.js'), `export const HOST_PORT=${port};export const DISCOVERY_URL='http://127.0.0.1:${port}/discovery';\n`);
    report.measurements.extensionVersion = JSON.parse(await readFile(join(extension, 'manifest.json'), 'utf8')).version;
    report.measurements.backgroundHash = createHash('sha256').update(await readFile(join(extension, 'background.js'))).digest('hex');
    fixture = await fixtureServer();
    browser = await startBrowser({ extensionPath: extension, scratchRoot: run });
    report.measurements.chrome = browser.version.product;
    await browser.enableUserScripts();
    dashboard = await browser.open(`chrome-extension://${browser.extensionId}/ui/dashboard.html`);
    await poll(() => manage('status'), value => value.bridge?.connected && value.bridge.synchronized && value.engine?.available,
        15000, 'test host and extension ready');

    const aSource = source('A', ['@match http://127.0.0.1/*', '@exclude */fixture/excluded*'], '__badgeA');
    const bSource = source('B', [`@include ${fixture.origin}/fixture/two*`], '__badgeB');
    const a = scriptOf(await manage('scripts.create', { source: aSource }));
    let b = scriptOf(await manage('scripts.create', { source: bSource }));
    const oneUrl = `${fixture.origin}/fixture/one`, twoUrl = `${fixture.origin}/fixture/two`;
    const one = await browser.open(oneUrl), two = await browser.open(twoUrl);
    const unmatchedUrl = `${fixture.alternateOrigin}/fixture/unmatched`;
    await browser.open(unmatchedUrl);
    const oneId = await tabId(oneUrl), twoId = await tabId(twoUrl), unmatchedId = await tabId(unmatchedUrl);

    const markers = await Promise.all([one, two].map(page => browser.evaluate(page.sessionId, '({a:!!window.__badgeA,b:!!window.__badgeB})')));
    check('fixtureMarkersConfirmOneAndTwoEligibleScripts', markers[0].a && !markers[0].b && markers[1].a && markers[1].b, markers);
    await expectBadge('oneMatchingScriptShowsOne', oneId, '1');
    const initialTwo = await expectBadge('twoMatchingScriptsShowTwo', twoId, '2');
    check('tooltipDescribesEnabledScripts', /enabled/i.test(initialTwo.title) && /2/.test(initialTwo.title), initialTwo);
    await expectBadge('unmatchedTabBadgeIsBlank', unmatchedId, '');
    await activate(oneId);
    await expectBadge('switchToOneKeepsItsOwnCount', oneId, '1');
    await activate(twoId);
    await expectBadge('switchToTwoKeepsItsOwnCount', twoId, '2');
    await expectBadge('inactiveTabCountIsIndependent', oneId, '1');

    await navigate(one, `${fixture.origin}/fixture/excluded`);
    await expectBadge('excludedNavigationClearsBadge', oneId, '');
    check('excludedPageDidNotExecuteScripts', await browser.evaluate(one.sessionId, '!window.__badgeA&&!window.__badgeB'));
    await navigate(one, oneUrl);
    await expectBadge('navigationBackRestoresBadge', oneId, '1');

    b = scriptOf(await manage('scripts.get', { id: b.id }));
    await manage('scripts.toggle', { id: b.id, enabled: false, expectedRevision: b.revision });
    await expectBadge('disablingUpdatesAlreadyOpenTab', twoId, '1');
    check('badgeIsEligibilityNotClaimedRuntimeUndo', await browser.evaluate(two.sessionId, 'window.__badgeB===true'));
    b = scriptOf(await manage('scripts.get', { id: b.id }));
    await manage('scripts.toggle', { id: b.id, enabled: true, expectedRevision: b.revision });
    await expectBadge('reenablingUpdatesAlreadyOpenTab', twoId, '2');

    b = scriptOf(await manage('scripts.get', { id: b.id }));
    await manage('scripts.update', { id: b.id, expectedRevision: b.revision, source: bSource.replace('/fixture/two*', '/fixture/one*') });
    await expectBadge('scopeUpdateAddsExistingTab', oneId, '2');
    await expectBadge('scopeUpdateRemovesExistingTab', twoId, '1');
    b = scriptOf(await manage('scripts.get', { id: b.id }));
    await manage('scripts.delete', { id: b.id, expectedRevision: b.revision });
    await expectBadge('deletionUpdatesAlreadyOpenTab', oneId, '1');
    b = scriptOf(await manage('scripts.get', { id: b.id }));
    await manage('scripts.restore', { id: b.id, expectedRevision: b.revision });
    await expectBadge('restoreUpdatesAlreadyOpenTab', oneId, '2');

    const blankId = await browser.evaluate(dashboard.sessionId, "chrome.tabs.create({url:'about:blank',active:true}).then(tab=>tab.id)");
    await expectBadge('aboutBlankHasNoCount', blankId, '');
    const popup = await browser.open(`chrome-extension://${browser.extensionId}/ui/popup.html`);
    const popupId = await browser.evaluate(popup.sessionId, 'chrome.tabs.getCurrent().then(tab=>tab.id)');
    await expectBadge('ownExtensionPageHasNoCount', popupId, '');
    const dashboardId = await browser.evaluate(dashboard.sessionId, 'chrome.tabs.getCurrent().then(tab=>tab.id)');
    await expectBadge('dashboardHasNoCount', dashboardId, '');

    await manage('bridge.setEnabled', { enabled: false });
    await expectBadge('mcpOffKeepsRunningScriptCount', oneId, '2');
    await manage('bridge.setEnabled', { enabled: true });

    // Chrome persists action state outside the worker. Poison the test's badges so merely keeping
    // those old values cannot pass a reconstruction check after the worker has really stopped.
    await activate(unmatchedId);
    const beforeTargets = await browser.cdp.send('Target.getTargets');
    const beforeWorker = beforeTargets.targetInfos.find(target => target.type === 'service_worker' && target.url.startsWith(`chrome-extension://${browser.extensionId}/`));
    check('workerExistsBeforeRestart', Boolean(beforeWorker));
    await browser.evaluate(dashboard.sessionId, `Promise.all([chrome.action.setBadgeText({tabId:${oneId},text:'99'}),chrome.action.setBadgeText({tabId:${twoId},text:'98'})])`);
    await browser.cdp.send('ServiceWorker.enable', {}, dashboard.sessionId);
    await browser.cdp.send('ServiceWorker.stopAllWorkers', {}, dashboard.sessionId);
    await activate(oneId);
    await expectBadge('workerRestartReconstructsActiveTab', oneId, '2');
    await expectBadge('workerRestartReconstructsOtherTabs', twoId, '1');
    const newWorker = await poll(async () => {
        const targets = await browser.cdp.send('Target.getTargets');
        return targets.targetInfos.find(target => target.type === 'service_worker' && target.url.startsWith(`chrome-extension://${browser.extensionId}/`) && target.targetId !== beforeWorker.targetId);
    }, Boolean, 7000, 'replacement worker target');
    check('workerActuallyRestarted', Boolean(newWorker));
    const state = await manage('status');
    check('registeredEngineRemainsHealthy', state.engine.available && state.engine.synchronized && state.engine.registered === 2, state.engine);
    report.measurements.finalBadges = { one: await badge(oneId), two: await badge(twoId), unmatched: await badge(unmatchedId) };
    report.measurements.scriptIds = [a.id, b.id];
}

try { await suite(); }
catch (error) { report.errors.push(String(error.stack || error)); }
finally {
    if (browser) {
        try {
            const cleanup = await browser.close();
            report.cleanup.browserExited = cleanup.browserExited;
            report.cleanup.profileRemoved = cleanup.profileRemoved;
        } catch (error) { report.errors.push(`Browser cleanup: ${error.message}`); }
    }
    if (fixture) { try { await fixture.close(); report.cleanup.fixtureClosed = true; } catch (error) { report.errors.push(`Fixture cleanup: ${error.message}`); } }
    if (host) { try { await host.close(); report.cleanup.hostClosed = true; } catch (error) { report.errors.push(`Host cleanup: ${error.message}`); } }
    report.pass = !report.errors.length && Object.values(report.verdicts).every(Boolean) && report.cleanup.browserExited === true &&
        report.cleanup.profileRemoved === true && report.cleanup.fixtureClosed === true && report.cleanup.hostClosed === true;
    await writeFile(join(run, 'result.json'), JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = report.pass ? 0 : 1;
}
