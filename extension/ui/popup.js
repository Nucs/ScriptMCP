/** ScriptMCP toolbar popup. Reads status and opens normal extension/browser pages; never runs user source. */
import { urlMatches } from '../lib/metadata.js';
import { tabExecution } from '../lib/tab-execution.js';
import { extensionApi as chrome, isFirefox, requestUserScriptsPermission } from '../lib/platform.js';

/** Find a required element. @param {string} id Element ID. @returns {HTMLElement} Element. @throws {Error} If the UI is incomplete. */
function ui(id) {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing interface element: ${id}`);
  return node;
}

/** Display a text-only popup error. @param {unknown} error Failure. @returns {void} */
function showError(error) {
  ui('popup-error').textContent = error?.message || String(error);
  ui('popup-error').hidden = false;
}

/** Open the dashboard, optionally at its connection section. @param {boolean} pairing Whether to focus pairing. @returns {Promise<void>} Tab opened. @throws {Error} If Chrome rejects tab creation. */
async function openDashboard(pairing = false) {
  await chrome.tabs.create({ url: chrome.runtime.getURL(`ui/dashboard.html${pairing ? '#connection' : ''}`) });
  window.close();
}

/** Request Firefox's optional execution permission from the click, or open Chrome's details. @returns {Promise<void>} Setup requested. @throws {Error} Permission/engine failure. */
async function openSettings() {
  if (isFirefox) {
    if (!await requestUserScriptsPermission()) throw new Error('User scripts permission was not granted. You can enable it here when ready.');
    await manage('engine.reconcile');
    await refreshStatus();
    return;
  }
  await chrome.tabs.create({ url: `chrome://extensions/?id=${chrome.runtime.id}` });
  window.close();
}

let currentEnabled = false, changing = false, statusError = false, siteChanging = false, siteSignature = '', siteRequest = 0;

/** Send an own-extension management action, preserving its truthful failure. @param {string} action Action. @param {object} [params] Parameters. @returns {Promise<object>} Result. @throws {Error} Worker/host failure. */
async function manage(action, params = {}) {
  const response = await chrome.runtime.sendMessage({ type: 'scriptmcp:manage', action, params });
  if (!response?.ok) throw new Error(response?.error?.message || 'ScriptMCP could not complete this action.');
  return response.result;
}

/**
 * Show which session claimed this tab (0.10.0 tab claims), so the owner sees why a session may not touch it.
 * @param {object|undefined} claim {owner, label, expiresAt} from the host, or undefined when the tab is free.
 * @returns {void}
 */
function showClaim(claim) {
  const line = ui('popup-site-claim');
  if (!claim) { line.hidden = true; line.textContent = ''; return; }
  const until = new Date(claim.expiresAt), time = Number.isNaN(until.getTime()) ? '' : ` · until ${String(until.getHours()).padStart(2, '0')}:${String(until.getMinutes()).padStart(2, '0')}`;
  line.textContent = `Claimed by ${claim.owner}${claim.label ? ' · ' + claim.label : ''}${time}`; line.title = line.textContent; line.hidden = false;
}

