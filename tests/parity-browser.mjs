/** Differential Chrome/Firefox checks with identical fixtures and independent expected values.
 * Run npm run build; npm run test:parity-browser. Both profiles and their host are disposable.
 */
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { resolve, join } from 'node:path';
import { startParity } from './parity-support.mjs';
import { runRuntimeParity } from './parity-runtime.mjs';
import { runServiceParity, serviceRoute } from './parity-services.mjs';
import { runManagementParity } from './parity-management.mjs';

const report = { pass: false, comparisons: {}, assertions: {}, errors: [], differences: [], untested: [] };
let env;
/** Keep failed observations without stopping independent checks or silently overwriting evidence. */
function check(name, passed, details = {}) {
  if (Object.hasOwn(report.assertions, name) || Object.hasOwn(report.comparisons, name)) throw new Error('Duplicate parity observation: ' + name);
  report.assertions[name] = { pass: Boolean(passed), details };
  console.log(`${passed ? 'PASS' : 'FAIL'} ${name}`);
}
/** Equality alone cannot pass: both browser results must also match the explicit oracle. */
function compare(name, actual, expected) {
  if (Object.hasOwn(report.assertions, name) || Object.hasOwn(report.comparisons, name)) throw new Error('Duplicate parity observation: ' + name);
  const same = isDeepStrictEqual(actual.chrome, actual.firefox);
  const pass = same && isDeepStrictEqual(actual.chrome, expected) && isDeepStrictEqual(actual.firefox, expected);
  report.comparisons[name] = { pass, same, chrome: actual.chrome, firefox: actual.firefox, expected };
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}`);
  if (!pass) console.log('MISMATCH ' + JSON.stringify(report.comparisons[name]).slice(0, 1800));
}
/** Hash the real built files before the harness substitutes its private discovery settings. */
async function inventory(directory, prefix = '') {
  const result = {};
  for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    const name = prefix + entry.name, path = join(directory, entry.name);
    if (entry.isDirectory()) Object.assign(result, await inventory(path, name + '/'));
    else if (entry.isFile()) result[name] = createHash('sha256').update(await readFile(path)).digest('hex');
    else throw new Error('Unexpected linked package entry: ' + path);
  }
  return result;
}
/** One local page definition is served to both browsers without UA sniffing. */
async function handler(request, response) {
  if (await serviceRoute(request, response)) return;
  const path = new URL(request.url, 'http://fixture.invalid').pathname;
  if (!path.startsWith('/runtime/') && !path.startsWith('/ui/')) { response.writeHead(404); response.end('No fixture'); return; }
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end('<!doctype html><html><head><meta charset="utf-8"><title>ScriptMCP parity fixture</title><script>window.parityBootSawStart=window.parityStart===true;window.parityPage={value:7,add(a,b){return a+b}};window.parityPageOnly="main";</script></head><body><button id="event">Parity event</button><div id="page-node">Page node</div></body></html>');
}

try {
  const root = resolve(import.meta.dirname, '..');
  const [chromeFiles, firefoxFiles] = await Promise.all([inventory(join(root, 'dist/extension')), inventory(join(root, 'dist/firefox'))]);
  report.packages = { manifests: { chrome: chromeFiles['manifest.json'], firefox: firefoxFiles['manifest.json'] }, chromeFiles, firefoxFiles, normalized: ['manifest.json: browser-specific declaration'] };
  delete chromeFiles['manifest.json']; delete firefoxFiles['manifest.json'];
  compare('packages.sharedRuntimeBytes', { chrome: chromeFiles, firefox: firefoxFiles }, chromeFiles);
  env = await startParity({ handler });
  env.differences = report.differences; env.untested = report.untested;
  report.artifacts = env.run;
  report.fixtureHashes = Object.fromEntries(await Promise.all(['parity-browser.mjs','parity-support.mjs','parity-runtime.mjs','parity-services.mjs','parity-management.mjs'].map(async name => [name, createHash('sha256').update(await readFile(join(root, 'tests', name))).digest('hex')])));
  report.browsers = Object.fromEntries(env.browsers.map(browser => [browser.name, browser.version]));
  compare('permissions.executionOptIn', Object.fromEntries(env.browsers.map(b => [b.name, { before: b.permissionBefore, after: b.permissionAfter }])), { before: false, after: true });
  for (const [name, run] of [['runtime', runRuntimeParity], ['services', runServiceParity], ['management', runManagementParity]]) {
    console.log('START ' + name);
    try { await run(env, check, compare); }
    catch (error) { report.errors.push({ group: name, error: String(error.stack || error) }); console.log('ERROR ' + name + ': ' + error.message); }
  }
  report.host = env.host.status();
} catch (error) {
  report.errors.push({ error: String(error.stack || error) });
  report.artifacts ||= error.parityRun;
  report.cleanup = error.parityCleanup;
} finally {
  if (env) { report.fixtureErrors = env.fixtureErrors; report.cleanup = await env.close(); }
  report.pass = report.errors.length === 0 && !report.fixtureErrors?.length && Object.values(report.assertions).every(item => item.pass) && Object.values(report.comparisons).every(item => item.pass) && report.cleanup?.pass === true;
  report.counts = { comparisons: Object.keys(report.comparisons).length, assertions: Object.keys(report.assertions).length, observedDifferences: report.differences.length };
  if (report.artifacts) await writeFile(join(report.artifacts, 'result.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ pass: report.pass, browsers: report.browsers, counts: report.counts, errors: report.errors, failed: [...Object.entries(report.assertions), ...Object.entries(report.comparisons)].filter(([, value]) => !value.pass).map(([name]) => name), differences: report.differences, untested: report.untested, cleanup: report.cleanup, artifacts: report.artifacts }, null, 2));
  process.exitCode = report.pass ? 0 : 1;
}
