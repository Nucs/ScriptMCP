/**
 * Real Chrome and Firefox input, snapshot and receipt checks. Only the parity harness's private browsers,
 * private native registration, loopback page and disposable library are used. npm run test:agent-ux after build.
 * ONLY=focus,counts,click,fields,snapshot,claims,popup selects groups. Exit 1 for any failure, including cleanup.
 */
import { startParity } from './parity-support.mjs';
import { callHost, clientIdentity } from '../server/daemon-client.mjs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const html = `<!doctype html><meta charset="utf-8"><title>Toolkit</title>
<style>button,input{padding:5px}#layer{position:relative;width:120px}#cover{position:absolute;inset:0;background:#ddd}
#covered{width:100%} #invisible{opacity:0}</style>
<input id="old"><input id="disabled" disabled><input id="readonly" readonly>
<fieldset disabled><input id="fieldset"></fieldset>
<input id="redirect"><input id="lose"><input id="plain"><input id="blocked"><input id="limited" maxlength="3">
<input id="custom"><input id="revert"><input id="email" type="email"><input id="number" type="number">
<div id="editing" contenteditable="true">Start</div>
<div id="layer"><button id="covered">Save</button><div id="cover">Busy</div></div>
<button id="off" disabled>Submit</button><button id="hidden" hidden>Create</button>
<button id="shown"><span>Create</span></button><div id="invisible"><button id="ghost">Invisible</button></div>
<button id="dynamic">Replaced on press</button><div id="shadow"></div>
<input id="apply" type="submit" value="Apply">
<div id="dashboard"></div>
<script>
const get = id => document.getElementById(id);
window.hits = [];
document.addEventListener('click', e => hits.push([e.target.closest('button')?.id || e.target.id, e.isTrusted]));
get('redirect').onfocus = () => get('old').focus();
get('lose').onbeforeinput = () => get('old').focus();
get('blocked').onbeforeinput = e => e.preventDefault();
get('custom').onbeforeinput = e => { e.preventDefault(); e.target.value += e.data; };
get('revert').oninput = e => queueMicrotask(() => { e.target.value = ''; });
get('dynamic').onmousedown = e => { e.target.disabled = true; };
get('shadow').attachShadow({mode:'open'}).innerHTML =
  '<span id="caption">Open settings</span><button id="inner" aria-labelledby="caption">…</button><input id="nested">';
get('dashboard').innerHTML = '<i hidden></i>'.repeat(320) + '<div style="display:contents">' + '<div>'.repeat(14) +
  Array.from({length:8}, (_,i) => '<a href="#row'+i+'">Work item '+i+'</a>').join('') + '</div>'.repeat(15);
