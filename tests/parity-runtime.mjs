/** Identical userscript bytes and real input in private Chrome/Firefox replicas; imported by the parity runner. */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Wait for an observable browser/host state with a bounded deadline. @param {Function} read Probe. @param {Function} accepts Predicate. @param {string} label Context. @returns {Promise<*>} Evidence. */
async function until(read, accepts, label, timeout = 15000) {
  const deadline = Date.now() + timeout; let value;
  do { value = await read(); if (accepts(value)) return value; await new Promise(resolve => setTimeout(resolve, 60)); } while (Date.now() < deadline);
  throw new Error(label + ' timed out: ' + JSON.stringify(value));
}
/** Create metadata once; every browser receives these exact bytes from the shared host. */
function source(name, path, tags, body, runAt = 'document-end') {
  return ['// ==UserScript==', '// @name Parity runtime ' + name, '// @namespace scriptmcp-private-parity-runtime', ...(path ? ['// @match http://127.0.0.1/runtime/' + path] : []), '// @run-at ' + runAt, ...tags.map(tag => '// @' + tag), '// ==/UserScript==', body, ''].join('\n');
}

const valuesBody = `
globalThis.parityUserPrivate=123;
const page=unsafeWindow.parityPage;
document.documentElement.dataset.runtimeInitial=JSON.stringify({pageRead:page.value,pageCall:page.add(3,4),pageOnlyHidden:typeof globalThis.parityPageOnly==='undefined',handler:GM_info.scriptHandler,undeclaredClipboard:typeof GM.setClipboard,undeclaredLegacy:typeof GM_setClipboard});
page.value=11;unsafeWindow.parityCallback=value=>value+1;
unsafeWindow.parityAsyncCallback=async value=>{await GM.setValue('pageCallback',value);return value+2;};
let watched={legacy:[],modern:[]};
function listener(kind){return(key,oldValue,newValue,remote)=>{watched[kind].push({key,oldValue:oldValue??null,newValue:newValue??null,remote});document.documentElement.dataset.runtimeWatch=JSON.stringify(watched);document.documentElement.dataset.runtimeCurrent=JSON.stringify(newValue??null);};}
const legacyListener=GM_addValueChangeListener('shared',listener('legacy'));
const modernListener=await GM.addValueChangeListener('shared',listener('modern'));
document.documentElement.dataset.runtimeCurrent=JSON.stringify(await GM.getValue('shared',null));
function button(id,callback){const node=document.createElement('button');node.id=id;node.textContent=id;document.body.append(node);node.addEventListener('click',callback);return node;}
button('parity-legacy',async()=>{
 await GM.deleteValues(await GM.listValues());
 GM_setValue('single',{n:4});GM_setValues({batchA:1,batchB:'two'});
 const proof={single:GM_getValue('single'),batch:GM_getValues({batchA:0,batchB:0,missing:9}),keys:GM_listValues().sort()};
 GM_deleteValue('single');GM_deleteValues(['batchA','batchB']);proof.deleted=GM_listValues().length===0;
 await GM.setValue('barrier','legacy');document.documentElement.dataset.runtimeLegacy=JSON.stringify(proof);
});
button('parity-modern',async()=>{
 await GM.deleteValues(await GM.listValues());
 const pending=GM.setValue('single',{n:4}),thenable=typeof pending.then==='function';await pending;await GM.setValues({batchA:1,batchB:'two'});
 const proof={single:await GM.getValue('single'),batch:await GM.getValues({batchA:0,batchB:0,missing:9}),keys:(await GM.listValues()).sort(),thenable};
 await GM.deleteValue('single');await GM.deleteValues(['batchA','batchB']);proof.deleted=(await GM.listValues()).length===0;
 document.documentElement.dataset.runtimeModern=JSON.stringify(proof);
});
button('parity-reset-watch',()=>{watched={legacy:[],modern:[]};document.documentElement.dataset.runtimeWatch=JSON.stringify(watched);});
button('parity-read-value',async()=>{document.documentElement.dataset.runtimeRead=JSON.stringify(await GM.getValue('shared',null));});
document.getElementById('event').addEventListener('click',async()=>{await GM.setValue('shared',1);document.documentElement.dataset.runtimeWrite='done';});
button('parity-remove-watch',async()=>{GM_removeValueChangeListener(legacyListener);await GM.removeValueChangeListener(modernListener);document.documentElement.dataset.runtimeRemoved='yes';});
button('parity-dom-error',()=>{document.documentElement.dataset.runtimeDomReached='yes';throw new Error('parity-runtime-dom');});
button('parity-timer-error',()=>{setTimeout(()=>{document.documentElement.dataset.runtimeTimerReached='yes';throw new Error('parity-runtime-timer');},10);});
button('parity-async-error',async()=>{document.documentElement.dataset.runtimeAsyncReached='yes';await Promise.resolve();throw new Error('parity-runtime-async');});
button('parity-detached',()=>{document.documentElement.dataset.runtimeDetachedReached='yes';Promise.reject(new Error('parity-runtime-detached'));});
const property=button('parity-property',()=>{});property.onclick=()=>{document.documentElement.dataset.runtimePropertyReached='yes';throw new Error('parity-runtime-property');};
button('parity-qualified',()=>{globalThis.setTimeout(()=>{document.documentElement.dataset.runtimeQualifiedReached='yes';throw new Error('parity-runtime-qualified');},10);});
GM_log('parity-runtime-initialized');
document.documentElement.dataset.runtimeReady='yes';
`;

