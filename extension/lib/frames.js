/** Browser-derived scope and best-effort inherited-frame injection where userScripts lacks origin fallback. */
import { urlMatches, globSource } from './metadata.js';
import { extensionApi } from './platform.js';

/** @param {unknown} address URL. @returns {boolean} Whether this is a child URL requiring parent-origin matching. */
export function inheritedUrl(address) { return typeof address === 'string' && /^(about:(blank|srcdoc)(?:[?#]|$)|data:|blob:)/.test(address); }

/** Read same-origin ancestry in the extension's default USER_SCRIPT world, isolated from page globals.
 * Chrome webNavigation omits blob documents; the browser execute result supplies document/frame identity.
 * @returns {object|null} Actual child URL and nearest readable ordinary ancestor, or no verifiable scope.
 */
export function probeBlobParent() {
  try {
    const actual = location.href;
    if (!actual.startsWith('blob:') || self === top) return null;
    const creator = new URL(actual).origin;
    let ancestor = parent;
    for (let depth = 0; depth < 32; depth++) {
      const url = ancestor.location.href;
      if (/^(https?:|file:)/.test(url)) return new URL(url).origin === creator ? { actual, effective: url } : null;
      if (ancestor === ancestor.parent) return null;
      ancestor = ancestor.parent;
    }
  } catch { /* Opaque/cross-origin ancestry cannot authorize an inherited URL. */ }
  return null;
}

/** Resolve inherited scope from browser-owned frame data, never page-supplied referrer or messages.
 * @param {object} sender Chrome sender-shaped tab/frame/document/url identity. @param {object} [api] Browser namespace.
 * @returns {Promise<string|null>} Ordinary document URL, or verified nearest ordinary ancestor.
 */
export async function effectiveScopeUrl(sender, api = extensionApi) {
  const ordinary = address => /^(https?:|file:)/.test(address || '');
  if (ordinary(sender.url)) return sender.url;
  if (!inheritedUrl(sender.url) || !Number.isInteger(sender.tab?.id) || !(sender.frameId > 0) || !api.webNavigation) return null;
  if (sender.url.startsWith('blob:')) {
    if (typeof sender.documentId !== 'string' || !api.userScripts?.execute) return null;
    const results = await api.userScripts.execute({ target: { tabId: sender.tab.id, documentIds: [sender.documentId] },
      world: 'USER_SCRIPT', js: [{ code: `(${probeBlobParent.toString()})()` }], injectImmediately: true }).catch(() => []);
    const proof = results.find(item => item.documentId === sender.documentId && item.frameId === sender.frameId)?.result;
    if (!proof || proof.actual !== sender.url || !ordinary(proof.effective)) return null;
    try { return new URL(proof.actual).origin === new URL(proof.effective).origin ? proof.effective : null; } catch { return null; }
  }
  let frame = await api.webNavigation.getFrame({ tabId: sender.tab.id, frameId: sender.frameId }).catch(() => null);
  if (!frame || sender.documentId && frame.documentId !== sender.documentId) return null;
  const visited = new Set();
  for (let depth = 0; depth < 32 && frame?.parentFrameId >= 0; depth++) {
    if (visited.has(frame.parentFrameId)) return null; visited.add(frame.parentFrameId);
    const parent = await api.webNavigation.getFrame({ tabId: sender.tab.id, frameId: frame.parentFrameId }).catch(() => null);
    if (!parent || frame.parentDocumentId && parent.documentId !== frame.parentDocumentId) return null;
    if (ordinary(parent.url)) {
      if (sender.url?.startsWith('blob:')) { try { if (new URL(sender.url).origin !== new URL(parent.url).origin) return null; } catch { return null; } }
      return parent.url;
    }
    frame = parent;
  }
  return null;
}

/** Match parent scope while still respecting exclusions targeting the actual child URL. @param {object} metadata Script scope. @param {string} actual Actual URL. @param {string} effective Browser-derived ancestor URL. @returns {boolean} Allowed. */
export function frameMatches(metadata, actual, effective) {
  return urlMatches(metadata, effective) && !metadata.excludes.some(pattern => new RegExp(globSource(pattern)).test(actual));
}

/** Inject only into verified inherited child documents. Timing is event-driven best effort, not native document-start parity. */
export class InheritedFrames {
  /** @param {object} options api/snapshot/compiler/bridgeCompiler/report. */
  constructor({ api = extensionApi, snapshot, compiler, bridgeCompiler, report = () => {} }) {
    this.api = api; this.snapshot = snapshot; this.compiler = compiler; this.bridgeCompiler = bridgeCompiler; this.report = report;
    this.listeners = []; this.inFlight = new Set();
  }
  /** Register synchronous browser wakeup listeners for each supported timing. @returns {void} */
  start() {
    if (!this.api.webNavigation) return;
    for (const [name, timings] of [['onCommitted', ['document-start', 'document-body']], ['onDOMContentLoaded', ['document-end']], ['onCompleted', ['document-idle']]]) {
      const listener = details => { if (details.frameId > 0 && inheritedUrl(details.url)) void this.inject(details, timings).catch(error => this.report(error, details)); };
      this.api.webNavigation[name].addListener(listener); this.listeners.push([name, listener]);
    }
  }
  /** Inject a matched registered source into the exact observed document, never a reused frame ID. @param {object} details Navigation event. @param {string[]} timings Eligible timings. @returns {Promise<void>} Attempts completed. */
  async inject(details, timings) {
    if (typeof details.documentId !== 'string') return;
    const sender = { tab: { id: details.tabId }, frameId: details.frameId, documentId: details.documentId, url: details.url };
    const effectiveUrl = await effectiveScopeUrl(sender, this.api); if (!effectiveUrl) return;
    const records = await this.snapshot();
    for (const record of records) {
      if (record.metadata.noframes || !timings.includes(record.metadata.runAt) || !frameMatches(record.metadata, details.url, effectiveUrl)) continue;
      const key = `${record.id}:${record.revision}:${details.documentId}`;
      if (this.inFlight.has(key)) continue; this.inFlight.add(key);
      try {
        const target = { tabId: details.tabId, documentIds: [details.documentId] };
        const bridge = record.metadata.grants.includes('unsafeWindow') ? this.bridgeCompiler(record, { effectiveUrl }) : null;
        if (bridge) await this.api.userScripts.execute({ target, world: 'MAIN', js: [{ code: bridge }], injectImmediately: true });
        const privileged = !record.metadata.grants.includes('none');
        await this.api.userScripts.execute({ target, world: privileged ? 'USER_SCRIPT' : 'MAIN', ...(privileged ? { worldId: 'sm-' + record.id } : {}),
          js: [{ code: this.compiler(record, { effectiveUrl }) }], injectImmediately: true });
      } catch (error) { this.report(error, details, record); }
      finally { this.inFlight.delete(key); }
    }
  }
  /** Remove listeners owned by this instance. @returns {void} */
  close() { for (const [name, listener] of this.listeners) this.api.webNavigation[name].removeListener(listener); this.listeners = []; }
}
