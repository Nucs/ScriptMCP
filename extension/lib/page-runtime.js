/**
 * The page runtime of ScriptMCP's browser tools (0.10.0): installed once per document and world by the first
 * evaluate call there, then reused. It keeps evaluate jobs (progress, log, cancel, results), parts staged into the page
 * (large args, files, large results), bundled codeFile modules, and the page toolkit `sm`.
 *
 * pageRuntime() is never called in the extension: its source text is injected with userScripts.execute, so it must be
 * self-contained (no imports, no closures over module scope) and run in any page. In the MAIN world the page's own
 * scripts can see the runtime (Symbol.for key); results are untrusted page data anyway, so this is documented, not
 * hidden. Every helper that waits avoids the 1-second timer clamp of hidden tabs by yielding on a MessageChannel.
 */

/**
 * Bump when the runtime's shape or behavior changes; a new version installs beside an old one instead of reusing it.
 * 3 (0.10.2): check the input target and outcome, and include deeply nested controls in snapshots.
 * 2 (0.10.1): finished jobs are forgotten (the 0.10.0 runtime kept every finished job's result for the page's life) and
 * the runtime's own waits keep time in hidden tabs. The bump makes pages that stayed open across the update take the
 * fixed runtime at their next call instead of keeping the old one until a reload. Nothing outside names the key: the
 * host's module bundles call the `R` that the extension's runtimeCall binds, so host and extension can update apart.
 */
export const RUNTIME_VERSION = 3;

/**
 * Install the runtime in this document and world unless this version is already present.
 * @param {number} version RUNTIME_VERSION (selects the global key).
 * @param {Function} encodeJson Strict JSON encoder (encodeBrowserJson), passed in so results are encoded exactly
 *   as in 0.9: lossless JSON or a SERIALIZATION_ERROR naming the offending path.
 * @returns {void}
 */
