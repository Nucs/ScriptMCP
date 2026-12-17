/** Exact browser-tool module, its page runtime and injected wrappers against controlled native APIs; no owner browser or host. */
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { fault, setBudgets } from '../extension/lib/common.js';
import { RUNTIME_VERSION } from '../extension/lib/page-runtime.js';

const location = new URL('../extension/lib/browser-tools.js', import.meta.url);
const source = (await readFile(location, 'utf8')).replace(/from '([^']+)'/g, (_all, path) => `from '${path === '../vendor/acorn.mjs' ? new URL('../node_modules/acorn/dist/acorn.mjs', import.meta.url).href : new URL(path, location).href}'`);
const { BrowserTools, encodeBrowserJson } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
/** @returns {Promise<void>} Resolves after pending I/O callbacks. */
const tick = () => new Promise(resolve => setImmediate(resolve));
/** @returns {{promise: Promise, resolve: Function}} A promise resolved from outside. */
function deferred() { let resolve; const promise = new Promise(yes => { resolve = yes; }); return { promise, resolve }; }

/**
 * A MessageChannel stand-in for the VM realm: Node's real ports would keep the test process alive.
 * @returns {object} {port1, port2} where port2.postMessage calls port1.onmessage on the next turn.
 */
function FakeChannel() { const port1 = { onmessage: null }; return { port1, port2: { postMessage: () => setImmediate(() => port1.onmessage?.({ data: 0 })) } }; }

/**
 * The page realm's setTimeout: Node's, except that timers of a minute or more (the runtime's forget deadlines for
 * finished jobs) do not keep the test process alive; a test that wants them passes its own `longTimers` array and
 * fires them by hand.
 * @param {object[]} [longTimers] When given, long timers are recorded here ({fn, ms, cleared}) instead of scheduled.
 * @returns {{setTimeout: Function, clearTimeout: Function}} Timer functions for the realm.
 */
function realmTimers(longTimers) {
  return {
    setTimeout(fn, ms, ...rest) {
      if (ms >= 60000 && longTimers) { const handle = { fn, ms, cleared: false }; longTimers.push(handle); return handle; }
      const timer = setTimeout(fn, ms, ...rest); if (ms >= 60000) timer.unref(); return timer;
    },
    clearTimeout(handle) { if (handle && typeof handle === 'object' && 'cleared' in handle) handle.cleared = true; else clearTimeout(handle); }
  };
}

