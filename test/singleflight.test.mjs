// Work that belongs to one companion connection: shared by concurrent callers, and void
// once that connection has ended.
// Run: node --test
import { test } from 'node:test';
import assert from 'node:assert';
import { createSingleFlight } from '../src/singleflight.js';

function deferred() {
  const d = {};
  d.promise = new Promise((resolve, reject) => { d.resolve = resolve; d.reject = reject; });
  return d;
}

test('concurrent callers share one run, and a later caller starts a new one', async () => {
  const f = createSingleFlight();
  let runs = 0;
  const fn = async () => { runs++; await null; return runs; };
  assert.deepStrictEqual(await Promise.all([f.run(fn), f.run(fn)]), [1, 1]);
  assert.strictEqual(await f.run(fn), 2);
});

test('a failed run is not kept', async () => {
  const f = createSingleFlight();
  await assert.rejects(f.run(async () => { throw new Error('busy'); }), /busy/);
  assert.strictEqual(await f.run(async () => 'ok'), 'ok');
});

// The signature arrives after the user disconnected: no publisher may be built with it.
test('a run whose connection ended stops at its next check', async () => {
  const f = createSingleFlight();
  const signature = deferred();
  let built = false;
  const run = f.run(async (check) => { await signature.promise; check(); built = true; });
  f.cancel();
  signature.resolve();
  await assert.rejects(run, /disconnected/);
  assert.strictEqual(built, false);
});

test('after cancel() the next run starts at once, and the old one ending does not disturb it', async () => {
  const f = createSingleFlight();
  const first = deferred();
  const second = deferred();
  const a = f.run(() => first.promise);
  f.cancel();
  const b = f.run(async (check) => { const v = await second.promise; check(); return v; });
  assert.notStrictEqual(a, b);
  first.resolve('old');
  assert.strictEqual(await a, 'old');
  assert.strictEqual(f.run(() => 'third'), b, 'the second run is still the one under way');
  second.resolve('new');
  assert.strictEqual(await b, 'new');
});
