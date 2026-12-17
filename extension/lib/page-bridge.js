/** Synchronous page-object bridge. MAIN receives no userscript source, GM bindings or capabilities. */

/** Expose page objects through bounded reflection, and only user values explicitly passed back to the page.
 * @param {string} channel Per-script event namespace, not an authentication secret.
 * @param {'main'|'user'} side Execution world.
 * @param {Function} [onError] Reports exceptions in callbacks exported by the userscript.
 * @returns {{root:object,whenReady:Function}} Page-window proxy and startup ordering helper.
 * @throws {Error} Unsupported values, stale references, oversized messages, or unavailable page bridge.
 */
export function pageBridgeEndpoint(channel, side, onError) {
  const other = side === 'main' ? 'user' : 'main', objects = new Map(), identities = new WeakMap(), proxies = new Map(), remote = new WeakMap();
  const nodes = new Map(), nodeIds = new WeakMap(), waiting = new Map(), readyCallbacks = [];
  let nextObject = 1, nextNode = 1, nextRequest = 1, ready = side === 'main';
  const sendEvent = document.dispatchEvent.bind(document), listen = document.addEventListener.bind(document);
  const EventType = CustomEvent, NodeEvent = FocusEvent;
  const MAX_REFERENCES = 10000, MAX_MESSAGE = 2 * 1024 * 1024;
  const forbidden = new Set(['constructor', '__proto__', 'prototype', 'caller', 'arguments']);
  const realmInternals = new WeakSet(), NativePromise = Promise;
  if (side === 'user') {
    // Capture identities before user code runs. A denylist of property names is
    // insufficient: __lookupGetter__ can otherwise export the intrinsic __proto__
    // getter and walk straight into this realm's Object.prototype.
    const queue = [globalThis, globalThis.chrome, globalThis.chrome?.runtime, globalThis.browser, globalThis.browser?.runtime,
      Object.getPrototypeOf(async function () {}), Object.getPrototypeOf(function* () {}), Object.getPrototypeOf(async function* () {})];
    const globals = Object.getOwnPropertyDescriptors(globalThis);
    for (const [name, descriptor] of Object.entries(globals)) if (typeof descriptor.value === 'function' || ['Math', 'JSON', 'Reflect', 'Intl', 'WebAssembly', 'Atomics', 'console'].includes(name)) queue.push(descriptor.value);
    for (let index = 0; index < queue.length; index++) {
      const object = queue[index]; if (!object || !['object', 'function'].includes(typeof object) || realmInternals.has(object)) continue;
      realmInternals.add(object);
      // Do not traverse arbitrary global state. Browser namespace methods are
      // captured too, so a native runtime binding cannot be returned as a callback.
      if (object === globalThis) continue;
      for (const descriptor of Object.values(Object.getOwnPropertyDescriptors(object))) {
        for (const value of [descriptor.value, descriptor.get, descriptor.set]) if (value && ['object', 'function'].includes(typeof value)) queue.push(value);
      }
      const prototype = Object.getPrototypeOf(object); if (prototype) queue.push(prototype);
    }
  }
  if (side === 'main') { objects.set(0, globalThis); identities.set(globalThis, 0); }
  /** Encode property keys without evaluating text. @param {string|symbol} key Key. @returns {object|string} Wire key. */
  function keyOut(key) {
    if (typeof key !== 'symbol') return String(key);
    const shared = Symbol.keyFor(key); if (shared !== undefined) return { shared };
    const known = Object.getOwnPropertyNames(Symbol).find(name => Symbol[name] === key);
    if (known) return { known };
    throw new Error('unsafeWindow cannot transfer unique symbol keys.');
  }
  /** Decode a supported property key. @param {object|string} key Wire key. @returns {string|symbol} Key. */
  function keyIn(key) { return typeof key === 'string' ? key : typeof key?.shared === 'string' ? Symbol.for(key.shared) : typeof Symbol[key?.known] === 'symbol' ? Symbol[key.known] : (() => { throw new Error('Invalid page property key.'); })(); }
  /** Send JSON only; DOM nodes travel in a native event field, never JS objects/functions across worlds. @param {string} name Event suffix. @param {object} value Envelope. @returns {void} */
  function emit(name, value) { const text = JSON.stringify(value); if (text.length > MAX_MESSAGE) throw new Error('unsafeWindow bridge message is too large.'); sendEvent(new EventType(channel + name, { detail: text })); }
  /** Encode a value/reference. @param {unknown} value Value. @returns {object} Wire value. */
  function encode(value) {
    if (value === undefined) return { t: 'undefined' };
    if (typeof value === 'bigint') return { t: 'bigint', v: String(value) };
    if (typeof value === 'number' && !Number.isFinite(value)) return { t: 'number', v: String(value) };
    if (typeof value === 'symbol') return { t: 'symbol', v: keyOut(value) };
    if (value === null || !['object', 'function'].includes(typeof value)) return { t: 'value', v: value };
    if (side === 'user' && realmInternals.has(value)) throw new Error('Privileged realm internals cannot be exported to the page.');
    const foreign = remote.get(value); if (foreign) return foreign;
    // Native event relatedTarget transfers even detached DOM nodes without moving them.
    if (typeof Node !== 'undefined' && value instanceof Node) {
      let id = nodeIds.get(value); if (!id) { if (nodes.size >= MAX_REFERENCES) throw new Error('unsafeWindow DOM reference limit reached.'); id = nextNode++; nodeIds.set(value, id); nodes.set(id, value); }
      sendEvent(new NodeEvent(channel + ':node:' + other, { detail: id, relatedTarget: value }));
      return { t: 'node', id };
    }
    let id = identities.get(value);
    if (id === undefined) { if (objects.size >= MAX_REFERENCES) throw new Error('unsafeWindow object reference limit reached.'); id = nextObject++; identities.set(value, id); objects.set(id, value); }
    return { t: 'ref', side, id, kind: typeof value === 'function' ? 'function' : value instanceof NativePromise ? 'promise' : Array.isArray(value) ? 'array' : 'object' };
  }
  /** Read a remote property/perform a reflected operation synchronously. @param {number} id Remote ref. @param {string} op Operation. @param {object} [args] Arguments. @returns {*} Decoded result. */
  function request(id, op, args = {}) {
    const requestId = nextRequest++, cell = {};
    waiting.set(requestId, cell);
    try {
      emit(':request:' + other, { requestId, id, op, ...args });
      if (!Object.hasOwn(cell, 'reply')) throw new Error('unsafeWindow page bridge is unavailable.');
      if (!cell.reply.ok) throw Object.assign(new Error(cell.reply.message || 'Page operation failed.'), { name: cell.reply.name || 'Error' });
      return decode(cell.reply.value);
    } finally { waiting.delete(requestId); }
  }
  /** Reconstruct primitives or a stable proxy; USER never exposes its own global window. @param {object} value Wire value. @returns {*} Value. */
  function decode(value) {
    if (!value || typeof value !== 'object') throw new Error('Invalid page bridge value.');
    if (value.t === 'value') return value.v;
    if (value.t === 'undefined') return undefined;
    if (value.t === 'bigint') return BigInt(value.v);
    if (value.t === 'number') return Number(value.v);
    if (value.t === 'symbol') return keyIn(value.v);
    if (value.t === 'node') { if (!nodes.has(-value.id)) throw new Error('Missing DOM transfer.'); return nodes.get(-value.id); }
    if (value.t !== 'ref' || !Number.isSafeInteger(value.id) || value.id < 0 || !['main', 'user'].includes(value.side)) throw new Error('Invalid page reference.');
    if (value.side === side) { if (!objects.has(value.id)) throw new Error('Unknown exported page reference.'); return objects.get(value.id); }
    const cacheKey = value.side + ':' + value.id; if (proxies.has(cacheKey)) return proxies.get(cacheKey);
    if (proxies.size >= MAX_REFERENCES) throw new Error('unsafeWindow proxy limit reached.');
    if (value.kind === 'promise') {
      let resolve, reject; const promise = new NativePromise((yes, no) => { resolve = yes; reject = no; });
      proxies.set(cacheKey, promise); remote.set(promise, value);
      // Native resolver functions are internal, so export narrow user-defined
      // callbacks instead of leaking either realm's Promise intrinsics.
      request(value.id, 'subscribe', { resolve: encode(result => resolve(result)), reject: encode(error => reject(error)) });
      return promise;
    }
    const target = value.kind === 'function' ? function () {}.bind(null) : value.kind === 'array' ? [] : {};
    const handler = {
      get(_target, key, receiver) {
        if (value.side === 'user') {
          if (value.kind === 'array' && key === 'constructor') return Array;
          if (forbidden.has(key)) throw new Error('Privileged prototype access is not exposed to the page.');
          if (!request(value.id, 'own', { key: keyOut(key) })) return Reflect.get(target, key, receiver);
        }
        return request(value.id, 'get', { key: keyOut(key) });
      },
      set(_target, key, next) { return request(value.id, 'set', { key: keyOut(key), value: encode(next) }); },
      has(_target, key) { return value.side === 'user' && !forbidden.has(key) && Reflect.has(target, key) || request(value.id, 'has', { key: keyOut(key) }); },
      deleteProperty(_target, key) { return request(value.id, 'delete', { key: keyOut(key) }); },
      ownKeys() { return [...new Set([...Reflect.ownKeys(target), ...request(value.id, 'keys').map(keyIn)])]; },
      getOwnPropertyDescriptor(_target, key) { const own = Reflect.getOwnPropertyDescriptor(target, key); if (own && !own.configurable) return own; const info = request(value.id, 'descriptor', { key: keyOut(key) }); return info ? { configurable: true, enumerable: info.enumerable, writable: true, value: request(value.id, 'get', { key: keyOut(key) }) } : own; },
      defineProperty(_target, key, descriptor) { if (descriptor.get || descriptor.set) throw new Error('unsafeWindow accessor descriptors are not supported.'); return request(value.id, 'define', { key: keyOut(key), descriptor: { ...descriptor, value: encode(descriptor.value) } }); },
      getPrototypeOf() { return value.side === 'user' ? Reflect.getPrototypeOf(target) : request(value.id, 'prototype'); },
      apply(_target, receiver, args) { return request(value.id, 'call', { receiver: encode(receiver), args: args.map(encode) }); },
      construct(_target, args) { return request(value.id, 'construct', { args: args.map(encode) }); }
    };
    const proxy = new Proxy(target, handler); proxies.set(cacheKey, proxy); remote.set(proxy, value); return proxy;
  }
  listen(channel + ':node:' + side, event => { if (Number.isSafeInteger(event.detail) && event.detail > 0 && event.relatedTarget instanceof Node && nodes.size < MAX_REFERENCES * 2) nodes.set(-event.detail, event.relatedTarget); });
  listen(channel + ':response:' + side, event => { if (typeof event.detail !== 'string' || event.detail.length > MAX_MESSAGE) return; try { const reply = JSON.parse(event.detail), cell = waiting.get(reply.requestId); if (cell) cell.reply = reply; } catch {} });
  listen(channel + ':request:' + side, event => {
    if (typeof event.detail !== 'string' || event.detail.length > MAX_MESSAGE) return;
    let message;
    try { message = JSON.parse(event.detail); } catch { return; }
    if (!Number.isSafeInteger(message.requestId) || !Number.isSafeInteger(message.id)) return;
    try {
      if (!objects.has(message.id)) throw new Error('Unknown exported page reference.');
      const object = objects.get(message.id), key = message.key === undefined ? undefined : keyIn(message.key);
      // A page may invoke a callback explicitly given to it, but must not climb
      // that function's prototype/constructor chain into the privileged realm.
      if (side === 'user' && (forbidden.has(key) || message.op === 'prototype')) throw new Error('Privileged prototype access is not exposed to the page.');
      let result;
      switch (message.op) {
        case 'get': result = side === 'user' && !Object.hasOwn(object, key) ? undefined : Reflect.get(object, key); break;
        case 'own': result = Object.hasOwn(object, key); break;
        case 'set': result = Reflect.set(object, key, decode(message.value)); break;
        case 'has': result = side === 'user' ? Object.hasOwn(object, key) : Reflect.has(object, key); break;
        case 'delete': result = Reflect.deleteProperty(object, key); break;
        case 'keys': result = Reflect.ownKeys(object).filter(key => side !== 'user' || !forbidden.has(key)).map(keyOut); break;
        case 'descriptor': { const descriptor = Reflect.getOwnPropertyDescriptor(object, key); result = descriptor ? { enumerable: descriptor.enumerable } : null; break; }
        case 'define': result = Reflect.defineProperty(object, key, { ...message.descriptor, value: decode(message.descriptor.value) }); break;
        case 'prototype': result = Reflect.getPrototypeOf(object); break;
        case 'call': result = Reflect.apply(object, decode(message.receiver), message.args.map(decode)); break;
        case 'construct': result = Reflect.construct(object, message.args.map(decode)); break;
        case 'subscribe': { if (!(object instanceof NativePromise)) throw new Error('Expected a Promise reference.'); const resolve = decode(message.resolve), reject = decode(message.reject); object.then(resolve, reject); result = undefined; break; }
        default: throw new Error('Unknown page bridge operation.');
      }
      // The key/descriptor replies are internal plain data, not page objects.
      const value = ['keys', 'descriptor'].includes(message.op) ? { t: 'value', v: result } : encode(result);
      emit(':response:' + other, { requestId: message.requestId, ok: true, value });
    } catch (error) {
      if (side === 'user' && ['call', 'construct'].includes(message.op)) onError?.(error, 'callback');
      emit(':response:' + other, { requestId: message.requestId, ok: false, name: String(error?.name || 'Error'), message: String(error?.message || error).slice(0, 2000) });
    }
  });
  if (side === 'main') {
    listen(channel + ':probe', () => sendEvent(new EventType(channel + ':ready')));
    sendEvent(new EventType(channel + ':ready'));
  } else {
    listen(channel + ':ready', () => { if (ready) return; ready = true; for (const callback of readyCallbacks.splice(0)) callback(); });
    sendEvent(new EventType(channel + ':probe'));
  }
  return { root: side === 'user' ? decode({ t: 'ref', side: 'main', id: 0, kind: 'object' }) : globalThis,
    whenReady(callback) { if (ready) callback(); else readyCallbacks.push(callback); } };
}
