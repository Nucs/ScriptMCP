/**
 * Screenshots for ScriptMCP's browser tools (0.10.0). Firefox captures any tab, also in the background and as a full
 * page (tabs.captureTab draws the document directly). Chrome can only capture the tab in front of its window, and only
 * the viewport (captureVisibleTab); with activate:true it selects the tab, captures, and selects the previous tab again
 * (about 40 ms, measured 2026-12-16).
 *
 * The reply carries the full image (PNG unless asked otherwise) for the host to save in agentscratch, and a JPEG
 * preview whose longest side is at most 1568 px for the model to look at.
 */
import { fault, requireValid } from './common.js';

/** Longest side of the preview image Claude receives (larger images are downscaled by the model anyway). */
export const PREVIEW_MAX = 1568;
/** Full-page captures stop at this height (CSS px); taller pages are cut and reported as truncated. */
const MAX_FULL_HEIGHT = 32000;
/** @param {unknown} value Candidate. @returns {boolean} A plain object. */
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
/**
 * Wait in the extension context (its timers are not throttled like a hidden page's).
 * @param {number} ms Delay in milliseconds.
 * @returns {Promise<void>} Resolves after ms.
 */
function pause(ms) { return new Promise(done => setTimeout(done, ms)); }

/**
 * Encode a Blob as base64 without building one giant binary string at once.
 * @param {Blob} blob Image. @returns {Promise<string>} Base64 text.
 */
async function blobBase64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer()); let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/**
 * Read a capture's data: URL into a Blob.
 * @param {string} url data: URL from a capture API. @returns {Promise<Blob>} Image blob.
 */
async function dataUrlBlob(url) { return (await fetch(url)).blob(); }

/**
 * Draw (part of) a bitmap into a new image.
 * @param {ImageBitmap} bitmap Source. @param {number} width Output width. @param {number} height Output height.
 * @param {string} type MIME type. @param {number} [quality] JPEG quality 0-1.
 * @returns {Promise<Blob>} Encoded image.
 */
async function encode(bitmap, width, height, type, quality) {
  const canvas = new OffscreenCanvas(Math.max(1, Math.round(width)), Math.max(1, Math.round(height)));
  const context = canvas.getContext('2d');
  if (type === 'image/jpeg') { context.fillStyle = '#ffffff'; context.fillRect(0, 0, canvas.width, canvas.height); }
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  return canvas.convertToBlob({ type, ...(quality === undefined ? {} : { quality }) });
}

/**
 * Page geometry for crops and full pages, read in the page (no runtime needed).
 * @param {object} tools BrowserTools. @param {number} tabId Tab. @param {string|undefined} selector Element to locate.
 * @param {Function} gate Access check.
 * @returns {Promise<object>} {innerWidth, innerHeight, dpr, scrollX, scrollY, docWidth, docHeight, box|null}.
 * @throws {Error} TARGET_NOT_FOUND for a missing selector element, or the read's failure.
 */
async function geometry(tools, tabId, selector, gate) {
  const frames = await tools.api.webNavigation.getAllFrames({ tabId });
  const top = frames?.find(frame => frame.frameId === 0);
  if (!top?.documentId) throw fault('TARGET_NOT_FOUND', 'The tab has no top document to capture.');
  const code = `JSON.stringify((() => { const de = document.documentElement, body = document.body, sel = ${JSON.stringify(selector ?? null)}; let box = null;
    if (sel) { const el = document.querySelector(sel); if (!el) return { missing: true }; const r = el.getBoundingClientRect(); box = { x: r.left + scrollX, y: r.top + scrollY, width: r.width, height: r.height }; }
    return { innerWidth, innerHeight, dpr: devicePixelRatio, scrollX, scrollY, docWidth: Math.max(de.scrollWidth, body ? body.scrollWidth : 0), docHeight: Math.max(de.scrollHeight, body ? body.scrollHeight : 0), box }; })())`;
  const nav = tools.watchNavigation(tabId, [{ frameId: 0, documentId: top.documentId }]);
  try {
    const outcome = await tools.run(tabId, top, 'MAIN', code, { deadline: tools.clock() + 10000, gate, nav });
    if (outcome.kind !== 'value') throw fault(outcome.code || 'TARGET_NOT_FOUND', outcome.message || 'Could not read the page geometry.');
    if (outcome.value?.missing) throw fault('TARGET_NOT_FOUND', `No element matches ${selector}.`);
    return outcome.value;
  } finally { nav.dispose(); }
}

/**
 * Capture a tab.
 * @param {object} tools BrowserTools instance (api, isFirefox, run, watchNavigation, clock).
 * @param {object} params {tabId, rect?:{x,y,width,height} (page CSS px), selector?, fullPage?, format?:'png'|'jpeg', quality?:1-100,
 *   scale?:0.1-4 (Firefox), activate?:boolean (Chrome: switch to a background tab and back)}.
 * @param {Function} gate Access check.
 * @returns {Promise<object>} {ok, browser, format, width, height, data (base64 full image), preview:{mimeType, data, width, height},
 *   fullPage, truncated, rect, activated}.
 * @throws {Error} VALIDATION_ERROR, TAB_NOT_FOUND, RESTRICTED_URL, TAB_NOT_VISIBLE, WINDOW_MINIMIZED, UNSUPPORTED, TARGET_NOT_FOUND or CAPTURE_FAILED.
 */
