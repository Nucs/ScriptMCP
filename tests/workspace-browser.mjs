/** Run the default dashboard through two real, disposable browser profiles and one private host. */
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { startParity } from './parity-support.mjs';
import { delay, poll } from './browser-support.mjs';

const fixture = (name, site, i) => ({
  source: [
    '// ==UserScript==',
    '// @name ' + name,
    '// @namespace workspace-test',
    '// @match https://' + site + '/*',
    '// @version 1.' + i + '.0',
    '// @grant none',
    '// ==/UserScript==',
    'void 0;',
    '',
  ].join('\n'),
  enabled: i !== 3,
  values: {},
});
let env,
  checks = 0;

async function verify(b, other) {
  const t = b.dashboard;
  const read = (expr) => b.evaluate(t, expr);
  const wait = (expr, label) => poll(() => read(expr), Boolean, 16000, b.name + ' ' + label);
  const idle = () => wait('!document.getElementById("refresh-library").disabled', 'idle');
  const click = async (sel) => {
    await wait('!!document.querySelector(' + JSON.stringify(sel) + ')?.offsetWidth', 'visible ' + sel);
    await b.click(t, sel);
    await delay(95);
    await idle();
  };
  const nav = async (id) => click('#rail [data-page="' + id + '"]');
  const pref = (key) => click('.settings-tabs [data-page="settings/' + key + '"]');
  const check = async (name, expr) => {
    await wait(expr, name);
    checks++;
    console.log('PASS ' + b.name + '.' + name);
  };
  const snap = (name) => b.screenshot(t, join(env.run, b.name + '-' + name + '.png'));
  if (b.name === 'chrome') await b.raw.cdp.send('Page.bringToFront', {}, t.sessionId);
  await b.setViewport(t, 1440, 930);
  await b.reload(t);
  await check(
    'library',
    'document.body.dataset.view==="scripts"&&document.querySelectorAll("#grid tr").length===9',
  );
  await check('noGrouping', '!document.querySelector("#rail").innerText.match(/collections/i)');
  await check('sync', 'document.querySelector("#host-summary").innerText.includes("2 profiles")');
  await snap('scripts');
  await b.type(t, '#query', 'github.com');
  await check('domainSearch', 'document.querySelectorAll("#grid tr").length===2');
  await click('#by-name');
  const first = await read('document.querySelector("#grid tr").dataset.record');
  const get = async (id) => (await other.manage('scripts.get', { id })).script;
  const record = await get(first);
  await click('#grid tr .rowname');
  await check('drawer', 'document.querySelector("#dialog").open');
  await click('#dialog .btn-primary');
  await check(
    'readOnly',
    'document.body.dataset.view==="editor"&&document.querySelector("#source-editor .cm-content").contentEditable==="false"',
  );
  await click('#edit-code');
  await click('#back-list');
  await check(
    'pristineReturn',
    'document.querySelector("#query").value==="github.com"&&!document.querySelector("#grid .dirty")',
  );
  await click('#grid [data-action=edit]');
  await check('directEdit', 'document.querySelector("#source-editor .cm-content").isContentEditable');
  await b.click(t, '#source-editor .cm-content');
  await b.shortcut(t, 'a');
  const modified = record.source + '// ' + b.name + ' change\n';
  await b.type(t, '#source-editor .cm-content', modified);
  await check('dirty', '!document.querySelector("#save-editor").disabled');
  await click('#back-list');
  await check('draftBadge', '!!document.querySelector("#grid .dirty")');
  await click('#grid .sw');
  await check('canToggleAgain', '!document.querySelector("#grid .sw").disabled');
  await env.settle();
  assert.equal((await get(first)).enabled, !record.enabled, 'second profile observes toggle');
  await nav('editor');
  await check(
    'dirtySurvivesSwitch',
    'document.querySelector("#source-editor .cm-content").textContent.includes("' + b.name + ' change")',
  );
  await click('#save-editor');
  await env.settle();
  assert.equal((await get(first)).source, modified, 'saved exact source');
  checks++;
  await click('#editor-history');
  await check('history', '!!document.querySelector("#history-list button")');
  await click('#history-close');
  await click('#back-list');
  await click('#clear-query');
  await click('#grid .check');
  await click('[data-batch=Trash]');
  await env.settle();
  await check('trash', 'document.querySelectorAll("#grid tr").length===8');
  await click('#alerts .btn');
  await env.settle();
  await check('undo', 'document.querySelectorAll("#grid tr").length===9');
  await nav('settings');
  await snap('settings');
  await click('[data-theme-value=graphite]');
  await click('[data-density=compact]');
  await click('#pref-large');
  await pref('editor');
  await click('#larger');
  await b.reload(t);
  await check(
    'preferences',
    'document.body.classList.contains("big")&&document.body.dataset.theme==="graphite"&&document.querySelector("#font-size").textContent==="15 px"',
  );
  await pref('backups');
  await click('#save-snapshot');
  await check('snapshot', '!!document.querySelector("#snapshots .btn")');
  await nav('scripts');
  await click('#grid .sw');
  await env.settle();
  await nav('settings');
  await pref('backups');
  await click('#snapshots .btn');
  await check(
    'snapshotReview',
    '[...document.querySelectorAll(".backup-row input")].filter(el=>!el.disabled).length===1&&document.getElementById("backup-apply").disabled',
  );
  await click('#backup-cancel');
  await pref('native');
  await check('policyAvailable', '!document.querySelector("#input-enabled").disabled');
  await click('#input-enabled');
  assert.equal(
    (await other.manage('host.inputStatus')).settings.enabled,
    true,
    'permission applies across profiles',
  );
  await click('#input-touch');
  assert.equal((await other.manage('host.inputStatus')).settings.touch, true);
  await click('#test-input');
  await check(
    'checkOnly',
    'document.querySelector("#permissionResult").textContent.includes("No input was sent")',
  );
  await click('#stop-input');
  await check(
    'globalStop',
    'document.querySelector("#input-enabled").getAttribute("aria-checked")==="false"',
  );
  assert.equal((await other.manage('host.inputStatus')).settings.enabled, false);
  await click('#quick-mcp');
  await check(
    'mcpOff',
    'document.querySelector("#header-mcp").textContent==="MCP off"&&document.querySelector("#input-enabled").disabled',
  );
  await pref('access');
  await click('#access-switch');
  await check('mcpOn', 'document.querySelector("#header-mcp").textContent==="MCP on"');
  await nav('connections');
  await check('profiles', 'document.querySelectorAll("#profiles .devicepanel").length===2');
  await click('#sync-here');
  await env.settle();
  await nav('activity');
  await check('activity', '!document.getElementById("activity-page").hidden');
  await nav('scripts');
  // Desktop Firefox sets a minimum outer window width of 500px.
  for (const width of b.name === 'firefox' ? [1024, 768, 500] : [1024, 768, 390, 320]) {
    await b.setViewport(t, width, 775);
    await delay(100);
    await check(
      'layout' + width,
      `(()=>{
    const q=s=>document.querySelector(s),r=s=>q(s).getBoundingClientRect();
    return q("#surface").scrollWidth<=q("#surface").clientWidth+1&&r("#grid [data-action=more]").right<=r(".table-shell").right&&r("#bar .barright").right<=innerWidth;
   })()`,
    );
  }
  await snap('narrow');
  await click('#grid [data-action=more]');
  await click('#pop button');
  await check(
    'narrowDialog',
    'document.getElementById("dialog").open&&document.getElementById("dialog").getBoundingClientRect().right<=innerWidth',
  );
  await click('#dialog .iconbtn');
  await click('#expand-rail');
  await nav('settings');
  await check(
    'narrowSettings',
    'document.getElementById("surface").scrollWidth<=document.getElementById("surface").clientWidth+1',
  );
}

