import { test, beforeEach, before, mock } from 'node:test';
import assert from 'node:assert/strict';
import { Store, refresh, newId, typedDeadline, initStorage, getKv } from '../src/store.js';

// A fresh in-memory tracker per test; it never writes anywhere.
before(() => initStorage({ inMemory: true }));

let s;
beforeEach(() => { s = new Store('db_test'); });

const email = (date, stage, extra = {}) => ({ id: newId(), date, stage, messageId: newId(), ...extra });

function gmailApp({ company, role = '', jobId = '', threadId = newId(), events = [['2026-09-01', 'applied']] }) {
  const a = s.createApplication({ company, role, jobId, source: 'gmail' });
  a.events.push(...events.map(([date, stage, extra]) => email(`${date}T12:00:00.000Z`, stage, { threadId, ...extra })));
  return refresh(a);
}

test('findApplication: the same Gmail thread wins over everything else', () => {
  const a = gmailApp({ company: 'Contoso', threadId: 't-1' });
  assert.equal(s.findApplication({ threadId: 't-1', company: 'Someone Else' }), a);
});

test('findApplication: company names match despite case and legal suffixes', () => {
  const a = gmailApp({ company: 'Contoso Inc.' });
  assert.equal(s.findApplication({ company: 'contoso' }), a);
});

test('findApplication: same job ID is the same job; a different ID is a new one', () => {
  const a = gmailApp({ company: 'Fabrikam', jobId: 'R-100' });
  assert.equal(s.findApplication({ company: 'Fabrikam', jobId: 'R-100' }), a);
  assert.equal(s.findApplication({ company: 'Fabrikam', jobId: 'R-200' }), null);
});

test('findApplication: a role worded slightly differently still matches', () => {
  const a = gmailApp({ company: 'Litware', role: 'Software Engineer Intern' });
  assert.equal(s.findApplication({ company: 'Litware', role: 'Software Engineer Intern | Platform' }), a);
});

test('findApplication: a different known role at the same company is separate', () => {
  gmailApp({ company: 'Litware', role: 'Software Engineer Intern' });
  assert.equal(s.findApplication({ company: 'Litware', role: 'Data Analyst Intern' }), null);
});

test('findApplication: a more senior or junior version of a role is a different job', () => {
  gmailApp({ company: 'Litware', role: 'Software Engineer' });
  assert.equal(s.findApplication({ company: 'Litware', role: 'Senior Software Engineer' }), null);
  assert.equal(s.findApplication({ company: 'Litware', role: 'Software Engineer II' }), null);
  assert.equal(s.findApplication({ company: 'Litware', role: 'Software Engineer Intern' }), null);
});

test('findApplication: the same role with a season, year or team added still matches', () => {
  const a = gmailApp({ company: 'Litware', role: 'Sr. Data Engineer Co-op' });
  assert.equal(s.findApplication({ company: 'Litware', role: 'Senior Data Engineer Co-op, Summer 2027' }), a);
  assert.equal(s.findApplication({ company: 'Litware', role: 'Senior Data Engineer Co-op - Payments' }), a);
});

test('findApplication: a role that is only "Intern" does not claim every internship there', () => {
  const vague = gmailApp({ company: 'Litware', role: 'Intern' });
  const named = gmailApp({ company: 'Litware', role: 'Marketing Intern' });
  // A specific internship goes with the one it names, never with the bare "Intern".
  assert.equal(s.findApplication({ company: 'Litware', role: 'Marketing Intern' }), named);
  // One it doesn't name is treated like an email with no role: a guess between the two.
  const m = s.matchApplication({ company: 'Litware', role: 'Data Science Intern' });
  assert.equal(m.guess, true);
  assert.ok(m.candidates.includes(vague));
});

test('findApplication: names you renamed away from still find the application', () => {
  const a = gmailApp({ company: 'Capital One' });
  a.aliases = ['CapitalOne-HR'];
  assert.equal(s.findApplication({ company: 'capitalone hr' }), a);
});