/** Run shared runtime scenarios; root owns browser/host lifecycle and accumulates unmodified comparison evidence. */
export async function runRuntimeParity(env, check, compare) {
  const browsers = env.browsers, first = browsers[0], scripts = {}, pages = new Map(), ownedTabs = [];
  const files = {}, observations = {};
  const rootPath = join(env.home, 'scripts', 'parity-runtime'); await mkdir(rootPath, { recursive: true });
  /** Persist through the same real management route used by the dashboard. */
  async function install(key, text, filename = key + '.user.js') {
    files[filename] = text;
    scripts[key] = (await first.manage('scripts.create', { source: text, filename: 'parity-runtime/' + filename })).script;
    await env.settle(); return scripts[key];
  }
  async function open(browser, path) { const tab = await browser.open(env.baseUrl + path); ownedTabs.push({ browser, tab }); return tab; }
  async function data(browser, tab, key) { return until(() => browser.evaluate(tab, `document.documentElement.dataset[${JSON.stringify(key)}]||null`), value => value !== null, key).then(JSON.parse); }
  /** Compare the same page-produced object and retain browser names exactly. */
  async function paired(name, tabs, expression, expected) {
    const actual = {}; for (const browser of browsers) actual[browser.name] = await browser.evaluate(tabs.get(browser.name), expression);
    observations[name] = actual; compare(name, actual, expected); return actual;
  }
  try {
    const grants = ['unsafeWindow','GM_info','GM_log','GM_getValue','GM_getValues','GM_listValues','GM_setValue','GM_setValues','GM_deleteValue','GM_deleteValues','GM_addValueChangeListener','GM_removeValueChangeListener','GM.getValue','GM.getValues','GM.listValues','GM.setValue','GM.setValues','GM.deleteValue','GM.deleteValues','GM.addValueChangeListener','GM.removeValueChangeListener'];
    await install('values', source('values and world', 'main', ['noframes', ...grants.map(grant => 'grant ' + grant)], valuesBody));
    await install('none', source('grant none', 'main', ['noframes','grant none'], `globalThis.parityNonePrivate='page';document.documentElement.dataset.runtimeNone=JSON.stringify({pageOnly:globalThis.parityPageOnly,gmGetValue:typeof GM.getValue,handler:GM_info.scriptHandler});`));
    await first.manage('scripts.values.set', { id: scripts.values.id, values: { shared: 0 }, expectedRevision: 0 }); await env.settle();
    for (const browser of browsers) { const tab = await open(browser, '/runtime/main'); pages.set(browser.name, tab); await until(() => browser.evaluate(tab, 'document.documentElement.dataset.runtimeReady&&document.documentElement.dataset.runtimeNone'), Boolean, browser.name + ' runtime ready'); }
    await paired('runtime.world.privileged', pages, 'JSON.parse(document.documentElement.dataset.runtimeInitial)', { pageRead: 7, pageCall: 7, pageOnlyHidden: true, handler: 'ScriptMCP', undeclaredClipboard: 'undefined', undeclaredLegacy: 'undefined' });
    await paired('runtime.world.grantNone', pages, 'JSON.parse(document.documentElement.dataset.runtimeNone)', { pageOnly: 'main', gmGetValue: 'undefined', handler: 'ScriptMCP' });
    await paired('runtime.unsafeWindow.reflectionSecurity', pages, `(()=>{let constructorBlocked=false,prototypeBlocked=false;try{window.parityCallback.constructor('return globalThis')();}catch{constructorBlocked=true;}try{const callback=window.parityCallback;const getter=Reflect.apply(callback.__lookupGetter__,callback,['__proto__']);const fp=Reflect.apply(getter,callback,[]);const op=Reflect.apply(getter,fp,[]);op.parityPolluted=true;}catch{prototypeBlocked=true;}return{pageWrite:window.parityPage.value,callback:window.parityCallback(5),constructorBlocked,prototypeBlocked,userGlobalHidden:typeof window.parityUserPrivate==='undefined',noneGlobal:window.parityNonePrivate};})()`, { pageWrite: 11, callback: 6, constructorBlocked: true, prototypeBlocked: true, userGlobalHidden: true, noneGlobal: 'page' });
    await paired('runtime.unsafeWindow.asyncCallback', pages, 'window.parityAsyncCallback(19)', 21); await env.settle();
    check('runtime.unsafeWindow.asyncCallbackPersists', (await first.manage('scripts.values.get', { id: scripts.values.id })).values.pageCallback === 19);
    for (const kind of ['Legacy','Modern']) {
      const actual = {};
      for (const browser of browsers) { await browser.click(pages.get(browser.name), '#parity-' + kind.toLowerCase()); actual[browser.name] = await data(browser, pages.get(browser.name), 'runtime' + kind); await env.settle(); }
      compare('runtime.values.' + kind.toLowerCase(), actual, { single: { n: 4 }, batch: { batchA: 1, batchB: 'two', missing: 9 }, keys: ['batchA','batchB','single'], ...(kind === 'Modern' ? { thenable: true } : {}), deleted: true });
    }
    const local = {}, remote = {};
    for (const writer of browsers) {
      const current = await first.manage('scripts.values.get', { id: scripts.values.id });
      await first.manage('scripts.values.set', { id: scripts.values.id, values: { shared: 0 }, expectedRevision: current.revision }); await env.settle();
      for (const browser of browsers) { await until(() => browser.evaluate(pages.get(browser.name), 'document.documentElement.dataset.runtimeCurrent'), value => value === '0', 'listener seed'); await browser.click(pages.get(browser.name), '#parity-reset-watch'); }
      await writer.click(pages.get(writer.name), '#event');
      for (const browser of browsers) {
        const result = await until(() => browser.evaluate(pages.get(browser.name), 'JSON.parse(document.documentElement.dataset.runtimeWatch)'), value => value.legacy.length === 1 && value.modern.length === 1, 'cross-profile listeners');
        (browser === writer ? local : remote)[browser.name] = result;
      }
      await env.settle();
    }
    const event = remoteFlag => ({ legacy: [{ key: 'shared', oldValue: 0, newValue: 1, remote: remoteFlag }], modern: [{ key: 'shared', oldValue: 0, newValue: 1, remote: remoteFlag }] });
    compare('runtime.values.localListeners', local, event(false)); compare('runtime.values.remoteListeners', remote, event(true));
    for (const browser of browsers) { await browser.click(pages.get(browser.name), '#parity-reset-watch'); await browser.click(pages.get(browser.name), '#parity-remove-watch'); await until(() => browser.evaluate(pages.get(browser.name), 'document.documentElement.dataset.runtimeRemoved'), Boolean, 'listener removal'); }
    const valuesBeforeRemove = await first.manage('scripts.values.get', { id: scripts.values.id });
    await first.manage('scripts.values.set', { id: scripts.values.id, values: { shared: 2 }, expectedRevision: valuesBeforeRemove.revision }); await env.settle();
    for (const browser of browsers) await until(async () => { await browser.click(pages.get(browser.name), '#parity-read-value'); return browser.evaluate(pages.get(browser.name), 'document.documentElement.dataset.runtimeRead'); }, value => value === '2', 'removed listener value delivery');
    await paired('runtime.values.removedListeners', pages, 'JSON.parse(document.documentElement.dataset.runtimeWatch)', { legacy: [], modern: [] });

    // Real input reaches each error path. Expected Firefox limitations are recorded with raw observations.
    for (const browser of browsers) for (const [button, marker] of [['dom-error','Dom'],['timer-error','Timer'],['async-error','Async'],['detached','Detached'],['property','Property'],['qualified','Qualified']]) {
      await browser.click(pages.get(browser.name), '#parity-' + button);
      await until(() => browser.evaluate(pages.get(browser.name), `document.documentElement.dataset.runtime${marker}Reached`), Boolean, browser.name + ' ' + marker + ' path reached');
    }
    const logs = {};
    for (const browser of browsers) logs[browser.name] = (await until(() => browser.manage('logs.list', { id: scripts.values.id }), value => ['dom','timer','async'].every(kind => value.entries.some(entry => entry.message === 'parity-runtime-' + kind)), browser.name + ' callback logs')).entries;
    // Give any native ErrorEvent/unhandledrejection a full task turn after all real input.
    await new Promise(resolve => setTimeout(resolve, 250));
    for (const browser of browsers) logs[browser.name] = (await browser.manage('logs.list', { id: scripts.values.id })).entries;
    observations.diagnosticLogs = logs;
    for (const kind of ['dom','timer','async']) {
      const actual = {}; for (const browser of browsers) { const entries = logs[browser.name].filter(entry => entry.message === 'parity-runtime-' + kind); actual[browser.name] = { count: entries.length, trusted: entries.every(entry => entry.trust === 'authenticated'), stack: entries.every(entry => entry.stack.includes('scriptmcp://')), tab: entries.every(entry => Number.isInteger(entry.tabId) && entry.tabId >= 0), frame: entries.every(entry => entry.frameId === 0) }; }
      compare('runtime.diagnostics.' + kind, actual, { count: 1, trusted: true, stack: true, tab: true, frame: true });
      const kinds = Object.fromEntries(browsers.map(browser => [browser.name, logs[browser.name].filter(entry => entry.message === 'parity-runtime-' + kind).map(entry => entry.kind)]));
      env.differences.push({ feature: 'runtime diagnostic kind: ' + kind, ...kinds, reason: 'Chrome receives native window errors/rejections; Firefox records the authenticated scoped callback adapter.' });
      check('runtime.diagnostics.' + kind + '.eventKinds', JSON.stringify(kinds.chrome) === JSON.stringify([kind === 'async' ? 'unhandledrejection' : 'error']) && JSON.stringify(kinds.firefox) === JSON.stringify(['callback']), kinds);
    }
    for (const kind of ['detached','property','qualified']) {
      const observed = Object.fromEntries(browsers.map(browser => [browser.name, logs[browser.name].filter(entry => entry.message === 'parity-runtime-' + kind).map(({ kind, trust, stack }) => ({ kind, trust, hasStack: Boolean(stack) }))]));
      env.differences.push({ feature: 'runtime diagnostics: ' + kind, ...observed, reason: 'Firefox USER_SCRIPT has no native later-error events; detached promises, property handlers and explicitly qualified native timers bypass the scoped adapter.' });
      check('runtime.diagnostics.knownDifference.' + kind, observed.chrome.length === 1 && observed.chrome[0].trust === 'authenticated' && observed.chrome[0].hasStack && observed.firefox.length === 0, observed);
    }
    for (const [key, trust] of [['values','authenticated'],['none','page-observed']]) {
      const actual = {}; for (const browser of browsers) { const entries = (await browser.manage('executions.list', { id: scripts[key].id })).entries; actual[browser.name] = { count: entries.length, started: entries.every(entry => Boolean(entry.startedAt)), completed: entries.every(entry => entry.state === 'completed' && Boolean(entry.completedAt)), trusted: entries.every(entry => entry.trust === trust), validContext: entries.every(entry => Number.isInteger(entry.tabId) && entry.frameId === 0 && entry.url === env.baseUrl + '/runtime/main') }; }
      compare('runtime.receipts.' + key, actual, { count: 1, started: true, completed: true, trusted: true, validContext: true });
    }

    await install('frames', source('frames', '*', ['grant GM.setValue'], `if(self!==top){await GM.setValue('frame:'+window.name,true);parent.postMessage({type:'scriptmcp-parity-frame',name:window.name,hasGm:typeof GM.setValue==='function',noFramesMarker:Boolean(document.documentElement.dataset.parityNoFrames)},'*');}`));
    await install('noframes', source('no frames', '*', ['grant none','noframes'], `document.documentElement.dataset.parityNoFrames='yes';`));
    // Fresh parent documents ensure noframes has actually run before children are constructed.
    const framePages = new Map();
    for (const browser of browsers) {
      const tab = await open(browser, '/runtime/frame'); framePages.set(browser.name, tab);
      await until(() => browser.evaluate(tab, 'document.documentElement.dataset.parityNoFrames'), Boolean, 'top noframes marker');
      await browser.evaluate(tab, `(()=>{window.parityFrames=[];addEventListener('message',event=>{if(event.data?.type==='scriptmcp-parity-frame'&&[...document.querySelectorAll('iframe')].some(frame=>frame.contentWindow===event.source))window.parityFrames.push(event.data);});for(const kind of ['network','about','srcdoc','blob','data','sandbox']){const frame=document.createElement('iframe');frame.name=kind;const html='<html><body>Private parity '+kind+'</body></html>';if(kind==='network')frame.src='/runtime/frame-child';else if(kind==='srcdoc')frame.srcdoc=html;else if(kind==='blob'||kind==='sandbox'){if(kind==='sandbox')frame.sandbox='allow-scripts';frame.src=URL.createObjectURL(new Blob([html],{type:'text/html'}));}else if(kind==='data')frame.src='data:text/html,'+encodeURIComponent(html);else frame.src='about:blank';document.body.append(frame);}return true;})()`);
      await until(() => browser.evaluate(tab, 'window.parityFrames'), values => ['network','about','srcdoc','blob','data'].every(name => values.some(item => item.name === name)), browser.name + ' inherited frame execution', 20000);
    }
    await new Promise(resolve => setTimeout(resolve, 250));
    await paired('runtime.frames.inheritedAndNoFrames', framePages, `window.parityFrames.map(({name,hasGm,noFramesMarker})=>({name,hasGm,noFramesMarker})).sort((a,b)=>a.name.localeCompare(b.name))`, ['about','blob','data','network','srcdoc'].map(name => ({ name, hasGm: true, noFramesMarker: false })));
    const frameValues = (await first.manage('scripts.values.get', { id: scripts.frames.id })).values;
    check('runtime.frames.authoritativeValues', ['network','about','srcdoc','blob','data'].every(name => frameValues['frame:' + name] === true) && !frameValues['frame:sandbox'], frameValues);

    await install('scope', source('include exclude', null, ['grant none', 'include ' + env.baseUrl + '/runtime/scopes/*', 'exclude ' + env.baseUrl + '/runtime/scopes/excluded*', 'exclude-match http://127.0.0.1/runtime/scopes/exclude-match*'], `document.documentElement.dataset.parityScope='matched';`));
    for (const [path, expected] of [['allowed',true],['excluded',false],['exclude-match',false]]) {
      const scopePages = new Map(); for (const browser of browsers) { const tab = await open(browser, '/runtime/scopes/' + path); scopePages.set(browser.name, tab); await until(() => browser.evaluate(tab, 'document.readyState'), value => value === 'complete', 'scope load'); }
      if (expected) for (const browser of browsers) await until(() => browser.evaluate(scopePages.get(browser.name), 'document.documentElement.dataset.parityScope'), Boolean, 'included scope marker');
      else await new Promise(resolve => setTimeout(resolve, 250));
      await paired('runtime.scope.' + path, scopePages, `document.documentElement.dataset.parityScope==='matched'`, expected);
    }

    await install('start', source('document start', 'timing', ['grant unsafeWindow','noframes'], `unsafeWindow.parityStart=true;unsafeWindow.parityStartProof={loading:document.readyState==='loading',bodyAbsent:!document.body};`, 'document-start'));
    for (const stage of ['body','end','idle']) await install(stage, source('document ' + stage, 'timing', ['grant none','noframes'], `document.documentElement.dataset.parity${stage}=JSON.stringify({body:Boolean(document.body),${stage === 'body' ? "phase:true" : "phase:document.readyState!=='loading'"}});`, 'document-' + stage));
    const timingPages = new Map(); for (const browser of browsers) { const tab = await open(browser, '/runtime/timing'); timingPages.set(browser.name, tab); await until(() => browser.evaluate(tab, 'document.documentElement.dataset.parityidle'), Boolean, 'idle timing marker'); }
    await paired('runtime.timing.start', timingPages, '({bootSawStart:window.parityBootSawStart,proof:{loading:window.parityStartProof?.loading,bodyAbsent:window.parityStartProof?.bodyAbsent}})', { bootSawStart: true, proof: { loading: true, bodyAbsent: true } });
    for (const stage of ['body','end','idle']) await paired('runtime.timing.' + stage, timingPages, `JSON.parse(document.documentElement.dataset.parity${stage})`, { body: true, phase: true });

    await mkdir(join(rootPath, 'framework'), { recursive: true });
    const helper = number => `globalThis.parityModuleLoads=(globalThis.parityModuleLoads||0)+1;export const value=${number};export function receiver(){return this;}`;
    await writeFile(join(rootPath, 'framework/shared.js'), helper(17)); await writeFile(join(rootPath, 'framework/second.js'), "import {value} from './shared.js';export const twice=value*2;");
    await writeFile(join(rootPath, 'framework/classic.js'), 'const parityClassic=5;'); await writeFile(join(rootPath, 'framework/resource.txt'), 'shared parity resource');
    const moduleSource = source('modules and resources', 'module', ['noframes','grant GM.getValue','grant GM_getResourceText','grant GM_getResourceURL','grant GM.getResourceUrl','require ./framework/classic.js','resource content ./framework/resource.txt'], `import {value,receiver} from './framework/shared.js';import {twice} from './framework/second.js';function localReceiver(){return this;}const awaited=await Promise.resolve(twice);const legacy=GM_getResourceURL('content');document.documentElement.dataset.runtimeModule=JSON.stringify({value,awaited,loads:globalThis.parityModuleLoads,strict:receiver()===undefined&&localReceiver()===undefined,classic:parityClassic,resource:GM_getResourceText('content'),resourceBytes:atob(legacy.split(',')[1]),resourceUrlParity:legacy===await GM.getResourceUrl('content'),kept:await GM.getValue('keep',null)});`);
    await install('module', moduleSource); await first.manage('scripts.values.set', { id: scripts.module.id, values: { keep: 42 }, expectedRevision: 0 }); await env.settle();
    const modulePages = new Map(), moduleProof = {};
    for (const browser of browsers) { const tab = await open(browser, '/runtime/module'); modulePages.set(browser.name, tab); moduleProof[browser.name] = await data(browser, tab, 'runtimeModule'); }
    const expectedModule = number => ({ value: number, awaited: number * 2, loads: 1, strict: true, classic: 5, resource: 'shared parity resource', resourceBytes: 'shared parity resource', resourceUrlParity: true, kept: 42 });
    compare('runtime.modules.initial', moduleProof, expectedModule(17));
    await writeFile(join(rootPath, 'framework/shared.js'), helper(23));
    await until(() => first.manage('scripts.get', { id: scripts.module.id }), value => value.script.revision > scripts.module.revision && value.script.executionHash !== scripts.module.executionHash, 'helper revision'); await env.settle();
    const updatedModule = {}; for (const browser of browsers) { await browser.reload(modulePages.get(browser.name)); updatedModule[browser.name] = await data(browser, modulePages.get(browser.name), 'runtimeModule'); }
    compare('runtime.modules.helperUpdate', updatedModule, expectedModule(23));
    const exactSources = {}; for (const browser of browsers) exactSources[browser.name] = (await browser.manage('scripts.get', { id: scripts.module.id })).script.source;
    compare('runtime.modules.originalSourcePreserved', exactSources, moduleSource);
    await install('initialerror', source('initial error', 'initial-error', ['grant GM_log','noframes'], `throw new Error('parity-runtime-initial-error');`));
    for (const browser of browsers) await open(browser, '/runtime/initial-error');
    const failures = {}; for (const browser of browsers) {
      const entries = (await until(() => browser.manage('executions.list', { id: scripts.initialerror.id }), result => result.entries.some(entry => entry.state === 'failed'), 'failed initial receipt')).entries;
      const failureLogs = (await browser.manage('logs.list', { id: scripts.initialerror.id })).entries;
      failures[browser.name] = { states: entries.map(entry => entry.state).sort(), started: entries.every(entry => Boolean(entry.startedAt)), trusted: entries.every(entry => entry.trust === 'authenticated'), failure: entries.some(entry => entry.lastError === 'parity-runtime-initial-error'), stack: failureLogs.some(entry => entry.stack.includes('scriptmcp://') && entry.message === 'parity-runtime-initial-error' && entry.trust === 'authenticated') };
    }
    compare('runtime.receipts.initialFailure', failures, { states: ['failed'], started: true, trusted: true, failure: true, stack: true });
  } finally {
    await writeFile(join(env.run, 'runtime-fixtures.json'), JSON.stringify({ scriptIds: Object.fromEntries(Object.entries(scripts).map(([key, script]) => [key, script.id])), sources: files, observations }, null, 2));
    for (const { browser, tab } of ownedTabs.reverse()) await browser.closeTab(tab).catch(() => {});
  }
  return { scriptIds: Object.fromEntries(Object.entries(scripts).map(([key, script]) => [key, script.id])) };
}