</script>`;
const report = { checks: {}, errors: [] };
const only = process.env.ONLY?.split(',');
let env;
/** Save a named observation. @param {string} key Unique name. @param {boolean} pass Expected outcome. @param {*} detail Evidence. */
function check(key, pass, detail) {
  if (Object.hasOwn(report.checks, key)) throw Error('Repeated check ' + key);
  report.checks[key] = { pass: !!pass, detail };
  console.log((pass ? 'PASS ' : 'FAIL ') + key + (pass ? '' : ' ' + JSON.stringify(detail)));
}
/** Run a group on the private host. @param {string} name Group. @param {Function} fn Body. Failures are recorded. */
async function group(name, fn) {
  if (only && !only.includes(name)) return;
  try { await fn(); } catch (error) { report.errors.push(name + ': ' + error.stack); console.error(name, error); }
}
/** Send only to the private host. @param {string} action RPC method. @param {object} params Inputs. @param {object} [caller] Identity. @returns {Promise<object>} RPC answer or refusal. */
function call(action, params, caller) { return callHost(env.host.state, action, params, 30000, '/rpc', caller); }
/** Start an independent MCP subprocess against the private home. A different fallback ID exposes lost metadata.
 * @param {Function} work Assertions using a call helper. @returns {Promise<void>} Closes on success or failure.
 */
async function withProxy(work) {
  const client = new Client({ name: 'private-codex-test', version: '1' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [join(import.meta.dirname,'../server/index.mjs')],
    env: { ...process.env, SCRIPTMCP_HOME: env.home, SCRIPTMCP_PORT: String(env.host.state.config.listeners[0].port),
      CODEX_THREAD_ID: 'fallback-1234', CLAUDE_CODE_SESSION_ID: '' }, stderr: 'pipe' });
  try {
    await client.connect(transport);
    await work(async (threadId, tool, args = {}) => {
      const r = await client.callTool({ name: 'scriptmcp_' + tool, arguments: args, _meta: { threadId } });
      return r.structuredContent || JSON.parse(r.content[0].text);
    });
  } finally { await client.close(); }
}
try {
  env = await startParity({ handler(req, res) { res.writeHead(200, { 'Content-Type': 'text/html;charset=utf-8' }); res.end(html); } });
  for (const browser of env.browsers) {
    const name = browser.name, url = env.baseUrl + '/ux-' + name, handle = await browser.open(url);
    const { profileId } = env.host.status().profiles.find(p => p.browser === name);
    const listed = await call('browser.tabs', { browser: name, profileId });
    const tabId = listed.profiles[0].tabs.find(t => t.url === url).tabId;
    const target = { browser: name, profileId, tabId };
    /** Evaluate in the private page. @param {string} code Body. @param {string} [world] Execution world. @returns {Promise<*>} Page result. @throws {Error} Failed evaluation. */
    async function run(code, world = 'MAIN') {
      const r = await call('browser.evaluate', { ...target, world, code });
      if (!r.results[0].ok) throw Error(JSON.stringify(r.results[0].error));
      return r.results[0].result;
    }
    await group('focus', async () => {
      for (const world of ['MAIN', 'USER_SCRIPT']) {
        const results = await run(`
          const old = document.querySelector('#old'), rows = [];
          for (const id of ['disabled','readonly','fieldset','redirect','lose']) {
            old.focus(); old.value='';
            const into=document.getElementById(id);
            const reply=await sm.type('abcd',{into});
            rows.push({id,typed:reply.typed,old:old.value,actual:into.value});
            into.value='';
          }
          return rows;`, world);
        for (const r of results) check(name+'.'+world+'.focus.'+r.id, r.typed===0 && r.old==='' && r.actual==='',r);
      }
    });
    await group('counts', async () => {
      for (const [id,expected] of [['plain','abcd'],['blocked',''],['limited','abc'],['custom','abcd'],['revert','']]) {
        const r = await run(`const into=document.getElementById('${id}'); const reply=await sm.type('abcd',{into});return {reply,value:into.value};`);
        check(name+'.counts.'+id,r.reply.typed===expected.length && r.reply.complete===(expected.length===4) && r.value===expected,r);
      }
      const edit = await run("sm.select('#editing','end'); const r=await sm.type(' test');return {r,text:document.getElementById('editing').textContent};");
      check(name+'.counts.richEditor', edit.r.typed===5 && edit.text==='Start test',edit);
      const replace = await run("sm.select('#plain',1,3); const r=await sm.type('bcde');return {r,text:sm.find('#plain').value};");
      check(name+'.counts.replacedSelection',replace.r.typed===4 && replace.text==='abcded',replace);
    });
    await group('click', async () => {
      await browser.click(handle,'#shown');
      const native = await run('return window.hits.splice(0);');
      check(name+'.click.trustedControl',native.length===1 && native[0][0]==='shown' && native[0][1],native);
      for (const id of ['off','hidden','covered','ghost','dynamic']) {
        const r=await run(`const reply=await sm.click('#${id}');return {reply,events:hits.splice(0)};`);
        check(name+'.click.'+id,!r.reply.clicked && !r.events.length,r);
      }
      const dup=await run("const reply=await sm.click({role:'button',name:'Create',exact:true});return {reply,events:hits.splice(0)};");
      check(name+'.click.visibleDuplicate',dup.reply.clicked && dup.events.length===1 && dup.events[0][0]==='shown',dup);
      const shadow=await run("return await sm.click('#inner');");
      check(name+'.click.shadow',shadow.clicked,shadow);
      const point=await run("return await sm.click('#shown',{x:1,y:1});");
      check(name+'.click.wrongPoint',!point.clicked && point.reason==='covered',point);
      const overlay=await run("const cover=document.createElement('div');cover.style='position:fixed;inset:0;z-index:10';document.body.append(cover);const r=await sm.click('#inner');cover.remove();return r;");
      check(name+'.click.coveredShadow',!overlay.clicked,overlay);
    });
    await group('fields', async () => {
      for (const [id,text] of [['email','dev@example.org'],['number','1234'],['nested','test']]) {
        const r=await run(`const into=sm.find('#${id}');try{const reply=await sm.type('${text}',{into});return {reply,value:into.value}}catch(e){return {error:e.message}}`);
        check(name+'.fields.'+id,r.reply?.typed===text.length && r.value===text,r);
      }
      const r=await run(`
        const el=sm.find('#number'), events=[];
        el.oninput=()=>events.push(el.value);
        const append=await sm.type('5',{into:el}), invalid=await sm.type('x',{into:el});
        return {append,invalid,events,value:el.value,selection:sm.select('#email','all')};`);
      check(name+'.fields.numberAppend',r.value==='12345' && r.append.typed===1 && r.invalid.typed===0 && r.events.join()==='12345',r);
      check(name+'.fields.noRange',r.selection.reason==='selection-unsupported',r);
      const isolated = await run(`
        const email=sm.find('#email'), num=sm.find('#number');
        email.value=''; num.value='';
        const a=await sm.type('test@example.org',{into:email}), b=await sm.type('54',{into:num});
        return {email:email.value,number:num.value,bothComplete:a.complete&&b.complete};`, 'USER_SCRIPT');
      check(name+'.fields.isolated',isolated.bothComplete && isolated.email==='test@example.org' && isolated.number==='54',isolated);
    });
    await group('snapshot', async () => {
      // Return the whole tree through the RPC encoder as well as counting it inside the document.
      const tree = await run("return sm.snapshot('#dashboard');");
      const links = JSON.stringify(tree).match(/"role":"link"/g)?.length || 0;
      check(name+'.snapshot.roundTrip', links===8 && !tree.truncated, { links, truncated: !!tree.truncated });
      const r=await run(`
        function count(n){return Number(n.role==='link')+(n.children||[]).reduce((a,b)=>a+count(b),0)}
        const dash=sm.snapshot('#dashboard'), tiny=sm.snapshot('#dashboard',{max:3});
        return {deep:count(dash),shallow:count(sm.snapshot('#dashboard',{depth:2})),whole:count(sm.snapshot()),small:count(tiny),
          truncated:!!tiny.truncated,shadow:sm.nameOf(sm.find('#inner')),submit:sm.nameOf(sm.find('#apply'))};`);
      check(name+'.snapshot.dashboard',r.deep===8 && r.whole===8,r);
      check(name+'.snapshot.limits',r.shallow===0 && r.small<=3 && r.truncated,r);
      check(name+'.snapshot.names',r.shadow==='Open settings' && r.submit==='Apply',r);
    });
    await group('claims', async () => {
      const mine='thread-00000001', other='thread-00000002';
      await withProxy(async send => {
        const s=await send(mine,'connection'), claimed=await send(mine,'claim',target);
        check(name+'.claims.identity',s.client.id===clientIdentity({CODEX_THREAD_ID:mine}).id && claimed.claim.mine,s.client.label);
      });
      await withProxy(async send => {
        const [s,t]=await Promise.all([send(mine,'status'),send(other,'status')]);
        check(name+'.claims.distinct',s.client.id!==t.client.id,[s.client.label,t.client.label]);
        const params={...target,code:'return 42'};
        const denied=await send(other,'evaluate',params), allowed=await send(mine,'evaluate',params);
        const released=await send(mine,'claim',{...target,release:true});
        check(name+'.claims.reconnect',allowed.results?.[0]?.result===42 && denied.error?.code==='TAB_CLAIMED' && released.released,
          {allowed:allowed.ok,denied:denied.error?.code,released:released.released});
      });
    });
    await group('popup', async () => {
      // Use the real popup in an extension tab. Make the fixture active so it sees the same tab as the toolbar.
      const api = name === 'chrome' ? 'chrome' : 'browser';
      /** @param {string} needle Expected popup text. @returns {Promise<string>} Actual line or last observation. */
      const line = needle => browser.evaluate(browser.control, `(async()=>{
        const label=()=>document.querySelector('.popup-execution')?.textContent||document.querySelector('#popup-error')?.textContent||'';
        await ${api}.tabs.update(${tabId},{active:true});
        const end=Date.now()+9000;
        while(Date.now()<end && !label().includes(${JSON.stringify(needle)}))await new Promise(r=>setTimeout(r,150));
        return label();
      })()`);
      /** @param {string} v Version. @returns {string} Script matching only this private test route. */
      const source = v => ['// ==UserScript==','// @name Receipt test '+name,'// @namespace ux-fixture',
        '// @version '+v,'// @match http://127.0.0.1/ux-'+name,'// @grant none','// @run-at document-end',
        '// ==/UserScript==','document.documentElement.dataset.ux='+JSON.stringify(v)].join('\n');
      const {script} = await call('scripts.create',{source:source('1.0')});
      await env.settle();
      /** @param {string} v Version. @returns {Promise<object>} Navigation result after the new script actually ran. */
      const reload = v => call('browser.navigate',{...target,reload:true,waitUntil:{selector:'html[data-ux="'+v+'"]'}});
      await reload('1.0');
      const initial=await line('Initialization completed');
      check(name+'.popup.initial',initial.includes('v1.0') && initial.includes('Initialization completed'),initial);
      await call('scripts.update',{id:script.id,expectedRevision:script.revision,source:source('2.0')});
      await env.settle();
      const stale=await line('Reload needed');
      check(name+'.popup.stale',stale.includes('Reload needed') && stale.includes('v1.0') && stale.includes('v2.0') &&
        !stale.includes('completed') && await run('return document.documentElement.dataset.ux;')==='1.0',stale);
      await reload('2.0');
      const live=await line('Initialization completed');
      check(name+'.popup.reloaded',live.includes('v2.0') && live.includes('Initialization completed') && !live.includes('Reload needed'),live);
    });
  }
} catch (error) { report.errors.push(String(error.stack || error)); console.error(error); }
finally {
  if (env) {
    report.cleanup = (await env.close()).pass;
    await writeFile(join(env.run,'ux.json'), JSON.stringify(report,null,2));
  }
  const checks=Object.values(report.checks), passed=checks.filter(c=>c.pass).length;
  console.log('Passed '+passed+'/'+checks.length+', cleanup '+report.cleanup+', errors '+report.errors.length);
  process.exitCode = report.cleanup && !report.errors.length && checks.length && passed===checks.length ? 0 : 1;
}