test('refresh: deadline comes from the latest email and clears on a later email', () => {
  const due = '2026-09-10T23:59:00.000Z';
  const a = gmailApp({ company: 'Proseware', events: [['2026-09-01', 'applied'], ['2026-09-03', 'oa', { deadline: due }]] });
  assert.equal(a.status, 'oa');
  assert.equal(a.deadline, due);
  a.events.push(email('2026-09-05T12:00:00.000Z', 'oa')); // "thanks for completing the assessment"
  assert.equal(refresh(a).deadline, null);
});

test('refresh: a deadline you marked done stays done, and rejection clears it', () => {
  const due = '2026-09-10T23:59:00.000Z';
  const a = gmailApp({ company: 'Proseware', events: [['2026-09-01', 'applied'], ['2026-09-03', 'oa', { deadline: due }]] });
  a.deadlineDone = due;
  assert.equal(refresh(a).deadline, null);
  a.deadlineDone = null;
  a.events.push(email('2026-09-04T12:00:00.000Z', 'rejected'));
  assert.equal(refresh(a).deadline, null);
});

test('re-scan keeps your edits: renames, notes and manual status changes come back', () => {
  const a = gmailApp({ company: 'CapitalOne', events: [['2026-09-01', 'applied'], ['2026-09-08', 'interview']] });
  a.company = 'Capital One';
  a.aliases = ['CapitalOne'];
  a.renamed = true;
  a.notes = 'Referred by a friend';
  a.events.push({ id: newId(), date: '2026-09-09T12:00:00.000Z', stage: 'rejected', manual: true });
  refresh(a);
  const snapshots = s.snapshotEdits();

  // Simulate the re-scan rebuilding the application from the same emails.
  const emails = a.events.filter(e => e.messageId);
  s.db.applications.length = 0;
  const rebuilt = s.createApplication({ company: 'CapitalOne', source: 'gmail' });
  rebuilt.events.push(...structuredClone(emails));
  refresh(rebuilt);
  assert.equal(rebuilt.status, 'interview');

  assert.deepEqual(s.restoreEdits(snapshots), { restored: 1, kept: 0 });
  assert.equal(rebuilt.company, 'Capital One');
  assert.equal(rebuilt.notes, 'Referred by a friend');
  assert.equal(rebuilt.status, 'rejected');
});

test('re-scan keeps an interview time you added', () => {
  const a = gmailApp({ company: 'Fabrikam', events: [['2026-09-01', 'applied'], ['2026-09-08', 'interview']] });
  a.manualInterview = { at: '2026-11-02T14:00:00.000Z', on: '2026-09-10T00:00:00.000Z' };
  refresh(a);
  const snapshots = s.snapshotEdits();
  const emails = a.events.filter(e => e.messageId);
  s.db.applications.length = 0;
  const rebuilt = s.createApplication({ company: 'Fabrikam', source: 'gmail' });
  rebuilt.events.push(...structuredClone(emails));
  refresh(rebuilt);
  assert.deepEqual(s.restoreEdits(snapshots), { restored: 1, kept: 0 });
  assert.equal(rebuilt.interviewAt, '2026-11-02T14:00:00.000Z');
});

test('an interview has a time from its email, and no deadline', () => {
  const a = gmailApp({ company: 'Tailspin Toys', events: [['2026-09-01', 'applied'], ['2026-09-08', 'interview']] });
  a.events[1].deadline = '2026-09-14T04:59:00.000Z'; // read before interviews stopped setting one
  a.events[1].interviewAt = '2026-09-14T15:00:00.000Z';
  refresh(a);
  assert.equal(a.deadline, null);
  assert.equal(a.interviewAt, '2026-09-14T15:00:00.000Z');
});

test('a time you set wins over earlier interview emails, and a later email wins again', () => {
  const a = gmailApp({ company: 'Tailspin Toys', events: [['2026-09-01', 'applied'], ['2026-09-08', 'interview']] });
  a.events[1].interviewAt = '2026-09-14T15:00:00.000Z';
  a.manualInterview = { at: null, on: '2026-09-09T00:00:00.000Z' }; // cleared by hand
  refresh(a);
  assert.equal(a.interviewAt, null);
  a.events.push({ ...a.events[1], id: 'later', date: '2026-09-20T00:00:00.000Z', interviewAt: '2026-09-25T15:00:00.000Z' });
  refresh(a);
  assert.equal(a.interviewAt, '2026-09-25T15:00:00.000Z');
});