/** Native fixtures own IDs and enforce exact-document injection. Each world of each document has its own VM realm. */
function fixture({ frames: providedFrames, clock, hostRequest, longTimers, closedTabJobMs } = {}) {
  const timers = realmTimers(longTimers);
  const calls = [], audits = [], worlds = [], realms = new Map(), committed = [];
  const tabs = [
    { id: 7, windowId: 2, title: 'Fixture Alpha', url: 'https://example.test/main', active: true, pinned: false, status: 'complete', incognito: false, discarded: false },
    { id: 9, windowId: 3, title: 'Settings', url: 'chrome://settings/', active: false, pinned: true, status: 'complete', incognito: false, discarded: false }
  ];
  let frames = providedFrames || [{ frameId: 0, parentFrameId: -1, documentId: 'doc-main', url: tabs[0].url }, { frameId: 3, parentFrameId: 0, documentId: 'doc-child', url: 'https://other.test/child' }];
  const api = {
    tabs: { async query(query) { calls.push(['query',query]); return tabs; }, async get(id) { calls.push(['get',id]); const tab=tabs.find(tab=>tab.id===id); if(!tab)throw Error('No tab'); return tab; } },
    webNavigation: { async getAllFrames({tabId}) { calls.push(['frames',tabId]); return frames; }, onCommitted: { addListener(listener) { committed.push(listener); } } },
    userScripts: {
      async getWorldConfigurations() { calls.push(['worlds']); return worlds; },
      async configureWorld(config) { calls.push(['configure',config]); worlds.push(config); },
      async resetWorldConfiguration(worldId) { calls.push(['reset',worldId]); const index=worlds.findIndex(world=>world.worldId===worldId); if(index>=0)worlds.splice(index,1); },
      async execute(request) {
        calls.push(['execute',request]); const frame=frames.find(frame=>frame.documentId===request.target.documentIds[0]);
        if(!frame)throw Error('No document');
        const key=frame.documentId+':'+request.world; let realm=realms.get(key);
        if(!realm) {
          realm=vm.createContext({ TextEncoder, TextDecoder, setTimeout:timers.setTimeout, clearTimeout:timers.clearTimeout, setInterval:(fn,ms)=>{const timer=setInterval(fn,ms);timer.unref();return timer;}, MessageChannel:FakeChannel,
            performance, AbortController, DOMException, atob, btoa, Blob, File, document:{hidden:false}, location:{href:frame.url}, frameNumber:frame.frameId, ...(request.world==='MAIN'?{pageGlobal:41}:{}) });
          realms.set(key,realm);
        }
        return [{frameId:frame.frameId,documentId:frame.documentId,result:await vm.runInContext(request.js[0].code,realm)}];
      }
    }
  };
  const service=new BrowserTools(api,{audit:value=>audits.push(value),...(clock?{clock}:{}),...(hostRequest?{hostRequest}:{}),...(closedTabJobMs?{closedTabJobMs}:{})});
  return { api, service, calls, audits, worlds, realms, tabs, committed, get frames(){return frames;}, set frames(value){frames=value;},
    evaluate:params=>service.dispatch('browser.evaluate',{tabId:7,code:'return 1;',...params}), executions:()=>calls.filter(([kind])=>kind==='execute') };
}

test('inventory preserves native IDs, filters titles, paginates deterministically and lists restricted URLs without executing', async()=>{
  const h=fixture();
  const result=await h.service.dispatch('browser.tabs',{windowId:2,active:true,url:['https://*/*'],title:'ALPHA',includeFrames:true,limit:1});
  assert.deepEqual(h.calls[0],['query',{windowId:2,active:true,url:['https://*/*']}]);
  assert.equal(result.total,1); assert.equal(result.nextOffset,null); assert.equal(result.tabs[0].tabId,7); assert.equal(result.tabs[0].frames[1].documentId,'doc-child');
  const restricted=await h.service.dispatch('browser.tabs',{offset:1,limit:1}); assert.equal(restricted.tabs[0].restricted,true); assert.equal(restricted.tabs[0].url,'chrome://settings/');
  assert.equal(h.calls.some(([kind])=>kind==='execute'),false);
});

test('inventory exposes frame and title truncation explicitly and does not invent missing document IDs', async()=>{
  const h=fixture({frames:Array.from({length:300},(_,frameId)=>({frameId,parentFrameId:frameId?0:-1,url:'https://example.test/'}))}); h.tabs[0].title='x'.repeat(5000);
  const result=await h.service.dispatch('browser.tabs',{tabId:7,includeFrames:true});
  assert.equal(result.tabs[0].frames.length,256); assert.equal(result.tabs[0].framesTotal,300); assert.equal(result.tabs[0].framesTruncated,true); assert.deepEqual(result.tabs[0].truncatedFields,['title']);
  assert.equal(Object.hasOwn(result.tabs[0].frames[0],'documentId'),false);
});

test('a tab inventory larger than the file budget is refused (budgets, not a fixed 8 MiB)',async t=>{
  setBudgets({fileBytes:8*1024*1024}); t.after(()=>setBudgets(undefined));
  const h=fixture();h.api.tabs.query=async()=>Array.from({length:500},(_,id)=>({id,windowId:1,title:'界'.repeat(4096),url:'https://example.test/'+ '界'.repeat(8192),active:false,status:'complete'}));
  await assert.rejects(h.service.dispatch('browser.tabs',{limit:500}),error=>error.code==='RESULT_TOO_LARGE'&&/lower limit/.test(error.message));
});

