import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { google } from 'googleapis';
import { initStorage, Store, refresh } from '../src/store.js';
import { Mailbox } from '../src/gmail.js';
import { settleReading, waitForAi, doneWaiting } from '../src/reread.js';

before(() => initStorage({ inMemory: true }));

const reading = over => ({ stage: 'applied', company: 'Contoso', role: '', jobId: '', deadline: '', review: [], reasoning: 'Read by the AI', ...over });
const mail = (id, over) => ({ id: `e-${id}`, messageId: id, threadId: `t-${id}`, date: '2026-09-10T00:00:00.000Z', stage: 'applied', subject: 'Hello', ...over });
function storeWith(...apps) {
  const store = new Store('db_reread');
  for (const { events, ...a } of apps) {
    const app = store.createApplication({ source: 'gmail', ...a });
    app.events.push(...events);
    refresh(Object.assign(app, a));
  }
  return store;
}
const email = id => ({ id, threadId: `t-${id}`, date: '2026-09-10T00:00:00.000Z' });

test("a later reading replaces the rules' and corrects an application that is only that email", async () => {
  const store = storeWith({ company: 'Myworkday', events: [mail('a')] });
  const { id } = store.applications[0];
  await settleReading(store, email('a'), reading({ role: 'Data Analyst Intern', stage: 'rejected' }));
  assert.equal(store.applications.length, 1);
  assert.deepEqual([store.applications[0].id, store.applications[0].company, store.applications[0].role, store.applications[0].status], [id, 'Contoso', 'Data Analyst Intern', 'rejected']);
});

test('an email the rules gave its own application joins the one it belongs to', async () => {
  const store = storeWith({ company: 'Contoso', role: 'Analyst', events: [mail('a')] }, { company: 'Hirevue', events: [mail('b', { date: '2026-09-12T00:00:00.000Z' })] });
  await settleReading(store, { ...email('b'), date: '2026-09-12T00:00:00.000Z' }, reading({ role: 'Analyst', stage: 'oa' }));
  assert.equal(store.applications.length, 1);
  assert.deepEqual(store.applications[0].events.map(e => e.messageId), ['a', 'b']);
  assert.equal(store.applications[0].status, 'oa');
});

test("an email put with another company's application gets its own, and one that isn't about a job goes", async () => {
  const store = storeWith({ company: 'Fabrikam', events: [mail('a'), mail('b'), mail('c')] });
  await settleReading(store, email('b'), reading());
  await settleReading(store, email('c'), null);
  assert.deepEqual(store.applications.map(a => [a.company, a.events.map(e => e.messageId)]), [['Fabrikam', ['a']], ['Contoso', ['b']]]);
});

test('what you changed or confirmed stays where you put it', async () => {
  const store = storeWith(
    { company: 'Fabrikam', notes: 'Spoke to Dana', events: [mail('a')] },
    { company: 'Tailspin', events: [mail('b', { reviewed: true })] });
  for (const id of ['a', 'b']) {
    await settleReading(store, email(id), null);
    await settleReading(store, email(id), reading({ stage: 'interview' }));
  }
  assert.deepEqual(store.applications.map(a => [a.company, a.status]), [['Fabrikam', 'interview'], ['Tailspin', 'interview']]);
});

test('moving an email elsewhere while the AI is choosing leaves it alone', async () => {
  const store = storeWith({ company: 'Contoso', role: 'One', events: [mail('x')] }, { company: 'Contoso', role: 'Two', events: [mail('y')] }, { company: 'Hirevue', events: [mail('a')] });
  const home = store.applications[2];
  await settleReading(store, email('a'), reading({ stage: 'oa' }), { pick: async c => { home.notes = 'Mine'; return c[0]; } });
  assert.equal(home.company, 'Hirevue');
  assert.equal(home.events.length, 1);
});

test('the waiting list counts each email once and starts over when it is empty', () => {
  const db = {};
  waitForAi(db, 'a'); waitForAi(db, 'b'); waitForAi(db, 'a');
  assert.deepEqual([db.awaitingAi, db.awaitingAiTotal], [['a', 'b'], 2]);
  doneWaiting(db, 'b');
  assert.equal(db.awaitingAiTotal, 2);
  doneWaiting(db, 'a');
  assert.equal(db.awaitingAiTotal, 0);
});

// The whole way through: a first scan with a Groq that has room for two emails, then more.
test("a first scan files everything without waiting for Groq, and the AI reads the rest once there's room", async () => {
  let room = 2, calls = 0;
  const groq = { chat: { completions: { create: async () => {
    calls++;
    if (room-- <= 0) throw Object.assign(new Error('Rate limit reached'), { status: 429, headers: new Headers({ 'retry-after': '864' }) });
    return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ reasoning: 'Read by the AI', is_job_application_email: true, stage: 'applied', company: 'Contoso', role: '', job_id: '', deadline: '', summary: 'Received', confidence: 'high' }) } }] };
  } } } };
  let client = groq;
  const ids = ['m5', 'm4', 'm3', 'm2', 'm1'];
  const real = google.gmail;
  google.gmail = () => ({ users: { messages: {
    list: async () => ({ data: { messages: ids.map(id => ({ id })) } }),
    get: async ({ id }) => ({ data: { id, threadId: 't', snippet: '', internalDate: String(Date.parse('2026-09-10T00:00:00Z')),
      payload: { mimeType: 'text/plain', headers: [{ name: 'From', value: 'Contoso <no-reply@us.greenhouse-mail.io>' }, { name: 'Subject', value: 'Thank you for applying to Contoso' }],
        body: { data: Buffer.from('Thank you for applying to Contoso. We received your application.').toString('base64url') } } } }),
  } } });
  const store = new Store('db_firstscan');
  const mailbox = new Mailbox({ id: 'firstscan', email: 'me@example.com', store, groq: () => client, needsSetup: () => false, keyRejected() {} });
  mailbox.token = { refresh_token: 'stand-in' };
  mailbox.getClient = () => null;
  const byAi = () => store.applications.flatMap(a => a.events).filter(e => e.reasoning).length;
  try {
    const r = await mailbox.sync();
    assert.equal(r.added, 5);
    assert.equal(byAi(), 2);
    assert.deepEqual(store.db.awaitingAi, ['m3', 'm4', 'm5']);
    await mailbox.catchingUp;
    assert.equal(calls, 3, "nothing more is asked while the day's limit is used up");
    const { left, total, secondsLeft } = mailbox.waitingForAi();
    assert.deepEqual([left, total], [3, 3]);
    assert.ok(secondsLeft > 800);

    // A later sync, once Groq has room again (a new client: nothing is known of its limits).
    room = 10;
    client = { chat: groq.chat };
    await mailbox.sync();
    await mailbox.catchingUp;
    assert.equal(byAi(), 5);
    assert.equal(store.applications.length, 1);
    assert.equal(mailbox.waitingForAi(), null);
    assert.equal(mailbox.busy(), false);
  } finally { google.gmail = real; }
});
