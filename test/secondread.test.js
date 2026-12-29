import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { inventoryOf, writeTailored, finish, buildFiles } from '../src/tailor.js';
import { applyEdit } from '../src/tailored.js';
import { initStorage } from '../src/store.js';

before(() => initStorage({ inMemory: true }));

// The second read only counts when every changed line got exactly one clear answer.
const TEXT = `Sam Example
sam@example.com

EXPERIENCE
Harbor Labs Springfield, Illinois
Software Intern June 2026 – August 2026
• Cut API calls by 40% with a Redis cache in front of FastAPI services
• Fixed 12 bugs reported by users
• Wrote 37 evaluation tasks for the support assistant

TECHNICAL SKILLS
Languages: Java, Python`;
const POSTING = 'Contoso is hiring a Platform Intern to build APIs in Python with Redis.';
const REWRITES = ['Reduced API calls by 40% by adding a Redis cache to FastAPI services', 'Resolved 12 bugs reported by users', 'Created 37 evaluation tasks for the support assistant'];

// Makes a resume with a stand-in AI whose second read is `proof` (given the lines it was asked about).
async function made(proof) {
  const inv = inventoryOf({ text: TEXT });
  const labs = inv.sections.flatMap(s => s.entries)[0];
  let calls = 0;
  const client = { chat: { completions: { create: async req => {
    const out = calls++ ? proof(JSON.parse(req.messages[1].content).bullets)
      : { company: 'Contoso', role: '', requirements: [], eligibility: [], sectionOrder: [], skills: [], summary: '',
        entries: [{ id: labs.id, bullets: labs.bullets.map((b, i) => ({ sources: [b.id], text: REWRITES[i], bold: [], priority: 4 })) }] };
    if (out instanceof Error) throw out;
    return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(out) } }] };
  } } } };
  const checked = await writeTailored(inv, { posting: POSTING }, { client });
  const record = { ...await finish(checked, inv), pagesWanted: 1 };
  record.checks = (await buildFiles(record)).checks;
  const lines = () => record.doc.sections.flatMap(s => s.entries.flatMap(e => e.bullets));
  return { record, lines, second: record.checks.find(c => c.id === 'second') };
}
const fine = b => ({ id: b.id, honest: true, problem: '', text: b.text });

test('one clear answer for every line passes', async () => {
  const { record, lines, second } = await made(bs => ({ bullets: bs.map(fine) }));
  assert.deepEqual(record.proofread, { state: 'complete', asked: 3, read: 3 });
  assert.equal(second.status, 'pass');
  assert.ok(lines().every(b => b.state === 'rewritten' && !b.unread));
});

test('no answers, or only some, is not a completed read', async () => {
  const none = await made(() => ({ bullets: [] }));
  assert.deepEqual(none.record.proofread, { state: 'incomplete', asked: 3, read: 0 });
  assert.equal(none.second.status, 'unknown');
  assert.match(none.second.note, /skipped 3 changed lines/);
  assert.ok(none.lines().every(b => b.unread));

  const some = await made(bs => ({ bullets: bs.slice(0, 2).map(fine) }));
  assert.deepEqual(some.record.proofread, { state: 'incomplete', asked: 3, read: 2 });
  assert.match(some.second.note, /skipped 1 changed line,/);
  assert.deepEqual(some.lines().map(b => Boolean(b.unread)), [false, false, true]);
  // A line with an answer that says nothing wasn't read either.
  const blank = await made(bs => ({ bullets: bs.map((b, i) => (i ? fine(b) : { id: b.id, honest: true, problem: '', text: ' ' })) }));
  assert.equal(blank.record.proofread.read, 2);
});

test('two answers for one line, or one for a line that was never asked about, do not count', async () => {
  const twice = await made(bs => ({ bullets: [...bs.map(fine), { ...fine(bs[0]), honest: false, problem: 'Too much' }] }));
  assert.deepEqual(twice.record.proofread, { state: 'incomplete', asked: 3, read: 2, twice: 1 });
  assert.equal(twice.lines()[0].unread, true);
  const foreign = await made(bs => ({ bullets: [...bs.slice(1).map(fine), { ...fine(bs[0]), id: 't99' }] }));
  assert.deepEqual(foreign.record.proofread, { state: 'incomplete', asked: 3, read: 2, foreign: 1 });
});

test('a read that never happened says why', async () => {
  const error = (message, extra) => () => Object.assign(new Error(message), extra);
  for (const [proof, state, says] of [
    [error('Too many requests', { status: 429 }), 'busy', /too busy/],
    [error('Request timed out.', { name: 'APIConnectionTimeoutError' }), 'timeout', /too long/],
    [error('Boom', { status: 500 }), 'failed', /couldn't do it/],
  ]) {
    const { record, lines, second } = await made(proof);
    assert.deepEqual(record.proofread, { state, asked: 3, read: 0 });
    assert.equal(second.status, 'unknown');
    assert.match(second.note, says);
    assert.ok(lines().every(b => b.unread));
  }
});

test('a line it calls dishonest without saying why goes back to your own words', async () => {
  const { lines } = await made(bs => ({ bullets: bs.map((b, i) => ({ ...fine(b), honest: i !== 1 })) }));
  assert.equal(lines()[1].state, 'heldback');
  assert.equal(lines()[1].text, 'Fixed 12 bugs reported by users');
});

test("a line it only ever calls dishonest goes back, even when the answer isn't a clear one", async () => {
  const { record, lines } = await made(bs => ({ bullets: [
    { id: bs[0].id, honest: false, problem: 'More than it says', text: '' },
    { ...fine(bs[1]), honest: false }, { ...fine(bs[1]), honest: false }, fine(bs[2]),
  ] }));
  assert.deepEqual(lines().map(b => b.state), ['heldback', 'heldback', 'rewritten']);
  assert.match(lines()[0].why, /More than it says/);
  assert.equal(record.proofread.state, 'incomplete');
});

test('saving a line without changing it is not reading it, and your own words are never marked', async () => {
  const { record, lines } = await made(() => ({ bullets: [] }));
  const { id, text } = lines()[0];
  await applyEdit(record, { op: 'edit', id, text });
  assert.equal(lines()[0].unread, true);
  await applyEdit(record, { op: 'original', id });
  await applyEdit(record, { op: 'edit', id, text: 'Cut API calls with Redis' });
  await applyEdit(record, { op: 'original', id });
  await applyEdit(record, { op: 'rewrite', id });
  assert.equal(lines()[0].text, 'Cut API calls with Redis');
  assert.ok(!lines()[0].unread);
});

test('once the skipped lines are your own words the check passes, and bringing one back undoes that', async () => {
  const { record, lines } = await made(bs => ({ bullets: bs.slice(0, 2).map(fine) }));
  const second = async () => (await buildFiles(record)).checks.find(c => c.id === 'second').status;
  const { id } = lines()[2];
  await applyEdit(record, { op: 'original', id });
  assert.equal(await second(), 'pass');
  await applyEdit(record, { op: 'rewrite', id });
  assert.equal(await second(), 'unknown');
  await applyEdit(record, { op: 'edit', id, text: 'Wrote 37 evaluation tasks' });
  assert.equal(await second(), 'pass');
});

test('resumes made before lines were counted keep their answer', async () => {
  const { record } = await made(bs => ({ bullets: bs.map(fine) }));
  for (const [proofread, status] of [[true, 'pass'], [false, 'unknown'], ['demo', 'unknown']]) {
    assert.equal((await buildFiles({ ...record, proofread })).checks.find(c => c.id === 'second').status, status);
  }
});