try {
  env = await startParity();
  console.log('RUN ' + env.run);
  const examples = [
    ['GitHub Focus Mode', 'github.com'],
    ['YouTube Pop Out', 'youtube.com'],
    ['Reddit Reader', 'reddit.com'],
    ['Gmail Quick Actions', 'mail.google.com'],
    ['Keyboard navigation for pull requests', 'github.com'],
    ['Quiet video', 'example.com'],
    ['Calendar Week Numbers', 'calendar.google.com'],
    ['Stack Overflow Copy Code', 'stackoverflow.com'],
    ['Daily Notes', 'example.net'],
  ];
  const scripts = examples.map(([name, site], i) => fixture(name, site, i));
  await env.browsers[0].manage('scripts.import', {
    backup: { format: 'scriptmcp-backup', version: 1, scripts },
  });
  await env.settle();
  for (const b of env.browsers) {
    try {
      await verify(
        b,
        env.browsers.find((v) => v !== b),
      );
    } catch (error) {
      await b.screenshot(b.dashboard, join(env.run, b.name + '-failed.png')).catch(() => {});
      console.error(
        await b
          .evaluate(
            b.dashboard,
            '[document.body.dataset.view,document.querySelector("#notice").textContent,document.querySelector("#policy-status").textContent]',
          )
          .catch(() => []),
      );
      throw error;
    }
    const input = await b.manage('host.inputStatus');
    await b.manage('host.setInput', {
      revision: input.revision,
      settings: { enabled: false, keyboard: true, mouse: true, touch: false, confirm: true },
    });
  }
  console.log('Passed ' + checks + ' workspace checks.');
} finally {
  if (env) assert((await env.close()).pass, 'isolated browser cleanup');
}
