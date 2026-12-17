/** Real Firefox WebDriver helpers. Only generated private profiles and temporary copied add-ons are used. */
import { spawn, execFile } from 'node:child_process';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { devOutput } from './dev-paths.mjs';

export const FIREFOX_ID = 'scriptmcp@scriptmcp.local';
const ELEMENT = 'element-6066-11e4-a52e-4f735466cecf';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Wait for one bounded real-browser observation. */
export async function firefoxPoll(read, accept = Boolean, timeoutMs = 15000, label = 'Firefox observation') {
  const deadline = Date.now() + timeoutMs; let value, last;
  while (Date.now() < deadline) { try { value = await read(); if (accept(value)) return value; } catch (error) { if (error.code === 'TEST_CANCELLED') throw error; last = error; } await pause(50); }
  throw new Error(`${label} timed out${last ? ': ' + last.message : ': ' + JSON.stringify(value)}`);
}

/** Launch a private browser through official geckodriver, never attach to an existing Firefox.
 * @param {object} options Private scratchRoot and optional extensionPath/downloadDirectory/binary/driverPath.
 * @param {boolean} [options.headed] Visible only on a disposable input-test desktop.
 * @returns {Promise<object>} Isolated WebDriver session and cleanup.
 */
export async function startFirefox({ scratchRoot, extensionPath, downloadDirectory, headed = false, binary = process.env.FIREFOX_PATH || 'C:/Program Files/Mozilla Firefox/firefox.exe', driverPath = process.env.GECKODRIVER_PATH || devOutput('geckodriver-0.37.1/geckodriver.exe') }) {
  const root = resolve(scratchRoot), profiles = join(root, 'profiles'); await mkdir(profiles, { recursive: true });
  const downloadPrefs = {};
  if (downloadDirectory) {
    const directory = resolve(downloadDirectory), key = path => process.platform === 'win32' ? path.toLowerCase() : path;
    if (!key(directory).startsWith(key(root + sep))) throw new Error('Test downloads must remain below the owned scratch directory.');
    await mkdir(directory, { recursive: true });
    Object.assign(downloadPrefs, { 'browser.download.folderList': 2, 'browser.download.dir': directory, 'browser.download.useDownloadDir': true, 'browser.download.always_ask_before_handling_new_types': false, 'browser.download.manager.showWhenStarting': false });
  }
  if (!existsSync(driverPath)) throw new Error('Official geckodriver is missing: ' + driverPath);
  const driver = spawn(driverPath, ['--host', '127.0.0.1', '--port', '0', '--profile-root', profiles, '--allow-system-access', '--log', 'info'], { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '', failed, sessionId, profile, port, current, firefoxPid, closed = false, startupTreeKilled = false, context = 'content';
  const capture = bytes => {
    log += bytes.toString(); if (log.length > 500000) log = log.slice(-500000);
    port ||= Number(/Listening on 127\.0\.0\.1:(\d+)/.exec(log)?.[1]);
    // Geckodriver can start Firefox but fail before returning capabilities. Keep
    // its generated profile from the quoted launch log so that path is not lost.
    if (!profile) { const match = /"-profile"\s+("(?:\\.|[^"\\])*")/.exec(log); if (match) { try { profile = JSON.parse(match[1]); } catch {} } }
  };
  driver.stdout.on('data', capture); driver.stderr.on('data', capture); driver.on('error', error => { failed = error; });
  /** Send one bounded WebDriver request, rejecting protocol failures explicitly. */
  async function request(method, path, body, timeout = 30000) {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), signal: AbortSignal.timeout(timeout) });
    const result = await response.json();
    if (!response.ok) throw new Error(`${result.value?.error || response.status}: ${result.value?.message || JSON.stringify(result)}`);
    return result.value;
  }
  const command = (method, path, body, timeout) => request(method, `/session/${sessionId}${path}`, body, timeout);
  const browser = {
    driver, root, command,
    /** Switch between web content and the owned browser's chrome UI. */
    async context(next) { if (context !== next) { await command('POST', '/moz/context', { context: next }); context = next; } },
    async select(tab) { await browser.context('content'); if (current !== tab.handle) { await command('POST', '/window', { handle: tab.handle }); current = tab.handle; } },
    async open(url) { await browser.context('content'); const tab = await command('POST', '/window/new', { type: 'tab' }); await browser.select(tab); await command('POST', '/url', { url }); return tab; },
    async reload(tab) { await browser.select(tab); await command('POST', '/refresh', {}); },
    async closeTab(tab) { await browser.select(tab); const remaining = await command('DELETE', '/window'); current = undefined; if (remaining.length) { await command('POST', '/window', { handle: remaining[0] }); current = remaining[0]; } },
    /** Execute an observation in the current content or parent UI context. */
    async evaluate(tab, expression) {
      if (tab) await browser.select(tab);
      const reply = await command('POST', '/execute/async', { script: `const done=arguments[arguments.length-1];Promise.resolve().then(()=>(${expression})).then(value=>done({ok:true,value}),error=>done({ok:false,error:String(error?.name||'Error')+': '+String(error?.message||error)+'\\n'+String(error?.stack||'')}));`, args: [] });
      if (!reply?.ok) throw new Error(reply?.error || 'Firefox evaluation did not return a result.');
      return reply.value;
    },
    async click(tab, selector) { if (tab) await browser.select(tab); const element = await command('POST', '/element', { using: 'css selector', value: selector }); await command('POST', `/element/${element[ELEMENT]}/click`, {}); },
    async clickPoint(expression) { const point = await browser.evaluate(null, `(()=>{const r=(${expression}).getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)};})()`); await command('POST', '/actions', { actions: [{ type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' }, actions: [{ type: 'pointerMove', duration: 0, origin: 'viewport', ...point }, { type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 }] }] }); await command('DELETE', '/actions'); },
    async type(tab, selector, text) { await browser.select(tab); const element = await command('POST', '/element', { using: 'css selector', value: selector }); await command('POST', `/element/${element[ELEMENT]}/value`, { text, value: [...text] }); },
    async shortcut(tab, key) { await browser.select(tab); await command('POST', '/actions', { actions: [{ type: 'key', id: 'keyboard', actions: [{ type: 'keyDown', value: '\uE009' }, { type: 'keyDown', value: key }, { type: 'keyUp', value: key }, { type: 'keyUp', value: '\uE009' }] }] }); await command('DELETE', '/actions'); },
    async screenshot(tab, path) { if (tab) await browser.select(tab); const encoded = await command('GET', '/screenshot'); await writeFile(path, Buffer.from(encoded, 'base64')); },
    async install(path) { const id = await command('POST', '/moz/addon/install', { path: resolve(path), temporary: true }); browser.extensionId = id; return id; },
    async extensionOrigin(id = browser.extensionId) {
      await browser.context('chrome');
      try { return await browser.evaluate(null, `"moz-extension://"+JSON.parse(Services.prefs.getStringPref("extensions.webextensions.uuids"))[${JSON.stringify(id)}]`); }
      finally { await browser.context('content'); }
    },
    /** Exercise the extension button and Firefox's native acknowledgement/Allow controls using trusted pointer input. */
    async enableUserScripts(tab, selector = '#open-extension-settings') {
      await firefoxPoll(() => browser.evaluate(tab, '(()=>{const el=document.querySelector('+JSON.stringify(selector)+');return !!el?.offsetWidth&&!el.disabled})()'), Boolean, 15000, 'Firefox permission control visible');
      await browser.click(tab, selector); await browser.context('chrome');
      try {
        await firefoxPoll(() => browser.evaluate(null, 'document.querySelector("#notification-popup")?.state==="open"&&Boolean(document.querySelector("#addon-webext-permissions-notification moz-checkbox")?.shadowRoot?.querySelector("input"))'), Boolean, 10000, 'Firefox userscript permission prompt');
        // Native arrow panels animate independently of the document. Wait for
        // their final screen position before sending the actual pointer press.
        await pause(300);
        if (!await browser.evaluate(null, 'document.querySelector("#addon-webext-permissions-notification moz-checkbox").shadowRoot.querySelector("input").checked'))
          await browser.clickPoint('document.querySelector("#addon-webext-permissions-notification moz-checkbox").shadowRoot.querySelector("input")');
        await firefoxPoll(() => browser.evaluate(null, '!document.querySelector("#addon-webext-permissions-notification .popup-notification-primary-button").disabled'), Boolean, 5000, 'Firefox Allow enabled');
        await browser.clickPoint('document.querySelector("#addon-webext-permissions-notification .popup-notification-primary-button").shadowRoot.querySelector("button")');
      } finally { await browser.context('content'); }
      await firefoxPoll(() => browser.evaluate(tab, 'browser.permissions.contains({permissions:["userScripts"]})'), Boolean, 10000, 'Firefox userScripts opt-in');
    },
    async consoleErrors() {
      await browser.context('chrome');
      try { return await browser.evaluate(null, 'Services.console.getMessageArray().map(item=>({message:String(item.message||item.errorMessage||item),source:String(item.sourceName||""),line:item.lineNumber||0})).filter(item=>/scriptmcp|moz-extension:/i.test(item.message+item.source)).slice(-100)'); }
      finally { await browser.context('content'); }
    },
    /** Close only this WebDriver-created browser, verify its private profile path, then remove it. */
    async close() {
      if (closed) return { browserExited: true, profileRemoved: !profile || !existsSync(profile) };
      closed = true;
      if (sessionId) await command('DELETE', '', undefined, 10000).catch(error => { log += '\nSession close: ' + error.message; });
      if (!sessionId && process.platform === 'win32' && driver.exitCode === null) {
        // Only the process tree rooted at this newly spawned geckodriver is
        // eligible. It never attaches to an existing browser or owner profile.
        await new Promise((resolve, reject) => execFile('taskkill.exe', ['/PID', String(driver.pid), '/T', '/F'], { windowsHide: true, timeout: 10000 }, error => error ? reject(error) : resolve()));
        startupTreeKilled = true;
      }
      const alive = () => { if (!firefoxPid) return false; try { process.kill(firefoxPid, 0); return true; } catch { return false; } };
      await firefoxPoll(() => !alive(), Boolean, 5000, 'owned Firefox exit').catch(() => { if (alive()) process.kill(firefoxPid); });
      await pause(200);
      if (driver.exitCode === null) driver.kill();
      await firefoxPoll(() => driver.exitCode !== null || driver.signalCode !== null, Boolean, 5000, 'owned geckodriver exit').catch(() => {});
      if (profile) {
        if (!resolve(profile).startsWith(profiles + sep)) throw new Error('Refusing cleanup outside the private Firefox profiles directory.');
        await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      }
      await writeFile(join(root, 'geckodriver.log'), log);
      return { browserExited: firefoxPid ? !alive() : startupTreeKilled, driverExited: driver.exitCode !== null || driver.signalCode !== null, profileRemoved: !profile || !existsSync(profile), profile, startupTreeKilled, driverLog: join(root, 'geckodriver.log') };
    }
  };
  try {
    await firefoxPoll(() => { if (failed) throw failed; if (driver.exitCode !== null) throw new Error(log); return port; }, Boolean, 10000, 'geckodriver startup');
    const session = await request('POST', '/session', { capabilities: { alwaysMatch: { browserName: 'firefox', pageLoadStrategy: 'normal', 'moz:firefoxOptions': {
      binary, args: [...(headed ? [] : ['-headless']), '-no-remote'], prefs: { 'browser.shell.checkDefaultBrowser': false, 'browser.aboutwelcome.enabled': false, 'media.volume_scale': '0.0', 'extensions.update.enabled': false, 'app.update.auto': false, ...downloadPrefs }
    } } } }, 60000);
    sessionId = session.sessionId; browser.capabilities = session.capabilities; profile = session.capabilities['moz:profile']; firefoxPid = session.capabilities['moz:processID'];
    if (!profile || !resolve(profile).startsWith(profiles + sep)) throw new Error('Firefox did not use the private profile root.');
    await command('POST', '/timeouts', { implicit: 0, pageLoad: 30000, script: 30000 });
    await command('POST', '/window/rect', { width: 1440, height: 1000 });
    if (extensionPath) { await browser.install(extensionPath); browser.origin = await browser.extensionOrigin(); }
    return browser;
  } catch (error) { error.browserCleanup = await browser.close().catch(error => ({ error: error.message })); throw error; }
}