test('an interview time typed before emails could set one is kept', () => {
  const db = { applications: [{ id: 'x', company: 'Fabrikam', events: [], interviewAt: '2026-11-02T14:00:00.000Z' }] };
  const store = new Store('db_migrate', db);
  refresh(store.db.applications[0]);
  assert.equal(store.db.applications[0].interviewAt, '2026-11-02T14:00:00.000Z');
});

test('re-scan keeps the resume you picked, a pasted job description and its fit check', () => {
  const a = gmailApp({ company: 'Northwind Traders' });
  a.resumeId = 'v-2';
  a.posting = 'Python and SQL';
  a.fit = { match: 'strong' };
  const snapshots = s.snapshotEdits();
  const emails = a.events.filter(e => e.messageId);
  s.db.applications.length = 0;
  const rebuilt = s.createApplication({ company: 'Northwind Traders', source: 'gmail' });
  rebuilt.events.push(...structuredClone(emails));
  refresh(rebuilt);
  assert.deepEqual(s.restoreEdits(snapshots), { restored: 1, kept: 0 });
  assert.equal(rebuilt.resumeId, 'v-2');
  assert.equal(rebuilt.posting, 'Python and SQL');
  assert.equal(rebuilt.fit.match, 'strong');
});

test('re-scan keeps an edited application whose emails no longer classify', () => {
  const a = gmailApp({ company: 'Trey Research' });
  a.notes = 'Keep me';
  const snapshots = s.snapshotEdits();
  s.db.applications.length = 0;
  assert.deepEqual(s.restoreEdits(snapshots), { restored: 0, kept: 1 });
  assert.equal(s.db.applications[0].notes, 'Keep me');
});

test('matchApplication: a pick among several applications at one company is a guess', () => {
  gmailApp({ company: 'Contoso', role: 'Data Analyst Intern' });
  gmailApp({ company: 'Contoso', role: 'Software Engineer Intern' });
  assert.equal(s.matchApplication({ company: 'Contoso' }).guess, true);
  assert.equal(s.matchApplication({ company: 'Contoso', role: 'Software Engineer Intern' }).guess, false);
  gmailApp({ company: 'Fabrikam' });
  assert.equal(s.matchApplication({ company: 'Fabrikam' }).guess, false);
});

test('reassignEmail: confirming marks the email checked and remembers where it goes', () => {
  const a = gmailApp({ company: 'Contoso', events: [['2026-09-01', 'applied'], ['2026-09-05', 'oa', { review: [{ about: 'application', text: '?' }] }]] });
  assert.equal(a.needsReview, true);
  const e = a.events[1];
  s.reassignEmail(e.id, { action: 'confirm' });
  assert.equal(a.needsReview, false);
  assert.equal(s.assignedApplication(e.messageId), a);
});

test('reassignEmail: moving an email takes its stage along and empties out a stray application', () => {
  const right = gmailApp({ company: 'Contoso', role: 'Software Engineer Intern' });
  const stray = gmailApp({ company: 'Unknown company', events: [['2026-09-05', 'interview']] });
  const e = stray.events[0];
  const { app } = s.reassignEmail(e.id, { action: 'move', to: right.id });
  assert.equal(app, right);
  assert.equal(right.status, 'interview');
  assert.ok(!s.db.applications.includes(stray));
  // After a re-scan the ids are new; the email still finds its way back by another of its emails.
  const assignment = s.db.assignments[e.messageId];
  s.db.applications.length = 0;
  const rebuilt = gmailApp({ company: 'Contoso', events: [['2026-09-01', 'applied', { messageId: assignment.anchors[0] }]] });
  assert.equal(s.assignedApplication(e.messageId), rebuilt);
});

