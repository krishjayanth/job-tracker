import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { startTailoring, stopTailoring, settleInterrupted } from '../src/tailorjobs.js';
import { tailoredFor, updateTailored, releaseTailored, takeOn, MAX_TAILORED } from '../src/tailored.js';
import { reserveRun, serverUsage, CONSENT_VERSION } from '../src/ai.js';
import { initStorage } from '../src/store.js';

before(() => initStorage({ inMemory: true }));

// Making a resume in the background always ends, whatever the AI does.
const TEXT = `Sam Example
sam@example.com

EXPERIENCE
Harbor Labs Springfield, Illinois
Software Intern June 2026 – August 2026
• Cut API calls by 40% with a Redis cache in front of FastAPI services
• Fixed 12 bugs reported by users

TECHNICAL SKILLS
Languages: Java, Python`;
const person = id => ({ id, owner: false, holds: 0, store: { db: { insights: { consent: { at: 'x', version: CONSENT_VERSION } } }, save() {} } });
const never = () => new Promise(() => {});

// An AI that answers by what it's asked for: { resume_sections, tailored_resume, resume_proofread }.
function stand(answers) {
  const sent = [];
  return { sent, chat: { completions: { create: async req => {
    const { name } = req.response_format.json_schema;
    sent.push(name);
    const out = await answers[name](JSON.parse(name === 'resume_sections' ? '{}' : req.messages[1].content));
    return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(out) } }] };
  } } } };
}
const good = {
  resume_sections: () => ({ sections: [] }), // too little: nuj's own rules read it
  tailored_resume: ({ resume }) => ({ company: '', role: '', requirements: [], eligibility: [], sectionOrder: [], skills: [], summary: '',
    entries: resume.flatMap(s => s.entries ?? []).map(e => ({ id: e.id, bullets: e.bullets.map(b => ({ sources: [b.id], text: b.text, bold: [], priority: 3 })) })) }),
  resume_proofread: ({ bullets }) => ({ bullets: bullets.map(b => ({ id: b.id, honest: true, problem: '', text: b.text })) }),
};
const reword = asked => { const out = good.tailored_resume(asked); out.entries[0].bullets[0].text = 'Reduced API calls by 40% with a Redis cache for FastAPI services'; return out; };

async function begin(id, answers, options = {}) {
  const user = person(id);
  await reserveRun(user);
  const record = { id: 'one', state: 'working', step: 'reading', createdAt: new Date().toISOString(), company: 'Contoso', role: '', url: '', posting: 'Contoso builds APIs in Python with Redis.', pagesWanted: 1, versionId: 'v1', versionName: 'v1' };
  await updateTailored(id, d => { d.list.push(record); });
  const ai = stand({ ...good, ...answers });
  const done = startTailoring(user, record, { id: 'v1', text: TEXT }, { given: ai, waitMs: 1, ...options });
  return { user, ai, done, saved: async () => (await tailoredFor(id)).list[0], used: () => user.store.db.insights.usage.count };
}
const until = async (what, ms = 5000) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 5))) if (await what()) return; throw new Error('never happened'); };

test('one that goes well ends ready, and lets go of the account', async () => {
  let told = 0;
  const { user, done, saved, used } = await begin('well', {}, { notify: () => { told++; } });
  assert.equal(user.holds, 1);
  await done;
  assert.equal((await saved()).state, 'ready', (await saved()).error);
  assert.deepEqual([user.holds, used()], [0, 1]);
  assert.ok(told >= 3);
});

test('an AI that never answers is given up on when the time is up, and the run is given back', async () => {
  const { user, done, saved, used } = await begin('slow', { tailored_resume: never }, { limitMs: 60 });
  await done;
  const t = await saved();
  assert.equal(t.state, 'failed');
  assert.match(t.error, /took too long/);
  assert.deepEqual([t.usedRun, used(), user.holds], [false, 0, 0]);
});

test('when the time runs out during the second read, the resume is finished without it and says so', async () => {
  const { done, saved } = await begin('late', { tailored_resume: reword, resume_proofread: never }, { limitMs: 400 });
  await done;
  const t = await saved();
  assert.equal(t.state, 'ready', t.error);
  assert.equal(t.checks.find(c => c.id === 'second').status, 'unknown');
});