test('MAIN async-body execution returns exact JSON as a finished job and preserves own __proto__ argument keys', async()=>{
  const h=fixture(), args=JSON.parse('[{"__proto__":{"own":true},"n":5}]');
  const result=await h.evaluate({args,code:'await Promise.resolve(); return {answer:pageGlobal+args[0].n, own:Object.hasOwn(args[0],"__proto__"), value:args[0].__proto__.own};'});
  assert.equal(result.ok,true); assert.equal(result.state,'done'); assert.deepEqual(result.results[0].result,{answer:46,own:true,value:true}); assert.equal(result.results[0].resultType,'json');
  const request=h.executions()[0][1]; assert.deepEqual(request.target,{tabId:7,documentIds:['doc-main']}); assert.equal(request.world,'MAIN'); assert.equal(request.worldId,undefined);
  assert.equal(h.audits[0].kind,'mcp.evaluate'); assert.equal(JSON.stringify(h.audits).includes('pageGlobal'),false); assert.equal(JSON.stringify(h.audits).includes('__proto__'),false);
  // The runtime is installed once per document and world: the second call sends no runtime source.
  await h.evaluate({code:'return 2;'}); assert.equal(h.executions().filter(([,request])=>request.js[0].code.includes('scriptmcp.runtime.')&&request.js[0].code.includes('function pageRuntime')).length,1);
});

test('dedicated USER_SCRIPT world disables messaging and exposes neither page globals nor GM capabilities', async()=>{
  const h=fixture(); const result=await h.evaluate({world:'USER_SCRIPT',code:'return {page:typeof pageGlobal,gm:typeof GM,chrome:typeof chrome,browser:typeof browser,sm:typeof sm.click};'});
  assert.deepEqual(result.results[0].result,{page:'undefined',gm:'undefined',chrome:'undefined',browser:'undefined',sm:'function'});
  const configured=h.calls.find(([kind])=>kind==='configure')[1]; assert.equal(configured.worldId,'scriptmcp-browser-tools'); assert.equal(configured.messaging,false);
  await h.evaluate({world:'USER_SCRIPT',code:'return 2;'}); assert.equal(h.calls.filter(([kind])=>kind==='configure').length,1);
});

test('undefined has an explicit root marker and lossy non-JSON results fail with the offending path, without getters executing', async()=>{
  const h=fixture(); const empty=await h.evaluate({code:'return undefined;'}); assert.equal(empty.results[0].resultType,'undefined'); assert.equal(Object.hasOwn(empty.results[0],'result'),false);
  for(const expression of ['NaN','1n','function(){}','new Date()','new Map()','{nested:undefined}','[1,,3]','Object.assign([1],{extra:2})','(()=>{const value={};value.self=value;return value;})()','({get secret(){globalThis.getterRan=true;return 1;}})']) {
    const result=await h.evaluate({code:'return ('+expression+');'}); assert.equal(result.ok,false,expression); assert.equal(result.results[0].error.code,'SERIALIZATION_ERROR',expression);
  }
  assert.match((await h.evaluate({code:'return {grafs:[{},{lang:undefined}]};'})).results[0].error.message,/\$\.grafs\[1\]\.lang/);
  assert.equal(h.realms.get('doc-main:MAIN').getterRan,undefined);
});

test('a body may declare its own sm, job and files without breaking the call', async()=>{
  const h=fixture(); const result=await h.evaluate({code:'const sm=1, job=2, files=3; return sm+job+files;'});
  assert.equal(result.results[0].result,6);
});