export async function screenshot(tools, params, gate) {
  requireValid(object(params) && Object.keys(params).every(key => ['tabId', 'rect', 'selector', 'fullPage', 'format', 'quality', 'scale', 'activate'].includes(key)), 'Unknown or invalid screenshot parameters.');
  requireValid(Number.isSafeInteger(params.tabId) && params.tabId >= 0, 'tabId must be a native nonnegative integer.');
  requireValid([params.rect, params.selector, params.fullPage ? true : undefined].filter(value => value !== undefined).length <= 1, 'Give at most one of rect, selector or fullPage.');
  if (params.rect !== undefined) requireValid(object(params.rect) && ['x', 'y', 'width', 'height'].every(key => Number.isFinite(params.rect[key])) && params.rect.width > 0 && params.rect.height > 0, 'rect needs finite x, y and positive width, height.');
  requireValid(params.selector === undefined || typeof params.selector === 'string' && params.selector.length > 0 && params.selector.length <= 4096, 'selector must be a CSS selector.');
  const format = params.format ?? 'png', type = format === 'jpeg' ? 'image/jpeg' : 'image/png';
  requireValid(['png', 'jpeg'].includes(format), 'format must be png or jpeg.');
  requireValid(params.quality === undefined || Number.isInteger(params.quality) && params.quality >= 1 && params.quality <= 100, 'quality must be 1 to 100.');
  requireValid(params.scale === undefined || Number.isFinite(params.scale) && params.scale >= 0.1 && params.scale <= 4, 'scale must be 0.1 to 4.');
  const { api } = tools;
  let tab;
  try { tab = await api.tabs.get(params.tabId); } catch { throw fault('TAB_NOT_FOUND', 'The requested tab is no longer available.'); }
  if (!/^(https?:|file:)/.test(tab.url || '')) throw fault('RESTRICTED_URL', 'Screenshots are limited to web pages (http, https, file).');
  gate();
  const quality = params.quality === undefined ? undefined : params.quality / 100;
  let blob, rect = null, truncated = false, activated = false;
  const view = await geometry(tools, params.tabId, params.selector, gate);
  if (tools.isFirefox) {
    if (params.fullPage) { const height = Math.min(view.docHeight, MAX_FULL_HEIGHT); truncated = view.docHeight > height; rect = { x: 0, y: 0, width: view.docWidth, height }; }
    else if (params.selector) rect = view.box;
    else if (params.rect) rect = params.rect;
    try { blob = await dataUrlBlob(await api.tabs.captureTab(params.tabId, { format: 'png', ...(rect ? { rect } : {}), scale: params.scale ?? 1 })); }
    catch (error) { throw fault('CAPTURE_FAILED', String(error?.message || error).slice(0, 500)); }
  } else {
    if (params.fullPage) throw fault('UNSUPPORTED', 'Chrome captures only the visible part of a tab; use rect or selector inside the viewport, or capture the page in Firefox.');
    const win = await api.windows.get(tab.windowId);
    if (win.state === 'minimized') throw fault('WINDOW_MINIMIZED', 'The browser window is minimized, so Chrome has nothing to capture.');
    let previous = null;
    if (!tab.active) {
      if (!params.activate) throw fault('TAB_NOT_VISIBLE', 'Chrome can only capture the tab in front of its window; pass activate:true to switch to it for the capture and back.');
      previous = (await api.tabs.query({ active: true, windowId: tab.windowId }))[0] || null;
      await api.tabs.update(params.tabId, { active: true }); activated = true;
      // Give the compositor one frame to show the newly selected tab before reading pixels.
      await pause(120);
    }
    try {
      let url, lastError;
      for (let attempt = 0; attempt < 6 && !url; attempt++) {
        try { url = await api.tabs.captureVisibleTab(tab.windowId, { format: 'png' }); }
        catch (error) { lastError = error; await pause(/MAX_CAPTURE|quota|per second/i.test(String(error?.message)) ? 600 : 150); }
      }
      if (!url) throw fault('CAPTURE_FAILED', String(lastError?.message || 'Chrome returned no image.').slice(0, 500));
      blob = await dataUrlBlob(url);
    } finally {
      if (previous) await api.tabs.update(previous.id, { active: true }).catch(() => {});
    }
    const region = params.selector ? view.box : params.rect;
    if (region) {
      // Page coordinates → viewport → image pixels (the capture is in device pixels).
      const bitmap = await createImageBitmap(blob), factor = bitmap.width / view.innerWidth;
      const sx = Math.max(0, Math.round((region.x - view.scrollX) * factor)), sy = Math.max(0, Math.round((region.y - view.scrollY) * factor));
      const sw = Math.min(bitmap.width - sx, Math.round(region.width * factor)), sh = Math.min(bitmap.height - sy, Math.round(region.height * factor));
      if (sw <= 0 || sh <= 0) throw fault('UNSUPPORTED', 'The requested region is outside the visible part of the tab; scroll it into view first.');
      const cropped = await createImageBitmap(blob, sx, sy, sw, sh);
      blob = await encode(cropped, sw, sh, 'image/png'); rect = region;
      cropped.close?.(); bitmap.close?.();
    }
  }
  const bitmap = await createImageBitmap(blob);
  const width = bitmap.width, height = bitmap.height, ratio = Math.min(1, PREVIEW_MAX / Math.max(width, height));
  const preview = await encode(bitmap, width * ratio, height * ratio, 'image/jpeg', 0.8);
  const full = type === 'image/png' ? blob : await encode(bitmap, width, height, type, quality ?? 0.9);
  bitmap.close?.();
  gate();
  return { ok: true, browser: tools.isFirefox ? 'firefox' : 'chrome', format, width, height, data: await blobBase64(full),
    preview: { mimeType: 'image/jpeg', data: await blobBase64(preview), width: Math.round(width * ratio), height: Math.round(height * ratio) },
    fullPage: Boolean(params.fullPage), truncated, rect, activated };
}
