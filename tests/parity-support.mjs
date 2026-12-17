/** Two real, disposable browsers connected to one private ScriptMCP host. */
import { cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer as httpServer } from 'node:http';
import { createServer as netServer } from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { startDaemon } from '../server/daemon.mjs';
import { startBrowser } from './browser-support.mjs';
import { FIREFOX_ID, startFirefox, firefoxPoll as poll } from './firefox-support.mjs';
import { devOutput } from './dev-paths.mjs';

const root = resolve(import.meta.dirname, '..'), exec = promisify(execFile);
const pathKey = path => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);

/**
 * Start a loopback fixture, private host, and copied extensions in fresh profiles.
 * The caller must await initialization (not abandon it in a Promise.race), then
 * await close() in finally. Initialization failures clean all acquired resources.
 * @param {object} options Optional async Node HTTP handler(req,res) and headed mode for disposable desktops.
 * @returns {Promise<object>} Browser-neutral adapters, host getter and cleanup.
 */
export async function startParity({ handler, headed = false } = {}) {
  if (handler !== undefined && typeof handler !== 'function') throw new TypeError('Fixture handler must be a function.');
  const output = devOutput('parity-browser');
  await mkdir(output, { recursive: true });
  const run = await mkdtemp(join(output, 'run-')), home = join(run, 'host');
  const nativeName = 'com.scriptmcp.test_' + randomUUID().replaceAll('-', ''), nativeDirectory = join(run, 'native');
  const nativeArgs = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(root, 'scripts/install-firefox-native.ps1'), '-Home', home, '-NativeName', nativeName, '-OutputDirectory', nativeDirectory];
  const browsers = [], rawBrowsers = new Map(), queues = [], fixtureErrors = [];
  let host, fixture, port, nativeAttempted = false, closing = false, closePromise, restartPromise;
  const active = () => { if (closing) throw new Error('The private parity fixture is closing.'); };
  const env = {
    run, home, browsers, fixtureErrors, baseUrl: null,
    get host() { return host; },
    /** Wait for both profiles to acknowledge the same durable host generation. */
    async settle(timeoutMs = 20000) {
      active();
      const state = await poll(() => { active(); return host.status(); }, value => value.profiles.length === 2 && value.profiles.every(peer => peer.syncedGeneration === value.generation && !peer.syncError), timeoutMs, 'both parity profiles synchronized');
      for (const browser of browsers) await poll(() => browser.manage('status'), value => value.bridge?.connected && value.bridge.synchronized, timeoutMs, browser.name + ' management synchronized');
      return state;
    },
    /** Restart only this host, preserving its home, listener, state and MCP policy. */
    restartHost() {
      active();
      if (restartPromise) return restartPromise;
      restartPromise = (async () => {
        await host.close(); active();
        host = await startDaemon({ home, port, scanIntervalMs: 100 }); active();
        return env.settle(30000);
      })().finally(() => { restartPromise = null; });
      return restartPromise;
    },
    /** Run every cleanup independently; a failure never skips later resources. */
    close() {
      if (closePromise) return closePromise;
      closing = true;
      closePromise = (async () => {
        const result = { errors: [] };
        const clean = async (name, work) => { try { result[name] = await work(); } catch (error) { result[name] = { error: String(error) }; result.errors.push(name + ': ' + error.message); } };
        if (restartPromise) await restartPromise.catch(() => {});
        await Promise.allSettled(queues.map(read => read()));
        for (const [name, browser] of rawBrowsers) await clean(name, () => browser.close());
        if (nativeAttempted) await clean('native', async () => {
          const removed = await exec('powershell.exe', [...nativeArgs, '-Uninstall'], { windowsHide: true, timeout: 20000 });
          return JSON.parse(removed.stdout.trim());
        });
        if (host) await clean('hostClosed', async () => { await host.close(); return true; });
        if (fixture) await clean('fixtureClosed', async () => { fixture.closeAllConnections(); await new Promise((resolve, reject) => fixture.close(error => error && error.code !== 'ERR_SERVER_NOT_RUNNING' ? reject(error) : resolve())); return true; });
        result.pass = !result.errors.length && [...rawBrowsers.keys()].every(name => result[name]?.browserExited && result[name]?.profileRemoved && (name !== 'firefox' || result[name]?.driverExited)) && (!nativeAttempted || result.native?.unregistered) && (!host || result.hostClosed === true) && (!fixture || result.fixtureClosed === true);
        await writeFile(join(run, 'cleanup.json'), JSON.stringify(result, null, 2));
        return result;
      })();
      return closePromise;
    }
  };

  /** Serialize a browser's operations so Firefox cannot race selected tabs. */
  function adapter(name, raw, origin, downloadDirectory) {
    let tail = Promise.resolve();
    const queued = work => { const result = tail.then(() => { active(); return work(); }); tail = result.catch(() => {}); return result; };
    queues.push(() => tail);
    const browser = {
      name, raw, origin, downloadDirectory, control: null, dashboard: null,
      version: name === 'firefox' ? raw.capabilities.browserVersion : raw.version.product,
      open: url => queued(() => raw.open(url)),
      evaluate: (tab, expression) => queued(() => raw.evaluate(name === 'chrome' ? tab.sessionId : tab, expression)),
      click: (tab, selector) => queued(() => raw.click(tab, selector)),
      type: (tab, selector, text) => queued(async () => {
        if (name === 'firefox') return raw.type(tab, selector, text);
        const focused = await raw.evaluate(tab.sessionId, `(()=>{const element=document.querySelector(${JSON.stringify(selector)});if(!element)throw new Error('Missing input');return element===document.activeElement||element.contains(document.activeElement);})()`);
        if (!focused) await raw.click(tab, selector);
        return raw.type(tab, text);
      }),
      shortcut: (tab, key) => queued(() => raw.shortcut(tab, key)),
      acceptDialog: tab => queued(async () => {
        if (name === 'chrome') return raw.cdp.send('Page.handleJavaScriptDialog', { accept: true }, tab.sessionId);
        await raw.select(tab); return raw.command('POST', '/alert/accept', {});
      }),
      reload: tab => queued(() => raw.reload(tab)),
      /** Use equal content dimensions for real layout comparisons and screenshots. */
      setViewport: (tab, width = 1440, height = 900) => queued(async () => {
        if (![width, height].every(value => Number.isInteger(value) && value >= 320 && value <= 8192)) throw new TypeError('Invalid private test viewport dimensions.');
        const measure = () => raw.evaluate(name === 'chrome' ? tab.sessionId : tab, '({width:innerWidth,height:innerHeight,outerWidth,outerHeight})');
        if (name === 'chrome') await raw.cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }, tab.sessionId);
        else {
          const before = await measure();
          await raw.command('POST', '/window/rect', { width: width + before.outerWidth - before.width, height: height + before.outerHeight - before.height });
        }
        const measured = await poll(measure, value => value.width === width && value.height === height, 5000, name + ' exact content viewport');
        return { width: measured.width, height: measured.height };
      }),
      screenshot: (tab, path) => queued(() => raw.screenshot(tab, path)),
      closeTab: tab => queued(() => {
        if (browser.control && (name === 'chrome' ? tab.targetId === browser.control.targetId : tab.handle === browser.control.handle)) throw new Error('Keep the parity control tab open; use another tab for UI lifecycle tests.');
        return name === 'chrome' ? raw.cdp.send('Target.closeTarget', { targetId: tab.targetId }) : raw.closeTab(tab);
      }),
      async manage(action, params = {}) {
        const api = name === 'firefox' ? 'browser' : 'chrome';
        const reply = await browser.evaluate(browser.control, `${api}.runtime.sendMessage(${JSON.stringify({ type: 'scriptmcp:manage', action, params })})`);
        if (!reply?.ok) {
          const error = new Error(reply?.error?.message || 'Management request failed.');
          Object.assign(error, reply?.error || {}); throw error;
        }
        return reply.result;
      }
    };
    browsers.push(browser); return browser;
  }

  try {
    fixture = httpServer((req, res) => {
      Promise.resolve().then(() => handler ? handler(req, res) : res.end('<!doctype html><title>Private parity fixture</title>')).catch(error => {
        fixtureErrors.push(String(error.stack || error));
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' });
        if (!res.writableEnded) res.end('Private fixture handler failed.');
      });
    });
    await new Promise((resolve, reject) => { fixture.once('error', reject); fixture.listen(0, '127.0.0.1', resolve); });
    env.baseUrl = `http://127.0.0.1:${fixture.address().port}`;
    const reserve = netServer();
    try { await new Promise((resolve, reject) => { reserve.once('error', reject); reserve.listen(0, '127.0.0.1', resolve); }); port = reserve.address().port; }
    finally { if (reserve.listening) await new Promise(resolve => reserve.close(resolve)); }
    host = await startDaemon({ home, port, scanIntervalMs: 100 });
    nativeAttempted = true;
    const installed = await exec('powershell.exe', nativeArgs, { windowsHide: true, timeout: 20000 });
    env.native = JSON.parse(installed.stdout.trim());
    for (const name of ['chrome', 'firefox']) {
      const scratchRoot = join(run, name), extension = join(scratchRoot, 'extension'), downloadDirectory = join(scratchRoot, 'downloads');
      await mkdir(scratchRoot, { recursive: true });
      await cp(join(root, 'dist', name === 'chrome' ? 'extension' : 'firefox'), extension, { recursive: true });
      await writeFile(join(extension, 'lib/host-config.js'), `export const HOST_PORT=${port};export const DISCOVERY_URL='http://127.0.0.1:${port}/discovery';\n`);
      if (name === 'firefox') {
        const path = join(extension, 'lib/platform.js'), source = await readFile(path, 'utf8');
        if (!source.includes("'com.scriptmcp.host'")) throw new Error('Firefox native host override marker changed.');
        await writeFile(path, source.replace("'com.scriptmcp.host'", JSON.stringify(nativeName)));
      }
      const raw = name === 'chrome' ? await startBrowser({ scratchRoot, extensionPath: extension, downloadDirectory, headed }) : await startFirefox({ scratchRoot, extensionPath: extension, downloadDirectory, headed });
      rawBrowsers.set(name, raw);
      if (name === 'firefox' && raw.extensionId !== FIREFOX_ID) throw new Error('Unexpected temporary Firefox extension identity.');
      const browser = adapter(name, raw, name === 'chrome' ? `chrome-extension://${raw.extensionId}` : raw.origin, downloadDirectory);
      if (name === 'chrome') {
        // Observe the actual engine state before opt-in, then remove the page so
        // its polling cannot wake Chrome's worker during the settings restart.
        browser.control = await browser.open(browser.origin + '/ui/popup.html');
        browser.permissionBefore = (await poll(() => browser.manage('status'), value => typeof value.engine?.available === 'boolean', 20000, 'Chrome engine before opt-in')).engine.available;
        await raw.cdp.send('Target.closeTarget', { targetId: browser.control.targetId }); browser.control = null;
        await raw.enableUserScripts();
      }
      browser.dashboard = await browser.open(browser.origin + '/ui/dashboard.html');
      browser.control = await browser.open(browser.origin + '/ui/popup.html');
      const status = await poll(() => browser.manage('status'), value => value.bridge?.connected, 25000, name + ' private host connection');
      if (typeof status.bridge.directory !== 'string' || pathKey(status.bridge.directory) !== pathKey(join(home, 'scripts'))) throw new Error('Refusing parity tests outside the private ' + name + ' host directory.');
      if (name === 'firefox') {
        browser.permissionBefore = await browser.evaluate(browser.control, 'browser.permissions.contains({permissions:["userScripts"]})');
        await raw.enableUserScripts(browser.dashboard);
      }
      const enabled = await poll(() => browser.manage('status'), value => value.engine.available && value.bridge.synchronized, 20000, name + ' execution permission and host synchronization');
      browser.permissionAfter = name === 'firefox' ? await browser.evaluate(browser.control, 'browser.permissions.contains({permissions:["userScripts"]})') : enabled.engine.available;
    }
    await env.settle();
    return env;
  } catch (error) {
    error.parityRun = run;
    error.parityCleanup = await env.close().catch(cleanupError => ({ pass: false, error: String(cleanupError) }));
    if (error.browserCleanup) {
      error.parityCleanup.startupBrowser = error.browserCleanup;
      if (!error.browserCleanup.browserExited || !error.browserCleanup.profileRemoved || error.browserCleanup.error) error.parityCleanup.pass = false;
    }
    throw error;
  }
}
