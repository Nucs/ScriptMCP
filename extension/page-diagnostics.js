/** ISOLATED relay for grant-none diagnostics. Page messages are always marked untrusted by the worker. */
(() => {
  const chrome = globalThis.browser || globalThis.chrome;
  // webNavigation intentionally excludes blob URLs. This extension-owned lifecycle
  // signal carries no URL/parent claims; the worker independently probes the exact document.
  if (location.protocol === 'blob:' && self !== top) {
    const notify = phase => { try { chrome.runtime.sendMessage({ type: 'scriptmcp:inherited-frame', phase }).catch(() => {}); } catch {} };
    // A page can dispatch synthetic lifecycle events. Keep waiting for the real
    // event; a once listener would be consumed even when its callback rejects it.
    const afterTrusted = (target, type, phase) => {
      const listener = event => {
        if (!event.isTrusted) return;
        target.removeEventListener(type, listener); notify(phase);
      };
      target.addEventListener(type, listener);
    };
    notify('start');
    if (document.readyState === 'loading') afterTrusted(document, 'DOMContentLoaded', 'end'); else notify('end');
    if (document.readyState === 'complete') notify('idle'); else afterTrusted(globalThis, 'load', 'idle');
  }
  let count = 0, windowStart = Date.now();
  document.addEventListener('scriptmcp:diagnostics-probe', () => document.dispatchEvent(new Event('scriptmcp:diagnostics-ready')));
  document.addEventListener('scriptmcp:page-diagnostic', event => {
    if (typeof event.detail !== 'string' || event.detail.length > 20000) return;
    const now = Date.now(); if (now - windowStart >= 1000) { windowStart = now; count = 0; }
    if (++count > 40) return;
    let detail; try { detail = JSON.parse(event.detail); } catch { return; }
    if (!detail || typeof detail !== 'object' || typeof detail.scriptId !== 'string' || detail.scriptId.length > 128 ||
        !['execution', 'error', 'unhandledrejection'].includes(detail.kind)) return;
    // No GM operations or secrets exist on this channel. The worker independently checks scope/grant none.
    try { chrome.runtime.sendMessage({ type: 'scriptmcp:page-diagnostic', detail }).catch(() => {}); } catch { /* Extension reloaded; this old document has no active relay. */ }
  });
  document.documentElement?.setAttribute('data-scriptmcp-diagnostics-ready', '1');
  document.dispatchEvent(new Event('scriptmcp:diagnostics-ready'));
})();