test('reassignEmail: a new application, or not an application at all', () => {
  const a = gmailApp({ company: 'Contoso', events: [['2026-09-01', 'applied'], ['2026-09-03', 'applied'], ['2026-09-04', 'applied']] });
  const [, second, third] = a.events;
  const { app } = s.reassignEmail(second.id, { action: 'new', company: 'Fabrikam', role: 'Analyst' });
  assert.equal(app.company, 'Fabrikam');
  assert.deepEqual(app.events, [second]);
  assert.equal(s.reassignEmail(third.id, { action: 'new', company: '  ' }).status, 400);
  s.reassignEmail(third.id, { action: 'ignore' });
  assert.equal(a.events.length, 1);
  assert.equal(s.db.ignored[third.messageId], true);
  assert.equal(s.reassignEmail('nope', { action: 'confirm' }).status, 404);
});

test('blocking a sender removes its emails, drops emptied applications and skips it from now on', () => {
  const bills = s.createApplication({ company: 'Simplebills', source: 'gmail' });
  bills.events.push(email('2026-09-01', 'applied', { from: 'SimpleBills <hello@simplebills.com>' }));
  refresh(bills);
  const mixed = s.createApplication({ company: 'Contoso', source: 'gmail' });
  mixed.events.push(email('2026-09-01', 'applied', { from: 'Contoso <jobs@contoso.com>' }));
  mixed.events.push(email('2026-09-02', 'oa', { from: 'Billing <billing@simplebills.com>' }));
  refresh(mixed);
  const blockedId = bills.events[0].messageId;

  assert.equal(s.blockSender('simplebills.com'), 2);
  assert.deepEqual(s.applications.map(a => a.company), ['Contoso']);
  assert.equal(mixed.events.length, 1);
  assert.equal(mixed.status, 'applied');
  assert.equal(s.db.ignored[blockedId], true);
  assert.equal(s.isBlocked('X <a@simplebills.com>'), true);

  s.unblockSender('simplebills.com');
  assert.equal(s.isBlocked('X <a@simplebills.com>'), false);
});

test('a guessed match lists every application it could have been', () => {
  gmailApp({ company: 'Contoso', role: 'Data Analyst Intern' });
  gmailApp({ company: 'Contoso', role: 'Software Engineer' });
  const m = s.matchApplication({ company: 'Contoso' });
  assert.equal(m.guess, true);
  assert.equal(m.candidates.length, 2);
  assert.equal(s.matchApplication({ company: 'Contoso', role: 'Software Engineer' }).candidates, undefined);
});

test('fixes to sorting are counted by kind', () => {
  const a = gmailApp({ company: 'Contoso', events: [['2026-09-01', 'applied'], ['2026-09-02', 'oa']] });
  const b = gmailApp({ company: 'Fabrikam' });
  s.reassignEmail(a.events[0].id, { action: 'confirm' });
  s.reassignEmail(a.events[1].id, { action: 'move', to: b.id });
  assert.deepEqual(s.db.corrections, { confirmed: 1, moved: 1 });
});

test('undo puts back a deleted application, and its emails can sync again', () => {
  const a = gmailApp({ company: 'Contoso', events: [['2026-09-01', 'applied'], ['2026-09-05', 'oa']] });
  a.notes = 'Referral from Pat';
  const messageId = a.events[0].messageId;
  const token = s.checkpoint([a.id]);
  s.deleteApplication(a.id);
  assert.equal(s.db.ignored[messageId], true);
  assert.equal(s.undo(token), true);
  const back = s.applications.find(x => x.id === a.id);
  assert.equal(back.notes, 'Referral from Pat');
  assert.equal(back.status, 'oa');
  assert.equal(s.db.ignored[messageId], undefined);
  assert.equal(s.undo(token), false); // once only
});

test('an Undo offered before a restart still works after it', () => {
  const a = gmailApp({ company: 'Northwind', events: [['2026-09-01', 'applied']] });
  const token = s.checkpoint([a.id]);
  s.deleteApplication(a.id);
  // What was saved, loaded by a fresh server.
  const reloaded = new Store('db_test', JSON.parse(JSON.stringify(s.db)));
  assert.equal(reloaded.undo(token), true);
  assert.ok(reloaded.applications.some(x => x.id === a.id));
  assert.equal(reloaded.db.undo, undefined); // used up, so nothing left to save
});

