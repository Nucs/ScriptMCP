/**
 * ScriptMCP integration regression: built extension (only host-port config isolated), actual userScripts registrations,
 * loopback HTTP fixtures and MCP stdio transport in an isolated headless Chrome.
 * Usage: npm run build, then node tests/browser.mjs (Node 22+; CHROME_PATH may override Chrome).
 * Writes named verdicts beneath .test-output/browser-integration in a unique run directory.
 * No owner tabs, profile data, installed scripts or normal Chrome settings are touched.
 */
import { mkdir, mkdtemp, writeFile, readdir, readFile, cp } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { startDaemon } from '../server/daemon.mjs';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { startBrowser, fixtureServer, poll, delay } from './browser-support.mjs';
import { keptFixtureFiles } from './kept-fixtures.mjs';
import { devOutput, keptUserscriptsDirectory } from './dev-paths.mjs';

const packageRoot=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const scratchRoot=devOutput('browser-integration');
const builtExtensionPath=join(packageRoot,'dist/extension');
const report={pass:false,verdicts:{},measurements:{},errors:[],cleanup:{},trace:[],workerEvents:[],dialogs:[]};
await mkdir(scratchRoot,{recursive:true});
const run=await mkdtemp(join(scratchRoot,'run-'));
const extensionPath=join(run,'extension'), hostHome=join(run,'host');
report.artifacts=run;
let browser, fixture, dashboard, client, transport, workerSession, daemon, hostPort;
const namespace=`https://scriptmcp.test/${randomUUID()}`;
const started=Date.now();

/** Record a named assertion. @param {string} name Verdict key. @param {boolean} value Result. @param {*} detail Failure explanation. @returns {void} */
function verdict(name,value,detail) {report.verdicts[name]=!!value;console.log(`browser ${value?'PASS':'FAIL'} ${name}`);if(!value&&detail!==undefined)report.errors.push({name,detail});}
/** Execute a check without discarding other independent checks. @param {string} name Key. @param {Function} test Returns truthy or throws. @returns {Promise<void>} Recorded verdict. */
async function check(name,test){try{verdict(name,await test());}catch(error){verdict(name,false,String(error.stack||error));}}
/** Make a metadata-bearing source. @param {string} name Display name. @param {string[]} tags Metadata excluding name/namespace. @param {string} body Script JavaScript. @returns {string} Source. */
function source(name,tags,body){return ['// ==UserScript==',`// @name ${name}`,`// @namespace ${namespace}`,'// @version 1.0.0',...tags.map(t=>`// ${t}`),'// ==/UserScript==',body,''].join('\n');}
/** Send through the actual extension UI runtime channel. @param {string} action Manage action. @param {object} params Parameters. @returns {Promise<*>} Result. @throws {Error} On worker errors. */
async function manage(action,params={}){
    report.trace.push({ms:Date.now()-started,action,id:params.id});if(report.trace.length>30)report.trace.shift();
    const payload=JSON.stringify({type:'scriptmcp:manage',action,params});
    const response=await browser.evaluate(dashboard.sessionId,`chrome.runtime.sendMessage(JSON.parse(${JSON.stringify(payload)}))`);
    if(!response?.ok)throw new Error(JSON.stringify(response?.error??response));
    return response.result;
}
/** Extract canonical script descriptor. @param {*} value Action payload. @returns {object} Descriptor. */
function scriptOf(value){return value?.script??value?.result?.script??value;}
/** Read one script. @param {string} id UUID. @returns {Promise<object>} Descriptor. */
async function getScript(id){return scriptOf(await manage('scripts.get',{id}));}
/** Find a DOM-visible result from a userscript. @param {object} tab Fixture target. @param {string} attribute Data attribute. @returns {Promise<*>} Parsed result. */
async function domResult(tab,attribute){return browser.evaluate(tab.sessionId,`(()=>{const v=document.documentElement.getAttribute(${JSON.stringify(attribute)});return v?JSON.parse(v):null})()`);}
/** Trigger a synthetic fixture command read by the test userscript itself. @param {object} tab Target. @param {object} detail Operation. @returns {Promise<*>} Userscript callback result. @throws {Error} On callback deadline. */
async function command(tab,detail){
    const requestId=randomUUID();
    await browser.evaluate(tab.sessionId,`document.dispatchEvent(new CustomEvent('scriptmcp-fixture',{detail:${JSON.stringify({...detail,requestId})}}))`);
    // A freshly restarted worker may still be reconnecting. Await the runtime's
    // 30-second request budget so an application error, not a shorter probe, decides the result.
    return poll(()=>domResult(tab,'data-sm-command'),x=>x?.requestId===requestId,35000,`fixture ${detail.op}`);
}
/** Extract an MCP tool's JSON result. @param {object} value MCP result. @returns {*} Parsed payload. @throws {Error} Tool error or malformed response. */
function mcpValue(value){
    let result=value.structuredContent;
    if(result===undefined){const text=value.content?.filter(x=>x.type==='text').map(x=>x.text).join('\n');try{result=JSON.parse(text);}catch{result={text};}}
    if(value.isError||result?.ok===false)throw new Error(JSON.stringify(result));
    return result?.result??result;
}
/** Call actual MCP child. @param {string} name Tool name. @param {object} args Arguments. @returns {Promise<*>} Tool payload. */
async function mcp(name,args={}){return mcpValue(await client.callTool({name,arguments:args}));}

