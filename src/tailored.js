// Tailored resumes and My facts, kept for each person under one key (tailored_<user id>),
// apart from the tracker so their text isn't sent with every page update. The PDF and Word
// files aren't kept: they're made from the saved resume whenever they're asked for, so a
// file can never be older than what the page shows.
//
// { facts: [{ id, about, text, who, always }], keep: [entry keys], counts: { <one of those keys>:
//   exactly how many bullets it gets }, list: [tailored resume],
//   sections: { <hash of a resume's text>: its sections, as the AI read them } }
import crypto from 'node:crypto';
import { getKv, setKv, deleteKv, newId, refresh } from './store.js';
import { loose, hashOf } from './ai.js';
import { PLACEHOLDER } from './claims.js';
import { fitDoc, restoreCut, takeOut } from './resumefile.js';
import { forgetFiles } from './tailoredfiles.js';
import { withPage } from './tailor.js';

export const MAX_TAILORED = 60;
export const MAX_FACTS = 150;
export const MAX_FACT = 500;
const MAX_READ = 6; // resumes whose sections are remembered
const MAX_EDIT = 400;

const key = userId => `tailored_${userId}`;
const cache = new Map();  // user id -> what's kept
const chains = new Map(); // user id -> the last change, so changes happen one at a time
const empty = () => ({ facts: [], keep: [], counts: {}, list: [], sections: {} });

export async function tailoredFor(userId) {
  if (!cache.has(userId)) {
    const saved = { ...empty(), ...(await getKv(key(userId))) };
    // One being made when the server stopped will never finish. `owed`: its run is still to be
    // given back (see settleInterrupted).
    for (const t of saved.list) {
      if (t.state === 'working') Object.assign(t, { state: 'failed', step: null, owed: true, error: 'nuj restarted while making this one. Try again' });
    }
    if (!cache.has(userId)) cache.set(userId, saved);
  }
  return cache.get(userId);
}

// Change what's kept with `fn(data)`, in turn. `fn` returns { error } to change nothing.
export function updateTailored(userId, fn) {
  const run = (chains.get(userId) ?? Promise.resolve()).then(async () => {
    const data = structuredClone(await tailoredFor(userId));
    const result = (await fn(data)) ?? {};
    if (result.error) return result;
    await setKv(key(userId), data);
    cache.set(userId, data);
    return result;
  });
  const settled = run.catch(() => {}).then(() => { if (chains.get(userId) === settled) chains.delete(userId); });
  chains.set(userId, settled);
  return run;
}

// Let go of an idle account's (see releaseIdleUsers); read back when next needed.
export function releaseTailored(userId) {
  if (chains.has(userId)) return;
  cache.delete(userId);
  forgetFiles(userId);
}

export async function forgetTailored(userId) {
  await chains.get(userId);
  cache.delete(userId);
  chains.delete(userId);
  forgetFiles(userId);
  await deleteKv(key(userId));
}

// ---- My facts ----------------------------------------------------------------------------
// The whole list as the page has it, checked. Returns { facts, keep } or { error }.
export function checkFacts(body) {
  const { facts, keep } = body ?? {};
  if (!Array.isArray(facts) || !Array.isArray(keep)) return { error: "Those facts didn't come through. Reload the page and try again" };
  if (facts.length > MAX_FACTS) return { error: `You can keep up to ${MAX_FACTS} facts. Delete some you don't use` };
  const out = [];
  for (const f of facts) {
    if (typeof f?.text !== 'string' || (f.about !== undefined && typeof f.about !== 'string')) return { error: 'A fact should be text' };
    const text = f.text.replace(/\s+/g, ' ').trim();
    if (!text) continue;
    if (text.length > MAX_FACT) return { error: `Keep each fact under ${MAX_FACT} characters. Split a long one into several` };
    if (PLACEHOLDER.test(text)) return { error: 'Fill in the [ ] with your real number, or take it out' };
    out.push({
      id: typeof f.id === 'string' && /^[\w-]{8,64}$/.test(f.id) ? f.id : crypto.randomUUID(),
      about: (f.about ?? '').replace(/\s+/g, ' ').trim().slice(0, 120), text, who: f.who === 'team' ? 'team' : 'me', always: f.always === true,
    });
  }
  const kept = [...new Set(keep.filter(k => typeof k === 'string' && k).map(k => loose(k).slice(0, 200)))].slice(0, 30);
  // A page that doesn't know about counts sends none, and they're left as they are.
  const counts = body.counts && typeof body.counts === 'object' ? onlyFor(kept, Object.fromEntries(Object.entries(body.counts).map(([k, n]) => [loose(k), n]))) : undefined;
  return { facts: out, keep: kept, counts };
}