export function pageRuntime(version, encodeJson) {
  const KEY = Symbol.for('scriptmcp.runtime.' + version);
  if (globalThis[KEY]) return;
  const jobs = new Map(), stages = new Map(), modules = new Map();
  /** How long a finished job stays readable: never read again / its result already returned by evaluate / read by scriptmcp_job. */
  const FORGET_UNREAD_MS = 600000, FORGET_RETURNED_MS = 120000, FORGET_READ_MS = 60000;
  let stagedBytes = 0;
  /** Original animation-frame functions, kept before keepRendering() can replace them, for sm.visible(). */
  const nativeRaf = globalThis.requestAnimationFrame?.bind(globalThis), nativeCaf = globalThis.cancelAnimationFrame?.bind(globalThis);

  // ----------------------------------------------------------------------------------------------- timing
  /** One shared channel for every tick: a channel per wait leaked until Firefox ran out of memory (measured 2026-12-16). */
  const channel = new MessageChannel(), tickQueue = [];
  channel.port1.onmessage = () => { const resolve = tickQueue.shift(); if (resolve) resolve(); };
  /**
   * Yield one task through the MessageChannel; never clamped in hidden tabs, unlike setTimeout.
   * @returns {Promise<void>} Resolves on the next task.
   */
  function tick() { return new Promise(resolve => { tickQueue.push(resolve); channel.port2.postMessage(0); }); }
  let timersSlow = false;
  /**
   * Wait ms milliseconds. In a visible tab a plain timer; when timers turn out late (hidden tab, or a tab that only
   * claims to be visible under a debugger's focus emulation) the long part sleeps on a timer and the last second is
   * covered by ticks, so short waits stay short without spinning for long ones.
   * @param {number} ms Milliseconds (negative or invalid count as 0).
   * @returns {Promise<void>} Resolves after at least ms.
   */
  async function sleep(ms) {
    ms = Math.max(0, Number(ms) || 0);
    const end = performance.now() + ms;
    if (!document.hidden && !timersSlow) {
      await new Promise(resolve => setTimeout(resolve, ms));
      if (performance.now() - end > 250) timersSlow = true;
      return;
    }
    const coarse = end - performance.now() - 1100;
    if (coarse > 0) {
      const planned = performance.now() + coarse;
      await new Promise(resolve => setTimeout(resolve, coarse));
      // A timer that came back on time in a tab that says visible means timers work again.
      if (!document.hidden && performance.now() - planned < 50) timersSlow = false;
    }
    while (performance.now() < end) await tick();
  }
  /**
   * Wait for the next animation frame, or 100 ms when no frame comes (a hidden tab draws none).
   * @returns {Promise<number>} The frame time, or performance.now() on the fallback.
   */
  function frame() {
    return new Promise(resolve => {
      let done = false;
      /** @param {number} value Frame or fallback time; only the first of the two wins. @returns {void} */
      const finish = value => { if (!done) { done = true; resolve(value); } };
      if (nativeRaf) nativeRaf(time => finish(time));
      sleep(100).then(() => finish(performance.now()));
    });
  }
  /**
   * Poll a condition until it returns something truthy.
   * @param {Function} condition Sync or async check; a throw counts as "not yet" (the DOM may be mid-render).
   * @param {object} [options] {timeout=10000 ms, interval=50 ms, throws=true}.
   * @returns {Promise<unknown>} The truthy value, or null on timeout when throws is false.
   * @throws {Error} "sm.waitFor timed out after N ms" on timeout (default), naming the condition's source.
   */
  async function waitFor(condition, { timeout = 10000, interval = 50, throws = true } = {}) {
    if (typeof condition !== 'function') throw new TypeError('sm.waitFor needs a function.');
    const end = performance.now() + timeout;
    for (;;) {
      try { const value = await condition(); if (value) return value; } catch { /* not yet */ }
      if (performance.now() >= end) {
        if (!throws) return null;
        throw new Error(`sm.waitFor timed out after ${timeout} ms: ${String(condition).slice(0, 160)}`);
      }
      await sleep(interval);
    }
  }

  // ----------------------------------------------------------------------------------------------- rendering
  const shim = { users: 0, saved: null, pending: [], scheduled: false, next: 1 };
  /**
   * Keep requestAnimationFrame callbacks running while the tab is hidden (pages position menus and toolbars in
   * animation frames, which hidden tabs never draw). Visible tabs keep the native function. Reference counted; the
   * returned stop function undoes this caller's share, and a job undoes its own shares when it ends.
   * @returns {Function} stop() — restores the page's own functions when the last user stops.
   */
  function keepRendering() {
    if (shim.users++ === 0) {
      shim.saved = { raf: globalThis.requestAnimationFrame, caf: globalThis.cancelAnimationFrame };
      /**
       * Run every callback queued so far as one frame, on the next tick (back-to-back frames: CPU stays busy while
       * a page animates; keepRendering is meant for short work and ends with its call or job).
       * @returns {void}
       */
      const flush = () => {
        shim.scheduled = false;
        const batch = shim.pending; shim.pending = [];
        const time = performance.now();
        for (const entry of batch) if (!entry.cancelled) { try { entry.callback(time); } catch (error) { setTimeout(() => { throw error; }); } }
      };
      globalThis.requestAnimationFrame = function requestAnimationFrame(callback) {
        if (!document.hidden && shim.saved) return shim.saved.raf.call(globalThis, callback);
        const id = -(shim.next++);
        shim.pending.push({ id, callback, cancelled: false });
        if (!shim.scheduled) { shim.scheduled = true; tick().then(flush); }
        return id;
      };
      globalThis.cancelAnimationFrame = function cancelAnimationFrame(id) {
        if (id < 0) { for (const entry of shim.pending) if (entry.id === id) entry.cancelled = true; return; }
        shim.saved?.caf.call(globalThis, id);
      };
    }
    let stopped = false;
    return function stop() {
      if (stopped) return; stopped = true;
      if (--shim.users === 0 && shim.saved) { globalThis.requestAnimationFrame = shim.saved.raf; globalThis.cancelAnimationFrame = shim.saved.caf; shim.saved = null; }
    };
  }
  /**
   * Whether the tab is really drawn: count native animation frames for 300 ms (60 per second in front, 0 behind).
   * @returns {Promise<{hidden: boolean, drawn: boolean, fps: number}>} Visibility facts.
   */
  async function visible() {
    let frames = 0; const start = performance.now();
    if (nativeRaf) { const count = () => { frames++; if (performance.now() - start < 300) nativeRaf(count); }; nativeRaf(count); }
    await sleep(300);
    const fps = Math.round(frames * 1000 / Math.max(1, performance.now() - start));
    return { hidden: document.hidden, drawn: fps >= 5, fps };
  }

  // ----------------------------------------------------------------------------------------------- finding
  /**
   * Every element under root, including inside open shadow roots (sites hide controls there).
   * @param {Node} root Document, element or shadow root.
   * @returns {Element[]} Elements in document order.
   */
  function allElements(root) {
    const out = [], stack = [root];
    while (stack.length) {
      const node = stack.pop();
      const children = node.children ? [...node.children] : [];
      for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
      if (node.nodeType === 1) { out.push(node); if (node.shadowRoot) stack.push(node.shadowRoot); }
    }
    return out;
  }
  const IMPLICIT = { A: el => el.hasAttribute('href') ? 'link' : null, BUTTON: () => 'button', TEXTAREA: () => 'textbox', SELECT: () => 'combobox', IMG: () => 'img',
    H1: () => 'heading', H2: () => 'heading', H3: () => 'heading', H4: () => 'heading', H5: () => 'heading', H6: () => 'heading', UL: () => 'list', OL: () => 'list', LI: () => 'listitem',
    DIALOG: () => 'dialog', NAV: () => 'navigation', MAIN: () => 'main', FORM: () => 'form', TABLE: () => 'table', TR: () => 'row', TD: () => 'cell', TH: () => 'columnheader',
    INPUT: el => ({ checkbox: 'checkbox', radio: 'radio', button: 'button', submit: 'button', reset: 'button', range: 'slider', search: 'searchbox' })[(el.type || 'text').toLowerCase()] || 'textbox' };
  /**
   * The element's role: an explicit role attribute, else a simplified implicit role from its tag.
   * @param {Element} el Element. @returns {string|null} Role name.
   */
  function roleOf(el) {
    const explicit = el.getAttribute('role');
    if (explicit) return explicit.split(/\s+/)[0].toLowerCase();
    if (el.isContentEditable && el.contentEditable === 'true') return 'textbox';
    const implicit = IMPLICIT[el.tagName];
    return implicit ? implicit(el) : null;
  }
  /**
   * A simplified accessible name: aria-labelledby, aria-label, a <label>, alt, title, placeholder, then visible text.
   * @param {Element} el Element. @returns {string} Name (trimmed, whitespace collapsed, at most 200 characters).
   */
  function nameOf(el) {
    /** @param {unknown} text Raw label text. @returns {string} Whitespace-collapsed, trimmed, at most 200 characters. */
    const clean = text => String(text || '').replace(/\s+/g, ' ').trim().slice(0, 200);
    const by = el.getAttribute('aria-labelledby');
    if (by) { const root = el.getRootNode(); const text = by.split(/\s+/).map(id => root.getElementById?.(id)?.textContent || '').join(' '); if (clean(text)) return clean(text); }
    for (const attribute of ['aria-label']) if (clean(el.getAttribute(attribute))) return clean(el.getAttribute(attribute));
    if (el.labels?.length) return clean([...el.labels].map(label => label.textContent).join(' '));
    if (el.tagName === 'INPUT' && ['submit','button','reset'].includes(el.type) && el.value) return clean(el.value);
    for (const attribute of ['alt', 'title', 'placeholder']) if (clean(el.getAttribute(attribute))) return clean(el.getAttribute(attribute));
    return clean(el.innerText ?? el.textContent);
  }
  /**
   * Whether an element takes up space and is not hidden by style.
   * @param {Element} el Element. @returns {boolean} Visible.
   */
  function isVisible(el) {
    if (!el.getClientRects().length) return false;
    const style = getComputedStyle(el);
    return style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity) !== 0;
  }
  /**
   * Normalize a query: a CSS selector string, or {selector, role, name, text, within, visible, exact}.
   * @param {string|object} query Query. @returns {object} Normalized query.
   * @throws {TypeError} For anything else.
   */
  function normalizeQuery(query) {
    if (typeof query === 'string') return { selector: query };
    if (query && typeof query === 'object') return query;
    throw new TypeError('sm.find needs a CSS selector or {selector, role, name, text, within, visible}.');
  }
  /**
   * Find every element matching a query, piercing open shadow roots.
   * @param {string|object} query Selector or {selector, role, name, text, within, visible, exact}.
   *   name/text match case-insensitively as substrings, or exactly with exact:true; visible:true skips hidden ones.
   * @returns {Element[]} Matches in document order.
   * @throws {TypeError|SyntaxError} Malformed query or selector.
   */
  function findAll(query) {
    const q = normalizeQuery(query), root = q.within ? resolveTarget(q.within) : document;
    let candidates = allElements(root);
    if (q.selector) candidates = candidates.filter(el => el.matches(q.selector));
    /** @param {string} actual Element's name or text. @param {unknown} wanted Query value. @returns {boolean} Exact or case-insensitive substring match. */
    const same = (actual, wanted) => q.exact ? actual === wanted : actual.toLowerCase().includes(String(wanted).toLowerCase());
    if (q.role) candidates = candidates.filter(el => roleOf(el) === String(q.role).toLowerCase());
    if (q.name !== undefined) candidates = candidates.filter(el => same(nameOf(el), q.name));
    if (q.text !== undefined) candidates = candidates.filter(el => same(String(el.innerText ?? el.textContent ?? '').replace(/\s+/g, ' ').trim(), q.text));
    if (q.visible) candidates = candidates.filter(isVisible);
    // With text or name filters, prefer the innermost match: drop ancestors of other matches.
    if (q.text !== undefined || q.name !== undefined) candidates = candidates.filter(el => !candidates.some(other => other !== el && el.contains(other)));
    return candidates;
  }
  /**
   * The first element matching a query, or null.
   * @param {string|object} query See findAll. @returns {Element|null} Match.
   * @throws {TypeError|SyntaxError} Malformed query or selector.
   */
  function find(query) { return findAll(query)[0] || null; }
  /**
   * An element from an element or a query.
   * @param {Element|string|object} target Element, selector or query object.
   * @param {boolean} [preferVisible] For actions, skip hidden duplicate controls when possible.
   * @returns {Element} The element.
   * @throws {Error} When nothing matches; TypeError for other values.
   */
  function resolveTarget(target, preferVisible = false) {
    if (target && target.nodeType === 1) return target;
    const matches = findAll(target);
    const el = preferVisible ? matches.find(node => unavailable(node) !== 'hidden') || matches[0] : matches[0];
    if (!el) throw new Error('sm: nothing matches ' + JSON.stringify(target).slice(0, 200));
    return el;
  }
  /**
   * A compact, JSON-safe picture of part of the page for reasoning about it: tag, role, name, own text, a few
   * identifying attributes, states and the box, with children to a depth.
   * @param {Element|string|object} [root=document.body] Where to start.
   * @param {object} [options] {depth=32, max=1000 emitted nodes, visibleOnly=true}.
   * @returns {object} Tree of {tag, role?, name?, text?, value?, id?, testid?, nameAttr?, href?, states?, box, children?}.
   * The root has truncated:true when a depth or node limit cut off traversal.
   */
  function snapshot(root = document.body, { depth = 32, max = 1000, visibleOnly = true } = {}) {
    // A deeply wrapped dashboard may have no links in the first ten levels. Budget the actual output instead
    // of charging one slot for each hidden template, and stop before exceeding the JSON encoder's depth.
    let count = 0, truncated = false;
    const levels = Math.min(depth, 60);
    /**
     * Describe one element and, above the depth limit, its children (light and shadow).
     * @param {Element} el Element. @param {number} level Current depth.
     * @returns {object|null} Node, or null when skipped (hidden, script/style, or past the node budget).
     */
    const visit = (el, level) => {
      if (['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE'].includes(el.tagName)) return null;
      if (visibleOnly && !isVisible(el) && getComputedStyle(el).display !== 'contents') return null;
      if (count >= max) { truncated = true; return null; }
      count++;
      const box = el.getBoundingClientRect(), node = { tag: el.tagName, box: { x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.width), h: Math.round(box.height) } };
      const role = roleOf(el); if (role) node.role = role;
      const own = [...el.childNodes].filter(child => child.nodeType === 3).map(child => child.textContent).join(' ').replace(/\s+/g, ' ').trim();
      if (own) node.text = own.slice(0, 80);
      if (role && ['button', 'link', 'textbox', 'checkbox', 'radio', 'combobox', 'img', 'heading', 'searchbox', 'slider', 'tab', 'menuitem', 'option'].includes(role)) { const name = nameOf(el); if (name) node.name = name.slice(0, 80); }
      if ('value' in el && typeof el.value === 'string' && el.value && !el.matches('input[type=password i],input[type=hidden i]')) node.value = el.value.slice(0, 80);
      for (const [attribute, field] of [['id', 'id'], ['data-testid', 'testid'], ['name', 'nameAttr'], ['href', 'href']]) { const value = el.getAttribute(attribute); if (value) node[field] = value.slice(0, 120); }
      const states = {};
      if (el.disabled) states.disabled = true; if (el.checked) states.checked = true;
      if (el.getAttribute('aria-expanded')) states.expanded = el.getAttribute('aria-expanded') === 'true';
      if (el.getAttribute('aria-selected') === 'true') states.selected = true; if (el === document.activeElement) states.focused = true;
      if (Object.keys(states).length) node.states = states;
      for (const parent of [el, el.shadowRoot]) {
        for (let child = parent?.firstElementChild; child; child = child.nextElementSibling) {
          if (level >= levels || count >= max) { truncated = true; break; }
          const next = visit(child, level + 1);
          if (next) (node.children ||= []).push(next);
        }
      }
      return node;
    };
    const tree = visit(resolveTarget(root), 0) || { tag: null, hidden: true };
    if (truncated) tree.truncated = true;
    return tree;
  }

  // ----------------------------------------------------------------------------------------------- input
  /**
   * The focused element, descending into open shadow roots.
   * @returns {Element|null} Deepest active element.
   */
  function deepActive() { let el = document.activeElement; while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement; return el; }
  /** Interactive checks follow the rendered tree through slots and open shadow roots.
   * @param {Element} el Intended recipient. @returns {string|null} Why the target cannot accept input.
   */
  function unavailable(el) {
    if (!el?.isConnected || el.ownerDocument !== document) return 'detached';
    if (!isVisible(el)) return 'hidden';
    for (let node = el; node; node = node.assignedSlot || node.parentElement || node.getRootNode().host) {
      if (node.matches(':disabled, [aria-disabled="true" i], [inert]')) return 'disabled';
      if (Number(getComputedStyle(node).opacity) === 0) return 'hidden';
    }
    return null;
  }
  /** Keep a failed focus() or a redirect in a page handler from sending text to an unrelated field.
   * @param {Element} el Requested editor. @returns {string|null} Refusal or null for a writable editor.
   */
  function unwritable(el) {
    const reason = unavailable(el);
    if (reason) return reason;
    if (el.readOnly || el.closest('[aria-readonly="true" i]')) return 'readonly';
    if (el.isContentEditable || el.tagName === 'TEXTAREA') return null;
    if (el.tagName === 'INPUT' && ['text', 'search', 'tel', 'url', 'password', 'email', 'number'].includes(el.type)) return null;
    return 'not-editable';
  }
  /**
   * Modifier flags for synthetic events.
   * @param {object} [mods] {ctrl, alt, shift, meta}. @returns {object} ctrlKey/altKey/shiftKey/metaKey.
   */
  function modifiers(mods = {}) { return { ctrlKey: Boolean(mods.ctrl), altKey: Boolean(mods.alt), shiftKey: Boolean(mods.shift), metaKey: Boolean(mods.meta) }; }
  /**
   * Confirm that the press reaches the intended element or one of its descendants. Checking just the element's
   * own shadow root misses overlays outside that root; start at the document and descend at the same point.
   * @param {Element} el Target. @param {number} x Client x. @param {number} y Client y.
   * @returns {string|null} Refusal reason, or null for a reachable point.
   */
  function clickBarrier(el, x, y) {
    const reason = unavailable(el);
    if (reason) return reason;
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return 'outside-viewport';
    let hit = document.elementFromPoint(x, y);
    while (hit?.shadowRoot) {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    for (let node = hit; node; node = node.assignedSlot || node.parentElement || node.getRootNode().host) {
      if (node === el) return null;
      if (node.matches(':disabled,[inert],[aria-disabled="true" i]')) return 'disabled';
    }
    return 'covered';
  }
  /**
   * Dispatch synthetic pointerover/mouseover, pointermove/mousemove,
   * pointerdown/mousedown, focus, pointerup/mouseup, click — at its centre or at {x, y} (client pixels). Editors that act
   * on mouseup only after their own mousedown (Medium's link tool, 2026-12-16) work with this order. isTrusted is false.
   * @param {Element|string|object} target Element or query.
   * @param {object} [options] {x, y, button=0, detail=1, ctrl, alt, shift, meta}.
   * @returns {Promise<object>} Whether a synthetic click was sent, or why it was refused.
   * @throws {Error} When the target does not exist.
   */
  async function click(target, { x, y, button = 0, detail = 1, ...mods } = {}) {
    const el = resolveTarget(target, true), box = el.getBoundingClientRect();
    const at = { clientX: x ?? box.left + box.width / 2, clientY: y ?? box.top + box.height / 2 };
    const blocked = () => {
      const reason = clickBarrier(el, at.clientX, at.clientY);
      return reason && { clicked: false, reason, tag: el.tagName, trusted: false };
    };
    let refusal = blocked();
    if (refusal) return refusal;
    const base = { bubbles: true, cancelable: true, composed: true, view: window, button, detail, ...at, ...modifiers(mods) };
    const pointer = { ...base, pointerId: 1, pointerType: 'mouse', isPrimary: true, width: 1, height: 1 };
    el.dispatchEvent(new PointerEvent('pointerover', { ...pointer, buttons: 0 })); el.dispatchEvent(new MouseEvent('mouseover', { ...base, buttons: 0 }));
    el.dispatchEvent(new PointerEvent('pointermove', { ...pointer, buttons: 0 })); el.dispatchEvent(new MouseEvent('mousemove', { ...base, buttons: 0 }));
    // A hover, press or focus handler can show an overlay, disable or replace the button.
    refusal = blocked();
    if (refusal) return refusal;
    el.dispatchEvent(new PointerEvent('pointerdown', { ...pointer, buttons: 1, pressure: 0.5 }));
    const down = el.dispatchEvent(new MouseEvent('mousedown', { ...base, buttons: 1 }));
    if (down && typeof el.focus === 'function') el.focus({ preventScroll: true });
    el.dispatchEvent(new PointerEvent('pointerup', { ...pointer, buttons: 0, pressure: 0 }));
    el.dispatchEvent(new MouseEvent('mouseup', { ...base, buttons: 0 }));
    refusal = blocked();
    if (refusal) return refusal;
    const allowed = el.dispatchEvent(new MouseEvent('click', { ...base, buttons: 0 }));
    await tick();
    return { clicked: true, defaultPrevented: !allowed, tag: el.tagName, trusted: false };
  }
  const KEYS = { Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Home: 36, End: 35, PageUp: 33, PageDown: 34, ' ': 32, Space: 32, Insert: 45 };
  /**
   * Dispatch keydown then keyup (never keypress, which broke Medium's shortcuts) on the focused element. Events only:
   * the browser performs no default action for synthetic keys, so a page's own handlers must react (editors do).
   * @param {string} name Key such as "Enter", "a", "6", "F5", or a combination "Control+Alt+6".
   * @param {object} [mods] {ctrl, alt, shift, meta} (added to any combination in name).
   * @returns {Promise<{handled: boolean, key: string}>} handled: the page cancelled the keydown (it acted on it).
   * @throws {TypeError} For an empty key.
   */
  async function key(name, mods = {}) {
    if (typeof name !== 'string' || !name.length) throw new TypeError('sm.key needs a key name.');
    const parts = name.length > 1 && name.includes('+') ? name.split('+') : [name], flags = { ...mods };
    for (const part of parts.slice(0, -1)) { const p = part.toLowerCase(); if (p === 'control' || p === 'ctrl') flags.ctrl = true; else if (p === 'alt') flags.alt = true; else if (p === 'shift') flags.shift = true; else if (p === 'meta' || p === 'cmd') flags.meta = true; }
    let keyName = parts[parts.length - 1]; if (keyName === 'Space') keyName = ' ';
    const upper = keyName.length === 1 ? keyName.toUpperCase() : keyName;
    const keyCode = KEYS[keyName] ?? (/^F([1-9]|1[0-2])$/.test(keyName) ? 111 + Number(keyName.slice(1)) : upper.length === 1 ? upper.charCodeAt(0) : 0);
    const code = keyName === ' ' ? 'Space' : /^[a-z]$/i.test(keyName) ? 'Key' + upper : /^[0-9]$/.test(keyName) ? 'Digit' + keyName : keyName;
    const target = deepActive() || document.body;
    const init = { key: keyName, code, keyCode, which: keyCode, bubbles: true, cancelable: true, composed: true, ...modifiers(flags) };
    const allowed = target.dispatchEvent(new KeyboardEvent('keydown', init));
    target.dispatchEvent(new KeyboardEvent('keyup', init));
    await tick();
    return { handled: !allowed, key: keyName };
  }
  /**
   * Put the caret or a selection into an element: input/textarea through setSelectionRange, other elements through
   * a DOM Range over their text.
   * @param {Element|string|object} target Element or query.
   * @param {'start'|'end'|'all'|number} [start='end'] Caret position or selection start (text offset).
   * @param {number} [end] Selection end (text offset); defaults to start (a caret).
   * @returns {{selected: string, reason?: string}} Selected text, or an empty string for a caret or unsupported range.
   * @throws {Error} When the target does not exist.
   */
  function select(target, start = 'end', end) {
    const el = resolveTarget(target);
    if (typeof el.setSelectionRange === 'function' && typeof el.value === 'string') {
      el.focus({ preventScroll: true });
      // Input types like email and number expose the method but reject all offsets.
      if (el.selectionStart == null) return { selected: '', reason: 'selection-unsupported' };
      const length = el.value.length, a = start === 'all' || start === 'start' ? 0 : start === 'end' ? length : Number(start), b = start === 'all' ? length : end === undefined ? a : Number(end);
      el.setSelectionRange(a, b); return { selected: el.value.slice(a, b) };
    }
    const range = document.createRange();
    if (start === 'all') range.selectNodeContents(el);
    else if (start === 'start' || start === 'end') { range.selectNodeContents(el); range.collapse(start === 'start'); }
    else {
      // Walk text nodes to turn text offsets into DOM positions.
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT); let offset = 0, node; const place = (wanted, setter) => {
        walker.currentNode = el; offset = 0;
        while ((node = walker.nextNode())) { if (offset + node.length >= wanted) { setter(node, wanted - offset); return true; } offset += node.length; }
        setter(el, el.childNodes.length); return false;
      };
      place(Number(start), (n, o) => range.setStart(n, o)); place(end === undefined ? Number(start) : Number(end), (n, o) => range.setEnd(n, o));
    }
    const host = el.isContentEditable ? el.closest('[contenteditable="true"]') || el : null;
    if (host && document.activeElement !== host) host.focus({ preventScroll: true });
    const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range);
    return { selected: range.toString() };
  }
  /**
   * Give an editor first refusal via beforeinput. A cancellation may mean the editor did the work itself or it
   * rejected the edit. Never send the same edit twice. Measure the final text after input handlers have run.
   * @param {string} text Text to insert. @param {object} [options] {into: element or query to focus first}.
   * @returns {Promise<object>} Confirmed UTF-16 units, requested units, route, completion and optional reason.
   * @throws {TypeError} When text is not a string.
   */
  async function type(text, { into } = {}) {
    if (typeof text !== 'string') throw new TypeError('sm.type needs text.');
    const host = into != null ? resolveTarget(into, true) : deepActive();
    const refused = reason => ({ typed: 0, attempted: text.length, complete: false, via: 'none', reason });
    const reason = unwritable(host);
    if (reason) return refused(reason);
    if (into != null) {
      host.focus({ preventScroll: true });
      if (host !== deepActive()) return refused('focus-changed');
      if (host.selectionStart != null) select(host, 'end');
    }
    if (host !== deepActive() || unwritable(host)) return refused('target-changed');
    const field = host.matches('input,textarea');
    const read = () => field ? host.value : host.textContent.replaceAll('\u00a0', ' ');
    const before = read(), start = host.selectionStart, end = host.selectionEnd;
    /** Observe only the intended edit, without exposing field contents in the reply.
     * @param {string} via Route taken. @returns {Promise<object>} Confirmation after a turn of the event loop.
     */
    async function observed(via) {
      await tick();
      if (!host.isConnected) return { ...refused('detached'), via };
      const after = read();
      let typed = 0;
      if (after !== before) {
        let left = start, right = end;
        if (left == null) {
          // No selection offsets in a rich editor. Keep the common prefix and suffix outside the changed span.
          left = 0;
          while (left < before.length && before[left] === after[left]) left++;
          right = before.length;
          while (right > left && after.length - (before.length - right) > left &&
            before[right - 1] === after[after.length - (before.length - right) - 1]) right--;
        }
        const size = after.length - before.length + right - left;
        if (size > 0 && size <= text.length &&
            after === before.slice(0, left) + text.slice(0, size) + before.slice(right)) typed = size;
      }
      const complete = typed === text.length;
      return { typed, attempted: text.length, complete, via, ...(!complete ? { reason: typed ? 'partial' : after === before ? 'unchanged' : 'unverified' } : {}) };
    }
    if (!text) return observed('none');
    const allowed = host.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertText', data: text, bubbles: true, cancelable: true, composed: true }));
    if (!allowed || read() !== before) return observed('beforeinput');
    // Never retarget after beforeinput: it can synchronously change focus, remove or lock the editor.
    if (host !== deepActive() || unwritable(host)) return refused('target-changed');
    // Explicit "into" appends even on fields whose caret cannot be positioned. Preserve native editing for
    // a caller typing at an existing caret and for rich editors.
    if (!(into != null && field && start == null) &&
        (document.execCommand('insertText', false, text) || read() !== before)) return observed('insertText');
    if (!field) return observed('none');
    if (host !== deepActive() || unwritable(host)) return refused('target-changed');
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(host), 'value')?.set;
    const a = start ?? before.length, b = end ?? a;
    const room = host.maxLength < 0 ? text.length : Math.max(0, host.maxLength - before.length + b - a);
    const insert = text.slice(0, room).replace(/[\uD800-\uDBFF]$/, '');
    if (!insert || !setter) return observed('none');
    const value = before.slice(0, a) + insert + before.slice(b);
    if (host.type === 'number') {
      // A native number setter silently clears the entire field on invalid input. Try it off the page first.
      const probe = document.createElement('input');
      probe.type = 'number'; probe.value = value;
      if (probe.value !== value) return refused('invalid-number');
    }
    setter.call(host, value);
    if (start != null) host.setSelectionRange(a + insert.length, a + insert.length);
    host.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: insert }));
    return observed('value');
  }
  /**
   * Give files to an <input type="file"> as if chosen in its dialog (DataTransfer, then input and change events).
   * @param {Element|string|object} input The file input or a query for it.
   * @param {File|Blob|Array<File|Blob>} files Files (a Blob gets the name "file").
   * @returns {{files: number}} How many files the input now holds.
   * @throws {Error} When the input does not exist or is not a file input.
   */
  function setFiles(input, files) {
    const el = resolveTarget(input);
    if (el.tagName !== 'INPUT' || el.type !== 'file') throw new Error('sm.setFiles needs an <input type="file">.');
    const transfer = new DataTransfer();
    for (const item of Array.isArray(files) ? files : [files]) transfer.items.add(item instanceof File ? item : new File([item], 'file', { type: item?.type || '' }));
    el.files = transfer.files;
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true })); el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
    return { files: el.files.length };
  }
  /**
   * Catch the next file dialog the page tries to open (input.click() or showPicker() on a file input), without opening
   * it: the promise resolves with that input, ready for sm.setFiles. Use when a site creates its input on demand.
   * @param {object} [options] {timeout=10000 ms}.
   * @returns {Promise<HTMLInputElement>} The input the page wanted to open.
   * @throws {Error} When no dialog was requested in time (the patch is removed either way).
   */
  function nextFileInput({ timeout = 10000 } = {}) {
    return new Promise((resolve, reject) => {
      const proto = HTMLInputElement.prototype, originalClick = proto.click, originalPicker = proto.showPicker;
      let settled = false;
      /** Put the page's own click/showPicker back. @returns {void} */
      const restore = () => { proto.click = originalClick; if (originalPicker) proto.showPicker = originalPicker; };
      /** Capture the first file input that asks for a dialog (called with the input as this). @returns {undefined} No dialog opens. */
      const take = function () { if (this.type !== 'file' || settled) return (this.type === 'file' ? undefined : originalClick.call(this)); settled = true; restore(); resolve(this); };
      proto.click = function click() { return this.type === 'file' ? take.call(this) : originalClick.call(this); };
      if (originalPicker) proto.showPicker = function showPicker() { return this.type === 'file' ? take.call(this) : originalPicker.call(this); };
      sleep(timeout).then(() => { if (!settled) { settled = true; restore(); reject(new Error(`sm.nextFileInput: the page opened no file dialog within ${timeout} ms.`)); } });
    });
  }

  const sm = Object.freeze({ version: '0.10.2', tick, sleep, frame, waitFor, keepRendering, visible, find, findAll, snapshot, click, type, key, select, setFiles, nextFileInput, roleOf, nameOf });

  // ----------------------------------------------------------------------------------------------- staging
  /**
   * Store one part of a staged input (large args text, or file bytes as base64) or create the stage.
   * @param {object} part {id, seq, total, kind:'text'|'base64', data, budget (stagedPageBytes)}.
   * @returns {{have: number, total: number}} Parts held so far.
   * @throws {Error} BUDGET_EXCEEDED when the page would hold more than its staged budget; Error for a bad part.
   */
  function stagePut({ id, seq, total, kind, data, budget }) {
    let stage = stages.get(id);
    if (!stage) { stage = { kind, total, parts: new Array(total), have: 0, bytes: 0, touched: Date.now() }; stages.set(id, stage); }
    if (stage.total !== total || stage.kind !== kind || seq < 0 || seq >= total || stage.parts[seq] !== undefined) throw new Error('Invalid staged part.');
    let value = data;
    if (kind === 'base64') { const binary = atob(data); value = new Uint8Array(binary.length); for (let i = 0; i < binary.length; i++) value[i] = binary.charCodeAt(i); }
    const size = kind === 'base64' ? value.length : value.length * 2;
    if (stagedBytes + size > budget) { stages.delete(id); stagedBytes -= stage.bytes; throw Object.assign(new Error(`Staged data in this page would exceed its budget (config.json budgets.stagedPageBytes).`), { code: 'BUDGET_EXCEEDED' }); }
    stage.parts[seq] = value; stage.have++; stage.bytes += size; stagedBytes += size; stage.touched = Date.now();
    return { have: stage.have, total: stage.total };
  }
  /**
   * Remove a stage and release its budget.
   * @param {string} id Stage id. @returns {boolean} Whether it existed.
   */
  function stageDrop(id) { const stage = stages.get(id); if (!stage) return false; stagedBytes -= stage.bytes; stages.delete(id); return true; }
  /**
   * The complete text of a text stage (then dropped).
   * @param {string} id Stage id. @returns {string} Joined text.
   * @throws {Error} When the stage is missing or incomplete.
   */
  function stageText(id) {
    const stage = stages.get(id);
    if (!stage || stage.have !== stage.total) throw new Error('A staged input is missing or incomplete.');
    stageDrop(id);
    return stage.kind === 'text' ? stage.parts.join('') : new TextDecoder().decode(concat(stage.parts));
  }
  /**
   * Join byte chunks.
   * @param {Uint8Array[]} chunks Parts. @returns {Uint8Array} One buffer.
   */
  function concat(chunks) { let size = 0; for (const chunk of chunks) size += chunk.length; const out = new Uint8Array(size); let at = 0; for (const chunk of chunks) { out.set(chunk, at); at += chunk.length; } return out; }
  /**
   * A read-only handle on a staged file, as the body sees files.<name>.
   * @param {object} spec {name, stage, type, size}. @returns {object} {name, type, size, blob(), file(), arrayBuffer(), bytes(), text(), json()}.
   * @throws {Error} When the stage is missing or incomplete.
   */
  function fileHandle(spec) {
    const stage = stages.get(spec.stage);
    if (!stage || stage.have !== stage.total) throw new Error(`The file ${spec.name} did not arrive completely.`);
    const chunks = stage.parts, baseName = String(spec.name).split(/[\\/]/).pop();
    return Object.freeze({
      name: spec.name, type: spec.type, size: spec.size,
      blob: () => new Blob(chunks, { type: spec.type }),
      file: () => new File(chunks, spec.fileName || baseName, { type: spec.type }),
      bytes: () => concat(chunks),
      arrayBuffer: async () => concat(chunks).buffer,
      text: async () => new TextDecoder().decode(concat(chunks)),
      json: async () => JSON.parse(new TextDecoder().decode(concat(chunks)))
    });
  }
  /**
   * Keep a large result text in the page so the extension can pull it in slices.
   * @param {string} text Result JSON. @returns {{id: string, chars: number}} Stage handle.
   */
  function stageResult(text) { const id = 'r-' + Math.random().toString(36).slice(2) + Date.now().toString(36); stages.set(id, { kind: 'result', text, total: 1, have: 1, bytes: text.length * 2, touched: Date.now() }); stagedBytes += text.length * 2; return { id, chars: text.length }; }
  /**
   * One slice of a staged result.
   * @param {string} id Stage id. @param {number} start First character. @param {number} end Past the last character.
   * @returns {string} The slice ("" past the end).
   * @throws {Error} When the result stage is missing.
   */
  function slice(id, start, end) { const stage = stages.get(id); if (!stage || stage.kind !== 'result') throw new Error('The staged result is missing.'); stage.touched = Date.now(); return stage.text.slice(start, end); }

  // ----------------------------------------------------------------------------------------------- jobs
  /**
   * Store a bundled codeFile module's default export.
   * @param {string} hash Bundle hash. @param {Function} fn Default export (async function(args, {sm, job, files})).
   * @returns {void}
   * @throws {TypeError} When the module has no function default export.
   */
  function defineModule(hash, fn) { if (typeof fn !== 'function') throw new TypeError('A codeFile module must export a default function.'); modules.set(hash, fn); }
  /**
   * Whether a bundled module is installed here.
   * @param {string} hash Bundle hash. @returns {boolean} Installed.
   */
  function hasModule(hash) { return modules.has(hash); }
  /**
   * Wake everyone waiting on a job.
   * @param {object} record Job record. @returns {void}
   */
  function notify(record) { const waiters = record.waiters; record.waiters = []; for (const wake of waiters) wake(); }
  /**
   * Call fn once after ms, on time also in a hidden tab, unless the returned cancel() runs first. It is sleep()'s
   * scheme with a way out: a plain timer while timers are on time; otherwise a timer for all but the last 1.1 s and
   * ticks for the rest. Until 0.10.1 the runtime's own waits (evaluate's waitMs, a job read's waitMs) were plain
   * timers, so in a hidden tab a 100 ms wait lasted a second or more (Chrome and Firefox clamp hidden tabs' timers;
   * measured 2026-12-17: a job that threw after 300 ms had already failed when a waitMs:100 call answered).
   * @param {number} ms Delay (negative or invalid counts as 0). @param {Function} fn Called once, unless cancelled.
   * @returns {Function} cancel(): fn does not run and any remaining ticks stop.
   */
  function preciseTimeout(ms, fn) {
    let cancelled = false, timer = null;
    const end = performance.now() + Math.max(0, Number(ms) || 0);
    (async () => {
      const coarse = end - performance.now() - (document.hidden || timersSlow ? 1100 : 0);
      if (coarse > 0) {
        await new Promise(resolve => { timer = setTimeout(resolve, coarse); });
        if (cancelled) return;
      }
      while (!cancelled && performance.now() < end) await tick();
      if (!cancelled) fn();
    })();
    return () => { cancelled = true; if (timer !== null) clearTimeout(timer); };
  }
  /**
   * Wait until the job changes (notify: progress, a log line, its end) or until a deadline, whichever comes first; the
   * deadline is kept also in a hidden tab, and a waiter that timed out removes itself so long jobs do not pile them up.
   * @param {object} record Job record. @param {number} until performance.now() deadline.
   * @returns {Promise<void>} Resolves on the change or the deadline.
   */
  function nextChange(record, until) {
    return new Promise(resolve => {
      /** Stops the deadline timer; replaced by preciseTimeout's own cancel right below. @returns {void} */
      let cancel = () => {};
      /** Settle once: stop the timer and leave the waiter list. @returns {void} */
      const wake = () => { cancel(); const index = record.waiters.indexOf(wake); if (index >= 0) record.waiters.splice(index, 1); resolve(); };
      record.waiters.push(wake);
      cancel = preciseTimeout(until - performance.now(), wake);
    });
  }
  /**
   * The job as JSON text for the extension.
   * @param {object} record Job record. @param {number} since Last event sequence the caller saw.
   * @param {number} maxInline Larger results are staged for slicing instead of embedded.
   * @returns {string} JSON envelope.
   */
  function view(record, since, maxInline) {
    const out = { ok: true, jobId: record.id, state: record.state, progress: record.progress, events: record.events.filter(event => event.seq > since), lastSeq: record.seq, elapsedMs: Math.round((record.endedAt || Date.now()) - record.startedAt), cancelRequested: record.cancelRequested };
    if (record.state === 'done') {
      if (record.resultText === undefined) out.resultType = 'undefined';
      else if (record.resultText.length > maxInline) { out.resultType = 'json'; out.resultStage = record.resultStage ||= stageResult(record.resultText); }
      else { out.resultType = 'json'; return JSON.stringify(out).slice(0, -1) + ',"result":' + record.resultText + '}'; }
    }
    if (record.state === 'failed') out.error = record.error;
    return JSON.stringify(out);
  }
  /**
   * Start one evaluate body as a job and wait up to spec.waitMs for it.
   * @param {object} spec {jobId, waitMs, maxInline, maxResult, args?, argsStage?, files?: [{name, stage, type, size, fileName}], budget}.
   * @param {Function} factory (sm, job, files) => async function(args): the user's body in its closure.
   * @returns {Promise<string>} JSON envelope: done (with result or resultStage), failed (with error) or running.
   */
  async function start(spec, factory) {
    const controller = new AbortController();
    const record = { id: spec.jobId, state: 'running', progress: null, events: [], seq: 0, startedAt: Date.now(), endedAt: 0, waiters: [], cleanups: [], cancelRequested: false, controller };
    jobs.set(spec.jobId, record);
    const job = Object.freeze({
      id: spec.jobId, signal: controller.signal,
      /** @param {unknown} value Latest progress (JSON-safe). @returns {void} */
      progress(value) { try { record.progress = JSON.parse(JSON.stringify(value ?? null)); } catch { record.progress = String(value); } notify(record); },
      /** @param {unknown} text One log line (kept: the last 500). @returns {void} */
      log(text) { record.events.push({ seq: ++record.seq, at: new Date().toISOString(), log: String(text).slice(0, 2000) }); if (record.events.length > 500) record.events.splice(0, record.events.length - 500); notify(record); },
      /** @param {Function} fn Run when the job ends (any outcome). @returns {void} */
      onEnd(fn) { if (typeof fn === 'function') record.cleanups.push(fn); }
    });
    // keepRendering() calls made during this job are undone when it ends, so a forgotten stop cannot spin forever.
    const jobSm = Object.freeze({ ...sm, keepRendering() { const stop = keepRendering(); record.cleanups.push(stop); return stop; } });
    const files = {};
    let args;
    /**
     * Settle the job once: store the outcome, run end hooks (keepRendering stops, job.onEnd), drop staged files, wake waiters.
     * @param {'done'|'failed'} state Outcome. @param {string|object|undefined} value Result JSON text, or the error object.
     * @returns {void} Later calls are ignored.
     */
    const finish = (state, value) => {
      if (record.state !== 'running') return;
      record.state = state; record.endedAt = Date.now();
      if (state === 'done') record.resultText = value; else record.error = value;
      for (const cleanup of record.cleanups.splice(0)) { try { cleanup(); } catch { /* cleanup must not change the outcome */ } }
      for (const item of spec.files || []) stageDrop(item.stage);
      // A job nobody reads again (most of them: they finish within their wait) must not keep its result for the life of
      // the page; ten minutes leave an agent time to come back for a job it lost track of.
      forgetLater(record, FORGET_UNREAD_MS);
      notify(record);
    };
    try {
      for (const item of spec.files || []) files[item.name] = fileHandle(item);
      args = spec.argsStage ? JSON.parse(stageText(spec.argsStage)) : spec.args ?? [];
      const fn = factory(jobSm, job, Object.freeze(files));
      Promise.resolve().then(() => fn.call(globalThis, args)).then(value => {
        try { finish('done', value === undefined ? undefined : encodeJson(value, spec.maxResult)); }
        catch (error) { finish('failed', { code: error?.code || 'SERIALIZATION_ERROR', message: String(error?.message || error).slice(0, 1000) }); }
      }, error => {
        let message = 'Evaluation failed', stack = '';
        try { message = String(error?.message || error).slice(0, 1000); stack = String(error?.stack || '').slice(0, 4096); } catch { /* hostile error object */ }
        finish('failed', { code: error?.name === 'AbortError' || controller.signal.aborted && error === controller.signal.reason ? 'CANCELLED' : 'EXECUTION_ERROR', message, ...(stack ? { stack } : {}) });
      });
    } catch (error) { finish('failed', { code: error?.code || 'EXECUTION_ERROR', message: String(error?.message || error).slice(0, 1000) }); }
    if (record.state === 'running') {
      // Progress notifications also wake the waiter; keep waiting until the job ends or the time is up.
      const until = performance.now() + Math.max(0, spec.waitMs - (Date.now() - record.startedAt));
      while (record.state === 'running' && performance.now() < until) await nextChange(record, until);
    }
    // Finished within its wait: the caller gets the result now (a big one is sliced out of its stage in the next
    // seconds), so the record is only kept for a retried read.
    if (record.state !== 'running') forgetLater(record, FORGET_RETURNED_MS);
    return view(record, 0, spec.maxInline);
  }
  /**
   * Read a job, optionally cancel it, and wait up to waitMs for it to end (until:'done', the default) or also for its
   * next log event (until:'event'), so a chatty job does not force one call per log line.
   * @param {object} request {jobId, since, waitMs, cancel, until, maxInline}.
   * @returns {Promise<string>} JSON envelope like start(), or {ok:false, missing:'job'}.
   */
  async function read({ jobId, since = 0, waitMs = 0, cancel = false, until = 'done', maxInline }) {
    const record = jobs.get(jobId);
    if (!record) return JSON.stringify({ ok: false, missing: 'job' });
    if (cancel && record.state === 'running' && !record.cancelRequested) { record.cancelRequested = true; record.controller.abort(new DOMException('Cancelled by scriptmcp_job', 'AbortError')); notify(record); }
    const end = performance.now() + waitMs;
    while (record.state === 'running' && !(until === 'event' && record.events.some(event => event.seq > since)) && performance.now() < end) await nextChange(record, end);
    const text = view(record, since, maxInline);
    // A finished job is forgotten a minute after it was read, leaving time for a retried read to see the result.
    if (record.state !== 'running') forgetLater(record, FORGET_READ_MS);
    return text;
  }
  /**
   * Forget a finished job (and its staged result) after ms, keeping the earliest deadline asked for. Until 0.10.1 a job
   * was forgotten only a minute after a scriptmcp_job read, so every evaluate that finished within its wait (nearly all
   * of them) kept its whole result text in the page until the page unloaded: hundreds of calls in one long-lived tab,
   * or a few results of tens of MB, stayed in the owner's page.
   * @param {object} record Finished job record. @param {number} ms Delay; a later, longer request never postpones it.
   * @returns {void}
   */
  function forgetLater(record, ms) {
    const at = Date.now() + ms;
    if (record.forgetAt && record.forgetAt <= at) return;
    if (record.forgetTimer) clearTimeout(record.forgetTimer);
    record.forgetAt = at;
    record.forgetTimer = setTimeout(() => {
      // Only this record: a newer job can never reuse the id, but the check keeps the delete exact.
      if (jobs.get(record.id) === record) jobs.delete(record.id);
      if (record.resultStage) stageDrop(record.resultStage.id);
    }, ms);
  }
  /**
   * Factory for codeFile modules: the module's default export receives (args, {sm, job, files}).
   * @param {string} hash Bundle hash. @returns {Function} (sm, job, files) => async function(args).
   * @throws {Error} When the module is not installed (the extension then installs it and retries).
   */
  function moduleFactory(hash) {
    const fn = modules.get(hash);
    if (!fn) throw Object.assign(new Error('Module not installed.'), { code: 'MODULE_MISSING' });
    return (moduleSm, job, files) => async function (args) { return fn(args, { sm: moduleSm, job, files }); };
  }

  // Stages and finished jobs nobody collects are dropped after ten minutes, so an abandoned call cannot pin memory.
  setInterval(() => {
    const now = Date.now();
    for (const [id, stage] of stages) if (now - stage.touched > 600000) stageDrop(id);
  }, 60000);

  Object.defineProperty(globalThis, KEY, { value: Object.freeze({ version, sm, start, read, stagePut, stageDrop, slice, defineModule, hasModule, moduleFactory, jobs: () => [...jobs.keys()] }), configurable: true, enumerable: false });
}
