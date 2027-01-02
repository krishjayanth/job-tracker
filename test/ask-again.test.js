import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { google } from 'googleapis';
import Groq from 'groq-sdk';
import { initStorage, Store } from '../src/store.js';
import { Mailbox } from '../src/gmail.js';
import { classifyWithGroq } from '../src/groq.js';

before(() => initStorage({ inMemory: true }));

// Groq sometimes takes an email and comes back with no answer at all ("Failed to validate
// JSON"). The rules then read it, and the AI was never asked about it again.
const body = { error: { message: "Failed to validate JSON. Please adjust your prompt. See 'failed_generation' for more details.", type: 'invalid_request_error', code: 'json_validate_failed', failed_generation: '' } };
const noAnswer = () => { throw Groq.APIError.generate(400, body, undefined, new Headers()); };
const cutShort = () => ({ choices: [{ finish_reason: 'length', message: { content: '{"reasoning": "The em' } }] });
const answer = () => ({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ reasoning: 'Read by the AI', is_job_application_email: true, stage: 'applied', company: 'Contoso', role: '', job_id: '', deadline: '', summary: 'Received', confidence: 'high' }) } }] });

// A Groq that gives these replies in turn, the last one over and over.
function groqThat(...replies) {
  const asked = [];
  return { asked, chat: { completions: { create: async req => { asked.push(req); return replies[Math.min(asked.length, replies.length) - 1](); } } } };
}
const mail = { from: 'Contoso <no-reply@us.greenhouse-mail.io>', subject: 'Thank you for applying to Contoso', date: '2026-10-01T12:00:00Z', body: 'We received your application.' };

for (const [what, reply] of [['no answer', noAnswer], ['an answer cut short', cutShort]]) {
  test(`${what} from Groq is asked for once more, with less thinking`, async () => {
    const groq = groqThat(reply, answer);
    let unread = 0;
    assert.equal((await classifyWithGroq(groq, mail, { onUnread: () => unread++ })).company, 'Contoso');
    assert.equal(groq.asked.length, 2);
    assert.equal(groq.asked[1].reasoning_effort, 'low');
    assert.deepEqual(groq.asked[1].messages, groq.asked[0].messages);
    assert.equal(unread, 0);
  });
}

test('it is asked twice at most, and any other refusal only once', async () => {
  const stuck = groqThat(noAnswer);
  let unread = 0;
  await assert.rejects(classifyWithGroq(stuck, mail, { onUnread: () => unread++ }), { status: 400 });
  assert.deepEqual([stuck.asked.length, unread], [2, 1]);

  const refuses = groqThat(() => { throw Groq.APIError.generate(400, { error: { message: 'Too long', code: 'context_length_exceeded' } }, undefined, new Headers()); });
  await assert.rejects(classifyWithGroq(refuses, mail, { onUnread: () => unread++ }), { status: 400 });
  assert.deepEqual([refuses.asked.length, unread], [1, 1]);
});

// A whole sync of these emails, and the AI's later go at what it couldn't read.
async function syncWith(groq, name, ids = ['m1']) {
  const real = google.gmail;
  google.gmail = () => ({ users: { messages: {
    list: async () => ({ data: { messages: ids.map(id => ({ id })) } }),
    get: async ({ id }) => ({ data: { id, threadId: 't', snippet: '', internalDate: String(Date.parse('2026-09-10T00:00:00Z')),
      payload: { mimeType: 'text/plain', headers: [{ name: 'From', value: mail.from }, { name: 'Subject', value: mail.subject }],
        body: { data: Buffer.from(mail.body).toString('base64url') } } } }),
  } } });
  const store = new Store(`db_${name}`);
  const mailbox = new Mailbox({ id: name, email: 'me@example.com', store, groq: () => groq, needsSetup: () => false, keyRejected() {} });
  mailbox.token = { refresh_token: 'stand-in' };
  mailbox.getClient = () => null;
  const settled = async () => { await mailbox.sync(); await mailbox.catchingUp; };
  try {
    await settled();
    const first = { asked: groq.asked.length, waiting: [...store.db.awaitingAi ?? []], events: store.applications.flatMap(a => a.events) };
    await settled();
    return { first, asked: groq.asked.length, waiting: store.db.awaitingAi };
  } finally { google.gmail = real; }
}

test('an email Groq had no answer for is filed by the rules and read by the AI afterwards', async () => {
  const { first } = await syncWith(groqThat(noAnswer, noAnswer, answer), 'later');
  assert.equal(first.events.length, 1);
  assert.equal(first.events[0].reasoning, 'Read by the AI');
  assert.deepEqual([first.asked, first.waiting], [3, []]);
});

test('an email Groq never has an answer for stays as the rules filed it, and is then left alone', async () => {
  const { first, asked } = await syncWith(groqThat(noAnswer), 'never');
  assert.equal(first.events.length, 1);
  assert.equal(first.events[0].stage, 'applied');
  assert.equal(first.events[0].reasoning, undefined);
  assert.deepEqual([first.asked, first.waiting], [4, []]);
  assert.equal(asked, 4, 'the next sync does not ask again');
});

// With the day's allowance used up, room comes back for about one request at a time. The
// second go then has none, and the email must not stay first in line for every refill.
test('an email without an answer makes way for the ones behind it when Groq has no room for a second go', async () => {
  const full = () => { throw Groq.APIError.generate(429, { error: { message: 'Rate limit reached' } }, undefined, new Headers({ 'retry-after': '864' })); };
  const { first, waiting } = await syncWith(groqThat(full), 'stuck', ['m2', 'm1']);
  assert.deepEqual(first.waiting, ['m1', 'm2'], 'both wait for the AI');
  assert.deepEqual(waiting, ['m1', 'm2'], 'and still do while there is no room');

  const store = new Store('db_refill');
  const mailbox = new Mailbox({ id: 'refill', email: 'me@example.com', store, groq: () => groq, needsSetup: () => false, keyRejected() {} });
  const groq = groqThat(noAnswer, full);
  Object.assign(mailbox, { token: { refresh_token: 'stand-in' }, getClient: () => null });
  Object.assign(store.db, { awaitingAi: ['good', 'bad'], awaitingAiTotal: 2 });
  const real = google.gmail;
  google.gmail = () => ({ users: { messages: { get: async ({ id }) => ({ data: { id, threadId: id, snippet: '', internalDate: String(Date.parse(mail.date)),
    payload: { mimeType: 'text/plain', headers: [{ name: 'From', value: mail.from }, { name: 'Subject', value: mail.subject }], body: { data: Buffer.from(mail.body).toString('base64url') } } } }) } } });
  try { await mailbox.catchUp(); } finally { google.gmail = real; }
  assert.deepEqual(store.db.awaitingAi, ['good']);
});
