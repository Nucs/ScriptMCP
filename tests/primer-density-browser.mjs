/**
 * Compare the same nine repository userscripts in isolated, real Chrome.
 * Usage: node tests/primer-density-browser.mjs [--baseline]
 * --baseline reads the preserved 0.3 extension and records geometry without new-UI assertions.
 * Normal mode checks the latest build and compares against a saved baseline when present. No owner profile,
 * host, or script is modified; each run uses its own copied extension and host port.
 */
import { cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startDaemon } from '../server/daemon.mjs';
import { startBrowser, poll, delay } from './browser-support.mjs';
import { keptFixtureFiles } from './kept-fixtures.mjs';
import { devOutput, keptUserscriptsDirectory } from './dev-paths.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const baseline = process.argv.includes('--baseline');
const baselineRoot = devOutput('primer-baseline');
const outputRoot = baseline ? baselineRoot : devOutput('primer-density');
await mkdir(outputRoot, { recursive: true });
const run = await mkdtemp(join(outputRoot, 'run-'));
const report = { pass: false, baseline, artifacts: run, verdicts: {}, measurements: {}, errors: [], cleanup: {} };
let browser, daemon, dashboard, timer;

/** Record a deterministic check. @param {string} name Verdict. @param {boolean} passed Result. @param {*} [detail] Failure evidence. @returns {void} */
function verdict(name, passed, detail) { report.verdicts[name] = Boolean(passed); if (!passed) report.errors.push({ name, detail }); }
/** Inspect dashboard DOM without modifying its data. @param {string} expression JavaScript. @returns {Promise<*>} Observed value. */
async function inspect(expression) { return browser.evaluate(dashboard.sessionId, expression); }
/** Send fixture setup or read-only management requests. @param {string} action Action. @param {object} [params] Parameters. @returns {Promise<object>} Result. @throws {Error} Management failure. */
async function manage(action, params = {}) {
  const response = await inspect(`chrome.runtime.sendMessage(${JSON.stringify({ type: 'scriptmcp:manage', action, params })})`);
  if (!response?.ok) throw new Error(JSON.stringify(response?.error ?? response)); return response.result;
}
/** Measure physical density from laid-out DOM boxes, not implementation constants. @returns {Promise<object>} Pixel measurements. */
async function geometry() {
  return inspect(`(()=>{
    const rect=s=>document.querySelector(s)?.getBoundingClientRect();
    const scroller=rect('#source-editor .cm-scroller'), first=rect('#source-editor .cm-line'), side=rect('.library');
    const clipTop=Math.max(0,scroller.top),clipBottom=Math.min(innerHeight,scroller.bottom);
    const visibleLines=[...document.querySelectorAll('#source-editor .cm-line')].map(e=>e.getBoundingClientRect()).filter(r=>r.top>=clipTop&&r.bottom<=clipBottom).length;
    return {width:innerWidth,height:innerHeight,firstCodeY:first.top,visibleCodeHeight:Math.max(0,clipBottom-clipTop),visibleLineCount:visibleLines,
      lineHeight:first.height,libraryRowHeight:rect('[data-script-id]').height,controlHeight:rect('#new-script').height,smallControlHeight:rect('#editor-find').height,
      sidebarWidth:side.width,pageHorizontalOverflow:Math.max(0,document.documentElement.scrollWidth-innerWidth),pageVerticalOverflow:Math.max(0,document.documentElement.scrollHeight-innerHeight)};
  })()`);
}
/** Inspect readonly editor affordances after a real selection update. @returns {Promise<object>} CSS visibility and stable class. */
async function codeViewPresentation() {
  const point = await inspect(`(()=>{const r=document.querySelector('#source-editor .cm-scroller').getBoundingClientRect();return{x:r.left+90,y:r.top+15}})()`);
  await browser.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point }, dashboard.sessionId);
  await browser.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point }, dashboard.sessionId);
  await browser.key(dashboard, 'ArrowRight'); await delay(100);
  return inspect(`(()=>{const editor=document.querySelector('#source-editor .cm-editor');return {classPresent:editor.classList.contains('github-code-view'),hiddenControls:Object.fromEntries(['.cm-foldGutter','.cm-lintGutter','.cm-cursorLayer'].map(selector=>[selector,[...editor.querySelectorAll(selector)].every(e=>getComputedStyle(e).display==='none')])),neutralActiveLine:[...editor.querySelectorAll('.cm-activeLine,.cm-activeLineGutter')].every(e=>getComputedStyle(e).backgroundColor==='rgba(0, 0, 0, 0)')}})()`);
}
/** Run the same fixture and capture desktop/narrow/popup geometry and PNGs. @returns {Promise<void>} Completed measurements. @throws {Error} Setup or interaction failure. */
async function suite() {
  const extension = join(run, 'extension');
  await cp(baseline ? join(baselineRoot, 'extension') : join(root, 'dist/extension'), extension, { recursive: true });
  report.measurements.version = JSON.parse(await readFile(join(extension, 'manifest.json'), 'utf8')).version;
  const reservation = createServer();
  await new Promise((ok, bad) => { reservation.once('error', bad); reservation.listen(0, '127.0.0.1', ok); });
  const port = reservation.address().port; await new Promise(ok => reservation.close(ok));
  daemon = await startDaemon({ home: join(run, 'host'), port });
  await writeFile(join(extension, 'lib/host-config.js'), `export const HOST_PORT=${port};export const DISCOVERY_URL='http://127.0.0.1:${port}/discovery';\n`);
  browser = await startBrowser({ extensionPath: extension, scratchRoot: run }); await browser.enableUserScripts();
  dashboard = await browser.open(`chrome-extension://${browser.extensionId}/ui/dashboard.html#split`);
  await browser.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false }, dashboard.sessionId);
  await poll(() => manage('status'), value => value.bridge?.connected && value.bridge?.synchronized, 15000, 'private host connection');
  const sourceRoot = keptUserscriptsDirectory();
  // The same nine files must be used before/after, regardless of unrelated new work.
  const files = keptFixtureFiles;
  const sources = await Promise.all(files.map(async file => ({ file, source: await readFile(join(sourceRoot, file), 'utf8') })));
  report.measurements.fixtureHashes = sources.map(({ file, source }) => ({ file, sha256: createHash('sha256').update(source).digest('hex') }));
  await manage('scripts.import', { backup: { format: 'scriptmcp-backup', version: 1, scripts: sources.map(({ source }) => ({ source, enabled: false, values: {} })) } });
  await browser.reload(dashboard);
  await poll(() => inspect('document.querySelectorAll("[data-script-id]").length'), value => value === 9);
  const scripts = (await manage('scripts.list')).scripts;
  const selected = scripts.find(script => script.name === 'Article Focus');
  await browser.click(dashboard, `[data-script-id="${selected.id}"]`);
  await poll(() => inspect('document.querySelector("#detail-id").textContent'), value => value === selected.id);
  await poll(() => inspect('document.querySelector("#engine-onboarding").hidden'), Boolean, 10000, 'completed engine onboarding');
  await inspect('scrollTo(0,0);new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
  report.measurements.desktop = await geometry();
  await browser.screenshot(dashboard, join(run, 'dashboard-1440.png'));
  verdict('sameNineFixtureScriptsPresent', scripts.length === 9);
  verdict('desktopHasNoHorizontalOverflow', report.measurements.desktop.pageHorizontalOverflow === 0);
  if (!baseline) {
    let previous;
    try { previous = JSON.parse(await readFile(join(baselineRoot, 'baseline.json'), 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    report.measurements.baselineAvailable = Boolean(previous);
    const current = report.measurements.desktop;
    verdict('codeStartsWithinFirst180Pixels', current.firstCodeY <= 180, current);
    if (previous) {
      const old = previous.measurements.desktop;
      report.measurements.previousDesktop = old;
      verdict('fixtureBytesIdenticalToBaseline', JSON.stringify(report.measurements.fixtureHashes) === JSON.stringify(previous.measurements.fixtureHashes));
      verdict('codeStartsHigherThanBaseline', current.firstCodeY < old.firstCodeY, { current, old });
      verdict('moreVisibleCodeThanBaseline', current.visibleCodeHeight > old.visibleCodeHeight && current.visibleLineCount > old.visibleLineCount, { current, old });
    }
    verdict('compactLibraryRowsAndControls', current.libraryRowHeight <= 34 && current.controlHeight <= 34 && current.smallControlHeight <= 30, current);
    verdict('desktopCodeFillsViewportWithoutPageScroll', current.pageVerticalOverflow <= 1 && current.visibleCodeHeight >= 700, current);
    report.measurements.primerByteProof = [];
    for (const [asset, source] of [['primer.css', '@primer/css/dist/primer.css'], ['primer-dark.css', '@primer/primitives/dist/css/functional/themes/dark.css']]) {
      const actual = await readFile(join(extension, 'vendor', asset));
      const original = await readFile(join(root, 'node_modules', source));
      report.measurements.primerByteProof.push({ asset, bytes: actual.length, sha256: createHash('sha256').update(actual).digest('hex'), exactPackageBytes: actual.equals(original) });
    }
    verdict('bundledPrimerAssetsAreExactUpstreamPackageBytes', report.measurements.primerByteProof.every(asset => asset.exactPackageBytes));
    const assets = await inspect(`(()=>{const sheets=[...document.styleSheets].filter(s=>/primer/i.test(s.href||''));return sheets.map(s=>({href:s.href,rules:s.cssRules.length,buttonRules:[...s.cssRules].filter(r=>r.selectorText?.split(',').some(s=>s.trim()==='.btn')).map(r=>r.cssText)}))})()`);
    report.measurements.primerAssets = assets;
    verdict('realPrimerStylesheetLoadedWithButtonRules', assets.some(asset => asset.rules > 100 && asset.buttonRules.length > 0), assets);
    verdict('controlsUsePrimerButtonClass', await inspect('document.querySelector("#new-script").classList.contains("btn")&&document.querySelector("#editor-find").classList.contains("btn")'));
    verdict('savedScriptInitiallyReadOnlyCodeView', await inspect('document.querySelector("#source-editor .cm-content").getAttribute("contenteditable")==="false"&&!document.querySelector("#edit-code").hidden'));
    const presentation = await codeViewPresentation();
    report.measurements.codeViewPresentation = presentation;
    verdict('readonlyPresentationSurvivesSelectionUpdate', presentation.classPresent && presentation.neutralActiveLine, presentation);
    verdict('readonlyHidesFoldLintAndCursorControls', Object.values(presentation.hiddenControls).every(Boolean), presentation);
    await browser.screenshot(dashboard, join(run, 'dashboard-1440.png'));
  }
  await browser.cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false }, dashboard.sessionId);
  await delay(100); report.measurements.narrow = await geometry();
  verdict('narrowHasNoHorizontalPageOverflow', report.measurements.narrow.pageHorizontalOverflow <= 1);
  await browser.screenshot(dashboard, join(run, 'dashboard-390.png'));
  if (!baseline) {
    await browser.cdp.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 640, deviceScaleFactor: 1, mobile: false }, dashboard.sessionId);
    await delay(100);
    const narrowControls = await inspect(`({overflow:document.documentElement.scrollWidth-innerWidth,controls:['#settings-link','#new-script'].map(s=>{const r=document.querySelector(s).getBoundingClientRect();return r.left>=0&&r.right<=innerWidth&&r.height>=28;})})`);
    report.measurements.minimumWidth = narrowControls;
    verdict('320PixelHeaderKeepsBothFullControlsVisible', narrowControls.overflow <= 1 && narrowControls.controls.every(Boolean), narrowControls);
    await browser.screenshot(dashboard, join(run, 'dashboard-320.png'));
    await browser.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 480, deviceScaleFactor: 1, mobile: false }, dashboard.sessionId);
    await browser.click(dashboard, '#script-details > summary'); await browser.click(dashboard, '#settings-link');
    await delay(100);
    const shortLayout = await inspect(`({codeHeight:document.querySelector('#source-editor').getBoundingClientRect().height,listHeight:document.querySelector('#script-list').getBoundingClientRect().height,pageCanScroll:getComputedStyle(document.body).overflowY!=='hidden',overflowX:document.documentElement.scrollWidth-innerWidth})`);
    report.measurements.shortWindow = shortLayout;
    verdict('shortWindowKeepsCodeAndLibraryWhenPanelsExpand', shortLayout.codeHeight >= 100 && shortLayout.listHeight >= 80 && shortLayout.pageCanScroll && shortLayout.overflowX <= 1, shortLayout);
    await browser.screenshot(dashboard, join(run, 'dashboard-short.png'));
  }
  const popup = await browser.open(`chrome-extension://${browser.extensionId}/ui/popup.html`);
  await browser.cdp.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 600, deviceScaleFactor: 1, mobile: false }, popup.sessionId);
  await poll(() => browser.evaluate(popup.sessionId, 'document.querySelector("#popup-mcp-state")?.textContent'), value => value && !/Checking/.test(value));
  verdict('popupFitsWidth', await browser.evaluate(popup.sessionId, 'document.documentElement.scrollWidth<=innerWidth'));
  await browser.screenshot(popup, join(run, 'popup-360.png'));
}
try { await Promise.race([suite(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Density suite exceeded 90 seconds')), 90000); })]); }
catch (error) { report.errors.push({ name: 'suite', detail: String(error.stack || error) }); }
finally {
  clearTimeout(timer);
  if (browser && dashboard && report.errors.length) await browser.screenshot(dashboard, join(run, 'failure.png')).catch(() => {});
  if (browser) try { report.cleanup = await browser.close(); } catch (error) { report.errors.push({ name: 'cleanup', detail: String(error) }); }
  if (daemon) await daemon.close();
  report.pass = !report.errors.length && Object.values(report.verdicts).every(Boolean) && report.cleanup.browserExited && report.cleanup.profileRemoved;
  await writeFile(join(run, 'result.json'), JSON.stringify(report, null, 2) + '\n');
  if (baseline && report.pass) await writeFile(join(baselineRoot, 'baseline.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ pass: report.pass, artifacts: run, verdicts: report.verdicts, desktop: report.measurements.desktop, errors: report.errors }, null, 2));
  process.exitCode = report.pass ? 0 : 1;
}
