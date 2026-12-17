/** Per-tab toolbar counts for registered, enabled userscripts matching the page. */
import { urlMatches } from './metadata.js';
import { extensionApi } from './platform.js';

/** Count scripts once each, using the same scope guard as their execution wrapper.
 * @param {object[]} records Registered records. @param {string} address Current top-page URL.
 * @returns {number} Enabled scripts on a supported page; zero for restricted Chrome pages.
 */
export function countForUrl(records, address) {
  let url;
  try { url = new URL(address); } catch { return 0; }
  // Chrome forbids extension injection into its store even though these are ordinary HTTPS URLs.
  if (url.hostname === 'chromewebstore.google.com' || (url.hostname === 'chrome.google.com' && /^\/webstore(?:\/|$)/.test(url.pathname))) return 0;
  return records.filter(record => record.enabled && !record.deletedAt && urlMatches(record.metadata, address)).length;
}

/** Refresh only on browser/library events; no polling, history, or page-side messaging. */
export class ScriptBadge {
  /** Initialize an event-driven refresh queue.
   * @param {object} options Dependencies.
   * @param {Function} options.snapshot Returns committed records intersected with actual registrations.
   * @param {object} [options.api=chrome] Chrome namespace.
   * @param {Function} [options.onError] Diagnostic callback, never receives tab URLs.
   */
  constructor({ snapshot, api = extensionApi, onError = () => {} }) {
    this.snapshot = snapshot; this.api = api; this.onError = onError;
    this.pending = new Set(); this.all = false; this.running = false; this.started = false;
  }

  /** Register listeners synchronously so MV3 can wake the worker, then rebuild badges.
   * @returns {void} Asynchronous work is handled by the refresh queue.
   */
  start() {
    if (this.started) return;
    this.started = true;
    this.api.tabs.onUpdated.addListener((tabId, change) => {
      if (change.url !== undefined || change.status !== undefined) this.refresh(tabId);
    });
    this.api.tabs.onActivated.addListener(({ tabId }) => this.refresh(tabId));
    this.api.tabs.onRemoved.addListener(tabId => this.pending.delete(tabId));
    this.api.tabs.onCreated?.addListener(tab => this.refresh(tab.id));
    this.api.tabs.onReplaced?.addListener((added, removed) => { this.pending.delete(removed); this.refresh(added); });
    this.refresh();
  }

  /** Coalesce requested refreshes without allowing older asynchronous writes to win.
   * @param {number} [tabId] One tab; omit to refresh every open tab after a library change.
   * @returns {void} Work completes independently; failures are diagnostic only.
   */
  refresh(tabId) {
    if (Number.isInteger(tabId) && tabId >= 0) this.pending.add(tabId); else this.all = true;
    if (this.running) return;
    this.running = true;
    queueMicrotask(() => { void this.drain(); });
  }

  /** Drain queued generations in order; re-read URLs after waiting for committed registrations.
   * @returns {Promise<void>} Badge writes completed; any events during awaits get another pass.
   */
  async drain() {
    try {
      while (this.all || this.pending.size) {
        const all = this.all, ids = [...this.pending]; this.all = false; this.pending.clear();
        let records;
        try { records = await this.snapshot(); } catch { records = []; }
        const tabs = all ? await this.api.tabs.query({}) : (await Promise.all(ids.map(id => this.api.tabs.get(id).catch(() => null)))).filter(Boolean);
        let fileAccess = false;
        if (tabs.some(tab => tab.url?.startsWith('file:'))) fileAccess = await this.api.extension.isAllowedFileSchemeAccess();
        await Promise.all(tabs.map(async tab => {
          if (!Number.isInteger(tab.id) || tab.id < 0) return;
          const count = tab.url?.startsWith('file:') && !fileAccess ? 0 : countForUrl(records, tab.url);
          try {
            await Promise.all([
              this.api.action.setBadgeBackgroundColor({ tabId: tab.id, color: '#30363d' }),
              this.api.action.setBadgeTextColor?.({ tabId: tab.id, color: '#ffffff' }),
              this.api.action.setBadgeText({ tabId: tab.id, text: count ? String(count) : '' }),
              this.api.action.setTitle({ tabId: tab.id, title: count ? `ScriptMCP — ${count} enabled script${count === 1 ? '' : 's'} on this page` : 'ScriptMCP' })
            ]);
          } catch { /* The owner can close a tab while its update is in flight. */ }
        }));
      }
    } catch (error) { this.onError(error); }
    finally {
      this.running = false;
      if (this.all || this.pending.size) this.refresh();
    }
  }
}
