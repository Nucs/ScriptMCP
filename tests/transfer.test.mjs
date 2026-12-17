/** The sizeless transport primitives (extension/lib/transfer.js), shared verbatim by host and extension. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PART_CHARS, Reassembler, TransferStore, checkPart, partEnvelopes, splitText } from '../extension/lib/transfer.js';

test('splitText keeps every character, including surrogate pairs cut between parts', () => {
  const text = 'a😀'.repeat(10) + 'end';
  for (const size of [1, 2, 3, 7, 100]) {
    const parts = splitText(text, size);
    assert.ok(parts.every(part => part.length <= size));
    // Each part survives its own JSON round trip (lone surrogates are escaped), and joining restores the text.
    assert.equal(parts.map(part => JSON.parse(JSON.stringify(part))).join(''), text);
  }
  assert.deepEqual(splitText('short', 10), ['short']);
  assert.throws(() => splitText(5), TypeError); assert.throws(() => splitText('x', 0), TypeError);
});

test('part envelopes carry id, order and total, and reassemble in any order', () => {
  const text = 'x'.repeat(25), envelopes = partEnvelopes('abc', text, 10);
  assert.deepEqual(envelopes.map(item => [item.type, item.id, item.seq, item.total, item.data.length]), [['part', 'abc', 0, 3, 10], ['part', 'abc', 1, 3, 10], ['part', 'abc', 2, 3, 5]]);
  const assembler = new Reassembler({ maxChars: 100, partChars: 10 });
  assert.equal(assembler.add(envelopes[2]), null); assert.equal(assembler.add(envelopes[0]), null);
  assert.equal(assembler.add(envelopes[1]), text); assert.equal(assembler.used, 0);
  assert.throws(() => partEnvelopes('bad id!', 'x'), TypeError);
});

test('reassembly refuses duplicates, changed totals, oversize parts and messages past the budget, freeing their memory', () => {
  const assembler = new Reassembler({ maxChars: 30, partChars: 10 });
  assembler.add({ id: 'a', seq: 0, total: 2, data: 'x'.repeat(10) });
  assert.throws(() => assembler.add({ id: 'a', seq: 0, total: 2, data: 'y' }), { code: 'VALIDATION_ERROR' });
  assert.equal(assembler.pending.has('a'), false); assert.equal(assembler.used, 0);
  assembler.add({ id: 'b', seq: 0, total: 2, data: 'x'.repeat(10) });
  assert.throws(() => assembler.add({ id: 'b', seq: 1, total: 3, data: 'x' }), { code: 'VALIDATION_ERROR' });
  assert.throws(() => assembler.add({ id: 'c', seq: 0, total: 1, data: 'x'.repeat(11) }), { code: 'VALIDATION_ERROR' });
  // A declared total that cannot fit the budget is refused before anything is buffered.
  assert.throws(() => checkPart({ id: 'd', seq: 0, total: 5, data: 'x' }, 30, 10), { code: 'BUDGET_EXCEEDED' });
  assembler.add({ id: 'e', seq: 0, total: 3, data: 'x'.repeat(10) }); assembler.add({ id: 'f', seq: 0, total: 3, data: 'x'.repeat(10) });
  assembler.add({ id: 'g', seq: 0, total: 3, data: 'x'.repeat(10) });
  assert.throws(() => assembler.add({ id: 'h', seq: 0, total: 2, data: 'x' }), { code: 'BUDGET_EXCEEDED' });
});

test('incomplete transfers expire after their idle time', () => {
  let now = 0; const assembler = new Reassembler({ maxChars: 100, partChars: 10, ttlMs: 1000, clock: () => now });
  assembler.add({ id: 'slow', seq: 0, total: 2, data: 'abc' });
  now = 1001; assert.equal(assembler.sweep(), 1); assert.equal(assembler.used, 0);
  assert.equal(assembler.add({ id: 'slow', seq: 1, total: 2, data: 'def' }), null, 'the late part starts a new, incomplete transfer');
});

test('the RPC store takes an upload once, serves a download in parts and forgets both', () => {
  let ids = 0; const store = new TransferStore({ maxChars: 3 * PART_CHARS, newId: () => 'download-' + ids++ });
  const upload = partEnvelopes('up', 'u'.repeat(PART_CHARS + 5));
  assert.equal(store.put(upload[0]).complete, false); assert.equal(store.put(upload[1]).complete, true);
  assert.equal(store.take('up').length, PART_CHARS + 5); assert.throws(() => store.take('up'), { code: 'TRANSFER_NOT_FOUND' });
  const handle = store.offer('d'.repeat(25), 10);
  assert.deepEqual(handle, { id: 'download-0', total: 3, chars: 25 });
  assert.equal([0, 1, 2].map(seq => store.read({ id: handle.id, seq }).data).join(''), 'd'.repeat(25));
  assert.throws(() => store.read({ id: handle.id, seq: 0 }), { code: 'TRANSFER_NOT_FOUND' });
  assert.throws(() => new TransferStore({ maxChars: 1000 }).offer('x'.repeat(1001)), { code: 'BUDGET_EXCEEDED' });
});