test('reassigning an email ignores fields that are not text', () => {
  const a = gmailApp({ company: 'Tailspin', events: [['2026-09-01', 'applied']] });
  const { app, error } = s.reassignEmail(a.events[0].id, { action: 'new', company: 'Tailspin', role: 42, jobId: {} });
  assert.equal(error, undefined);
  assert.equal(app.role, '');
  assert.equal(app.jobId, '');
});

test('undo moves an email back, and removes an application the move created', () => {
  const a = gmailApp({ company: 'Contoso', events: [['2026-09-01', 'applied'], ['2026-09-05', 'oa']] });
  const b = gmailApp({ company: 'Fabrikam' });
  const moved = a.events[1];
  const t1 = s.checkpoint([a.id, b.id]);
  s.reassignEmail(moved.id, { action: 'move', to: b.id });
  s.undo(t1);
  assert.ok(s.applications.find(x => x.id === a.id).events.some(e => e.id === moved.id));
  assert.ok(!s.applications.find(x => x.id === b.id).events.some(e => e.id === moved.id));
  assert.equal(s.db.assignments[moved.messageId], undefined);

  const t2 = s.checkpoint([a.id]);
  const { app: created } = s.reassignEmail(moved.id, { action: 'new', company: 'Northwind' });
  s.undoAlsoRemoves(t2, created.id);
  s.undo(t2);
  assert.equal(s.applications.some(x => x.company === 'Northwind'), false);
  assert.equal(s.applications.find(x => x.id === a.id).events.length, 2);
});

test('undo stops ignoring a sender and brings its emails back, keeping newer ones', () => {
  const bills = s.createApplication({ company: 'Simplebills', source: 'gmail' });
  bills.events.push(email('2026-09-01', 'applied', { from: 'SimpleBills <hello@simplebills.com>' }));
  refresh(bills);
  const token = s.checkpoint([bills.id], { blockedSender: 'simplebills.com' });
  s.blockSender('simplebills.com');
  assert.equal(s.applications.length, 0);
  s.undo(token);
  assert.equal(s.applications.length, 1);
  assert.equal(s.isBlocked('a@simplebills.com'), false);
  assert.deepEqual(s.db.corrections, {});

  // A sync that adds to an application during the undo window isn't lost.
  const c = gmailApp({ company: 'Contoso' });
  const t = s.checkpoint([c.id]);
  c.events.push(email('2026-09-09', 'interview'));
  refresh(c);
  s.undo(t);
  assert.equal(s.applications.find(x => x.id === c.id).events.length, 2);
});

// ---- two applications at one company, told apart by when the emails were sent

const at = day => `${day}T12:00:00.000Z`;

test('a new "thanks for applying" after a rejection starts a new application', () => {
  const old = gmailApp({ company: 'Contoso', role: 'Software Engineer Intern', events: [['2026-01-10', 'applied'], ['2026-02-01', 'rejected']] });
  assert.equal(s.matchApplication({ company: 'Contoso', role: 'Software Engineer Intern', date: at('2026-08-01'), stage: 'applied' }).app, null);
  // Without a role, too, and a withdrawn application counts as closed.
  assert.equal(s.matchApplication({ company: 'Contoso', date: at('2026-08-01'), stage: 'applied' }).app, null);
  old.events.at(-1).stage = 'withdrawn';
  refresh(old);
  assert.equal(s.findApplication({ company: 'Contoso', date: at('2026-02-03'), stage: 'applied' }), null);
  // Sent the same day it closed: more likely a late copy of the first confirmation.
  assert.equal(s.findApplication({ company: 'Contoso', date: '2026-02-01T18:00:00.000Z', stage: 'applied' }), old);
});

