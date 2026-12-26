import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { initStorage, getKv, setKv, Store, refresh, newId } from '../src/store.js';
import { google } from 'googleapis';
import { Mailbox, plainSyncError } from '../src/gmail.js';

before(() => initStorage({ inMemory: true }));

// A tracker with one Gmail application you've edited (a note and a status change) and
// one you added by hand.
function tracker() {
  const fromGmail = refresh({
    id: 'g1', company: 'Acme', role: 'Intern', jobId: '', url: '', notes: 'Spoke to Dana', source: 'gmail',
    createdAt: '2026-09-01T00:00:00.000Z',
    events: [
      { id: 'e1', date: '2026-09-01T00:00:00.000Z', stage: 'applied', subject: 'Thanks for applying', messageId: 'm1', threadId: 't1' },
      { id: 'e2', date: '2026-09-05T00:00:00.000Z', stage: 'interview', manual: true, subject: 'Status changed manually' },
    ],
  });
  const byHand = refresh({
    id: 'h1', company: 'Globex', role: '', jobId: '', url: '', notes: '', source: 'manual', createdAt: '2026-09-02T00:00:00.000Z',
    events: [{ id: 'e3', date: '2026-09-02T00:00:00.000Z', stage: 'applied', manual: true, subject: 'Added manually' }],
  });
  return { applications: [fromGmail, byHand], processed: { m1: true }, ignored: {}, assignments: {}, lastSync: '2026-10-01T00:00:00.000Z', lastSyncError: null, setupDone: true };
}

// A real Mailbox on a stand-in account, connected, whose reading of Gmail is replaced
// by `drain` (what a re-scan does with the inbox).
async function mailboxFor(id, db, drain) {
  const store = new Store(`db_${id}`, db, { persist: true });
  await store.flush();
  const user = { id, email: `${id}@example.com`, store, groq: () => null, needsSetup: () => false, keyRejected() {} };
  const mailbox = new Mailbox(user);
  mailbox.token = { refresh_token: 'stand-in' };
  if (drain) mailbox.drain = drain;
  return { store, mailbox };
}

// What a re-scan's reading of the inbox puts back: the application, rebuilt from its email.
const rebuild = store => () => {
  const a = store.createApplication({ company: 'Acme', role: 'Intern', source: 'gmail' });
  a.events.push({ id: newId(), date: '2026-09-01T00:00:00.000Z', stage: 'applied', subject: 'Thanks for applying', messageId: 'm1', threadId: 't1' });
  refresh(a);
  store.db.processed.m1 = true;
};

test('a re-scan that fails part-way puts everything back, edits included', async () => {
  const before = structuredClone(tracker());
  let store;
  const made = await mailboxFor('fails', tracker(), async () => {
    rebuild(store)();
    // Gmail's sign-in expired mid-way (runSync notes why before it throws).
    store.db.lastSyncError = 'Gmail sign-in expired';
    throw new Error('invalid_grant');
  });
  store = made.store;
  const { mailbox } = made;

  await assert.rejects(mailbox.rescan(), /invalid_grant/);
  assert.deepEqual(store.db.applications, before.applications);
  assert.deepEqual(store.db.processed, before.processed);
  assert.equal(store.db.lastSync, before.lastSync);
  assert.equal(store.db.rescanStartedAt, undefined);
  // Why it failed stays on show.
  assert.equal(store.db.lastSyncError, 'Gmail sign-in expired');
  assert.equal(mailbox.isRescanning(), false);
  // What's saved is the tracker as it was, not the half-rebuilt one.
  assert.deepEqual((await getKv('db_fails')).applications, before.applications);
});

test('trying again after a failed re-scan still keeps your edits and a good backup', async () => {
  let fail = true;
  let store;
  const made = await mailboxFor('retry', tracker(), async () => {
    rebuild(store)();
    if (fail) throw new Error('Network down');
    return { added: 1, scanned: 1, remaining: 0 };
  });
  store = made.store;
  await assert.rejects(made.mailbox.rescan(), /Network down/);

  fail = false;
  const r = await made.mailbox.rescan();
  assert.equal(r.restored, 1);
  const acme = store.db.applications.find(a => a.company === 'Acme');
  assert.equal(acme.notes, 'Spoke to Dana');
  assert.equal(acme.status, 'interview');
  assert.ok(store.db.applications.some(a => a.company === 'Globex'));
  assert.equal(store.db.rescanStartedAt, undefined);
  assert.equal((await getKv('db_before_rescan_retry')).applications.find(a => a.company === 'Acme').notes, 'Spoke to Dana');
});

