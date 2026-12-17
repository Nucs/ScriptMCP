/** Dashboard regression suite. Both profiles, native registration, host and files are disposable.
 * Run npm run test:dashboard-browser after building. Screenshots and checks stay in the private run.
 */
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { startParity } from './parity-support.mjs';
import { delay, poll } from './browser-support.mjs';

const report = { checks:{}, errors:[] };
const fixture = (name, rule) => ({
  source:['// ==UserScript==', '// @name '+name, '// @namespace dashboard-review', '// @grant none',
    '// @'+rule, '// ==/UserScript==', 'void 1;', ''].join('\n'), enabled:false, values:{}
});
let env;

/** Confirm only the owned restore dialog through each test browser. */
async function restore(b) {
  const tab = b.dashboard;
  if (b.name === 'firefox') {
    await b.click(tab, '#backup-apply');
    await b.acceptDialog(tab);
    return;
  }
  let answered = false;
  const stop = b.raw.cdp.subscribe(msg => {
    if (msg.sessionId === tab.sessionId && msg.method === 'Page.javascriptDialogOpening' &&
        msg.params.message.startsWith('Restore ')) {
      b.raw.cdp.send('Page.handleJavaScriptDialog', {accept:true},tab.sessionId).then(() => { answered = true; });
    }
  });
  try {
    await b.click(tab,'#backup-apply');
    await poll(() => answered, Boolean, 5000, 'restore confirmation');
  } finally { stop(); }
}