test('follow-ups stay with their application however late they come', () => {
  const a = gmailApp({ company: 'Fabrikam', role: 'Backend Engineer', events: [['2026-01-10', 'applied'], ['2026-02-01', 'rejected']] });
  for (const stage of ['oa', 'interview', 'offer', 'rejected']) {
    assert.equal(s.findApplication({ company: 'Fabrikam', role: 'Backend Engineer', date: at('2026-09-01'), stage }), a);
  }
  // An open application, quiet for a while: another "applied" email is part of it.
  const open = gmailApp({ company: 'Northwind', events: [['2026-03-01', 'applied'], ['2026-03-20', 'interview']] });
  assert.equal(s.findApplication({ company: 'Northwind', date: at('2026-06-01'), stage: 'applied' }), open);
  // The same thread or job ID is always the same application.
  assert.equal(s.findApplication({ threadId: a.events[0].threadId, company: 'Fabrikam', date: at('2026-09-01'), stage: 'applied' }), a);
  const withId = gmailApp({ company: 'Litware', jobId: 'R-1', events: [['2026-01-10', 'applied'], ['2026-02-01', 'rejected']] });
  assert.equal(s.findApplication({ company: 'Litware', jobId: 'R-1', date: at('2026-09-01'), stage: 'applied' }), withId);
});

test('after months of silence a new "thanks for applying" starts a new application', () => {
  const a = gmailApp({ company: 'Proseware', events: [['2026-01-10', 'applied']] });
  assert.equal(s.findApplication({ company: 'Proseware', date: at('2026-05-01'), stage: 'applied' }), a);
  assert.equal(s.findApplication({ company: 'Proseware', date: at('2026-06-01'), stage: 'applied' }), null);
});

test('applied twice for one role: later emails go to the application still open', () => {
  gmailApp({ company: 'Contoso', role: 'Software Engineer Intern', events: [['2026-01-10', 'applied'], ['2026-02-01', 'rejected']] });
  const again = gmailApp({ company: 'Contoso', role: 'Software Engineer Intern', events: [['2026-08-01', 'applied']] });
  const m = s.matchApplication({ company: 'Contoso', role: 'Software Engineer Intern', date: at('2026-08-10'), stage: 'oa' });
  assert.equal(m.app, again);
  assert.equal(m.guess, false);
});

// What a sync does with each email, oldest first (see Mailbox#drain in src/gmail.js).
function syncEmail(e, { company, role = '' }) {
  const app = s.assignedApplication(e.messageId) ||
    s.matchApplication({ threadId: e.threadId, company, role, date: e.date, stage: e.stage }).app ||
    s.createApplication({ company, role, source: 'gmail' });
  app.events.push(structuredClone(e));
  refresh(app);
}

test('splitting emails off into a new application, which a re-scan keeps apart', () => {
  // One thread-less confirmation each time, so only the name links them: merged.
  const merged = gmailApp({ company: 'Woodgrove Bank', role: 'Analyst', events: [
    ['2026-01-10', 'applied', { threadId: 't1' }], ['2026-01-20', 'oa', { threadId: 't1' }],
    ['2026-03-01', 'applied', { threadId: 't2', jobId: 'R-9' }], ['2026-03-10', 'interview', { threadId: 't2' }],
  ] });
  const [, , second, interview] = merged.events;
  const { app } = s.reassignEmail(second.id, { action: 'new', company: 'Woodgrove Bank', role: 'Analyst', also: [interview.id, 'not-here'] });
  assert.equal(s.applications.length, 2);
  assert.deepEqual(app.events.map(e => e.stage), ['applied', 'interview']);
  assert.equal(app.status, 'interview');
  assert.equal(app.appliedAt, at('2026-03-01'));
  assert.equal(app.jobId, 'R-9'); // from the emails split off
  assert.deepEqual(merged.events.map(e => e.stage), ['applied', 'oa']);
  assert.equal(merged.status, 'oa');
  assert.deepEqual(s.db.corrections, { moved: 2 });

  // A full re-scan rebuilds everything from the emails, oldest first.
  const emails = s.applications.flatMap(a => a.events).sort((a, b) => a.date.localeCompare(b.date));
  s.db.applications.length = 0;
  for (const e of emails) syncEmail(e, { company: 'Woodgrove Bank', role: 'Analyst' });
  assert.equal(s.applications.length, 2);
  const [first, split] = s.applications;
  assert.deepEqual(first.events.map(e => e.stage), ['applied', 'oa']);
  assert.deepEqual(split.events.map(e => e.stage), ['applied', 'interview']);
});