test('too busy and too slow are told apart', async () => {
  for (const [id, error, says] of [['busy', { status: 429 }, /busy/], ['timeout', { name: 'APIConnectionTimeoutError' }, /too long/], ['broken', { status: 500 }, /couldn't answer/]]) {
    const { ai, done, saved } = await begin(id, { tailored_resume: () => { throw Object.assign(new Error('x'), error); } });
    await done;
    assert.match((await saved()).error, says);
    assert.equal(ai.sent.filter(n => n === 'tailored_resume').length, 2, 'tried twice');
  }
});

test('Stop ends it at once and sends nothing more; the AI had started, so the run counts', async () => {
  const { user, ai, done, saved, used } = await begin('stop', { tailored_resume: never });
  await until(() => ai.sent.includes('tailored_resume'));
  assert.equal(await stopTailoring('stop', 'one'), true);
  await done;
  const t = await saved();
  assert.deepEqual([t.state, t.error, t.usedRun, used(), user.holds], ['failed', 'You stopped this one', true, 1, 0]);
  assert.equal(ai.sent.at(-1), 'tailored_resume');
  assert.equal(await stopTailoring('stop', 'one'), false);
});

test('one that was deleted meanwhile is not brought back', async () => {
  const { ai, done } = await begin('gone', { tailored_resume: async asked => { await updateTailored('gone', d => { d.list = []; }); return good.tailored_resume(asked); } });
  await done;
  assert.deepEqual((await tailoredFor('gone')).list, []);
  assert.ok(!ai.sent.includes('resume_proofread') || ai.sent.length <= 3);
});

test('after a restart it is a failed one to try again, and its run is given back once', async () => {
  const user = person('restart');
  await reserveRun(user);
  await reserveRun(user);
  const before = (await serverUsage()).runs;
  await updateTailored('restart', d => { d.list.push({ id: 'one', state: 'working', step: 'writing', createdAt: new Date().toISOString() }); });
  await new Promise(r => setImmediate(r)); // the save is quite done
  releaseTailored('restart'); // read back from storage, as a new process would
  const [t] = (await tailoredFor('restart')).list;
  assert.deepEqual([t.state, t.step], ['failed', null]);
  assert.match(t.error, /restarted/);
  await Promise.all([settleInterrupted(user), settleInterrupted(user)]);
  await new Promise(r => setImmediate(r));
  releaseTailored('restart');
  await settleInterrupted(user);
  assert.equal(user.store.db.insights.usage.count, 1);
  assert.equal((await serverUsage()).runs, before - 1);
  assert.equal((await tailoredFor('restart')).list[0].state, 'failed');
});

test('a failed one stays until its new try is taken on, and only a failed one is replaced', async () => {
  const ids = async () => (await tailoredFor('again')).list.map(t => t.id);
  await updateTailored('again', d => { d.list.push({ id: 'failed', state: 'failed' }, { id: 'ready', state: 'ready' }, { id: 'busy', state: 'working' }); });
  assert.equal((await takeOn('again', { id: 'new', state: 'working' }, 'failed')).status, 409);
  assert.deepEqual(await ids(), ['failed', 'ready', 'busy']);
  await updateTailored('again', d => { d.list.pop(); });
  await takeOn('again', { id: 'new', state: 'ready' }, 'ready');
  assert.deepEqual(await ids(), ['failed', 'ready', 'new']);
  // Even with the list full, trying again is possible: it takes the failed one's place.
  await updateTailored('again', d => { while (d.list.length < MAX_TAILORED) d.list.push({ id: `x${d.list.length}`, state: 'ready' }); });
  assert.equal((await takeOn('again', { id: 'more', state: 'ready' })).status, 400);
  assert.deepEqual(await takeOn('again', { id: 'retry', state: 'ready' }, 'failed'), {});
  assert.ok((await ids()).includes('retry') && !(await ids()).includes('failed'));
});

test('Stop does not wait for a pause before a second try', async () => {
  const { ai, done } = await begin('pause', { tailored_resume: () => { throw Object.assign(new Error('x'), { status: 429, headers: new Headers({ 'retry-after': '20' }) }); } });
  await until(() => ai.sent.includes('tailored_resume'));
  const start = performance.now();
  await stopTailoring('pause', 'one');
  await done;
  assert.ok(performance.now() - start < 2000);
});

test("one that's being made with nothing making it is put right, and its run given back once", async () => {
  const user = person('stuck');
  await reserveRun(user);
  await reserveRun(user);
  const at = ago => new Date(Date.now() - ago).toISOString();
  await updateTailored('stuck', d => { d.list.push({ id: 'old', state: 'working', createdAt: at(60_000) }, { id: 'new', state: 'working', createdAt: at(0) }); });
  await settleInterrupted(user);
  await settleInterrupted(user);
  const { list } = await tailoredFor('stuck');
  assert.deepEqual(list.map(t => t.state), ['failed', 'working'], 'one about to be started is left alone');
  assert.ok(!list.some(t => t.owed));
  const day = new Date(Date.now() - 60_000).toISOString().slice(0, 10) === at(0).slice(0, 10);
  assert.equal(user.store.db.insights.usage.count, day ? 1 : 2);
});