test('syntax and request validation fail before any native execution', async()=>{
  const h=fixture();
  await assert.rejects(h.evaluate({code:'return )'}),{code:'SYNTAX_ERROR'});
  await assert.rejects(h.evaluate({code:'});globalThis.escaped=true;(async function(){'}),{code:'SYNTAX_ERROR'});
  const invalid=[{code:''},{code:' '.repeat(4)},{frameIds:[]},{frameIds:[0,0]},{documentIds:['a'],allFrames:true},{allFrames:false},{timeoutMs:99},{waitMs:300001},{maxResultBytes:1023},{world:'ISOLATED'},{profileId:'another'},
    {module:{hash:'x',code:'1'}},{code:undefined},{argsFile:{id:'a',total:1,size:1},args:[]},{files:[{name:'bad name',id:'x',total:1,size:1,type:'text/plain'}]}];
  for(const params of invalid)await assert.rejects(h.evaluate(params),{code:'VALIDATION_ERROR'},JSON.stringify(params));
  for(const params of [{unknown:true},{limit:501},{offset:-1},{title:'x'.repeat(1025)},{active:1}])await assert.rejects(h.service.dispatch('browser.tabs',params),{code:'VALIDATION_ERROR'});
  assert.deepEqual(h.calls,[]);
});

test('closed, restricted, missing-document and overlarge all-frame selections never inject', async()=>{
  const h=fixture();
  await assert.rejects(h.evaluate({tabId:123}),{code:'TAB_NOT_FOUND'}); await assert.rejects(h.evaluate({tabId:9}),{code:'RESTRICTED_URL'});
  await assert.rejects(h.evaluate({documentIds:['old-doc']}),{code:'TARGET_NOT_FOUND'}); await assert.rejects(h.evaluate({frameIds:[99]}),{code:'TARGET_NOT_FOUND'});
  h.frames=Array.from({length:33},(_,frameId)=>({frameId,parentFrameId:frameId?0:-1,documentId:'doc-'+frameId,url:'https://example.test/'}));
  await assert.rejects(h.evaluate({allFrames:true}),{code:'VALIDATION_ERROR'}); assert.equal(h.calls.some(([kind])=>kind==='execute'),false);
});

test('one thrown frame preserves other frame successes and reports a structured execution stack', async()=>{
  const h=fixture(); const result=await h.evaluate({allFrames:true,code:'if(frameNumber===3)throw new Error("child failed");return {frame:frameNumber};'});
  assert.equal(result.ok,false); assert.equal(result.state,'failed'); assert.equal(result.results.length,2); assert.deepEqual(result.results[0].result,{frame:0}); assert.equal(result.results[1].error.code,'EXECUTION_ERROR'); assert.match(result.results[1].error.stack,/child failed/);
});

test('a reply from a replacement document is never taken for the captured one', async()=>{
  const h=fixture(); h.api.userScripts.execute=async request=>{h.calls.push(['execute',request]);return[{frameId:0,documentId:'new-doc',result:'{"ok":true,"state":"done","resultType":"json","result":"wrong document"}'}];};
  const result=await h.evaluate({}); assert.equal(result.state,'navigated'); assert.equal(result.results[0].error.code,'NAVIGATED'); assert.equal(result.results[0].documentId,'doc-main'); assert.equal(Object.hasOwn(result.results[0],'result'),false);
});

test('a body that outlives waitMs becomes a job: running, then done through browser.job, with progress and events', async()=>{
  const h=fixture();
  const first=await h.evaluate({waitMs:100,code:'job.progress({step:1}); job.log("started"); await new Promise(resolve=>setTimeout(resolve,400)); job.log("finished"); return 7;'});
  assert.equal(first.state,'running'); assert.equal(first.ok,true); assert.match(first.jobId,/^j-[a-f0-9]{16}$/); assert.equal(first.executionMayContinue,true);
  assert.deepEqual(first.progress,{step:1}); assert.equal(first.events[0].log,'started');
  const done=await h.service.dispatch('browser.job',{jobId:first.jobId,since:first.lastSeq,waitMs:3000});
  assert.equal(done.state,'done'); assert.equal(done.results[0].result,7); assert.deepEqual(done.events.map(event=>event.log),['finished']);
  // A finished job can be read again for a while (a repeated read gets the same answer).
  assert.equal((await h.service.dispatch('browser.job',{jobId:first.jobId,waitMs:0})).results[0].result,7);
  await assert.rejects(h.service.dispatch('browser.job',{jobId:'j-0000000000000000'}),{code:'JOB_NOT_FOUND'});
});