// How many bullets, for what's still always kept: a whole number from 1 to MAX_COUNT.
export const MAX_COUNT = 8;
const onlyFor = (keep, counts) => Object.fromEntries(keep.filter(k => Number.isInteger(counts?.[k]) && counts[k] >= 1 && counts[k] <= MAX_COUNT).map(k => [k, counts[k]]));

// Which facts and always-keep list a page was looking at. A save says which one it changed, so
// a tab that has been open a while can't put an old list back over newer changes. Worked out
// from the values in a fixed order: storage may give an object's fields back in another.
export const factsRev = ({ facts, keep, counts }) => hashOf([facts.map(f => [f.id, f.about, f.text, f.who, f.always]), keep, keep.map(k => counts?.[k] ?? 0)]);

export async function saveFacts(userId, { facts, keep, counts, rev }) {
  return updateTailored(userId, data => {
    if (rev !== factsRev(data)) {
      return { error: 'My facts changed in another tab. Look them over and try again', current: { facts: data.facts, keep: data.keep, counts: data.counts, rev: factsRev(data) } };
    }
    Object.assign(data, { facts, keep, counts: onlyFor(keep, counts ?? data.counts) });
    return { facts, keep, counts: data.counts, rev: factsRev(data) };
  });
}

// ---- a resume's sections, read once ----------------------------------------------------------
export const sectionsKey = text => crypto.createHash('sha256').update(`sections-2|${text}`).digest('hex').slice(0, 16);
export function rememberSections(userId, hash, sections) {
  return updateTailored(userId, data => {
    // Only while a resume is being made: not for an account deleted meanwhile.
    if (!data.list.some(t => t.state === 'working')) return { error: 'Not needed any more' };
    delete data.sections[hash]; // moves it to the newest
    data.sections[hash] = sections;
    for (const old of Object.keys(data.sections).slice(0, -MAX_READ)) delete data.sections[old];
    return {};
  });
}

// ---- the list -------------------------------------------------------------------------------
// What the page lists: enough to say which is which.
export const tailoredMeta = ({ id, company, role, state, step, error, createdAt, updatedAt, versionName, applicationId, requirements, doc, checks }) => ({
  id, company, role, state, step, error, createdAt, updatedAt, versionName, applicationId,
  ...(requirements && { shown: withPage({ requirements, doc }).requirements.filter(r => r.status === 'shown' && r.onPage !== false).length, asked: requirements.length }),
  ...(checks && { toFix: checks.filter(c => c.status === 'fail').length }),
});

// Why another can't be started, or null. `replaces`: the failed one it's a new try at.
const BUSY = { error: 'nuj is still making your last one. Wait for it to finish first', status: 409 };
const FULL = { error: `You can keep up to ${MAX_TAILORED} tailored resumes. Delete one you don't need`, status: 400 };
const retried = (list, replaces) => list.find(t => t.id === replaces && t.state === 'failed');
export function cannotStart({ list }, replaces) {
  if (list.some(t => t.state === 'working')) return BUSY;
  return list.length - (retried(list, replaces) ? 1 : 0) >= MAX_TAILORED ? FULL : null;
}
// Puts a new one on the list. The failed one it takes the place of goes in the same save, so
// until the new one is taken on, nothing is lost.
export const takeOn = (userId, record, replaces) => updateTailored(userId, data => {
  const no = cannotStart(data, replaces);
  if (no) return no;
  const old = retried(data.list, replaces);
  data.list = [...data.list.filter(t => t !== old), record];
  return {};
});
// "I applied with this": the application this resume went out with, added if there isn't one.
// Two things are saved, the application (in the tracker) and the resume's link to it (here),
// and either save can fail. So the application is looked for both ways round, and is added and
// marked with its resume in one go with nothing awaited between: asking twice, at once or after
// a failure, finds the same one and puts the missing link right. `versions`: the person's
// resume versions. Returns { id, added } or { error, status }.
export async function linkApplication(store, userId, id, { versions = [], write = updateTailored } = {}) {
  const record = (await tailoredFor(userId)).list.find(t => t.id === id);
  if (record?.state !== 'ready') return { error: "That tailored resume isn't ready", status: 404 };
  let a = store.applications.find(x => x.id === record.applicationId) ?? store.applications.find(x => x.tailoredId === id);
  const added = !a;
  if (added) {
    const company = record.company.trim();
    if (!company) return { error: 'Add the company name first', status: 400 };
    a = store.createApplication({ company, role: record.role, url: record.url });
    a.events.push({ id: newId(), date: new Date().toISOString(), stage: 'applied', manual: true, subject: 'Added manually' });
    Object.assign(a, { posting: record.posting, tailoredId: id });
    if (versions.some(v => v.id === record.versionId)) a.resumeId = record.versionId;
    refresh(a);
    store.save();
  }
  if (record.applicationId !== a.id) {
    await write(userId, data => {
      const t = data.list.find(x => x.id === id);
      if (!t) return { error: 'That tailored resume was deleted' };
      t.applicationId = a.id;
      return {};
    });
  }
  return { id: a.id, added };
}

