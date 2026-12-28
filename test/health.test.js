import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readiness } from '../src/health.js';

test('ready when storage answers, not when it fails', async () => {
  assert.equal(await readiness(async () => {})(), true);
  assert.equal(await readiness(async () => { throw new Error('no connection'); })(), false);
});

test('an answer is reused for a while, then asked for again', async () => {
  let asked = 0;
  const kept = readiness(async () => { asked++; }, { keepMs: 60_000 });
  await kept(); await kept();
  assert.equal(asked, 1);
  let up = false;
  const fresh = readiness(async () => { if (!up) throw new Error('down'); }, { keepMs: 0 });
  assert.equal(await fresh(), false);
  up = true;
  assert.equal(await fresh(), true, 'recovers once the database is back');
});

test('a database that never answers counts as not ready, and is only asked once', async () => {
  let asked = 0;
  const ready = readiness(() => { asked++; return new Promise(() => {}); }, { waitMs: 20, giveUpMs: 1000 }); // the default would hold the suite open for 30 seconds
  assert.deepEqual(await Promise.all([ready(), ready()]), [false, false]);
  assert.equal(await ready(), false);
  assert.equal(asked, 1);
});

test('a check that hangs is given up on, so a recovered database is noticed', async () => {
  let asked = 0;
  const ready = readiness(() => (asked++ ? Promise.resolve() : new Promise(() => {})), { keepMs: 0, waitMs: 5, giveUpMs: 30 });
  assert.equal(await ready(), false);
  await new Promise(r => setTimeout(r, 60));
  assert.equal(await ready(), true);
});
