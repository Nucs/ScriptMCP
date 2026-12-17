/** Exact serialized Firefox adapter, isolated native-function seam; real realm isolation is covered by Firefox QA. */
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { callbackDiagnostics } from '../extension/lib/callback-diagnostics.js';

/** Create isolated native timer/EventTarget stand-ins with browser-like callback identity. @returns {object} VM and native invocations. */
function fixture() {
  const jobs = new Map(), reports = [], registration = [], removals = []; let next = 0;
  const nativeThis = { native: true };
  /** Store the original native scheduling arguments. @param {Function|string} callback Native callback. @param {Array} args Native rest arguments. @returns {number} Native handle. */
  function schedule(callback, ...args) { const id = ++next; jobs.set(id, { callback, args }); return id; }
  // No shared prototype with the test runner or a second fixture.
  class Target {
    addEventListener(type, listener, options) { registration.push({ target: this, type, listener, options }); }
    removeEventListener(type, listener, options) { removals.push({ target: this, type, listener, options }); }
  }
  const realm = { setTimeout: schedule, setInterval: schedule, queueMicrotask: schedule, requestAnimationFrame: schedule, requestIdleCallback: schedule, EventTarget: Target, Promise };
  const original = Object.getOwnPropertyDescriptor(Target.prototype, 'addEventListener');
  const context = vm.createContext({ realm, report: (error, kind) => reports.push({ error, kind }) });
  vm.runInContext(`globalThis.adapter=(${callbackDiagnostics.toString()})(report,realm);`, context);
  return { jobs, reports, registration, removals, realm, original, context,
    run: code => vm.runInContext(code, context),
    fire(id, args = []) { return Reflect.apply(jobs.get(id).callback, nativeThis, args); }, nativeThis };
}

test('Firefox scheduler preserves handles, callback this/arguments, native arguments, strings, and unmodified globals', () => {
  const h = fixture(), second = fixture(), originalTimeout = h.realm.setTimeout;
  const handle = h.run('adapter.bindings.setTimeout(function(a,b){globalThis.received=[this,a,b];return 42},15,"a",2)');
  assert.deepEqual(h.jobs.get(handle).args, [15, 'a', 2]); assert.equal(h.fire(handle, ['a', 2]), 42);
  assert.equal(h.run('received[0]'), h.nativeThis); assert.equal(h.run('received[1]'), 'a');
  assert.equal(h.realm.setTimeout, originalTimeout); h.jobs.delete(handle); assert.equal(h.jobs.has(handle), false);
  const textHandle = h.run('adapter.bindings.setTimeout("native string body",20)'); assert.equal(h.jobs.get(textHandle).callback, 'native string body');
  assert.notEqual(h.realm.EventTarget.prototype.addEventListener, second.realm.EventTarget.prototype.addEventListener);
  assert.equal(Object.getOwnPropertyDescriptor(h.realm.EventTarget.prototype, 'addEventListener').enumerable, h.original.enumerable);
});

test('scheduled throws retain the original error/stack and a corresponding native event consumes one duplicate', () => {
  const h = fixture(); const handle = h.run('globalThis.failure=new Error("scheduled");adapter.bindings.requestAnimationFrame(()=>{throw failure})');
  const error = h.run('failure'); assert.throws(() => h.fire(handle, [12]), item => item === error);
  assert.equal(h.reports.length, 1); assert.equal(h.reports[0].error, error); assert.equal(h.reports[0].kind, 'callback');
  assert.match(h.reports[0].error.stack, /scheduled/); assert.equal(h.run('adapter.consume(failure)'), true); assert.equal(h.run('adapter.consume(failure)'), false);
  assert.throws(() => h.fire(handle, [13]), item => item === error); assert.equal(h.reports.length, 2, 'Repeated throws are distinct failures');
});

test('async scheduling and DOM callbacks report returned rejections without changing the original returned promise', async () => {
  const h = fixture(); const handle = h.run('adapter.bindings.queueMicrotask(async()=>{throw new Error("async scheduled")})');
  await assert.rejects(h.fire(handle), /async scheduled/); await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.reports.length, 1); assert.match(h.reports[0].error.stack, /async scheduled/);
  h.run('globalThis.target=new realm.EventTarget();target.addEventListener("click",async()=>{throw new Error("async click")})');
  await assert.rejects(Reflect.apply(h.registration[0].listener, h.registration[0].target, [{}]), /async click/);
  await new Promise(resolve => setImmediate(resolve)); assert.equal(h.reports.length, 2);
});

test('DOM callbacks keep listener identity, options, function this, dynamic handleEvent, removal, and thrown getter reporting', () => {
  const h = fixture(); h.run('globalThis.target=new realm.EventTarget();globalThis.options={once:true,capture:true,signal:{}};globalThis.listener=function(e){globalThis.receiver=this;globalThis.event=e};target.addEventListener("click",listener,options);target.addEventListener("click",listener,options);target.removeEventListener("click",listener,options);');
  const [first, second] = h.registration; assert.equal(first.listener, second.listener); assert.equal(first.listener, h.removals[0].listener); assert.equal(first.options, h.removals[0].options);
  const event = { trustedFixture: true }; Reflect.apply(first.listener, first.target, [event]); assert.equal(h.run('receiver'), first.target); assert.equal(h.run('event'), event);
  h.run('globalThis.object={handleEvent(){throw new Error("old method")}};target.addEventListener("x",object);object.handleEvent=function(){globalThis.receiver=this};');
  Reflect.apply(h.registration[2].listener, first.target, [{}]); assert.equal(h.run('receiver'), h.run('object')); assert.equal(h.reports.length, 0);
  h.run('Object.defineProperty(object,"handleEvent",{get(){throw new Error("listener getter")}})');
  assert.throws(() => Reflect.apply(h.registration[2].listener, first.target, [{}]), /listener getter/); assert.equal(h.reports.length, 1);
});

test('all scheduling APIs forward optional native arguments and absent browser APIs remain absent', () => {
  const h = fixture(); for (const name of ['setTimeout','setInterval','queueMicrotask','requestAnimationFrame','requestIdleCallback']) {
    const id = h.run(`adapter.bindings.${name}(()=>{}, {timeout:15})`); assert.equal(h.jobs.get(id).args[0].timeout, 15);
  }
  const limited = callbackDiagnostics(() => {}, { setTimeout() {}, Promise }); assert.deepEqual(Object.keys(limited.bindings), ['setTimeout']);
});
