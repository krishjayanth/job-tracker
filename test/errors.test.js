import { test, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { initStorage, deleteKv, getKv } from '../src/store.js';
import { recordError, listErrors, openErrorCount, setErrorStatus, deleteError, clearErrors, forgetUserErrors, flushErrors, fingerprint, resetErrorsForTests } from '../src/errors.js';

await initStorage({ inMemory: true });
beforeEach(async () => { resetErrorsForTests(); await deleteKv('errors'); });

test('the same problem with different numbers is one group, counted', async () => {
  await recordError('groq', 'Rate limited for 42s; read with the rules instead', { userId: 'a', level: 'warning' });
  await recordError('groq', 'Rate limited for 7s; read with the rules instead', { userId: 'b', level: 'warning' });
  await recordError('groq', 'Rate limited for 7s; read with the rules instead', { userId: 'a', level: 'warning' });
  const [g, ...rest] = await listErrors();
  assert.equal(rest.length, 0);
  assert.equal(g.count, 3);
  assert.deepEqual(g.users.sort(), ['a', 'b']);
  assert.equal(g.level, 'warning');
  assert.equal(g.samples.length, 3);
});

test("Groq's limit messages are one group whatever the numbers, wait and account", () => {
  const said = (org, used, wait) => `429 {"error":{"message":"Rate limit reached for model \`openai/gpt-oss-20b\` in organization \`${org}\` service tier \`on_demand\` on tokens per minute (TPM): Limit 8000, Used ${used}, Requested 2193. Please try again in ${wait}. Need more tokens? Upgrade to Dev Tier today at https://console.groq.com/settings/billing","type":"tokens","code":"rate_limit_exceeded"}}`;
  const first = fingerprint('groq', said('org_01abc2def', 5081, '4.515s'));
  for (const other of [said('org_01xyz9', 976, '255ms'), said('org_01abc2def', 6108, '2.242499999s'), said('org_7q', 7000, '14m24s')]) {
    assert.equal(fingerprint('groq', other), first);
  }
});

test('the same message from a different source is a different group', () => {
  assert.notEqual(fingerprint('sync', 'socket hang up'), fingerprint('server', 'socket hang up'));
  assert.equal(fingerprint('sync', 'Request failed with status code 503'), fingerprint('sync', 'Request failed with status code 502'));
});

test('email addresses never make it into the log', async () => {
  const g = await recordError('server', new Error('No mailbox for ava@example.com'), { detail: 'sent to ava@example.com' });
  assert.equal(g.message, 'No mailbox for [email]');
  assert.equal(g.samples[0].detail, 'sent to [email]');
});

test('only errors, not warnings, count as open problems', async () => {
  await recordError('sync', 'Request failed with status code 503', { userId: 'a' });
  await recordError('gmail', 'Google sign-in for Gmail expired or was revoked', { userId: 'b', level: 'warning' });
  assert.equal(await openErrorCount(), 1);
});

test('a resolved error that happens again opens again, marked as back', async () => {
  const g = await recordError('sync', 'socket hang up');
  await setErrorStatus(g.id, 'resolved');
  assert.equal(await openErrorCount(), 0);
  const again = await recordError('sync', 'socket hang up');
  assert.equal(again.status, 'open');
  assert.equal(again.regressed, true);
  await setErrorStatus(g.id, 'resolved');
  assert.equal((await listErrors())[0].regressed, undefined);
});

test('errors are saved and come back after a restart', async () => {
  await recordError('server', 'connect ETIMEDOUT', { detail: 'GET /api/state' });
  await flushErrors();
  assert.equal((await getKv('errors')).length, 1);
  resetErrorsForTests();
  assert.equal((await listErrors())[0].message, 'connect ETIMEDOUT');
});

test('deleting an account takes it off every error, and drops errors only it had', async () => {
  await recordError('sync', 'socket hang up', { userId: 'gone' });
  await recordError('sync', 'socket hang up', { userId: 'stays' });
  await recordError('rescan', 'Gmail sign-in expired', { userId: 'gone' });
  await forgetUserErrors('gone');
  const all = await listErrors();
  assert.equal(all.length, 1);
  assert.deepEqual(all[0].users, ['stays']);
  assert.ok(all[0].samples.every(s => s.userId !== 'gone'));
});

test('an error can be deleted, and recording never throws', async () => {
  const g = await recordError('browser', undefined);
  assert.equal(g.message, 'Unknown error');
  assert.equal(await deleteError(g.id), true);
  assert.equal((await listErrors()).length, 0);
});

test('clearing removes the errors you saw, but not one that happened again since', async () => {
  const a = { ...(await recordError('sync', 'Gmail said no')) };
  const b = { ...(await recordError('server', 'Saving a tracker failed')) };
  const seen = [a, b].map(g => ({ id: g.id, lastAt: g.lastAt }));
  // It happens again after the page showed it, so it has a newer time.
  await new Promise(r => setTimeout(r, 5));
  await recordError('sync', 'Gmail said no');
  const fresh = await recordError('groq', 'A brand new problem');
  assert.equal(await clearErrors(seen), 1);
  assert.deepEqual((await listErrors()).map(g => g.id).sort(), [a.id, fresh.id].sort());
  // Nothing that isn't a list of errors clears anything.
  assert.equal(await clearErrors('everything'), 0);
  assert.equal(await clearErrors([{ id: fresh.id }]), 0);
  await flushErrors();
  assert.equal((await getKv('errors')).length, 2);
});

test('a new problem is written straight away; the same one again only every few minutes', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const stored = async () => { await new Promise(setImmediate); return (await getKv('errors'))?.[0]?.count ?? 0; };
    await recordError('sync', 'Gmail said no');
    mock.timers.tick(2_100);
    assert.equal(await stored(), 1);
    // The same error each sync (every few minutes): counted at once, written later in one go.
    await recordError('sync', 'Gmail said no');
    await recordError('sync', 'Gmail said no');
    mock.timers.tick(2_100);
    assert.equal(await stored(), 1);
    assert.equal((await listErrors())[0].count, 3, 'the Developer page sees the count at once');
    mock.timers.tick(10 * 60_000);
    assert.equal(await stored(), 3);
  } finally {
    mock.timers.reset();
  }
});
