/** Firefox USER_SCRIPT sandboxes do not dispatch later exceptions to Window error listeners. */

/** Wrap callbacks inside one privileged Firefox realm without changing MAIN or Promise intrinsics.
 * @param {Function} report Authenticated runtime reporter. @param {object} [realm] Native USER realm (test seam).
 * @returns {{bindings:object,consume:Function}} Lexical scheduling bindings and native-event deduplication.
 */
export function callbackDiagnostics(report, realm = globalThis) {
  const apply = Reflect.apply, observed = new WeakMap(), listeners = new WeakMap();
  const nativeTimeout = realm.setTimeout, nativePromise = realm.Promise || Promise;
  /** Report once here; suppress the corresponding native error event if a browser also emits one. @param {*} error Failure. @returns {void} */
  function failure(error) {
    if (error && (typeof error === 'object' || typeof error === 'function')) {
      observed.set(error, (observed.get(error) || 0) + 1);
      // Keep only weak references between tasks. Reusing an Error later must still report it.
      const ref = new WeakRef(error);
      apply(nativeTimeout, realm, [() => { const value = ref.deref(); if (value) observed.delete(value); }, 0]);
    }
    report(error, 'callback');
  }
  /** Preserve native callback this/arguments and console exceptions; observe otherwise-ignored returned promises. @param {Function} fn Callback. @param {*} receiver Native this. @param {Array} args Arguments. @returns {*} Original result. */
  function invoke(fn, receiver, args) {
    try {
      const result = apply(fn, receiver, args);
      if (result && typeof result.then === 'function') nativePromise.resolve(result).catch(failure);
      return result;
    } catch (error) { failure(error); throw error; }
  }
  const bindings = {};
  for (const name of ['setTimeout', 'setInterval', 'queueMicrotask', 'requestAnimationFrame', 'requestIdleCallback']) {
    const native = realm[name];
    if (typeof native !== 'function') continue;
    bindings[name] = function (callback, ...args) {
      // String timer handlers keep the browser's own parsing/scope and receive no execution privileges.
      const wrapped = typeof callback === 'function' ? function (...values) { return invoke(callback, this, values); } : callback;
      return apply(native, realm, [wrapped, ...args]);
    };
  }
  // Firefox gives each named USER_SCRIPT world its own EventTarget prototype.
  // Verified in real Firefox: neither MAIN nor a second USER world sees these changes.
  // Keep one stable wrapper per listener so native once, capture, signal and removal semantics survive.
  const prototype = realm.EventTarget?.prototype;
  if (prototype) {
    const add = Object.getOwnPropertyDescriptor(prototype, 'addEventListener');
    const remove = Object.getOwnPropertyDescriptor(prototype, 'removeEventListener');
    if (typeof add?.value === 'function' && typeof remove?.value === 'function') {
      /** Return the same callback identity for every add/remove of this listener. @param {*} listener Native listener. @returns {*} Listener wrapper. */
      function wrap(listener) {
        if (!listener || !['object', 'function'].includes(typeof listener)) return listener;
        if (!listeners.has(listener)) listeners.set(listener, function (...args) {
          // Object listeners resolve handleEvent when fired, not when registered.
          if (typeof listener === 'function') return invoke(listener, this, args);
          let method; try { method = listener.handleEvent; } catch (error) { failure(error); throw error; }
          return invoke(method, listener, args);
        });
        return listeners.get(listener);
      }
      Object.defineProperty(prototype, 'addEventListener', { ...add, value: function (type, listener, options) { return apply(add.value, this, [type, wrap(listener), options]); } });
      Object.defineProperty(prototype, 'removeEventListener', { ...remove, value: function (type, listener, options) { return apply(remove.value, this, [type, listeners.get(listener) || listener, options]); } });
    }
  }
  return { bindings, consume(error) {
    const count = error && (typeof error === 'object' || typeof error === 'function') && observed.get(error);
    if (!count) return false;
    if (count > 1) observed.set(error, count - 1); else observed.delete(error);
    return true;
  } };
}
