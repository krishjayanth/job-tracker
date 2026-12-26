import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Letting go of idle trackers only matters when they're saved somewhere, so these use
// files in a scratch folder (store.js reads DATA_DIR at import time).
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nuj-release-'));
process.env.DATA_DIR = dir;
let store, users;
before(async () => {
  store = await import('../src/store.js');
  users = await import('../src/users.js');
  await store.initStorage();
  await (await import('../src/secrets.js')).initSecrets();
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('an idle tracker is written, let go, and loads again with its changes', async () => {
  const user = await users.getUser('idle-1');
  user.store.createApplication({ company: 'Contoso' });
  user.store.save();
  assert.equal(await users.releaseIdleUsers({ idleMs: 1000, now: Date.now() + 5000, budget: 0 }), 1);
  const again = await users.getUser('idle-1');
  assert.notEqual(again, user);
  assert.equal(again.store.applications[0].company, 'Contoso');
});

test('someone using nuj, syncing, holding work or with something to undo is kept', async () => {
  const now = Date.now();
  const recent = await users.getUser('idle-recent');
  recent.lastUsedAt = now;
  const held = await users.getUser('idle-held');
  held.holds = 1;
  const kept = await users.getUser('idle-kept');
  const undoing = await users.getUser('idle-undo');
  undoing.store.createApplication({ company: 'Fabrikam' });
  undoing.store.checkpoint([undoing.store.applications[0].id]);
  await users.releaseIdleUsers({ idleMs: 1000, now: now + 500, keep: u => u.id === 'idle-kept', budget: 0 });
  assert.equal(await users.getUser('idle-recent'), recent);
  assert.equal(await users.getUser('idle-held'), held);
  assert.equal(await users.getUser('idle-kept'), kept);
  assert.equal(await users.getUser('idle-undo'), undoing);
});

test('idle trackers that fit in memory stay, so each sync needs no reading them back', async () => {
  const user = await users.getUser('idle-small');
  user.store.createApplication({ company: 'Contoso' });
  user.store.save();
  assert.equal(await users.releaseIdleUsers({ idleMs: 1000, now: Date.now() + 5000, budget: 10_000_000 }), 0);
  assert.equal(await users.getUser('idle-small'), user);
});

test('over the memory budget, the longest unused go first, until it fits', async () => {
  const older = await users.getUser('idle-older');
  const newer = await users.getUser('idle-newer');
  older.lastUsedAt = 1;
  newer.lastUsedAt = 2;
  for (const u of [older, newer]) { u.store.createApplication({ company: 'x'.repeat(5000) }); u.store.save(); await u.store.flush(); }
  // Everything else loaded counts too: room for all but about one of these two.
  const others = (await Promise.all(['idle-1', 'idle-recent', 'idle-held', 'idle-kept', 'idle-undo', 'idle-small'].map(id => users.getUser(id))))
    .reduce((n, u) => n + (u.store.size || JSON.stringify(u.store.db).length), 0);
  await users.releaseIdleUsers({ idleMs: 0, now: Date.now() + 5000, budget: others + older.store.size + 100, keep: u => ![older, newer].includes(u) });
  assert.notEqual(await users.getUser('idle-older'), older, 'the longest unused went');
  assert.equal(await users.getUser('idle-newer'), newer, 'then it fit');
});