/** Inspect the actual CodeMirror document without changing editor state. @param {string} selector Editor mount. @returns {Promise<object>} Read-only editor state. */
async function editorState(selector) {
    return browser.evaluate(dashboard.sessionId,`import(chrome.runtime.getURL('vendor/code-editor.js')).then(module=>module.readEditor(document.querySelector(${JSON.stringify(selector)})))`);
}
/** Enter the current pane's explicit edit mode with a real click. @param {string} selector Editor mount. @returns {Promise<void>} Editor is writable. */
async function beginEdit(selector) {
    if((await editorState(selector)).readOnly){await browser.click(dashboard,'#edit-code');await poll(()=>editorState(selector),value=>!value.readOnly);}
}

/** Run dependent integration stages. @returns {Promise<void>} Populated report. @throws {Error} A prerequisite failed. */
async function runSuite(){
    if(!existsSync(join(builtExtensionPath,'manifest.json')))throw new Error(`Build missing: ${builtExtensionPath}; run npm run build first`);
    const reservation=createServer(); await new Promise((ok,bad)=>{reservation.once('error',bad);reservation.listen(0,'127.0.0.1',ok);});
    hostPort=reservation.address().port; await new Promise(ok=>reservation.close(ok));
    daemon=await startDaemon({home:hostHome,port:hostPort});
    await cp(builtExtensionPath,extensionPath,{recursive:true});
    await writeFile(join(extensionPath,'lib/host-config.js'),`export const HOST_PORT=${hostPort}; export const DISCOVERY_URL='http://127.0.0.1:${hostPort}/discovery';\n`);
    report.measurements.isolatedHostPort=hostPort;
    fixture=await fixtureServer();
    browser=await startBrowser({extensionPath,scratchRoot:run});
    report.measurements.chrome=browser.version.product;
    report.measurements.extensionId=browser.extensionId;
    await browser.enableUserScripts();
    dashboard=await browser.open(`chrome-extension://${browser.extensionId}/ui/dashboard.html#split`);
    await browser.cdp.send('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false},dashboard.sessionId);
    const targets=await browser.cdp.send('Target.getTargets');
    const worker=targets.targetInfos.find(t=>t.type==='service_worker'&&t.url.startsWith(`chrome-extension://${browser.extensionId}/`));
    // Attaching DevTools can keep a service worker alive, so diagnostic attachment
    // is opt-in. Normal regression runs exercise the real suspension lifecycle.
    if(worker&&process.env.SCRIPTMCP_DEBUG_WORKER==='1'){workerSession=(await browser.cdp.send('Target.attachToTarget',{targetId:worker.targetId,flatten:true})).sessionId;await browser.cdp.send('Runtime.enable',{},workerSession);}
    browser.cdp.subscribe(event=>{
        if(event.method==='Page.javascriptDialogOpening')report.dialogs.push({sessionId:event.sessionId,...event.params});
        if(event.sessionId===workerSession&&['Runtime.exceptionThrown','Runtime.consoleAPICalled'].includes(event.method)){
            report.workerEvents.push({method:event.method,details:event.params.exceptionDetails?.text||event.params.exceptionDetails?.exception?.description||event.params.args?.map(a=>a.value??a.description).join(' ').slice(0,2000)});
            if(report.workerEvents.length>40)report.workerEvents.shift();
        }
    });
    await manage('engine.reconcile');
    await poll(()=>manage('status'),x=>x.bridge?.connected,12000,'automatic host discovery');
    const status=await manage('status');report.measurements.initialStatus=status;
    verdict('extensionLoadsAndManageResponds',!!status);

    // Create and edit through the same controls the owner uses. Protocol evaluation
    // only reads state here; clicks, text entry and shortcuts are real browser input.
    await poll(()=>browser.evaluate(dashboard.sessionId,'!document.querySelector("#new-script").disabled'));
    await browser.click(dashboard,'#new-script');
    await poll(()=>editorState('#source-editor'));await beginEdit('#source-editor');await browser.click(dashboard,'#source-editor .cm-content');await browser.shortcut(dashboard,'a');
    const uiSource=source('Browser UI',['@match http://127.0.0.1/*','@run-at document-end','@grant none'],'window.smUiVersion=1;');
    await browser.type(dashboard,uiSource);await browser.click(dashboard,'#save-editor');
    let uiScript=await poll(async()=>{const list=await manage('scripts.list');return list.scripts.find(s=>s.name==='Browser UI');},Boolean,5000,'UI-created script');
    const uiPage=await browser.open(`${fixture.origin}/fixture/ui`);
    verdict('uiMouseAndTypingCreateRunnableScript',await browser.evaluate(uiPage.sessionId,'window.smUiVersion')===1);
    const uiRevision=uiScript.revision;
    await poll(()=>browser.evaluate(dashboard.sessionId,'!document.querySelector("#script-enabled").disabled'));
    await beginEdit('#source-editor');await browser.click(dashboard,'#source-editor .cm-content');await browser.shortcut(dashboard,'a');await browser.type(dashboard,uiSource.replace('smUiVersion=1','smUiVersion=2'));await browser.shortcut(dashboard,'s');
    uiScript=await poll(()=>getScript(uiScript.id),s=>s.revision>uiRevision,5000,'UI keyboard save');
    await browser.reload(uiPage);verdict('uiKeyboardSaveUpdatesRunnableScript',await browser.evaluate(uiPage.sessionId,'window.smUiVersion')===2);
    await poll(()=>browser.evaluate(dashboard.sessionId,'!document.querySelector("#script-enabled").disabled'));
    await browser.click(dashboard,'#script-enabled');
    await poll(()=>getScript(uiScript.id),s=>s.enabled===false,5000,'UI disable');
    await browser.reload(uiPage);verdict('uiCheckboxDisablesScript',await browser.evaluate(uiPage.sessionId,'typeof window.smUiVersion')==='undefined');
    await poll(()=>browser.evaluate(dashboard.sessionId,'!document.querySelector("#script-enabled").disabled'));
    await browser.click(dashboard,'#script-enabled');await poll(()=>getScript(uiScript.id),s=>s.enabled===true,5000,'UI enable');
    await poll(()=>browser.evaluate(dashboard.sessionId,'!document.querySelector("#script-enabled").disabled'));
    await browser.click(dashboard,'#values-tab');await beginEdit('#values-editor');await browser.click(dashboard,'#values-editor .cm-content');await browser.shortcut(dashboard,'a');
    const valueDraft='{"uiDraft":123}';await browser.type(dashboard,valueDraft);
    const uiValues=await manage('scripts.values.get',{id:uiScript.id});
    await manage('scripts.values.set',{id:uiScript.id,values:{outside:99},expectedRevision:uiValues.revision});
    await browser.click(dashboard,'#source-tab');await beginEdit('#source-editor');await browser.click(dashboard,'#source-editor .cm-content');await browser.shortcut(dashboard,'a');
    await browser.type(dashboard,uiSource.replace('smUiVersion=1','smUiVersion=3'));await browser.shortcut(dashboard,'s');
    await poll(()=>browser.evaluate(dashboard.sessionId,'!document.querySelector("#script-enabled").disabled'));
    await browser.click(dashboard,'#values-tab');await browser.click(dashboard,'#save-editor');
    await poll(()=>browser.evaluate(dashboard.sessionId,'!document.querySelector("#editor-conflict").hidden'),Boolean,5000,'UI values conflict');
    const conflict={draft:(await editorState('#values-editor')).value,conflict:await browser.evaluate(dashboard.sessionId,'!document.querySelector("#editor-conflict").hidden')};
    const untouchedValues=await manage('scripts.values.get',{id:uiScript.id});
    verdict('uiConflictPreservesDraftAndExternalValues',conflict.draft===valueDraft&&untouchedValues.values.outside===99&&!Object.hasOwn(untouchedValues.values,'uiDraft'),conflict);
    await browser.screenshot(dashboard,join(run,'values-conflict.png'));
    const stopDialogs=browser.cdp.subscribe(event=>{if(event.sessionId===dashboard.sessionId&&event.method==='Page.javascriptDialogOpening')void browser.cdp.send('Page.handleJavaScriptDialog',{accept:true},dashboard.sessionId).catch(()=>{});});
    try{await browser.click(dashboard,'#conflict-reload');await poll(()=>browser.evaluate(dashboard.sessionId,'document.querySelector("#editor-conflict").hidden'));}finally{stopDialogs();}

    // CodeMirror displays normalized line breaks. The saved byte baseline must
    // remain separate from its document value, including new file drafts.
    const crlfSource=source('Browser CRLF',['@match http://127.0.0.1/*','@grant none'],'void 0;').replace(/\n/g,'\r\n');
    const crlfScript=scriptOf(await manage('scripts.create',{source:crlfSource,enabled:false}));
    await browser.click(dashboard,'#refresh-library');
    await poll(()=>browser.evaluate(dashboard.sessionId,`!!document.querySelector('[data-script-id="${crlfScript.id}"]:not(:disabled)')`));
    await browser.click(dashboard,`[data-script-id="${crlfScript.id}"]`);
    await poll(()=>browser.evaluate(dashboard.sessionId,'document.querySelector("#detail-id").textContent'),x=>x===crlfScript.id);
    const cleanCrlf={...await browser.evaluate(dashboard.sessionId,'({state:document.querySelector("#dirty-state").textContent,saveDisabled:document.querySelector("#save-editor").disabled})'),display:(await editorState('#source-editor')).value};
    verdict('uiCrlfSourceOpensClean',cleanCrlf.state==='Saved'&&cleanCrlf.saveDisabled&&!cleanCrlf.display.includes('\r'),cleanCrlf.state);
    await browser.shortcut(dashboard,'s');
    await poll(()=>browser.evaluate(dashboard.sessionId,'!document.querySelector("#new-script").disabled'));
    const unchangedCrlf=await getScript(crlfScript.id);
    verdict('uiUnchangedSavePreservesCrlfBytes',unchangedCrlf.source===crlfSource&&unchangedCrlf.sourceHash===crlfScript.sourceHash&&unchangedCrlf.revision===crlfScript.revision);
    const editedCrlfDisplay=crlfSource.replace(/\r\n/g,'\n')+'// real CodeMirror edit\n';
    await beginEdit('#source-editor');await browser.click(dashboard,'#source-editor .cm-content');await browser.shortcut(dashboard,'a');await browser.type(dashboard,editedCrlfDisplay);await browser.shortcut(dashboard,'s');
    const editedCrlf=await poll(()=>getScript(crlfScript.id),x=>x.revision>crlfScript.revision,5000,'CRLF UI edit save');
    await poll(()=>browser.evaluate(dashboard.sessionId,'!document.querySelector("#new-script").disabled'));
    verdict('uiEditedSourceKeepsCrlfStyle',editedCrlf.source===editedCrlfDisplay.replace(/\n/g,'\r\n')&&await browser.evaluate(dashboard.sessionId,'document.querySelector("#dirty-state").textContent')==='Saved');

    const mixedSource=source('Browser Mixed Newlines',['@match http://127.0.0.1/*','@grant none'],'void 0;').split('\n').map((line,index)=>line+(['\r\n','\n','\r'][index%3])).join('');
    const mixedFile=join(run,'Browser Mixed Newlines.user.js');await writeFile(mixedFile,mixedSource);
    const documentRoot=await browser.cdp.send('DOM.getDocument',{},dashboard.sessionId);
    const fileInput=await browser.cdp.send('DOM.querySelector',{nodeId:documentRoot.root.nodeId,selector:'#script-file-input'},dashboard.sessionId);
    await browser.cdp.send('DOM.setFileInputFiles',{nodeId:fileInput.nodeId,files:[mixedFile]},dashboard.sessionId);
    await poll(()=>browser.evaluate(dashboard.sessionId,'({name:document.querySelector("#new-filename").value,ready:!document.querySelector("#download-draft").disabled})'),x=>x.name==='Browser Mixed Newlines.user.js'&&x.ready,5000,'mixed-newline file draft');
    const downloadPath=join(run,'downloads');await mkdir(downloadPath,{recursive:true});
    await browser.cdp.send('Browser.setDownloadBehavior',{behavior:'allow',downloadPath,eventsEnabled:true});
    await browser.click(dashboard,'#file-actions-toggle');await browser.click(dashboard,'#download-draft');
    const downloadedMixed=await poll(async()=>{try{return await readFile(join(downloadPath,'Browser Mixed Newlines.user.js'),'utf8');}catch{return null;}},x=>x!==null,5000,'mixed-newline native download');
    verdict('uiUnchangedMixedFileDownloadExact',downloadedMixed===mixedSource);
    await browser.click(dashboard,'#save-editor');
    const mixedScript=await poll(async()=>{const list=await manage('scripts.list');return list.scripts.find(s=>s.name==='Browser Mixed Newlines');},Boolean,5000,'mixed-newline UI create');
    verdict('uiUnchangedMixedFileCreateExact',(await getScript(mixedScript.id)).source===mixedSource);
    await poll(()=>browser.evaluate(dashboard.sessionId,'!document.querySelector("#new-script").disabled'));

    const [{Client},{StdioClientTransport}]=await Promise.all([import('@modelcontextprotocol/sdk/client/index.js'),import('@modelcontextprotocol/sdk/client/stdio.js')]);
    transport=new StdioClientTransport({command:process.execPath,args:[join(packageRoot,'server/index.mjs')],cwd:tmpdir(),env:{...process.env,SCRIPTMCP_HOME:hostHome,SCRIPTMCP_PORT:String(hostPort)},stderr:'pipe'});
    client=new Client({name:'scriptmcp-browser-test',version:'0.1.0'});
    await client.connect(transport);
    const connection=await mcp('scriptmcp_connection');
    if(!connection.automatic)throw new Error('MCP did not discover the global host');
    await poll(()=>mcp('scriptmcp_connection'),x=>x.connected,6000,'MCP extension connection');
    verdict('mcpStdioAutomaticallyReachesActualExtension',connection.daemonId===daemon.daemonId);

    const mainSource=source('Browser Main',['@match http://127.0.0.1/*','@exclude */fixture/excluded*','@run-at document-start','@grant none'],
        `window.smMainAtStart={ready:document.readyState,body:!!document.body};window.smMainVersion=1;`);
    const main=scriptOf(await mcp('scriptmcp_create',{source:mainSource,enabled:true}));
    if(!main.id)throw new Error('MCP create returned no script id');
    verdict('mcpCreateReturnsIdentity',!!main.revision&&!!main.sourceHash);
    const page=await browser.open(`${fixture.origin}/fixture/one`);
    const early=await browser.evaluate(page.sessionId,'({marker:window.smMainAtStart,boot:window.pageBootSawMain})');
    verdict('mainDocumentStartPrecedesPageScript',early.boot===true&&early.marker?.ready==='loading'&&!early.marker.body,early);
    const registrations=await browser.evaluate(dashboard.sessionId,'chrome.userScripts.getScripts()');
    verdict('actualChromeRegistrationExists',registrations.some(x=>x.world==='MAIN'&&x.runAt==='document_start'));
    const excluded=await browser.open(`${fixture.origin}/fixture/excluded`);
    verdict('excludePreventsExecution',await browser.evaluate(excluded.sessionId,'typeof window.smMainAtStart')==='undefined');
    const alternate=await browser.open(`${fixture.alternateOrigin}/fixture/other-host`);
    verdict('matchPreventsOtherHost',await browser.evaluate(alternate.sessionId,'typeof window.smMainAtStart')==='undefined');

    await check('duplicateNameNamespaceRejected',async()=>{try{await manage('scripts.create',{source:mainSource});return false;}catch{return true;}});
    const mainBefore=await getScript(main.id);
    await check('staleRevisionRejectedWithoutChange',async()=>{let rejected=false;try{await manage('scripts.update',{id:main.id,source:mainSource+'\n// stale',expectedRevision:mainBefore.revision-1});}catch{rejected=true;}const after=await getScript(main.id);return rejected&&after.revision===mainBefore.revision&&after.sourceHash===mainBefore.sourceHash;});
    const updated=scriptOf(await mcp('scriptmcp_update',{id:main.id,source:mainSource.replace('smMainVersion=1','smMainVersion=2'),expectedRevision:mainBefore.revision}));
    await browser.reload(page);
    verdict('mcpUpdateRunsAfterReload',await browser.evaluate(page.sessionId,'window.smMainVersion')===2);
    let current=await getScript(main.id);
    await manage('scripts.toggle',{id:main.id,enabled:false,expectedRevision:current.revision});await browser.reload(page);
    verdict('disabledScriptDoesNotRun',await browser.evaluate(page.sessionId,'typeof window.smMainAtStart')==='undefined');
    current=await getScript(main.id);await manage('scripts.toggle',{id:main.id,enabled:true,expectedRevision:current.revision});
    current=await getScript(main.id);await manage('scripts.delete',{id:main.id,expectedRevision:current.revision});await browser.reload(page);
    verdict('deletedScriptDoesNotRun',await browser.evaluate(page.sessionId,'typeof window.smMainAtStart')==='undefined');
    current=await getScript(main.id);await manage('scripts.restore',{id:main.id,expectedRevision:current.revision});await browser.reload(page);
    verdict('restoredScriptRuns',await browser.evaluate(page.sessionId,'window.smMainVersion')===2);

    await manage('scripts.create',{source:source('No Frames',['@match http://127.0.0.1/*','@run-at document-start','@grant none','@noframes'],'window.smNoFrames=true;')});
    const framed=await browser.open(`${fixture.origin}/fixture/frames`);
    const frameState=await browser.evaluate(framed.sessionId,'({top:window.smNoFrames,child:document.querySelector("iframe").contentWindow.smNoFrames})');
    verdict('noframesHonored',frameState.top===true&&frameState.child!==true,frameState);
    await check('invalidGrantRejected',async()=>{try{await manage('scripts.create',{source:source('Invalid Grant',['@match http://127.0.0.1/*','@grant GM_notARealCapability'],'void 0;')});return false;}catch{return true;}});

    const privilegedBody=`
    (()=>{
      const mark=(attr,value)=>document.documentElement.setAttribute(attr,JSON.stringify(value));
      globalThis.smWorldSecret='privileged-a';
      GM_setValue('immediate',7);
      mark('data-sm-priv',{pageSecret:typeof window.pageSecret,immediate:GM_getValue('immediate'),proto:GM_getValue('__proto__',null)?.nested,gm:typeof GM.setValue});
      GM_addValueChangeListener('remote',(key,oldValue,newValue,remote)=>mark('data-sm-change',{key,oldValue,newValue,remote}));
      document.addEventListener('scriptmcp-fixture',async event=>{
        const {requestId,op,...args}=event.detail||{};
        const finish=value=>mark('data-sm-command',{requestId,...value});
        try{
          if(op==='get')finish({value:GM_getValue(args.key,null),keys:GM_listValues()});
          else if(op==='set'){await GM.setValue(args.key,args.value);finish({value:GM_getValue(args.key)});}
          else if(op==='delete'){await GM.deleteValue(args.key);finish({value:GM_getValue(args.key,null)});}
          else if(op==='xhr')GM_xmlhttpRequest({url:args.url,method:args.method||'GET',data:args.data,headers:args.headers||{},anonymous:!!args.anonymous,timeout:args.timeout||2000,
            onload:r=>finish({kind:'load',status:r.status,text:r.responseText}),onerror:r=>finish({kind:'error',error:String(r.error||r.statusText||'error')}),ontimeout:()=>finish({kind:'timeout'})});
        }catch(error){finish({kind:'exception',error:String(error)});}
      });
    })();`;
    const privileged=scriptOf(await manage('scripts.create',{source:source('Privileged A',['@match http://127.0.0.1/*','@run-at document-end','@grant GM_getValue','@grant GM_setValue','@grant GM_deleteValue','@grant GM_listValues','@grant GM_addValueChangeListener','@grant GM_xmlhttpRequest','@grant GM.setValue','@grant GM.deleteValue','@connect 127.0.0.1'],privilegedBody)}));
    await manage('scripts.create',{source:source('Privileged B',['@match http://127.0.0.1/*','@run-at document-end','@grant GM_getValue'],`document.documentElement.setAttribute('data-sm-world-b',JSON.stringify({other:typeof globalThis.smWorldSecret}));`)});
    await manage('scripts.values.set',{id:privileged.id,values:JSON.parse('{"__proto__":{"nested":"snapshot-kept"}}'),expectedRevision:0});
    await browser.reload(page);
    const priv=await poll(()=>domResult(page,'data-sm-priv'));
    verdict('privilegedWorldIsolatedFromPage',priv.pageSecret==='undefined'&&await browser.evaluate(page.sessionId,'typeof globalThis.smWorldSecret')==='undefined',priv);
    verdict('legacyValueWriteVisibleImmediately',priv.immediate===7,priv);
    verdict('protoKeySurvivesInitialCompiledSnapshot',priv.proto==='snapshot-kept',priv);
    verdict('separateScriptsHaveSeparateWorlds',(await poll(()=>domResult(page,'data-sm-world-b'))).other==='undefined');
    const second=await browser.open(`${fixture.origin}/fixture/second`);await poll(()=>domResult(second,'data-sm-priv'));
    await command(page,{op:'set',key:'remote',value:42});
    const remote=await poll(()=>domResult(second,'data-sm-change'),x=>x?.newValue===42,5000,'remote value listener');
    verdict('remoteValueListenerReceivesChange',remote.remote===true,remote);
    await Promise.all([command(page,{op:'set',key:'writerA',value:101}),command(second,{op:'set',key:'writerB',value:202})]);
    const concurrent=await poll(()=>manage('scripts.values.get',{id:privileged.id}),x=>x.values?.writerA===101&&x.values?.writerB===202,5000,'concurrent independent value writes');
    verdict('concurrentTabWritesKeepBothKeys',concurrent.values.writerA===101&&concurrent.values.writerB===202);
    const stored=await poll(()=>manage('scripts.values.get',{id:privileged.id}),x=>x.values?.remote===42,5000,'persisted GM value');
    verdict('modernValueWritePersists',stored.values.remote===42);
    await check('staleValueRevisionRejectedWithoutChange',async()=>{
        let rejected=false;try{await manage('scripts.values.set',{id:privileged.id,values:{bad:'stale'},expectedRevision:stored.revision-1});}catch{rejected=true;}
        const after=await manage('scripts.values.get',{id:privileged.id});return rejected&&after.revision===stored.revision&&after.values.remote===42&&!Object.hasOwn(after.values,'bad');
    });
    const sourceRevisionBeforeValues=(await getScript(privileged.id)).revision;
    const beforeValueReplace=await manage('scripts.values.get',{id:privileged.id});
    await manage('scripts.values.set',{id:privileged.id,values:{...beforeValueReplace.values,fromManage:11},expectedRevision:beforeValueReplace.revision});
    verdict('valueRevisionIndependentOfSource',(await getScript(privileged.id)).revision===sourceRevisionBeforeValues);
    if(workerSession){await browser.cdp.send('Target.detachFromTarget',{sessionId:workerSession});workerSession=null;}
    await browser.cdp.send('ServiceWorker.enable',{},dashboard.sessionId);
    await browser.cdp.send('ServiceWorker.stopAllWorkers',{},dashboard.sessionId);
    const restarted=await poll(()=>manage('scripts.values.get',{id:privileged.id}),x=>x.values?.remote===42,6000,'worker restart storage');
    verdict('valuesSurviveWorkerRestart',restarted.values.remote===42);
    await browser.reload(page);await poll(()=>domResult(page,'data-sm-priv'));
    const readAfter=await command(page,{op:'get',key:'remote'});verdict('reloadedScriptReadsPersistedValues',readAfter.value===42,readAfter);
    await command(page,{op:'delete',key:'remote'});
    const deletedValue=await poll(()=>manage('scripts.values.get',{id:privileged.id}),x=>!Object.hasOwn(x.values||{},'remote'),5000,'deleted GM value');
    verdict('valueDeletePersists',!Object.hasOwn(deletedValue.values,'remote'));

    const normal=await command(page,{op:'xhr',url:`${fixture.origin}/api/echo`});
    const echo=normal.kind==='load'?JSON.parse(normal.text):null;
    verdict('xhrLoadsWithoutForeignOrigin',normal.status===200&&!echo?.headers.origin,normal);
    verdict('xhrIncludesCookiesByDefault',echo?.headers.cookie?.includes('sm_test_cookie=present'),echo);
    const anonymous=await command(page,{op:'xhr',url:`${fixture.origin}/api/echo`,anonymous:true});
    const anon=anonymous.kind==='load'?JSON.parse(anonymous.text):null;
    verdict('anonymousXhrOmitsCookies',anonymous.status===200&&!anon?.headers.cookie,anonymous);
    const posted=await command(page,{op:'xhr',url:`${fixture.origin}/api/echo`,anonymous:true,method:'POST',data:'probe-body-123',headers:{'X-ScriptMCP-Test':'present','Content-Type':'text/plain'}});
    const post=posted.kind==='load'?JSON.parse(posted.text):null;
    verdict('xhrPostBodyAndCustomHeader',posted.status===200&&post?.method==='POST'&&post?.body==='probe-body-123'&&post?.headers['x-scriptmcp-test']==='present',posted);
    verdict('anonymousPostOmitsOriginAndCookies',posted.status===200&&!post?.headers.origin&&!post?.headers.cookie,posted);
    const denied=await command(page,{op:'xhr',url:`${fixture.alternateOrigin}/api/echo`});
    verdict('connectRejectsUnlistedHost',denied.kind==='error',denied);
    const redirected=await command(page,{op:'xhr',url:`${fixture.origin}/api/redirect`});
    verdict('redirectDeniedBeforeFollowing',redirected.kind==='error'&&!fixture.requests.some(r=>r.path==='/api/echo'&&r.host.startsWith('localhost:')),redirected);
    const timeout=await command(page,{op:'xhr',url:`${fixture.origin}/api/delay`,timeout:80});
    verdict('xhrTimeoutCallbackFires',timeout.kind==='timeout',timeout);
    let privilegeRecord=await getScript(privileged.id);
    privilegeRecord=scriptOf(await manage('scripts.toggle',{id:privileged.id,enabled:false,expectedRevision:privilegeRecord.revision}));
    await manage('scripts.toggle',{id:privileged.id,enabled:true,expectedRevision:privilegeRecord.revision});
    const oldToggle=await command(page,{op:'set',key:'revokedAfterToggle',value:true});
    const afterToggle=await manage('scripts.values.get',{id:privileged.id});
    verdict('oldPrivilegedContextRevokedAfterToggle',oldToggle.kind==='exception'&&!Object.hasOwn(afterToggle.values,'revokedAfterToggle'),oldToggle);
    await browser.reload(page);await poll(()=>domResult(page,'data-sm-priv'));
    privilegeRecord=await getScript(privileged.id);
    await manage('scripts.update',{id:privileged.id,source:privilegeRecord.source+'\n// source revision revocation probe\n',expectedRevision:privilegeRecord.revision});
    const oldSource=await command(page,{op:'set',key:'revokedAfterSource',value:true});
    const afterSource=await manage('scripts.values.get',{id:privileged.id});
    verdict('oldPrivilegedContextRevokedAfterSourceChange',oldSource.kind==='exception'&&!Object.hasOwn(afterSource.values,'revokedAfterSource'),oldSource);
    await browser.reload(page);await poll(()=>domResult(page,'data-sm-priv'));
    const renewed=await command(page,{op:'set',key:'renewedPrivilege',value:17});
    verdict('reloadRestoresCurrentPrivilege',renewed.value===17&&(await manage('scripts.values.get',{id:privileged.id})).values.renewedPrivilege===17,renewed);
    const libraryHash=createHash('sha256').update(fixture.librarySource).digest('hex');
    const resourceHash=createHash('sha256').update(fixture.resourceText).digest('hex');
    await manage('scripts.create',{source:source('Verified Dependencies',['@match http://127.0.0.1/*','@run-at document-end','@grant GM_getResourceText','@grant GM_getResourceURL',`@require ${fixture.origin}/dependency/library.js#sha256=${libraryHash}`,`@resource note ${fixture.origin}/dependency/resource.txt#sha256=${resourceHash}`],`document.documentElement.setAttribute('data-sm-dependencies',JSON.stringify({library:globalThis.smDependencyValue,text:GM_getResourceText('note'),url:GM_getResourceURL('note')}));`)});
    await browser.reload(page);
    const dependencies=await poll(()=>domResult(page,'data-sm-dependencies'));
    verdict('requireRunsBeforeUserscript',dependencies.library===73,dependencies);
    verdict('resourceTextAndDataUrlPreserveBytes',dependencies.text===fixture.resourceText&&dependencies.url.startsWith('data:text/plain;base64,')&&Buffer.from(dependencies.url.split(',')[1],'base64').toString('utf8')===fixture.resourceText,dependencies);
    await check('badDependencyIntegrityRejectedBeforeInstall',async()=>{const before=(await manage('scripts.list')).scripts.length;let rejected=false;try{await manage('scripts.create',{source:source('Rejected Dependency',['@match http://127.0.0.1/*','@grant none',`@require ${fixture.origin}/dependency/library.js#sha256=${'0'.repeat(64)}`],'void 0;')});}catch(error){rejected=/integrity/i.test(error.message);}return rejected&&(await manage('scripts.list')).scripts.length===before;});
    report.measurements.requestCount=fixture.requests.length;
    // Clear only synthetic records in this disposable profile, then prove that the
    // repository's real sources survive import/read/export and Chrome registration.
    const synthetic=(await manage('scripts.list',{includeDeleted:true})).scripts;
    for(const item of synthetic){let current=item;if(!current.deletedAt)current=scriptOf(await manage('scripts.delete',{id:current.id,expectedRevision:current.revision}));await manage('scripts.purge',{id:current.id,expectedRevision:current.revision});}
    verdict('syntheticScriptsPurged',(await manage('scripts.list',{includeDeleted:true})).scripts.length===0);
    const sourceRoot=keptUserscriptsDirectory();
    // Keep this regression's established fixture stable when other sessions add scripts.
    const files=keptFixtureFiles;
    const originals=await Promise.all(files.map(async file=>{const bytes=await readFile(join(sourceRoot,file));return {file,source:bytes.toString('utf8'),hash:createHash('sha256').update(bytes).digest('hex')};}));
    const imported=await manage('scripts.import',{backup:{format:'scriptmcp-backup',version:1,scripts:originals.map(item=>({source:item.source,enabled:true,values:{}}))}});
    verdict('allNineKeptScriptsImport',files.length===9&&imported.imported===9,imported);
    const library=(await manage('scripts.list')).scripts;
    const full=[];
    for(const item of originals){const match=library.find(record=>record.sourceHash===item.hash);if(match)full.push({original:item,record:await getScript(match.id)});}
    verdict('keptSourcesAndHashesReadBackExactly',full.length===9&&full.every(({original,record})=>record.source===original.source&&record.sourceHash===original.hash));
    const exported=await manage('scripts.export');
    verdict('keptSourcesExportExactly',exported.scripts.length===9&&originals.every(item=>exported.scripts.some(record=>record.source===item.source)));
    const registered=await browser.evaluate(dashboard.sessionId,'chrome.userScripts.getScripts()');
    verdict('allNineKeptScriptsRegisteredWithExactBodies',full.length===9&&full.every(({record})=>registered.some(reg=>reg.id===`sm-${record.id}`&&reg.js.some(item=>item.code?.includes(record.source)))));
    report.measurements.keptScripts=full.map(({original,record})=>({file:original.file,name:record.name,id:record.id,sourceHash:record.sourceHash}));
    await browser.reload(dashboard);
    await poll(()=>browser.evaluate(dashboard.sessionId,'document.querySelectorAll("#script-list [data-script-id]").length'),n=>n===9,5000,'nine-script dashboard');
    const selected=library.find(record=>record.name==='Article Focus')||library[0];
    await browser.click(dashboard,`[data-script-id="${selected.id}"]`);
    await poll(()=>browser.evaluate(dashboard.sessionId,'document.querySelector("#detail-id").textContent'),id=>id===selected.id,5000,'imported script selection');
    await browser.screenshot(dashboard,join(run,'dashboard.png'));
    await browser.cdp.send('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:false},dashboard.sessionId);
    await browser.screenshot(dashboard,join(run,'dashboard-narrow.png'));
    const finalLogs=await manage('logs.list');
    report.measurements.finalLogCount=Array.isArray(finalLogs)?finalLogs.length:finalLogs.entries?.length;
}

let timer;
try {
    await Promise.race([runSuite(),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('Browser integration exceeded 120 seconds')),120000);})]);
}catch(error){
    report.errors.push({name:'suite',detail:String(error.stack||error)});
    if(error.browserCleanup)report.cleanup=error.browserCleanup;
    if(browser)report.measurements.failureTargets=await browser.cdp.send('Target.getTargets').then(x=>x.targetInfos.map(t=>({type:t.type,url:t.url,attached:t.attached}))).catch(e=>({error:e.message}));
    if(client)report.measurements.failureMcpStatus=await Promise.race([mcp('scriptmcp_status').catch(e=>({error:e.message})),delay(2000).then(()=>({timeout:true}))]);
}
finally{
    clearTimeout(timer);
    if(browser&&dashboard&&report.errors.length)await browser.screenshot(dashboard,join(run,'failure.png')).catch(()=>{});
    if(client)await client.close().catch(error=>report.errors.push({name:'mcp-close',detail:String(error)}));
    if(transport)await transport.close().catch(()=>{});
    if(browser)try{report.cleanup=await browser.close();}catch(error){report.errors.push({name:'browser-cleanup',detail:String(error)});}
    if(daemon)await daemon.close();
    if(fixture)await fixture.close();
    report.measurements.elapsedMs=Date.now()-started;
    report.pass=report.errors.length===0&&Object.values(report.verdicts).every(Boolean)&&Object.keys(report.verdicts).length>=55&&report.cleanup.browserExited&&report.cleanup.profileRemoved;
    await writeFile(join(run,'result.json'),JSON.stringify(report,null,2)+'\n');
    console.log(JSON.stringify(report,null,2));process.exitCode=report.pass?0:1;
}