/** Exercise one browser and independently verify effects in the other profile. */
async function verify(b, other) {
  const tab = b.dashboard;
  const read = expression => b.evaluate(tab, expression);
  const wait = (expression,label) => poll(() => read(expression),Boolean,18000,b.name+' '+label);
  const idle = () => wait('!document.querySelector("#refresh-library").disabled','dashboard idle');
  const click = async selector => { await b.click(tab,selector); await idle(); };
  const capture = key => b.screenshot(tab,join(env.run,b.name+'-'+key+'.png'));
  const check = (name,ok,detail) => {
    report.checks[b.name+'.'+name] = {pass:!!ok,detail};
    console.log((ok?'PASS ':'FAIL ')+b.name+'.'+name+' '+JSON.stringify(detail??''));
  };
  async function key(name) {
    if (b.name === 'chrome') return b.raw.key(tab,name);
    const value = {Enter:'\uE007',Escape:'\uE00C',ArrowLeft:'\uE012',ArrowRight:'\uE014'}[name];
    await b.raw.select(tab);
    await b.raw.command('POST','/actions',{actions:[{type:'key',id:'dashboard-keys',actions:[{type:'keyDown',value},{type:'keyUp',value}]}]});
    await b.raw.command('DELETE','/actions');
  }
  async function choose(backup) {
    // Only the file picker is substituted. Use the real input change handler, preview and confirmations.
    await read('(()=>{const data=new DataTransfer();data.items.add(new File(['+JSON.stringify(JSON.stringify(backup))+
      '],"sample.json",{type:"application/json"}));const input=document.querySelector("#backup-file-input");input.files=data.files;input.dispatchEvent(new Event("change"));return true})()');
    await wait('document.querySelector("#backup-review").open && !document.querySelector("#backup-cancel").disabled','backup review');
  }
  const active = () => read('document.querySelector("#selected-name").textContent');
  const width = () => read('document.querySelector(".library").getBoundingClientRect().width');
  const height = () => read('document.querySelector("#source-editor .cm-scroller").clientHeight');
  if (b.name === 'chrome') await b.raw.cdp.send('Page.bringToFront',{},tab.sessionId);
  await b.setViewport(tab,1280,720);
  // These checks exercise the keyboard-resizable file list in Split view.
  await wait("document.body.dataset.view === 'scripts'",'default library');
  await idle();
  const pendingWidth = await read('Number(document.querySelector("#library-resize").getAttribute("aria-valuenow"))');
  const savedWidth = await read('Number(localStorage.getItem("scriptmcp-list-width")) || 396');
  check('hiddenSplitPreservesWidth',pendingWidth===savedWidth,[pendingWidth,savedWidth]);
  await click('#split-view');
  await wait("document.body.dataset.view === 'split'",'split editor');
  await b.reload(tab); await wait('document.querySelectorAll("[data-script-id]").length >= 4','library'); await idle();
  const sizes = await read(`(()=>{
    const q=s=>document.querySelector(s);
    return {status:parseFloat(getComputedStyle(q('.script-badge')).fontSize),
      toggle:q('.script-badge').offsetHeight,checkbox:q('#script-enabled').offsetWidth,
      label:q('.script-enabled-control label').offsetHeight,
      clipped:[...document.querySelectorAll('.script-item-name')].filter(n=>n.scrollWidth>n.clientWidth+1).length};
  })()`);
  check('readableControls',sizes.status>=12 && sizes.toggle>=28 && sizes.checkbox>=18 && sizes.label>=28,sizes);
  check('namesFit',sizes.clipped===0,sizes.clipped);
  const initial = await width();
  await click('#library-resize'); await key('ArrowLeft');
  const resized = await width(); await b.reload(tab); await wait('document.querySelectorAll("[data-script-id]").length >= 4','remembered library'); await idle();
  check('resizePersists',resized===initial-24 && await width()===resized,[initial,resized,await width()]);
  await click('#library-resize'); await key('ArrowRight');
  const editorHeight = await height();
  await click('#settings-link'); await click('#activity > summary');
  check('settingsKeepsEditor',editorHeight>300 && await height()===editorHeight && await read('document.querySelector("#connection").matches(":modal")'),[editorHeight,await height()]);
  await click('#mcp-toggle');
  await wait('document.querySelector("#mcp-state").textContent==="Off"','off');
  await click('#mcp-toggle');
  await wait('document.querySelector("#mcp-state").textContent==="On"','on');
  await other.manage('bridge.setEnabled',{enabled:false});
  await wait('document.querySelector("#mcp-state").textContent==="Off"','peer access change');
  check('oneAccessState',!env.host.status().enabled && await read('document.querySelector("#header-mcp").textContent==="MCP off" && !document.body.innerText.includes("MCP access is on")'));
  await capture('off'); await key('Escape');
  check('escapeCloses',await read('!document.querySelector("#connection").open'));
  await b.reload(tab); await wait('document.querySelector("#header-mcp").textContent==="MCP off"','off on fresh page');
  check('offOnFreshPage',await read('document.querySelector("#header-mcp").offsetWidth>0'));
  await other.manage('bridge.setEnabled',{enabled:true});
  await click('#refresh-library');
  await b.type(tab,'#script-search','github.com');
  check('siteSearch',await read('document.querySelectorAll("[data-script-id]").length===3 && document.querySelector("#search-results").innerText.startsWith("3 of")'));
  await key('Enter'); await idle();
  check('enterOpensFirst',await active()==='Compact repository sidebar.js',await active());
  await click('#script-search');await b.shortcut(tab,'a');await b.type(tab,'#script-search','xyz-no-match');
  check('emptyNearSearch',await read('!document.querySelector("#list-empty").hidden && document.querySelector("#list-empty").getBoundingClientRect().top<280'));
  await b.reload(tab);await wait('document.querySelectorAll("[data-script-id]").length >= 4','search reset');await idle();
  if (b.name === 'chrome') {
    await b.setViewport(tab,320,640);
    await b.type(tab,'#script-search','Keyboard navigation');
    await key('Enter'); await idle();
    check('tinyWindowShowsSelectedFilename',await read(`(()=>{
      const title=document.querySelector('#selected-name');
      return title.textContent==='Keyboard navigation for pull requests.js' &&
        title.scrollWidth<=title.clientWidth+1 && title.scrollHeight<=title.clientHeight+1 &&
        document.documentElement.scrollWidth<=innerWidth;
    })()`));
    await capture('long-name');
    await b.setViewport(tab,1280,720);
    await b.reload(tab);await wait('document.querySelectorAll("[data-script-id]").length >= 4','library after tiny viewport');await idle();
  }
  await click('#edit-code');await b.click(tab,'#source-editor .cm-content');await b.shortcut(tab,'a');
  await b.type(tab,'#source-editor .cm-content','// keep this dirty draft');
  const current = await active();
  await read('!!(window.__firstSwitch = document.querySelector("[data-toggle-id]"))');
  const records = (await b.manage('scripts.list')).scripts;
  const toggle = records.find(s=>s.name==='Keyboard navigation for pull requests');
  await read('document.visibilityState');
  await delay(300);
  check('unchangedRefreshKeepsSwitch',await read('window.__firstSwitch===document.querySelector("[data-toggle-id]")'));
  await click('[data-toggle-id="'+toggle.id+'"]');await env.settle();
  check('rowSwitchKeptDraft',(await other.manage('scripts.get',{id:toggle.id})).script.enabled!==toggle.enabled &&
    await active()===current && await read('document.querySelector("#source-editor .cm-content").textContent.includes("keep this dirty draft")'));
  await click('#settings-link');
  const backup = await b.manage('scripts.export');
  const generation = env.host.status().generation;
  await choose(backup);
  check('ownBackupNoOp',await read('document.querySelector("#backup-apply").disabled && [...document.querySelectorAll(".backup-choice .IssueLabel")].every(e=>e.innerText==="Unchanged")') && env.host.status().generation===generation);
  await click('#backup-cancel');
  const change = records.find(s=>s.name==='Compact repository sidebar');
  const target = backup.scripts.find(s=>s.filename===change.filename);
  const original = (await other.manage('scripts.get',{id:change.id})).script;
  const chosen = {...target,source:target.source+'// '+b.name+' saved\n',values:{browser:b.name}};
  const fresh = fixture(b.name+' new file','match https://new.example.org/*');
  const blocked = {...fixture('Different identity','match https://new.example.org/*'),filename:target.filename};
  const skipped = fixture('Not selected','match https://new.example.org/*');
  await choose({...backup,scripts:[chosen,fresh,blocked,skipped]});
  check('replacementsOptIn',await read('!document.querySelector(".backup-choice input").checked && document.querySelectorAll(".backup-choice input:disabled").length===1'));
  await click('.backup-row:nth-child(1) input');await click('.backup-row:nth-child(2) input');
  await capture('preview');
  await restore(b); await idle(); await env.settle();
  const result = (await other.manage('scripts.get',{id:change.id})).script;
  const after = (await other.manage('scripts.list')).scripts;
  check('selectiveRecovery',result.source===chosen.source && result.values.browser===b.name &&
    result.valuesRevision===original.valuesRevision+1 && result.revision===original.revision+1 &&
    after.some(s=>s.name===b.name+' new file') && !after.some(s=>s.name==='Not selected') && env.host.status().generation===generation+1,
    await read('document.querySelector("#backup-error").textContent'));
  await click('#settings-close');
  check('settingsKeptDraft',await read('document.querySelector("#source-editor .cm-content").textContent.includes("keep this dirty draft")'));
  await click('#refresh-library');
  const badPath = join(env.home,'scripts','Broken example.js');
  const entry = fixture('Broken example','match https://broken.example.org/*');
  await writeFile(badPath,entry.source+'const wrong = ;');
  await poll(()=>env.host.status().errors,items=>items.some(e=>e.path==='Broken example.js'),15000,'invalid file');
  await wait('!document.querySelector("#library-issues").hidden','visible issues');
  check('errorReplacesRefreshNotice',await read('!document.body.innerText.includes("Library refreshed")'));
  await click('#refresh-library');
  check('problemVisible',await read('document.querySelector("#issue-summary").innerText.includes("Broken example.js") && !document.body.innerText.includes("Library refreshed")'));
  await click('#review-issues');
  check('actionableError',await read('document.querySelector("#host-error").innerText.includes("Unexpected token") && !!document.querySelector("#host-error button")'));
  await capture('problem');await click('#settings-close');
  await writeFile(badPath,entry.source);
  await wait('document.querySelector("#library-issues").hidden && [...document.querySelectorAll(".script-item-name")].some(e=>e.textContent==="Broken example.js")','repair');
  check('repairClearsWarning',!env.host.status().errors.length);
  // Desktop Firefox enforces a minimum 500 px outer width in this harness.
  await b.setViewport(tab,b.name === 'firefox' ? 500 : 390,844);
  await click('#settings-link');
  check('narrowFits',await read('document.documentElement.scrollWidth<=innerWidth && document.querySelector("#connection").getBoundingClientRect().right<=innerWidth && document.querySelector("#header-mcp").offsetWidth>0'));
}

