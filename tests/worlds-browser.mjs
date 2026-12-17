/** Verify actual Chrome world-limit recovery against the built engine, with no host or product background.
 * Usage: node tests/worlds-browser.mjs after build. A disposable minimal extension cannot touch the owner's host.
 */
import { cp, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { startBrowser } from './browser-support.mjs';
import { devOutput } from './dev-paths.mjs';
const root = resolve(import.meta.dirname, '..'), output = devOutput('worlds-browser');
await mkdir(output, { recursive: true }); const run = await mkdtemp(join(output, 'run-')), extension = join(run, 'extension');
await cp(join(root, 'dist/extension'), extension, { recursive: true });
await writeFile(join(extension, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Private engine worlds review', version: '1.0', permissions: ['userScripts'], host_permissions: ['https://example.invalid/*'], background: { service_worker: 'review-worker.js' } }));
await writeFile(join(extension, 'review-worker.js'), 'chrome.runtime.onInstalled.addListener(() => {});');
await writeFile(join(extension, 'review.html'), '<!doctype html><title>Private engine worlds review</title>');
const result = { artifacts: run, pass: false }; let browser;
try {
  browser = await startBrowser({ extensionPath: extension, scratchRoot: run }); await browser.enableUserScripts();
  const page = await browser.open(`chrome-extension://${browser.extensionId}/review.html`);
  result.verdicts = await browser.evaluate(page.sessionId, `(async()=>{
    const {ScriptEngine}=await import(chrome.runtime.getURL('lib/engine.js'));const {parseMetadata}=await import(chrome.runtime.getURL('lib/metadata.js'));const engine=new ScriptEngine(chrome),scripts={};
    for(let i=0;i<100;i++){const source='// ==UserScript==\\n// @name World '+i+'\\n// @match https://example.invalid/*\\n// @grant GM_info\\n// ==/UserScript==\\nvoid 0;';scripts['fixture-'+i]={id:'fixture-'+i,source,metadata:parseMetadata(source),enabled:true,deletedAt:null,values:{},valuesRevision:0,revision:1,resources:{},requires:[],capability:'a'.repeat(64),sourceHash:'b'.repeat(64)};}
    const first=await engine.reconcile({scripts});const unchanged=await engine.reconcile({scripts});scripts['fixture-0'].values={updated:1};scripts['fixture-0'].valuesRevision=1;const edited=await engine.reconcile({scripts});scripts['fixture-1'].enabled=false;const disabled=await engine.reconcile({scripts});const after=(await chrome.userScripts.getWorldConfigurations()).length;scripts['fixture-1'].enabled=true;const restored=await engine.reconcile({scripts});const extra={...scripts['fixture-0'],id:'extra'};let refused=false;try{await engine.reconcile({scripts:{...scripts,extra}})}catch(e){refused=/100 privileged/.test(e.message);}return{initial100:first.registered===100,repeatAt100:unchanged.synchronized,valueUpdateAt100:edited.synchronized,disableFreesWorld:disabled.registered===99&&after===99,restoreAt100:restored.registered===100,overLimitExplained:refused};
  })()`);
  result.pass = Object.values(result.verdicts).every(Boolean);
} catch (error) { result.error = String(error.stack || error); }
finally { if (browser) result.cleanup = await browser.close(); await writeFile(join(run, 'result.json'), JSON.stringify(result, null, 2)); console.log(JSON.stringify(result, null, 2)); process.exitCode = result.pass ? 0 : 1; }