test('finished jobs are forgotten in the page: soon after their result was returned or read, at the latest after ten minutes', async()=>{
  // Until 0.10.1 only a scriptmcp_job read scheduled forgetting, so every evaluate that finished within its wait kept its
  // whole result in the page until the page unloaded (hundreds of records in a long-lived tab).
  const longTimers=[], h=fixture({longTimers});
  /** @returns {string[]} The job ids the page runtime still holds (its debug list). */
  const listed=()=>JSON.parse(vm.runInContext(`JSON.stringify(globalThis[Symbol.for('scriptmcp.runtime.${RUNTIME_VERSION}')].jobs())`,h.realms.get('doc-main:MAIN')));
  const quick=await h.evaluate({code:'return "r".repeat(1000);'});
  assert.equal(quick.state,'done'); assert.deepEqual(listed(),[quick.jobId]);
  const returned=longTimers.filter(timer=>!timer.cleared);
  assert.deepEqual(returned.map(timer=>timer.ms),[120000],'one live deadline: two minutes after the result was returned (the ten-minute one was replaced)');
  returned[0].fn(); assert.deepEqual(listed(),[],'forgotten when the deadline fires');
  // A job that outlives its wait and finishes later is forgotten after ten minutes even if nobody reads it.
  const slow=await h.evaluate({waitMs:100,code:'await new Promise(resolve=>setTimeout(resolve,300)); return 5;'});
  assert.equal(slow.state,'running');
  await new Promise(resolve=>setTimeout(resolve,600));
  const unread=longTimers.filter(timer=>!timer.cleared&&timer.ms===600000);
  assert.equal(unread.length,1,'a ten-minute deadline was set when it finished'); assert.ok(listed().includes(slow.jobId));
  unread[0].fn(); assert.equal(listed().includes(slow.jobId),false);
  // A read of a finished job shortens its deadline to one minute, and an earlier deadline is never postponed.
  const third=await h.evaluate({waitMs:100,code:'await new Promise(resolve=>setTimeout(resolve,200)); return 6;'});
  await h.service.dispatch('browser.job',{jobId:third.jobId,waitMs:3000});
  const live=longTimers.filter(timer=>!timer.cleared&&timer.ms<=600000&&timer!==unread[0]&&timer!==returned[0]);
  assert.deepEqual(live.map(timer=>timer.ms),[60000],'after the read only the one-minute deadline is live');
});

test('a closed tab\'s job answers TAB_CLOSED, then leaves the table and storage.session, where a restarted worker would find it', async()=>{
  const h=fixture({closedTabJobMs:150}), store=new Map();
  h.api.storage={session:{async get(key){ if(key===null) return Object.fromEntries(store); return store.has(key)?{[key]:store.get(key)}:{}; }, async set(items){ for(const [key,value] of Object.entries(items)) store.set(key,value); }, async remove(keys){ for(const key of [].concat(keys)) store.delete(key); }}};
  const running=await h.evaluate({waitMs:100,code:'await new Promise(resolve=>setTimeout(resolve,2000)); return 1;'});
  await new Promise(resolve=>setTimeout(resolve,20));
  assert.ok(store.has('scriptmcp-job:'+running.jobId),'a running job is kept in storage.session');
  store.set('scriptmcp-job:j-aaaaaaaaaaaaaaaa',{tabId:7,world:'MAIN',targets:[],startedAt:1}); // known only to storage (a worker restart)
  store.set('scriptmcp-job:j-bbbbbbbbbbbbbbbb',{tabId:8,world:'MAIN',targets:[],startedAt:1}); // another tab: kept
  const getAllFrames=h.api.webNavigation.getAllFrames; h.api.webNavigation.getAllFrames=async()=>{ throw new Error('No tab with id: 7.'); };
  h.service.onTabRemoved(7);
  const read=await h.service.dispatch('browser.job',{jobId:running.jobId,waitMs:0});
  assert.equal(read.results[0].error.code,'TAB_CLOSED','right after closing, a read says what happened');
  await new Promise(resolve=>setTimeout(resolve,300));
  assert.deepEqual([...store.keys()],['scriptmcp-job:j-bbbbbbbbbbbbbbbb']);
  await assert.rejects(h.service.dispatch('browser.job',{jobId:running.jobId,waitMs:0}),{code:'JOB_NOT_FOUND'});
  h.api.webNavigation.getAllFrames=getAllFrames;
});