test('typedDeadline: a date and time from the dashboard is kept to the minute', () => {
  const at5pm = new Date(2026, 9, 30, 17, 0).toISOString();
  assert.equal(typedDeadline(at5pm), at5pm);
});

test('typedDeadline: a bare date means the end of that day, and junk is refused', () => {
  assert.equal(typedDeadline('2026-10-30'), new Date(2026, 9, 30, 23, 59).toISOString());
  assert.equal(typedDeadline('2026-10-30', 'America/Los_Angeles'), '2026-10-31T06:59:00.000Z');
  for (const bad of ['', 'tomorrow', '2026-13-45T99:99', '30/10/2026', null, 42]) assert.equal(typedDeadline(bad), null);
});

test('undo: a status set on several applications comes off, but an email that arrived meanwhile stays', () => {
  const a = gmailApp({ company: 'Northwind', events: [['2026-09-01', 'applied']] });
  const b = gmailApp({ company: 'Lumen Labs', events: [['2026-09-02', 'applied']] });
  const token = s.checkpoint([a.id, b.id]);
  for (const app of [a, b]) {
    const manual = { id: newId(), date: '2026-09-10T12:00:00.000Z', stage: 'rejected', manual: true };
    app.events.push(manual);
    s.undoAlsoDrops(token, [manual.id]);
    refresh(app);
  }
  a.events.push(email('2026-09-11T12:00:00.000Z', 'interview'));
  refresh(a);
  assert.equal(s.undo(token), true);
  const find = id => s.applications.find(x => x.id === id);
  assert.equal(find(b.id).status, 'applied');
  assert.deepEqual(find(a.id).events.map(e => e.stage), ['applied', 'interview']);
});

test('mergeApplications: emails and missing details move to the kept one, and the rest go', () => {
  const keep = gmailApp({ company: 'Contoso', events: [['2026-09-01', 'applied']] });
  const dup = gmailApp({ company: 'Contoso Careers', role: 'Data Analyst', jobId: 'R-7', events: [['2026-09-05', 'oa']] });
  keep.notes = 'Referred by Sam';
  dup.notes = 'Assessment link in email';
  const { app, merged } = s.mergeApplications(keep.id, [keep.id, dup.id]);
  assert.equal(app, keep);
  assert.equal(merged, 1);
  assert.equal(s.applications.length, 1);
  assert.equal(keep.events.length, 2);
  assert.equal(keep.status, 'oa');
  assert.equal(keep.role, 'Data Analyst');
  assert.equal(keep.jobId, 'R-7');
  assert.equal(keep.notes, 'Referred by Sam\n\nAssessment link in email');
  assert.deepEqual(keep.aliases, ['Contoso Careers']);
  // Later emails under the other name still find it.
  assert.equal(s.findApplication({ company: 'Contoso Careers' }), keep);
});

test('mergeApplications: a re-scan builds the merged application again from its emails', () => {
  const keep = gmailApp({ company: 'Fabrikam', role: 'Intern' });
  const dup = gmailApp({ company: 'Fabrikam', role: 'Analyst', events: [['2026-09-04', 'interview']] });
  s.mergeApplications(keep.id, [keep.id, dup.id]);
  const [first, second] = keep.events.map(e => e.messageId);
  // Rebuilt from nothing: whichever email comes first makes the application, the next joins it.
  s.db.applications = [];
  const rebuilt = s.assignedApplication(second);
  rebuilt.events.push({ id: newId(), date: '2026-09-04T12:00:00.000Z', stage: 'interview', messageId: second });
  assert.equal(s.assignedApplication(first), rebuilt);
});

