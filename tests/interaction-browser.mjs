/**
 * Prove tool actions against a working issue board. Only SCRIPTMCP_INPUT_DESKTOP=disposable enables the visible
 * Windows tests. Run in an isolated VM: the pointer, keyboard and touch are real. The default run is headless.
 * The two profiles, native registration, scripts, host and site are private in both cases.
 * Output: interaction.json and before/after PNGs inside the private run. Exit 1 on a failure, including cleanup.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { startParity } from './parity-support.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const headed=process.env.SCRIPTMCP_INPUT_DESKTOP==='disposable';
const html=await readFile(new URL('input-workbench.html',import.meta.url));
// Optional sanitized GitHub Home preview from the review. Never provide cookies or the user's Chrome profile.
const preview=process.env.SCRIPTMCP_GH_PREVIEW ? await readFile(process.env.SCRIPTMCP_GH_PREVIEW) : null;
const report={headed,checks:{},evidence:{},errors:[]};
let env,client;
/** @param {string} key Test name. @param {boolean} ok Expected behavior. @param {*} data Bounded evidence. */
function check(key,ok,data) {
    if(Object.hasOwn(report.checks,key)) throw Error('Duplicate '+key);
    report.checks[key]=!!ok; report.evidence[key]=data;
    console.log((ok?'PASS ':'FAIL ')+key+' '+JSON.stringify(data).slice(0,550));
}
try {
    env=await startParity({headed,handler(req,res){
        res.writeHead(200,{'content-type':'text/html;charset=utf-8','cache-control':'no-store'});
        res.end(preview && req.url==='/preview' ? preview : html);
    }});
    if (headed) {
        const current=await env.browsers[0].manage('host.inputStatus');
        await env.browsers[0].manage('host.setInput',{ revision:current.revision,
            settings:{ enabled:true,keyboard:true,mouse:true,touch:true,confirm:false } });
    }
    console.log('RUN '+env.run);
    const transport=new StdioClientTransport({command:process.execPath,args:[join(import.meta.dirname,'../server/index.mjs')],
        env:{...process.env,SCRIPTMCP_HOME:env.home,SCRIPTMCP_PORT:String(env.host.state.config.listeners[0].port)},stderr:'pipe'});
    client=new Client({name:'input-qa',version:'1'});
    await client.connect(transport);
    /** @param {string} tool Name. @param {object} args Parameters. @param {string} [threadId] Caller.
     * @returns {Promise<object>} MCP reply including refusals. */
    async function call(tool,args,threadId='input-test-a') {
        const r=await client.callTool({name:'scriptmcp_'+tool,arguments:args,_meta:{threadId}},undefined,{timeout:110000});
        return r.structuredContent || JSON.parse(r.content[0].text);
    }
    for (const b of env.browsers) {
        if (process.env.INPUT_BROWSER && b.name!==process.env.INPUT_BROWSER) continue;
        try {
            const name=b.name, url=env.baseUrl+'/triage/'+name, handle=await b.open(url);
            if (headed && name==='firefox') await b.setViewport(handle,1220,745);
            const [p]=(await call('tabs',{browser:name,url:'http://127.0.0.1/triage/*',includeFrames:true})).profiles;
            const tab=p.tabs.find(t=>t.url===url), target={browser:name,profileId:p.profileId,tabId:tab.tabId};
            const documentId=tab.frames.find(f=>f.frameId===0).documentId;
            const args={...target,documentId,mode:headed?'native':'dom',timeoutMs:1200};
            const read=expr=>b.evaluate(handle,expr);
            const act=(action,selector,opt={})=>call('interact',{...args,action,target:selector,...opt});
            if (!headed) {
                if (name==='chrome') await b.setViewport(handle,1220,800);
                await read('document.getElementById("noop").style.transform="translateY(200vh)"');
                const offscreen=await act('click','#noop');
                check(name+'.offscreen',!offscreen.dispatched && offscreen.reason==='OUTSIDE_VIEWPORT',offscreen);
                await read('document.getElementById("noop").style.removeProperty("transform")');
            }
            const claim=await call('claim',{...target,label:'private test'});
            if(!claim.ok) throw Error('Claim refused '+JSON.stringify(claim));
            const denied=await call('interact',{...args,action:'click',target:'#filter'},'input-test-b');
            check(name+'.claims',denied.error?.code==='TAB_CLAIMED',denied);
            const wrong=await act('inspect','#title',{documentId:'other-document'});
            check(name+'.stale',wrong.error?.code==='TARGET_NOT_FOUND',wrong);
            if(headed){
                const other=await b.open(env.baseUrl+'/other');
                const bg=await act('click','#filter');
                check(name+'.backgroundRefusal',bg.error?.code==='TAB_NOT_ACTIVE',bg);
                await b.closeTab(other);
                await call('activate',{...target,focusWindow:true});
                if(name==='chrome') await b.raw.cdp.send('Page.bringToFront',{},handle.sessionId);
                else await b.raw.select(handle);
                // The foreground policy can leave the previous browser in front when both isolated browsers
                // share a desktop. Only the dedicated VM runner may foreground its own test window.
                execFileSync('powershell.exe',['-NoProfile','-Command',`
                    $app=@(Get-Process -Name ${name} | Where-Object {$_.MainWindowTitle -like '*Issue triage*'})
                    if($app.Count -ne 1){throw 'Expected one private workbench window'}
                    Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class TestWindow {
                      [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr w);
                      [DllImport("user32.dll")] public static extern void keybd_event(byte v,byte s,uint f,UIntPtr extra); }'
                    [TestWindow]::keybd_event(0xe8,0,0,[UIntPtr]::Zero)
                    [TestWindow]::keybd_event(0xe8,0,2,[UIntPtr]::Zero)
                    [TestWindow]::SetForegroundWindow($app[0].MainWindowHandle)
                    Start-Sleep -Milliseconds 300
                `],{windowsHide:true,timeout:15000});
            }
            const before=await act('inspect','#title');
            check(name+'.visible',before.visible && before.clickable && before.editable,before);
            if(headed) await b.screenshot(handle,join(env.run,name+'-before.png'));
            /** @param {string} label Name. @param {string} action Input. @param {string} selector Target.
             * @param {object} options Parameters. @param {string} proof Independent native driver assertion. */
            async function prove(label,action,selector,options,proof) {
                const r=await act(action,selector,options), observed=await read(proof);
                check(name+'.'+label,r.ok && r.verified && (!headed || r.trusted) && !!observed,{...r,observed});
                return r;
            }
            const focused=await prove('focus','focus','#title',{},'document.activeElement.id==="title"');
            if (!focused.ok && headed) { console.log('WINDOW '+await read('JSON.stringify([document.title,document.hasFocus(),innerWidth,innerHeight])')); continue; }
            if (headed) {
                const r=await act('focus','#filter');
                check(name+'.safeFocus',r.reason==='USE_DOM_FOCUS' && !r.dispatched && await read('!document.querySelector("#other").hidden'),r);
            }
            const disabledClick=await act('click','#disabled');
            check(name+'.disabledClick',disabledClick.reason==='DISABLED' && !disabledClick.dispatched,disabledClick);
            for(const [id,action,reason] of [['disabled','type','DISABLED'],['hidden','click','HIDDEN'],
                ['covered','click','OBSCURED'],['redirect','type','FOCUS_CHANGED']]) {
                const r=await act(action,'#'+id,action==='type'?{text:'wrong'}:{});
                check(name+'.refuse.'+id,!r.ok && r.reason===reason && !r.dispatched && await read('!document.getElementById("title").value && !!document.getElementById("ticket")'),r);
            }
            if(headed){
                await prove('unicode','type','#title',{text:'שלום'},'document.querySelector("#title").value==="שלום"');
                await prove('selectAll','key','#title',{key:'Ctrl+a'},'document.activeElement.selectionStart===0 && document.activeElement.selectionEnd===4');
            }
            await prove('type','type','#title',{text:'Fix tab order',replace:headed},'document.querySelector("#title").value==="Fix tab order"');
            if (headed) {
                await prove('tab','key','#title',{key:'Tab',expect:{selector:'#add',state:'focused'}},'document.activeElement.id==="add"');
                await prove('enter','key','#add',{key:'Enter',expect:{selector:'#created',state:'text',value:'Fix tab order'}},'document.getElementById("created")?.textContent==="Fix tab order"');
            } else await prove('submit','click','#add',{expect:{selector:'#created',state:'visible'}},'!!document.getElementById("created")');
            await prove('click','click','#filter',{expect:{selector:'#other',state:'hidden'}},'document.getElementById("other").hidden');
            const again=await act('click','#filter',{expect:{selector:'#other',state:'hidden'}});
            check(name+'.alreadyMatched',again.reason==='ALREADY_MATCHED' && !again.dispatched,again);
            const noop=await act('click','#noop',{expect:{selector:'#does-not-exist',state:'visible'},timeoutMs:160});
            check(name+'.noFalseSuccess',!noop.ok && noop.delivered && !noop.verified,noop);
            if(headed){
                await prove('hover','hover','#help',{expect:{selector:'#hint',state:'visible'}},'document.querySelector("#hint").getBoundingClientRect().width>0');
                await b.screenshot(handle,join(env.run,name+'-hover.png'));
                await prove('drag','drag','#ticket',{to:'#done',durationMs:440,expect:{selector:'#done #ticket',state:'visible'}},'!!document.querySelector("#done #ticket")');
                await prove('wheel','scroll','#queue',{ticks:3},'document.getElementById("queue").scrollTop>0');
                await prove('tap','tap','#pin',{expect:{state:'attribute',attribute:'aria-pressed',value:'true'}},'document.getElementById("pin").textContent==="Pinned"');
                await prove('swipe','swipe','#deck',{offset:{x:350,y:50},endOffset:{x:70,y:50},expect:{state:'contains',value:'New integrations'}},'document.getElementById("deck").textContent.startsWith("2 / 3")');
                const pinch=await prove('pinch','pinch','#map',{scale:1.7,expect:{state:'attribute',attribute:'data-enlarged',value:'true'}},'parseInt(document.querySelector("#zoom").value)>145 && document.querySelector("#drawing").getBoundingClientRect().width>275');
                check(name+'.twoFingers',pinch.contacts===2 && pinch.trustedEvents?.pointerdown===2,await read('document.querySelector("#zoom").value'));
                await prove('hold','longPress','#map',{expect:{selector:'#notes',state:'contains',value:'4 services'}},'document.querySelector("#notes").textContent.includes("4 services")');
                await b.screenshot(handle,join(env.run,name+'-after.png'));
            }
            for (const [field,count] of [['blocked',0],['limit',3]]) {
                const r=await act('type','#'+field,{text:'abcd',timeoutMs:200});
                check(name+'.verify.'+field,!r.ok && !r.verified && r.typed===count && await read('document.getElementById("'+field+'").value.length')===count,r);
            }
            for(const [kind,value] of [['email','qa@example.test'],['number','170']]) {
                await read('document.getElementById("title").type='+JSON.stringify(kind));
                await prove(kind,'type','#title',{text:value},'document.getElementById("title").value==='+JSON.stringify(value));
                await read('document.getElementById("title").value=""');
            }
            check(name+'.cleanup',await read('!document.querySelector("[aria-label^=ScriptMCP-]")'),{});
            if (preview && headed) {
                const page=await call('navigate',{...target,url:env.baseUrl+'/preview',waitUntil:{selector:'#hf-query'}});
                if(!page.ok) throw Error('Cannot load the optional preview');
                args.documentId=page.documentId;
                await prove('home.search','type','#hf-query',{text:'desktop',expect:{selector:'#hf-all span',state:'text',value:'2'}},
                    'document.querySelector("#hf-all span").textContent==="2"');
                await prove('home.issues','click','#hf-issue',{expect:{state:'attribute',attribute:'aria-pressed',value:'true'}},
                    '[...document.querySelectorAll("[partial-name=dashboard-lists] li")].filter(li=>li.offsetHeight>0).length===1');
                await b.screenshot(handle,join(env.run,name+'-home.png'));
                await prove('home.refocus','focus','#hf-query',{},'document.activeElement.id==="hf-query"');
                await prove('home.clear','key','#hf-query',{key:'Escape',expect:{state:'value',value:''}},
                    'document.querySelector("#hf-query").value===""');
            }
            await call('claim',{...target,release:true});
        }catch(error){report.errors.push(String(error.stack||error));console.log('ERROR '+error.stack);}
    }
} catch(error){report.errors.push(String(error.stack||error));console.log('ERROR '+error.stack);}
finally {
    if(client) await client.close().catch(()=>{});
    if(env){
        report.cleaned=(await env.close()).pass;
        await writeFile(join(env.run,'interaction.json'),JSON.stringify(report,null,2));
    }
    const all=Object.values(report.checks),passed=all.filter(Boolean).length;
    console.log('Passed '+passed+'/'+all.length+' cleanup='+report.cleaned+' errors='+report.errors.length);
    process.exitCode=all.length && passed===all.length && report.cleaned && !report.errors.length?0:1;
}