test('cancel aborts job.signal and the job ends as cancelled', async()=>{
  const h=fixture();
  const first=await h.evaluate({waitMs:100,code:'await new Promise((resolve,reject)=>job.signal.addEventListener("abort",()=>reject(job.signal.reason))); return "never";'});
  assert.equal(first.state,'running');
  const cancelled=await h.service.dispatch('browser.job',{jobId:first.jobId,cancel:true,waitMs:2000});
  assert.equal(cancelled.state,'cancelled'); assert.equal(cancelled.results[0].error.code,'CANCELLED'); assert.equal(cancelled.results[0].cancelRequested,true);
});

test('a navigation during the wait ends the call as navigated at once, not after waitMs', async()=>{
  const h=fixture(); const started=Date.now();
  const pending=h.evaluate({waitMs:20000,code:'await new Promise(()=>{});'});
  await new Promise(resolve=>setTimeout(resolve,50)); for(const listener of h.committed)listener({tabId:7,frameId:0,documentId:'doc-next',url:'https://example.test/next'});
  const result=await pending; assert.equal(result.state,'navigated'); assert.equal(result.results[0].error.url,'https://example.test/next'); assert.ok(Date.now()-started<5000);
});

test('large arguments are staged into the page in parts and arrive intact', async()=>{
  const h=fixture(), text='界x'.repeat(700000);
  const result=await h.evaluate({args:[text,{n:1}],code:'return {length:args[0].length,same:args[0].slice(0,4),n:args[1].n};'});
  assert.deepEqual(result.results[0].result,{length:1400000,same:'界x界x',n:1});
  assert.ok(h.executions().filter(([,request])=>request.js[0].code.includes('R.stagePut')).length>=1);
});

test('a result larger than one reply is pulled out of the page in slices', async()=>{
  const h=fixture(); const result=await h.evaluate({code:'return "y".repeat(9*1024*1024+5);'});
  assert.equal(result.results[0].result.length,9*1024*1024+5);
  assert.ok(h.executions().some(([,request])=>request.js[0].code.includes('R.slice(')));
});

test('files arrive part by part from the host and read as text, blob and JSON in the body', async()=>{
  const content=Buffer.from(JSON.stringify({hello:'שלום',list:[1,2,3]})), parts=[content.subarray(0,10),content.subarray(10)];
  const reads=[]; const h=fixture({hostRequest:async(action,params)=>{reads.push([action,params]);return {data:parts[params.seq].toString('base64'),seq:params.seq,total:2};}});
  const result=await h.evaluate({files:[{name:'data',id:'t1',total:2,size:content.length,type:'application/json',fileName:'data.json'}],code:'const f=files.data; return {json:await f.json(),size:(await f.blob()).size,name:f.file().name,type:f.type};'});
  assert.deepEqual(result.results[0].result,{json:{hello:'שלום',list:[1,2,3]},size:content.length,name:'data.json',type:'application/json'});
  assert.deepEqual(reads.map(([action,params])=>[action,params.seq]),[['transfer.read',0],['transfer.read',1]]);
});