test('mergeApplications: refuses an unknown application or nothing to merge, and Undo puts both back', () => {
  const a = gmailApp({ company: 'Litware' });
  const b = gmailApp({ company: 'Litware', events: [['2026-09-03', 'rejected']] });
  assert.equal(s.mergeApplications('nope', [a.id, b.id]).status, 404);
  assert.equal(s.mergeApplications(a.id, [a.id]).status, 400);
  const token = s.checkpoint([a.id, b.id]);
  s.mergeApplications(a.id, [a.id, b.id]);
  assert.equal(s.applications.length, 1);
  assert.ok(s.undo(token));
  assert.equal(s.applications.length, 2);
  assert.equal(s.applications.find(x => x.id === a.id).events.length, 1);
  assert.equal(s.applications.find(x => x.id === b.id).status, 'rejected');
});

test('matchApplication: an assessment naming a test instead of the job joins the open application', () => {
  // HackerRank invites name the test ("ACN_HackerRank_AI Native Software Engineer_CL11"), not the job.
  gmailApp({ company: 'Tailwind Traders', role: 'Analyst', events: [['2026-03-01', 'applied'], ['2026-03-10', 'rejected']] });
  const open = gmailApp({ company: 'Tailwind Traders', role: 'Technology Analyst Intern' });
  const m = s.matchApplication({ company: 'Tailwind Traders', role: 'AI Native Software Engineer', date: at('2026-11-30'), stage: 'oa' });
  assert.equal(m.app, open);
  assert.equal(m.guess, false);
  assert.equal(m.otherRole, true);
  // A confirmation for a different role is still an application of its own.
  assert.equal(s.matchApplication({ company: 'Tailwind Traders', role: 'AI Native Software Engineer', date: at('2026-11-30'), stage: 'applied' }).app, null);
  // With two open applications it's a guess between them.
  gmailApp({ company: 'Tailwind Traders', role: 'Data Engineer Intern' });
  const two = s.matchApplication({ company: 'Tailwind Traders', role: 'AI Native Software Engineer', date: at('2026-11-30'), stage: 'oa' });
  assert.equal(two.guess, true);
  assert.equal(two.candidates.length, 2);
});

test('matchApplication: an assessment for a company whose applications have all ended starts a new one', () => {
  gmailApp({ company: 'Tailwind Traders', role: 'Analyst', events: [['2026-03-01', 'applied'], ['2026-03-10', 'rejected']] });
  assert.equal(s.matchApplication({ company: 'Tailwind Traders', role: 'AI Native Software Engineer', date: at('2026-11-30'), stage: 'oa' }).app, null);
});

test('save: changes coming faster than the save delay are still written every few seconds', async () => {
  // A sync files an email every few hundred milliseconds, each followed by save(). Before,
  // every save pushed the write back again, so nothing was written until the sync paused.
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    const store = new Store('db_saving', undefined, { persist: true });
    const written = async () => { await new Promise(setImmediate); return getKv('db_saving'); };
    for (let i = 1; i <= 8; i++) {
      store.db.lastSync = `email ${i}`;
      store.save();
      mock.timers.tick(400);
    }
    // 3.2 seconds of steady saves: none written yet, since the longest wait hasn't passed.
    assert.equal(await written(), null);
    for (let i = 9; i <= 15; i++) {
      store.db.lastSync = `email ${i}`;
      store.save();
      mock.timers.tick(400);
    }
    // Past the longest wait, the latest changes are written even though saves keep coming.
    assert.match((await written())?.lastSync ?? '', /^email (1[2-5])$/);
    store.discard();
  } finally {
    mock.timers.reset();
  }
});

test('flush writes only when something was saved since the last write', async () => {
  const store = new Store('db_dirty', undefined, { persist: true });
  store.db.lastSync = 'first';
  store.save();
  await store.flush();
  assert.equal((await getKv('db_dirty')).lastSync, 'first');
  // Changed without save(): flushing (letting an idle tracker go, say) writes nothing.
  store.db.lastSync = 'not saved';
  await store.flush();
  assert.equal((await getKv('db_dirty')).lastSync, 'first');
  // Swapping in a whole other copy counts as a change.
  store.replaceDb({ ...store.db, lastSync: 'from a backup' });
  await store.flush();
  assert.equal((await getKv('db_dirty')).lastSync, 'from a backup');
  store.discard();
});