/** Observe the active page's scripts, live commands and latest initialization outcome. @returns {Promise<void>} Refreshed compact controls. @throws {Error} Browser/management failure. */
async function refreshTab() {
  if (siteChanging) return;
  const request = ++siteRequest;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (request !== siteRequest) return;
  if (!Number.isInteger(tab?.id) || !/^(https?|file):/.test(tab.url || '')) {
    if (siteSignature !== 'no-page') { siteSignature = 'no-page'; ui('popup-site-scripts').replaceChildren(); }
    ui('popup-site-empty').hidden = false; ui('popup-site-empty').textContent = 'Open a website to see its scripts and commands.'; return;
  }
  const [library, menus, execution, state] = await Promise.all([manage('scripts.list'), manage('menus.list', { tabId: tab.id }), manage('executions.list', { tabId: tab.id, limit: 500 }), manage('status')]);
  // A navigation may finish during a slow library scan. Never fall back to a receipt from an earlier document.
  const top = await chrome.webNavigation.getFrame({ tabId: tab.id, frameId: 0 }).catch(() => null);
  if (request !== siteRequest || siteChanging) return;
  showClaim((state.bridge?.claims || []).find(claim => claim.tabId === tab.id));
  const matching = library.scripts.filter(script => urlMatches(script, tab.url));
  // Frame commands still belong to this tab even when the top page's URL differs.
  for (const command of menus.commands) if (!matching.some(script => script.id === command.scriptId)) {
    const script = library.scripts.find(item => item.id === command.scriptId); if (script) matching.push(script);
  }
  const rows = matching.map(script => ({ script, commands: menus.commands.filter(item => item.scriptId === script.id),
    execution: tabExecution(script, execution.entries, tab.id, top?.documentId) }));
  const signature = JSON.stringify({ tabId: tab.id, rows });
  ui('popup-site-empty').hidden = rows.length > 0; ui('popup-site-empty').textContent = 'No scripts match this page.';
  if (signature === siteSignature) return;
  siteSignature = signature;
  const oldFocus = document.activeElement?.dataset.focusKey;
  const content = rows.map(({ script, commands, execution: outcome }) => {
    const row = document.createElement('div'); row.className = 'popup-site-script';
    const label = document.createElement('label'); label.className = 'popup-site-label';
    const toggle = document.createElement('input'); toggle.type = 'checkbox'; toggle.checked = script.enabled; toggle.dataset.focusKey = 'toggle-' + script.id;
    toggle.setAttribute('aria-label', `${script.enabled ? 'Disable' : 'Enable'} ${script.name}`);
    toggle.addEventListener('change', async () => {
      const enabled = toggle.checked; siteChanging = true; siteRequest++; toggle.disabled = true; ui('popup-error').hidden = true;
      try { await manage('scripts.toggle', { id: script.id, enabled, expectedRevision: script.revision }); }
      catch (error) { showError(error); }
      finally { siteChanging = false; siteSignature = ''; await refreshTab().catch(showError); }
    });
    const name = document.createElement('span'); name.className = 'popup-site-name'; name.textContent = script.name; name.title = script.name;
    label.append(toggle, name); row.append(label);
    const status = document.createElement('p'); status.className = 'popup-execution';
    if (outcome.tone) status.classList.add(outcome.tone);
    status.textContent = outcome.text;
    row.append(status);
    for (const command of commands) {
      const button = document.createElement('button'); button.type = 'button'; button.className = 'btn btn-sm popup-menu-command';
      button.textContent = command.name; button.title = command.title || command.name; button.dataset.focusKey = 'menu-' + command.commandId;
      if (command.accessKey) button.accessKey = command.accessKey;
      button.addEventListener('click', async () => {
        button.disabled = true; ui('popup-error').hidden = true;
        try { const result = await manage('menus.invoke', { tabId: tab.id, commandId: command.commandId }); if (result.autoClose) window.close(); }
        catch (error) { showError(error); }
        finally { button.disabled = false; }
      });
      row.append(button);
    }
    return row;
  });
  ui('popup-site-scripts').replaceChildren(...content);
  if (oldFocus) [...ui('popup-site-scripts').querySelectorAll('[data-focus-key]')].find(node => node.dataset.focusKey === oldFocus)?.focus({ preventScroll: true });
}

/** Refresh the shared host state without guessing success from a click. @returns {Promise<void>} Current status displayed. */
let inputRequest = null;
async function refreshInput(bridge) {
  const policy = bridge?.connected && bridge?.features?.includes('input-policy') ? await manage('host.inputStatus') : null;
  ui('panic').hidden = !policy?.settings.enabled;
  const request = policy?.pending;
  if (inputRequest?.id !== request?.id) {
    inputRequest = request;
    ui('prompt-summary').textContent = request ? [request.action, request.origin, 'Tab ' + request.tabId, request.target].join(' · ') : '';
    ui('approve-input').disabled = ui('deny-input').disabled = !request;
  }
  ui('input-prompt').hidden = !request;
}

