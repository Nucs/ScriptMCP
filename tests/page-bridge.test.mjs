/** Exercise the exact serialized page bridge in separate JS realms; no browser/host state is used. */
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { pageBridgeEndpoint } from '../extension/lib/page-bridge.js';

/** Create two realms connected only by the bridge's modeled native DOM events.
 * @returns {{main:Function,user:Function}} Evaluators. @throws {Error} Bridge initialization failure.
 */
function realms() {
  const listeners = new Map();
  const document = { addEventListener(type, callback) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(callback); }, dispatchEvent(event) { for (const callback of listeners.get(event.type) || []) callback(event); return true; } };
  class CustomEvent { constructor(type, options = {}) { this.type = type; Object.assign(this, options); } }
  class Node {}
  const main = vm.createContext({ document, CustomEvent, FocusEvent: CustomEvent, Node });
  const user = vm.createContext({ document, CustomEvent, FocusEvent: CustomEvent, Node, chrome: { runtime: {} } });
  vm.runInContext(`globalThis.endpoint=(${pageBridgeEndpoint.toString()})('fixture','main');`, main);
  vm.runInContext(`globalThis.endpoint=(${pageBridgeEndpoint.toString()})('fixture','user');`, user);
  return { main: source => vm.runInContext(source, main, { timeout: 1000 }), user: source => vm.runInContext(source, user, { timeout: 1000 }) };
}

test('page cannot extract privileged intrinsic prototypes through callback __lookupGetter__', () => {
  const h = realms(); h.user('endpoint.root.callback=function callback(){return 42};');
  assert.throws(() => h.main('const getter=Reflect.apply(callback.__lookupGetter__,callback,["__proto__"]);const fp=Reflect.apply(getter,callback,[]);const op=Reflect.apply(getter,fp,[]);op.polluted="page";'), /not exposed|internals/);
  assert.equal(h.user('({}).polluted'), undefined);
  assert.throws(() => h.main('callback.constructor("return globalThis")()'), /not exposed/);
});

test('intrinsic prototypes and native reflection functions cannot be returned or exported by callbacks', () => {
  const h = realms();
  h.user('endpoint.root.proto=()=>Object.prototype; endpoint.root.getter=()=>Object.getOwnPropertyDescriptor(Object.prototype,"__proto__").get; endpoint.root.constructorFactory=()=>Function;');
  for (const expression of ['proto()', 'getter()', 'constructorFactory()']) assert.throws(() => h.main(expression), /internals/);
  assert.throws(() => h.user('endpoint.root.native=Object.getOwnPropertyDescriptor(Object.prototype,"__proto__").get'), /internals/);
  assert.equal(h.main('typeof native'), 'undefined');
});

test('ordinary callbacks retain call apply bind and arrays use only receiving-realm methods', () => {
  const h = realms(); h.user('endpoint.root.callback=value=>value+1; endpoint.root.values=[1,2,3];');
  assert.equal(h.main('callback(2)+callback.call(null,3)+callback.apply(null,[4])+callback.bind(null,5)()'), 18);
  assert.equal(h.main('values.map(value=>value*2).join(",")'), '2,4,6');
  assert.equal(h.main('Object.getPrototypeOf(callback)===Function.prototype'), true);
  h.main('Object.getPrototypeOf(callback).mainOnlyMarker=true');
  assert.equal(h.user('Function.prototype.mainOnlyMarker'), undefined);
});

test('Promises cross in both directions without exposing Promise intrinsics', async () => {
  const h = realms(); h.user('endpoint.root.callback=async value=>value+1'); h.main('globalThis.pageAsync=async value=>value*2');
  assert.equal(await h.main('callback(6)'), 7); assert.equal(await h.user('endpoint.root.pageAsync(5)'), 10);
  assert.equal(h.main('callback(1) instanceof Promise'), true);
});

test('page construction and property access remain available without exposing the privileged global', () => {
  const h = realms(); h.main('globalThis.pageObject={value:2,add(n){return this.value+n}}');
  assert.equal(h.user('endpoint.root.pageObject.add(3)'), 5); h.user('endpoint.root.pageObject.value=9'); assert.equal(h.main('pageObject.value'), 9);
  assert.equal(h.user('new endpoint.root.Date(0).getUTCFullYear()'), 1970);
  h.user('endpoint.root.badGlobal=()=>globalThis;endpoint.root.badChrome=()=>chrome');
  assert.throws(() => h.main('badGlobal()'), /internals/); assert.throws(() => h.main('badChrome()'), /internals/);
});