try {
  env = await startParity();
  console.log('RUN '+env.run);
  const scripts = [fixture('Article focus','match https://reader.example.org/*'),
    fixture('Compact repository sidebar','match https://github.com/*'), fixture('Dashboard clean up','include https://github.com/*'),
    fixture('Keyboard navigation for pull requests','match https://github.com/*')];
  await env.browsers[0].manage('scripts.import',{backup:{format:'scriptmcp-backup',version:1,scripts}});
  await env.settle();
  for (const b of env.browsers) {
    try { await verify(b,env.browsers.find(x=>x!==b)); }
    catch (error) {
      console.log('ERROR '+b.name+' '+error.stack);
      report.errors.push(String(error.stack));
      await b.screenshot(b.dashboard,join(env.run,b.name+'-failure.png')).catch(()=>{});
      if (!env.host.status().enabled) await b.manage('bridge.setEnabled',{enabled:true});
    }
  }
} catch (error) { console.log('ERROR '+error.stack); report.errors.push(String(error.stack)); }
finally {
  if (env) {
    report.cleaned = (await env.close()).pass;
    await writeFile(join(env.run,'dashboard.json'),JSON.stringify(report,null,2));
  }
  const all = Object.values(report.checks), passed = all.filter(c=>c.pass).length;
  console.log('Passed '+passed+'/'+all.length+' cleanup='+report.cleaned+' errors='+report.errors.length);
  process.exitCode = all.length && all.length===passed && report.cleaned && !report.errors.length ? 0 : 1;
}