async function refreshStatus() {
  try {
    const response = await chrome.runtime.sendMessage({ type: 'scriptmcp:manage', action: 'status', params: {} });
    if (!response?.ok) throw new Error(response?.error?.message || 'The extension did not respond. Open the library to try again.');
    if (statusError) { ui('popup-error').hidden = true; statusError = false; }
    const status = response.result;
    ui('popup-version').textContent = status.version ? `v${status.version}` : '';
    ui('popup-count').textContent = String(status.count ?? 0);
    ui('popup-count-label').textContent = status.count === 1 ? 'script' : 'scripts';
    const engine = status.engine || {};
    ui('popup-engine').textContent = engine.available && engine.synchronized ? 'Engine ready' : engine.available && !engine.error ? 'Synchronizing…' : engine.available ? 'Needs attention' : 'Setup needed';
    ui('popup-open-settings').hidden = Boolean(engine.available);
    const connected = Boolean(status.bridge?.connected);
    await refreshInput(status.bridge).catch(()=>{ ui('input-prompt').hidden = true; });
    currentEnabled = status.bridge?.enabled === true;
    ui('popup-dot').classList.toggle('is-good', connected);
    ui('popup-bridge').textContent = connected ? 'Shared host connected' : 'Waiting for local host';
    ui('popup-mcp-toggle').disabled = changing || !connected;
    ui('popup-mcp-toggle').setAttribute('aria-checked', String(currentEnabled));
    ui('popup-mcp-state').textContent = connected ? currentEnabled ? 'On' : 'Off' : 'Host unavailable';
  } catch (error) {
    statusError = true;
    ui('popup-engine').textContent = 'Status unavailable';
    ui('popup-bridge').textContent = 'Connection status unavailable';
    ui('popup-mcp-toggle').disabled = true;
    showError(error);
  }
}

/** Bind toolbar controls, then keep the persistent shared switch up to date. @returns {Promise<void>} Popup initialized. */
async function initialize() {
  ui('popup-open-settings').textContent = isFirefox ? 'Enable user scripts in Firefox' : 'Enable user scripts in Chrome';
  ui('popup-open-dashboard').addEventListener('click', () => openDashboard().catch(showError));
  ui('popup-open-connection').addEventListener('click', () => openDashboard(true).catch(showError));
  ui('popup-open-settings').addEventListener('click', () => openSettings().catch(showError));
  ui('popup-mcp-toggle').addEventListener('click', async () => {
    if (changing) return;
    changing = true; ui('popup-mcp-toggle').disabled = true; ui('popup-error').hidden = true;
    try {
      const response = await chrome.runtime.sendMessage({ type: 'scriptmcp:manage', action: 'bridge.setEnabled', params: { enabled: !currentEnabled } });
      if (!response?.ok) throw new Error(response?.error?.message || 'Could not change MCP access.');
    } catch (error) { showError(error); }
    finally { changing = false; await refreshStatus(); }
  });
  ui('panic').onclick = async () => {
    try { await manage('host.stopInput'); await refreshStatus(); } catch (error) { showError(error); }
  };
  for (const allow of [true,false]) {
    const control = ui(allow?'approve-input':'deny-input');
    let pointerId;
    control.onpointerdown = () => {pointerId=inputRequest?.id;};
    control.onclick = async event => {
      if (!event.isTrusted || !inputRequest || (event.detail && pointerId !== inputRequest.id)) return;
      ui('approve-input').disabled = ui('deny-input').disabled = true;
      try {
        await manage('host.decideInput',{id:inputRequest.id,allow});
        if(allow)window.close();
        else await refreshStatus();
      } catch (error) { showError(error); await refreshStatus(); }
    };
  }
  await refreshStatus();
  await refreshTab().catch(showError);
  setInterval(() => { if (!changing) refreshStatus(); if (!siteChanging) refreshTab().catch(showError); }, 2000);
}

initialize();