test('emails are read with the time zone your browser last told nuj', async () => {
  const { store, mailbox } = await mailboxFor('zone', tracker());
  assert.equal(mailbox.readingOptions().timeZone, undefined);
  store.db.timeZone = 'America/Denver';
  assert.equal(mailbox.readingOptions().timeZone, 'America/Denver');
});

test('a re-scan cut off by a restart is put back from its backup when the account loads', async () => {
  const before = tracker();
  // What a restart part-way through left saved: the backup, and a tracker that's half
  // rebuilt, without your edits, still marked as being re-scanned.
  await setKv('db_before_rescan_cut', before);
  const half = { ...tracker(), applications: [], processed: {}, lastSync: null, rescanStartedAt: '2026-10-02T00:00:00.000Z' };
  const { store, mailbox } = await mailboxFor('cut', half);

  await mailbox.load();
  assert.deepEqual(store.db.applications, before.applications);
  assert.equal(store.db.lastSync, before.lastSync);
  assert.equal(store.db.rescanStartedAt, undefined);
  assert.deepEqual((await getKv('db_cut')).applications, before.applications);

  // An account that wasn't being re-scanned is left alone.
  const fine = await mailboxFor('fine', tracker());
  await fine.mailbox.load();
  assert.equal(fine.store.db.applications.length, 2);
});

