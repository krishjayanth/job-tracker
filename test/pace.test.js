import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readyIn, sending, answered, refused, secondsToRead } from '../src/pace.js';

const M = 'model';
const headers = h => new Headers(Object.fromEntries(Object.entries(h).map(([k, v]) => [`x-ratelimit-${k}`, String(v)])));
const tooMany = (wait, message = '') => Object.assign(new Error(message), { status: 429, headers: new Headers({ 'retry-after': String(wait) }) });

test("requests are spaced to fit what's left of the minute's allowance", () => {
  const client = {}, t = 1_000_000;
  assert.equal(readyIn(client, M, 3000, t), 0, 'nothing is known yet, so the first one goes');
  answered(client, M, headers({ 'limit-tokens': 8000, 'remaining-tokens': 1000 }), null, t);
  assert.equal(readyIn(client, M, 3000, t), 15); // 2,000 more at 8,000 a minute
  assert.equal(readyIn(client, M, 3000, t + 15_000), 0);
  sending(client, M, 3000, t + 15_000);
  assert.equal(readyIn(client, M, 800, t + 15_000), 6, 'one on its way already counts');
  assert.equal(readyIn(client, M, 20_000, t + 600_000), 0, 'one bigger than the allowance still goes once it is full');
});

test('a refusal holds that model back until Groq says, and no other', () => {
  const client = {}, t = 1_000_000;
  assert.equal(refused(client, M, tooMany(864), t), 864);
  assert.equal(readyIn(client, M, 10, t + 60_000), 804);
  assert.equal(readyIn(client, 'other', 10, t), 0);
  assert.equal(readyIn(client, M, 10, t + 864_000), 0);
});

test('the time left goes by the minute while the day lasts, then by the day', () => {
  const client = {};
  assert.equal(secondsToRead(client, M, 0), 0);
  assert.equal(secondsToRead(client, M, 20), 420); // 2,800 tokens each at 8,000 a minute
  const days = secondsToRead(client, M, 300) / 86_400; // about 71 a day on the free plan
  assert.ok(days > 3 && days < 3.5, String(days));
  refused(client, M, tooMany(864, 'on requests per day (RPD): Limit 100, Used 100'));
  const few = secondsToRead(client, M, 50) / 86_400;
  assert.ok(few > 0.6 && few < 0.8, 'none left today, so even a few take part of a day');
});

test("a paid plan isn't held to the free plan's day", () => {
  const client = {};
  answered(client, M, headers({ 'limit-tokens': 250_000, 'remaining-tokens': 250_000, 'limit-requests': 500_000, 'remaining-requests': 499_999 }), { total_tokens: 2500 });
  assert.equal(secondsToRead(client, M, 300), 180);
});
