// When Groq has no room for an email, the rules file it so it shows straight away, and it
// waits (db.awaitingAi) for the AI to read it later. This puts that later reading in place:
// what you changed or confirmed by hand is kept, and an email the rules put with the wrong
// company or job moves to the right one.
import { refresh, normalizeCompany, userEdited } from './store.js';

const waiting = db => (db.awaitingAi ??= []);

export function waitForAi(db, id) {
  if (waiting(db).includes(id)) return;
  if (!db.awaitingAi.length) db.awaitingAiTotal = 0;
  db.awaitingAi.push(id);
  db.awaitingAiTotal++;
}

export function doneWaiting(db, id) {
  db.awaitingAi = waiting(db).filter(x => x !== id);
  if (!db.awaitingAi.length) db.awaitingAiTotal = 0;
}

export function clearWaiting(db) {
  db.awaitingAi = [];
  db.awaitingAiTotal = 0;
}

// An email read again: its stage, dates and summary are replaced. `review`: what to check.
export function applyReading(event, result, review = result.review) {
  event.stage = result.stage;
  for (const key of ['deadline', 'interviewAt', 'summary', 'reasoning']) {
    if (result[key]) event[key] = result[key]; else delete event[key];
  }
  if (review.length) event.review = review; else delete event.review;
}

const sameRole = (a, b) => { const x = normalizeCompany(a), y = normalizeCompany(b); return x.includes(y) || y.includes(x); };
const agrees = (app, r) =>
  [app.company, ...(app.aliases || [])].some(n => normalizeCompany(n) === normalizeCompany(r.company)) &&
  (!r.jobId || !app.jobId || r.jobId === app.jobId) &&
  (!r.role || !app.role || r.stage === 'oa' || sameRole(r.role, app.role));

const holding = (store, id) => store.db.applications.find(a => a.events.some(e => e.messageId === id));

// `email`: { id, threadId, date }. `pick(candidates)`: which of several applications it is,
// or null. `stopped()`: whether to leave everything alone after waiting for that.
export async function settleReading(store, email, result, { pick = async () => null, stopped = () => false } = {}) {
  const home = holding(store, email.id);
  if (!home) return;
  const event = home.events.find(e => e.messageId === email.id);
  const yours = event.reviewed || store.db.assignments[email.id] || userEdited(home);
  const remove = app => { store.db.applications = store.db.applications.filter(a => a !== app); };

  if (!result) { // not about a job after all
    if (yours) return;
    home.events = home.events.filter(e => e !== event);
    if (home.events.length) refresh(home); else remove(home);
    return;
  }

  const fill = app => {
    if (!app.edited?.role && !app.role && result.role) app.role = result.role;
    if (!app.edited?.jobId && !app.jobId && result.jobId) app.jobId = result.jobId;
  };
  const flagged = event.review?.some(r => r.about === 'application');
  if (yours || (agrees(home, result) && !flagged)) {
    applyReading(event, result, event.reviewed ? result.review.filter(r => r.about !== 'application') : result.review);
    fill(home);
    refresh(home);
    return;
  }

  // Match it as if it had just arrived, without its present place counting.
  const alone = home.events.length === 1;
  const all = store.db.applications, events = home.events;
  if (alone) store.db.applications = all.filter(a => a !== home);
  else home.events = events.filter(e => e !== event);
  let match;
  try {
    match = store.matchApplication({ ...result, threadId: email.threadId, date: email.date });
  } finally {
    store.db.applications = all;
    home.events = events;
  }
  const picked = match.guess ? await pick(match.candidates) : null;
  // Changed by hand, moved or deleted while the AI was choosing: leave it as it is now.
  if (stopped() || holding(store, email.id) !== home || !home.events.includes(event) || event.reviewed || userEdited(home)) return;
  const review = match.thread ? result.review.filter(r => r.about !== 'application') : [...result.review];
  let target = picked || match.app;
  if (target && !store.db.applications.includes(target)) target = null;
  if (match.guess && !picked && target) review.push({ about: 'application', text: `You have several applications at ${target.company}, and this email doesn't say which job it's about.` });
  if (!target && alone) {
    // Only this email was ever here, so the application is whatever it says.
    target = home;
    Object.assign(home, { company: result.company, role: result.role || '', jobId: result.jobId || '' });
  }
  target ??= store.createApplication({ company: result.company, role: result.role, jobId: result.jobId, source: 'gmail' });
  applyReading(event, result, review);
  fill(target);
  if (target !== home) {
    home.events = home.events.filter(e => e !== event);
    if (home.events.length) refresh(home); else remove(home);
    target.events.push(event);
  }
  refresh(target);
}