test('a codeFile module is installed once per document, reused, and reinstalled when the page lost it', async()=>{
  const h=fixture(), hash='a'.repeat(64);
  const module={hash,code:`(()=>{R.defineModule(${JSON.stringify(hash)},async(args,{sm,job})=>({sum:args[0]+args[1],sm:typeof sm.waitFor,job:typeof job.progress}));})();`};
  /** @returns {Promise<object>} One evaluate of the module with args [2, 3]. */
  const call=()=>h.service.dispatch('browser.evaluate',{tabId:7,module,args:[2,3]});
  assert.deepEqual((await call()).results[0].result,{sum:5,sm:'function',job:'function'});
  assert.deepEqual((await call()).results[0].result,{sum:5,sm:'function',job:'function'});
  /** @returns {number} How many executions carried the module bundle. */
  const installs=()=>h.executions().filter(([,request])=>request.js[0].code.includes('defineModule(')).length;
  assert.equal(installs(),1);
  // The page loses the module (for example a page script deleted the runtime): the next call installs it again.
  vm.runInContext(`delete globalThis[Symbol.for('scriptmcp.runtime.${RUNTIME_VERSION}')]`, h.realms.get('doc-main:MAIN'));
  assert.deepEqual((await call()).results[0].result,{sum:5,sm:'function',job:'function'}); assert.ok(installs()>=2);
});

test('expired deadlines never invoke the native execute API', async()=>{
  let now=0; const h=fixture({clock:()=>now});
  h.api.webNavigation.getAllFrames=async()=>{now=15001;return h.frames;};
  await assert.rejects(h.evaluate({}),{code:'TIMEOUT'}); assert.equal(h.calls.some(([kind])=>kind==='execute'),false);
});

test('late native resolution loses to the absolute deadline even before the timer callback runs',async()=>{
  let now=0;const h=fixture({clock:()=>now});
  await assert.rejects(h.service.wait(()=>Promise.resolve().then(()=>{now=101;return 'late';}),100,()=>{}),{code:'TIMEOUT'});
});

test('Firefox native frame IDs beyond32bits remain exact and valid',async()=>{
  const h=fixture({frames:[{frameId:21474836481,parentFrameId:0,documentId:'firefox-child',url:'https://other.test/child'}]});
  const result=await h.evaluate({frameIds:[21474836481],code:'return frameNumber;'});assert.equal(result.results[0].frameId,21474836481);assert.equal(result.results[0].result,21474836481);
});

test('access changes during target lookup block dispatch and changes during execution discard late results', async()=>{
  for(const stage of ['lookup','execute']) {
    const h=fixture(), block=deferred(); let allowed=true;
    /** @returns {void} @throws {Error} MCP_DISABLED once access was turned off. */
    const gate=()=>{if(!allowed)throw fault('MCP_DISABLED','MCP access changed.');};
    if(stage==='lookup')h.api.webNavigation.getAllFrames=()=>block.promise;
    else h.api.userScripts.execute=async request=>{h.calls.push(['execute',request]);return block.promise;};
    const result=h.service.dispatch('browser.evaluate',{tabId:7,code:'return 1;'},gate); await tick(); allowed=false;
    block.resolve(stage==='lookup'?h.frames:[{frameId:0,documentId:'doc-main',result:'{"ok":true,"state":"done","resultType":"json","result":1}'}]);
    await assert.rejects(result,{code:'MCP_DISABLED'}); if(stage==='lookup')assert.equal(h.calls.some(([kind])=>kind==='execute'),false);
  }
});

test('disabled execution namespace is explicit and malicious native result envelopes cannot enter output', async()=>{
  const h=fixture(); h.api.userScripts=undefined; await assert.rejects(h.evaluate({}),{code:'EXECUTION_UNAVAILABLE'});
  const malformed=fixture(); malformed.api.userScripts.execute=async()=>[{frameId:0,documentId:'doc-main',result:{ok:true,result:'not a wire string'}}];
  assert.equal((await malformed.evaluate({})).results[0].error.code,'SERIALIZATION_ERROR');
  assert.throws(()=>encodeBrowserJson({secret:undefined},100),{code:'SERIALIZATION_ERROR'});
});
