// Making a tailored resume in the background, from "being made" to one of two ends: ready, or
// failed with a reason. Whatever happens on the way (an AI that never answers, someone pressing
// Stop, a restart) it reaches one of them, so the page never waits for something that isn't
// coming.
import { clientFor, structureResume, aiStatus, giveBackRun } from './ai.js';
import { inventoryOf, writeTailored, demoTailored, finish, mend } from './tailor.js';
import { filesFor } from './tailoredfiles.js';
import { tailoredFor, updateTailored, sectionsKey, rememberSections } from './tailored.js';
import { recordError } from './errors.js';

// All the AI's requests for one resume together. When it runs out during the second read, the
// resume is finished without it, and says so.
export const JOB_LIMIT_MS = 4 * 60_000;

const jobs = new Map(); // "<user id>:<resume id>" -> { stop, done }

// Change one tailored resume, if it's still there (it may have been deleted meanwhile).
export const patchTailored = (userId, id, fn) => updateTailored(userId, async data => {
  const t = data.list.find(x => x.id === id);
  if (!t) return { error: 'That tailored resume was deleted', status: 404 };
  const result = await fn(t);
  return result?.error ? result : { record: t };
});

const cancelled = () => Object.assign(new Error('You stopped this one'), { kind: 'cancelled' });

// Starts one and answers with a promise for its end, which never fails. `notify` is called as
// each step is saved. `given`, `limitMs`, `waitMs`: for the tests' stand-in AI.
export function startTailoring(user, record, version, options = {}) {
  const key = `${user.id}:${record.id}`;
  const stop = new AbortController();
  const job = { stop };
  jobs.set(key, job);
  user.holds++; // the account stays loaded until it's done (see releaseIdleUsers)
  job.done = make(user, record, version, stop, options)
    .catch(err => { recordError('insights', err, { userId: user.id, detail: 'Tailoring a resume' }); })
    .finally(() => { jobs.delete(key); user.holds--; });
  return job.done;
}

// Stops one, and answers once it has ended. Returns whether there was one to stop.
export async function stopTailoring(userId, id) {
  const job = jobs.get(`${userId}:${id}`);
  if (!job) return false;
  job.stop.abort('cancelled');
  await job.done;
  return true;
}

async function make(user, record, version, stop, { demo = false, given, limitMs = JOB_LIMIT_MS, waitMs, notify = () => {} }) {
  const timer = setTimeout(() => stop.abort('deadline'), limitMs);
  // Every save checks it's still being made: one that was stopped or deleted stays that way.
  const save = async fn => {
    if (stop.signal.reason === 'cancelled') throw cancelled();
    const saved = await patchTailored(user.id, record.id, t => (t.state === 'working' ? void fn(t) : { error: 'Not being made any more' }));
    if (saved.error) throw cancelled();
    notify();
    return saved.record;
  };
  const step = name => save(t => { t.step = name; });
  let client = null;
  try {
    client = demo ? null : await clientFor(() => aiStatus(user, { demo }).consent, given, { signal: stop.signal, waitMs });
    const { facts, keep, counts, sections: read } = await tailoredFor(user.id);
    const hash = sectionsKey(version.text);
    let sections = read[hash] ?? null;
    if (!sections && !demo) {
      // Read once for each resume; nuj's own rules do if the AI can't.
      sections = (await structureResume(version.text, { client }).catch(() => null))?.sections ?? null;
      if (sections) await rememberSections(user.id, hash, sections);
    }
    const inv = inventoryOf({ text: version.text, sections, facts, keep, counts });
    const job = { posting: record.posting, company: record.company, role: record.role };
    let steps = Promise.resolve();
    const checked = demo ? demoTailored(inv, job) : await writeTailored(inv, job, { client, onStep: name => { steps = steps.then(() => step(name)); steps.catch(() => {}); } });
    await steps;
    await step('fitting');
    let done = { ...await finish(checked, inv, { pages: record.pagesWanted }), pagesWanted: record.pagesWanted };
    let { checks } = await filesFor(user.id, { ...record, ...done });
    if (client) {
      // One more go at what the checks found. The resume is already good enough to keep, so
      // nothing that goes wrong here loses it.
      const better = await mend({ ...done, checks }, inv, { client }).catch(() => null);
      client.stillAllowed();
      if (better) { ({ checks, ...done } = better); await filesFor(user.id, { ...record, ...done }); }
    }
    return await save(t => {
      Object.assign(t, done, { checks, state: 'ready', step: null, updatedAt: new Date().toISOString(), company: t.company || checked.company, role: t.role || checked.role });
    });
  } catch (err) {
    // A run that failed is given back. One the person stopped isn't, once the AI has started on
    // it: it's paid for by then, and stopping at the last moment would make runs endless.
    const theirs = ['cancelled', 'consent'].includes(err.kind);
    const usedRun = theirs && Boolean(client?.sent());
    // Messages from ask() are written for the person; anything else is nuj's own fault.
    const known = theirs || /^The AI/.test(err.message);
    if (!known) recordError('insights', err, { userId: user.id, detail: 'Tailoring a resume' });
    await patchTailored(user.id, record.id, t => {
      if (t.state === 'working') Object.assign(t, { state: 'failed', step: null, usedRun, ...(!usedRun && { owed: true }), error: known ? err.message : "nuj couldn't put this one together. Try again" });
    });
    // Given back from what was saved, never before: if storage fails halfway, it's neither
    // lost nor given back twice.
    await settleInterrupted(user);
    notify();
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Puts right what an interruption left behind, before runs are counted or taken. A resume that's
// "being made" with nothing making it (its last save failed) becomes a failed one; ones a
// restart cut short were already marked as they were read back (see tailoredFor). Then the runs
// owed for them are given back, once: the mark goes in the same save that finds it.
const JUST_STARTED = 15_000; // saved, and about to be started
export async function settleInterrupted(user) {
  const stuck = t => t.state === 'working' && !jobs.has(`${user.id}:${t.id}`) && !(Date.now() - Date.parse(t.createdAt) < JUST_STARTED);
  if (!(await tailoredFor(user.id)).list.some(t => t.owed || stuck(t))) return;
  let owed = [];
  await updateTailored(user.id, data => {
    for (const t of data.list.filter(stuck)) Object.assign(t, { state: 'failed', step: null, owed: true, error: 'nuj was interrupted while making this one. Try again' });
    owed = data.list.filter(t => t.owed);
    for (const t of owed) delete t.owed;
  });
  for (const t of owed) await giveBackRun(user, t.createdAt);
}