test("sync errors are told in plain words, keeping the Gmail API's turn-on link", () => {
  const off = plainSyncError(new Error('Gmail API has not been used in project 123 before or it is disabled. Enable it by visiting https://console.developers.google.com/apis/api/gmail.googleapis.com/overview?project=123 then retry.'));
  assert.match(off, /isn't turned on/);
  assert.match(off, /https:\/\/console\.developers\.google\.com\/apis\/api\/gmail\.googleapis\.com\/overview\?project=123/);
  assert.match(plainSyncError(Object.assign(new Error('Too many requests'), { code: 429 })), /slow down/);
  assert.match(plainSyncError(new Error('getaddrinfo ENOTFOUND gmail.googleapis.com')), /couldn't reach Gmail/);
  assert.match(plainSyncError(Object.assign(new Error('Backend Error'), { code: 503 })), /on its side/);
  assert.doesNotMatch(plainSyncError(new Error('Cannot read properties of undefined')), /undefined/);
});

// Google can cut off an access token before its expiry date. The client then has to get a
// new one and try again, instead of failing every sync until the old one's hour runs out.
test('a rejected access token is refreshed and the request tried again', async () => {
  process.env.GOOGLE_CLIENT_ID ||= 'stand-in-id';
  process.env.GOOGLE_CLIENT_SECRET ||= 'stand-in-secret';
  const { mailbox } = await mailboxFor('refresh', tracker());
  mailbox.token = { access_token: 'cut-off', refresh_token: 'stand-in', expiry_date: Date.now() + 30 * 60_000 };
  const client = mailbox.getClient();
  const seen = [];
  client.transporter.request = async opts => {
    const url = String(opts.url);
    if (url.includes('oauth2.googleapis.com/token')) return { data: { access_token: 'fresh', expires_in: 3600 }, config: opts };
    const auth = opts.headers.get?.('authorization') ?? opts.headers.Authorization;
    seen.push(auth);
    if (auth === 'Bearer cut-off') {
      const err = new Error('Request had invalid authentication credentials.');
      err.response = { status: 401, config: opts };
      throw err;
    }
    return { data: { ok: true }, config: opts };
  };
  const res = await client.request({ url: 'https://gmail.googleapis.com/gmail/v1/users/me/profile' });
  assert.deepEqual(res.data, { ok: true });
  assert.deepEqual(seen, ['Bearer cut-off', 'Bearer fresh']);
  assert.equal(mailbox.token.access_token, 'fresh', 'the new token is kept for next time');
});

// The dashboard's re-scan bar reads mailbox.progress through /api/state: it has to count
// emails as they're read (never ahead of them), tell open tabs as it goes, and be gone once
// the re-scan finishes or fails so the bar goes away.
function stubGmail(ids, { failOn, onGet = () => {} } = {}) {
  const real = google.gmail;
  google.gmail = () => ({
    users: {
      messages: {
        list: async () => ({ data: { messages: ids.map(id => ({ id })) } }),
        get: async ({ id }) => {
          onGet(id);
          if (id === failOn) throw new Error('Network down');
          return { data: {
            id, threadId: `t-${id}`, snippet: '', internalDate: String(Date.parse('2026-09-10T00:00:00Z')),
            payload: { mimeType: 'text/plain', headers: [{ name: 'From', value: 'Acme Careers <jobs@acme.example>' }, { name: 'Subject', value: 'Thank you for applying to Acme' }],
              body: { data: Buffer.from('Thank you for applying to the Intern role at Acme. We will review your application.').toString('base64url') } },
          } };
        },
      },
    },
  });
  return { restore: () => { google.gmail = real; } };
}

test('a re-scan counts each email once it is read and clears its progress when done', async () => {
  const { mailbox } = await mailboxFor('progress', tracker());
  mailbox.getClient = () => null;
  const counts = [];
  const stub = stubGmail(['m3', 'm2', 'm1'], { onGet: () => counts.push({ ...mailbox.progress }) });
  let told = 0;
  mailbox.onProgress = () => { told++; };
  try {
    const job = mailbox.rescan();
    assert.equal(mailbox.isRescanning(), true, 'the page can tell a re-scan is running straight away');
    await job;
  } finally { stub.restore(); }
  // Before reading each of the three: 0, 1 and 2 done so far, out of 3.
  assert.deepEqual(counts, [0, 1, 2].map(done => ({ mode: 'rescan', done, total: 3 })));
  assert.ok(told >= 2, 'open tabs are told when it starts and once the total is known');
  assert.equal(mailbox.progress, null);
  assert.equal(mailbox.isRescanning(), false);
});

test("a re-scan that fails clears its progress so the page doesn't show it running", async () => {
  const { mailbox, store } = await mailboxFor('progress-fails', tracker());
  mailbox.getClient = () => null;
  const stub = stubGmail(['m3', 'm2', 'm1'], { failOn: 'm2' });
  try {
    await assert.rejects(mailbox.rescan(), /Network down/);
  } finally { stub.restore(); }
  assert.equal(mailbox.progress, null);
  assert.equal(mailbox.isRescanning(), false);
  assert.ok(store.db.lastSyncError, 'why it failed stays on show instead');
});

// Re-reading one application's emails shows a bar on its panel: the count goes up as each
// email is read, the account counts as busy meanwhile, and it's gone when it's done or fails.
test("re-scanning one application counts its emails as they're read, then clears", async () => {
  const db = tracker();
  db.applications[0].events.push({ id: 'e4', date: '2026-09-08T00:00:00.000Z', stage: 'oa', subject: 'Your assessment', messageId: 'm4', threadId: 't1' });
  const { mailbox, store } = await mailboxFor('app-progress', db);
  mailbox.getClient = () => null;
  const app = store.db.applications.find(a => a.id === 'g1');
  const counts = [];
  let told = 0;
  mailbox.onProgress = () => { told++; };
  const stub = stubGmail([], { onGet: () => counts.push({ ...mailbox.appProgress.get('g1') }) });
  try {
    const job = mailbox.rescanApplication(app);
    assert.equal(mailbox.isRescanningApplication('g1'), true);
    assert.equal(mailbox.busy(), true, "the account isn't let go while it runs");
    const r = await job;
    assert.equal(r.emails, 2);
  } finally { stub.restore(); }
  assert.deepEqual(counts, [{ done: 0, total: 2 }, { done: 1, total: 2 }]);
  assert.ok(told >= 3, 'open tabs are told when it starts and after each email');
  assert.equal(mailbox.isRescanningApplication('g1'), false);
  assert.equal(mailbox.busy(), false);

  const failing = stubGmail([], { failOn: 'm1' });
  try {
    await assert.rejects(mailbox.rescanApplication(app), /Network down/);
  } finally { failing.restore(); }
  assert.equal(mailbox.isRescanningApplication('g1'), false);
});

test('a sync that finds nothing new leaves the tracker unwritten, but still says when it checked', async () => {
  const { store, mailbox } = await mailboxFor('quiet', tracker());
  mailbox.getClient = () => null;
  const stub = stubGmail(['m1']); // only an email already read
  try {
    // The first one in a long while moves lastSync on and saves it.
    await mailbox.sync();
    const saved = store.db.lastSync;
    assert.notEqual(saved, '2026-10-01T00:00:00.000Z');
    const revision = store.revision;
    // Every few minutes after that: nothing to write, so nothing is written.
    await new Promise(r => setTimeout(r, 5));
    await mailbox.sync();
    assert.equal(store.revision, revision, 'no save');
    assert.equal(store.db.lastSync, saved, 'lastSync kept until it is worth writing');
    assert.ok(mailbox.lastChecked() > saved, 'the page still shows the latest check');
  } finally { stub.restore(); }
});

test('the same sync error every few minutes is written once', async () => {
  const { store, mailbox } = await mailboxFor('failing', tracker());
  mailbox.getClient = () => null;
  const stub = stubGmail(['m9'], { failOn: 'm9' });
  try {
    await assert.rejects(mailbox.sync());
    const revision = store.revision;
    await assert.rejects(mailbox.sync());
    assert.equal(store.revision, revision);
    assert.match(store.db.lastSyncError, /couldn't reach Gmail/);
  } finally { stub.restore(); }
});