// "Sam_Example_Contoso.pdf"
export function fileName(record, ext) {
  // Accents are taken off, and Korean letters put back together afterwards.
  const part = s => String(s ?? '').normalize('NFKD').replace(/[^\p{L}\p{N} -]+/gu, '').normalize('NFC').trim().replace(/[\s-]+/g, '_').slice(0, 60);
  return `${[part(record.doc?.name) || 'Resume', part(record.company)].filter(Boolean).join('_')}.${ext}`;
}

// ---- changes by hand --------------------------------------------------------------------------
// One change to a finished resume. Returns { error }, or nothing with `record` changed. The
// page's spacing is worked out again, but nothing is cut: what someone puts in stays in.
export async function applyEdit(record, { op, id, text, value } = {}) {
  const { doc } = record;
  const find = bulletId => {
    for (const s of doc.sections) for (const e of s.entries) { const b = e.bullets.find(x => x.id === bulletId); if (b) return { s, e, b }; }
    return null;
  };
  const before = structuredClone({ doc: record.doc, cut: record.cut, skillsLeft: record.skillsLeft, conflicts: record.conflicts });
  if (op === 'undo') {
    if (!record.previous) return { error: "There's nothing to undo" };
    Object.assign(record, record.previous);
    delete record.previous;
  } else if (op === 'edit') {
    const at = find(id);
    if (!at) return { error: "That line isn't in this resume any more" };
    const clean = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
    if (!clean) return { error: 'Write the line first, or take it out' };
    if (clean.length > MAX_EDIT) return { error: `Keep a line under ${MAX_EDIT} characters` };
    if (PLACEHOLDER.test(clean)) return { error: 'Fill in the [ ] with your real number, or take it out' };
    if (clean !== at.b.text) {
      Object.assign(at.b, { text: clean, bold: at.b.bold.filter(p => clean.includes(p)), state: 'edited', why: '' });
      // Theirs now, not the AI's.
      delete at.b.unread;
      delete at.b.triedUnread;
    }
  } else if (op === 'original') {
    const at = find(id);
    if (!at?.b.was) return { error: "There's no earlier wording for that line" };
    // `unread` stays with the AI's wording, which can be brought back.
    Object.assign(at.b, { ...(at.b.unread && { unread: false, triedUnread: true }), tried: at.b.text, text: at.b.was, bold: at.b.bold.filter(p => at.b.was.includes(p)), state: 'same', why: '' });
  } else if (op === 'rewrite') {
    // Back to the AI's wording, after looking at your own. Never one that was held back.
    const at = find(id);
    if (!at?.b.tried || at.b.state !== 'same') return { error: "There's no other wording for that line" };
    const { tried } = at.b;
    Object.assign(at.b, { text: tried, bold: at.b.bold.filter(p => tried.includes(p)), state: 'rewritten', ...(at.b.triedUnread && { unread: true }) });
    delete at.b.tried;
    delete at.b.triedUnread;
  } else if (op === 'remove') {
    const at = find(id);
    if (!at) return { error: "That line isn't in this resume any more" };
    record.cut.unshift(takeOut(at.s, at.e, at.b, 'you'));
  } else if (op === 'restore') {
    const item = record.cut.find(c => c.id === id);
    if (!item || !restoreCut(doc, item)) return { error: "That line can't be put back" };
    record.cut = record.cut.filter(c => c !== item);
  } else if (op === 'date') {
    const c = record.conflicts[0];
    const entry = c && doc.sections.flatMap(s => s.entries).find(e => e.id === c.entryId);
    if (!entry || ![c.resume, c.fact].includes(value)) return { error: 'Choose one of the two dates' };
    entry[c.field] = entry[c.field].replace(c.resume, value);
    // The date not chosen goes from lines that came from My facts too, or the page says both.
    const other = value === c.resume ? c.fact : c.resume;
    for (const b of doc.sections.flatMap(s => s.entries.flatMap(e => e.bullets))) if (b.sources.some(s => s.fact) && b.text.includes(other)) b.text = b.text.replace(other, value);
    record.conflicts = [];
  } else return { error: 'Unknown change' };
  if (op !== 'undo') record.previous = before;
  const fitted = await fitDoc(record.doc, { pages: record.pagesWanted, trim: false });
  Object.assign(record, { doc: fitted.doc, spacing: fitted.spacing, pages: fitted.pages, updatedAt: new Date().toISOString() });
  if (fitted.cutSkills.length) record.skillsLeft = [...new Set([...record.skillsLeft, ...fitted.cutSkills])];
  return {};
}
