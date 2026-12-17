/** Check the dedicated interaction boundary with no desktop input or real profiles. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { keyCommand, makeCommand } from '../server/native-input.mjs';
import { interact } from '../server/interaction.mjs';
import { TOOL_DEFINITIONS } from '../server/tools.mjs';
import { browserRequest } from '../server/browser-api.mjs';

const tool=TOOL_DEFINITIONS.find(t=>t.name==='scriptmcp_interact');
const target={profileId:'one',tabId:7,target:'#name'};
const box={x:21,y:40,width:1200,height:750};

test('interactive actions use strict structured arguments and page keys only',()=>{
    assert.equal(tool.destructive,true);
    assert.equal(tool.resultErrors,true);
    assert.deepEqual(keyCommand('Shift+Tab'),{Key:9,Shift:true,Ctrl:false});
    for(const bad of ['Alt+Tab','Meta+r','Alt+F4','Ctrl+l','Ctrl+w','F12','Ctrl+Shift+Delete','constructor','']) {
        assert.equal(keyCommand(bad),null);
        assert.equal(tool.schema.safeParse({...target,action:'key',key:bad}).success,false);
    }
    const invalid=[
        {action:'type'}, {action:'type',text:'hello\tworld'}, {action:'click',text:'x'},
        {action:'drag'}, {action:'click',ticks:1}, {action:'swipe',mode:'dom',to:'#end'},
        {action:'click',expect:{state:'attribute',value:'12'}}, {action:'click',offset:{x:-1,y:4}},
        {action:'key',key:'Enter',command:'other'}, {action:'scroll',ticks:0}
    ];
    for(const p of invalid) assert.equal(tool.schema.safeParse({...target,...p}).success,false);
    assert.equal(tool.schema.parse({...target,action:'click'}).mode,'native');
});

test('a page can supply viewport geometry but cannot choose text, action, browser or out-of-bounds points',()=>{
    const p={action:'type',text:'hello'};
    const command=makeCommand(p,'firefox','marker',{...box,Text:'other',Action:'click',Browser:'chrome',Key:123});
    assert.equal(command.Text,'hello');
    assert.equal(command.Action,'type');
    assert.equal(command.Browser,'firefox');
    assert.equal(command.Key,undefined);
    for(const data of [{x:-1},{x2:1200},{y:750},{height:Infinity},{width:0},{x:NaN},{x:'50'}])
        assert.throws(()=>makeCommand(p,'chrome','marker',{...box,...data}),{code:'INVALID_POINT'});
});

test('native desktop operations reject non-local callers before talking to any tab',async()=>{
    let touched=false;
    await assert.rejects(interact({caller:{local:false},request(){touched=true;}},{...target,action:'click',mode:'native'}),{code:'FORBIDDEN'});
    assert.equal(touched,false);
});

test('the shared MCP switch and tab claims stop interactions at the host',async()=>{
    const peer={profileId:'one',browser:'chrome',parts:true,key:'one'};
    const host={state:{config:{enabled:false}},profiles:new Map([['one',peer]]),claims:{check(){throw Object.assign(Error('in use'),{code:'TAB_CLAIMED'});}}};
    const run=()=>browserRequest(host,'browser.interact',{...target,action:'click',mode:'native'},{id:'me',local:true});
    await assert.rejects(run(),{code:'MCP_DISABLED'});
    host.state.config.enabled=true;
    await assert.rejects(run(),{code:'TAB_CLAIMED'});
});

test('exact document and isolated world are mandatory and a lost result never resends input',async()=>{
    const calls=[];
    const request=async(method,p)=>{
        if(method==='browser.tabs') return {tabs:[{tabId:7,active:true,url:'https://fixture.invalid/',frames:[{frameId:0,documentId:'doc'}]}]};
        assert.equal(method,'browser.evaluate');
        assert.equal(p.world,'USER_SCRIPT');
        assert.deepEqual(p.documentIds,['doc']);
        calls.push(p.args[0]);
        if(p.args[0]==='perform') throw Object.assign(Error('connection lost'),{code:'DISCONNECTED'});
        return {ok:true,results:[{ok:true,frameId:0,documentId:'doc',result:{ok:true}}]};
    };
    const run=doc=>interact({host:{},peer:{browser:'chrome',profileId:'one'},caller:{local:true},request,check(){}},
        {...target,documentId:doc,action:'click',mode:'dom'});
    await assert.rejects(run('old'),{code:'TARGET_NOT_FOUND'});
    const lost=await run('doc');
    assert.equal(lost.ok,false);
    assert.equal(lost.executionMayContinue,true);
    assert.deepEqual(calls,['prepare','perform','dispose']);
});
