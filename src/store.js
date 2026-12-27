import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { computeStatus } from './stages.js';
import { buildDemoDb } from './demo.js';
import { senderDomain } from './jobcheck.js';
import { endOfDayIn } from './zones.js';
import { recordError } from './errors.js';

// Storage: Postgres when DATABASE_URL is set (hosted, e.g. Supabase), otherwise JSON
// files in data/ (local). Either way it's a key-value table of JSON values, and each
// person's tracker is one JSON document (db_<user id>) held in memory while in use;
// writes are batched so a sync of many emails doesn't hammer the database.
// Demo mode keeps everything in memory only, starting from sample data.
export const DATA_DIR = path.resolve(process.env.DATA_DIR || 'data');
const SAVE_DELAY_MS = 800;
// However fast changes keep coming, they're written at least this often. A sync saves after
// every email, usually sooner than SAVE_DELAY_MS, so without it nothing was written until the
// sync paused, and a restart part-way through lost everything it had read.
const SAVE_MAX_WAIT_MS = 5_000;
const UNDO_MS = 10 * 60_000; // how long an action can be undone
const RETRY_MS = 5_000; // a failed save tries again after this (longer each time)
const RETRY_LIMIT = 5;

export const emptyDb = () => ({ applications: [], processed: {}, ignored: {}, assignments: {}, lastSync: null, lastSyncError: null });
let pool = null;
let memory = null; // Map of key -> value in demo mode; nothing touches disk
let memoryFiles = null; // Map of key -> Buffer, the same for files
let demoMode = false;

export const usingDatabase = () => Boolean(pool);

// How to connect to Postgres. Neon's certificate is signed by a public authority, so the
// URL alone is enough. Supabase signs its own: set DATABASE_CA to its certificate (the PEM
// text from the Supabase dashboard; "\n" for line breaks is fine) and the connection is
// checked against that, rather than failing as self-signed or not being checked at all.
// DATABASE_CA can also be the path to the certificate file (a Render Secret File, say).
export function poolOptions(url = process.env.DATABASE_URL, ca = process.env.DATABASE_CA) {
  if (!ca) return { connectionString: url };
  if (!ca.includes('BEGIN CERTIFICATE')) ca = fs.readFileSync(ca.trim(), 'utf8');
  // SSL settings in the URL would replace these (pg lets the URL win), so they come out.
  const u = new URL(url);
  for (const k of ['sslmode', 'sslrootcert', 'uselibpqcompat']) u.searchParams.delete(k);
  return { connectionString: u.toString(), ssl: { ca: ca.replace(/\\n/g, '\n'), rejectUnauthorized: true } };
}

// Without its certificate, a Supabase connection isn't checked, and may not be encrypted.
export const uncheckedSupabase = (url, ca) => /supabase\.(com|co)\b/.test(url) && !ca;

// The tables, and row-level security on them: Supabase offers every table through its
// public API, and with RLS on and no policies, that API can't read or write it. The app
// connects as the tables' owner, which RLS doesn't apply to. Elsewhere it changes nothing.
// app_state holds JSON; app_files holds files as they are (resume PDFs), since a file
// written into JSON as base64 takes a third more room.
export async function prepareTable(db) {
  await db.query(`create table if not exists app_state (
    key text primary key, value jsonb not null, updated_at timestamptz not null default now())`);
  await db.query(`create table if not exists app_files (
    key text primary key, data bytea not null, updated_at timestamptz not null default now())`);
  for (const table of ['app_state', 'app_files']) {
    await db.query(`alter table ${table} enable row level security`)
      .catch(err => console.warn(`[storage] couldn't turn on row-level security for ${table}: ${err.message}`));
  }
}

// inMemory without demo (for tests): nothing stored, no sample data.
export async function initStorage({ demo = false, inMemory = demo } = {}) {
  if (inMemory) {
    memory = new Map();
    memoryFiles = new Map();
    demoMode = demo;
  } else if (process.env.DATABASE_URL) {
    const { default: pg } = await import('pg');
    // Without the certificate, a Supabase URL with no sslmode connects unencrypted.
    if (uncheckedSupabase(process.env.DATABASE_URL, process.env.DATABASE_CA)) {
      console.warn('[storage] DATABASE_URL is Supabase but DATABASE_CA isn\'t set, so the connection isn\'t checked (see docs/DEPLOY.md)');
    }
    pool = new pg.Pool({ ...poolOptions(), max: 3 });
    await prepareTable(pool);
  } else {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

// Fails when storage can't be read (see /healthz/ready).
export async function pingStorage() {
  if (memory) return;
  if (pool) await pool.query({ text: 'select 1 from app_state limit 1', query_timeout: 10_000 }); // lets go of a dead connection
  else fs.accessSync(DATA_DIR, fs.constants.R_OK | fs.constants.W_OK);
}

// ---- key-value storage ----------------------------------------------------------

// A key becomes a file name, and parts of some keys come from a request (a resume version's
// ID in the address). One with a path in it ("x/../db_other") would reach files outside the
// key's own, so it's refused here, whatever the caller checked.
export const safeKey = key => typeof key === 'string' && key.length > 0 && key.length <= 200 && !/[\\/\0]|\.\./.test(key);
function onDisk(key, ext) {
  if (!safeKey(key)) throw new Error(`Refused a storage key that isn't a plain name: ${JSON.stringify(String(key).slice(0, 80))}`);
  return path.join(DATA_DIR, `${key}${ext}`);
}
const kvFile = key => onDisk(key, '.json');

export async function getKv(key) {
  if (memory) return memory.get(key) ?? null;
  if (pool) {
    const { rows } = await pool.query('select value from app_state where key = $1', [key]);
    return rows[0]?.value ?? null;
  }
  try { return JSON.parse(fs.readFileSync(kvFile(key), 'utf8')); } catch { return null; }
}

export async function setKv(key, value, alreadyJson = false) {
  const json = alreadyJson ? value : JSON.stringify(value);
  if (memory) {
    memory.set(key, JSON.parse(json));
  } else if (pool) {
    await pool.query(
      `insert into app_state (key, value, updated_at) values ($1, $2::jsonb, now())
       on conflict (key) do update set value = excluded.value, updated_at = now()`, [key, json]);
  } else {
    // Write then rename, so a crash mid-write never leaves half a file.
    const tmp = `${kvFile(key)}.tmp`;
    fs.writeFileSync(tmp, json);
    fs.renameSync(tmp, kvFile(key));
  }
}

export async function deleteKv(key) {
  if (memory) memory.delete(key);
  else if (pool) await pool.query('delete from app_state where key = $1', [key]);
  else fs.rmSync(kvFile(key), { force: true });
}

// The keys starting with `prefix` (to find a person's resume PDFs left without a version).
export async function listKvKeys(prefix) {
  if (memory) return [...memory.keys()].filter(k => k.startsWith(prefix));
  if (pool) {
    const { rows } = await pool.query('select key from app_state where left(key, length($1)) = $1', [prefix]);
    return rows.map(r => r.key);
  }
  try {
    return fs.readdirSync(DATA_DIR).filter(f => f.startsWith(prefix) && f.endsWith('.json')).map(f => f.slice(0, -5));
  } catch {
    return [];
  }
}

// Every key starting with `prefix` (a person's resume PDFs, when their account goes).
export async function deleteKvPrefix(prefix) {
  if (memory) {
    for (const k of [...memory.keys()]) if (k.startsWith(prefix)) memory.delete(k);
  } else if (pool) {
    // Compared as text, not LIKE: an id's "_" would be a wildcard there.
    await pool.query('delete from app_state where left(key, length($1)) = $1', [prefix]);
  } else {
    for (const f of fs.readdirSync(DATA_DIR)) if (f.startsWith(prefix) && f.endsWith('.json')) fs.rmSync(path.join(DATA_DIR, f), { force: true });
  }
}

// ---- files ------------------------------------------------------------------------
// Binary files (resume PDFs) by key, beside the JSON: the app_files table, raw files in
// data/ (ending .bin, so they're never read as JSON), or memory.
const fileOnDisk = key => onDisk(key, '.bin');

export async function getFile(key) {
  if (memoryFiles) return memoryFiles.get(key) ?? null;
  if (pool) {
    const { rows } = await pool.query('select data from app_files where key = $1', [key]);
    return rows[0]?.data ?? null;
  }
  try { return fs.readFileSync(fileOnDisk(key)); } catch { return null; }
}

export async function setFile(key, buffer) {
  if (memoryFiles) memoryFiles.set(key, Buffer.from(buffer));
  else if (pool) {
    await pool.query(
      `insert into app_files (key, data, updated_at) values ($1, $2, now())
       on conflict (key) do update set data = excluded.data, updated_at = now()`, [key, buffer]);
  } else {
    const tmp = `${fileOnDisk(key)}.tmp`;
    fs.writeFileSync(tmp, buffer);
    fs.renameSync(tmp, fileOnDisk(key));
  }
}

export async function deleteFile(key) {
  if (memoryFiles) memoryFiles.delete(key);
  else if (pool) await pool.query('delete from app_files where key = $1', [key]);
  else fs.rmSync(fileOnDisk(key), { force: true });
}

export async function listFileKeys(prefix) {
  if (memoryFiles) return [...memoryFiles.keys()].filter(k => k.startsWith(prefix));
  if (pool) {
    const { rows } = await pool.query('select key from app_files where left(key, length($1)) = $1', [prefix]);
    return rows.map(r => r.key);
  }
  try {
    return fs.readdirSync(DATA_DIR).filter(f => f.startsWith(prefix) && f.endsWith('.bin')).map(f => f.slice(0, -4));
  } catch {
    return [];
  }
}

export async function deleteFilePrefix(prefix) {
  for (const key of await listFileKeys(prefix)) await deleteFile(key);
}

export const newId = () => crypto.randomUUID();

// ---- one tracker per person ---------------------------------------------------------

const stores = new Map(); // user id -> Promise<Store>
const releasing = new Map(); // user id -> Promise of the last write before it was let go

// The tracker for this user, loaded once and kept in memory until it's released.
export function openStore(userId) {
  if (!stores.has(userId)) {
    stores.set(userId, (async () => {
      // Let go of a moment ago: its last write lands before it's read back.
      await releasing.get(userId);
      const key = `db_${userId}`;
      let db = await getKv(key);
      if (!db && demoMode) {
        db = buildDemoDb();
        for (const a of db.applications) refresh(a);
      }
      return new Store(key, db ?? emptyDb(), { persist: !memory });
    })());
  }
  return stores.get(userId);
}

// Forget a user's tracker (account deleted); pending writes are dropped.
export async function closeStore(userId) {
  const store = await stores.get(userId);
  store?.discard();
  stores.delete(userId);
}

// Take a tracker out of memory, writing its pending changes first. It's out of the list
// at once, so anyone asking for it from now on loads it fresh, after that write.
export async function releaseStore(userId) {
  const loaded = stores.get(userId);
  if (!loaded) return;
  stores.delete(userId);
  const write = loaded.then(store => store.flush().then(() => store.discard()));
  releasing.set(userId, write.catch(() => {}));
  try {
    await write;
  } finally {
    if (releasing.get(userId) && stores.get(userId) === undefined) releasing.delete(userId);
  }
}

// Write every tracker's pending changes (before shutdown).
export async function flushAll() {
  await Promise.all([...stores.values()].map(async p => (await p).flush()));
}

export function normalizeCompany(name) {
  return (name || '')
    .toLowerCase()
    .replace(/\b(inc|llc|ltd|corp|corporation|co|company|technologies|labs|group)\b\.?/g, '')
    .replace(/[^a-z0-9]/g, '');
}

// Recompute derived fields after any change to an application's events.
export function refresh(app) {
  app.events.sort((a, b) => a.date.localeCompare(b.date));
  app.status = computeStatus(app.events);
  app.lastActivity = app.events.at(-1)?.date ?? app.createdAt;
  app.appliedAt = app.events[0]?.date ?? app.createdAt;
  app.deadline = activeDeadline(app);
  app.manualInterview ??= null;
  app.interviewAt = interviewTime(app);
  app.needsReview = app.events.some(e => e.review?.length && !e.reviewed);
  return app;
}

// A deadline you typed, as an ISO time, or null if it isn't one. The dashboard sends the
// full date and time worked out in your own time zone; a bare "YYYY-MM-DD" (older pages)
// means the end of that day in your time zone.
export function typedDeadline(value, timeZone) {
  if (typeof value !== 'string') return null;
  const day = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const when = day ? endOfDayIn({ year: +day[1], month: +day[2] - 1, day: +day[3] }, timeZone)
    : /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value) ? new Date(value) : null;
  return when && !isNaN(when) ? when.toISOString() : null;
}

// The deadline that's still open: from the latest email that set one, unless a later
// email arrived (usually "thanks for completing...") or you marked it done. A date you
// typed in yourself wins over the emails. An interview has a time, not a deadline, so
// there's none while it's at that stage, and interview emails never set one (older
// ones read before that still carry a date, which is left out here).
function activeDeadline(app) {
  if (['rejected', 'withdrawn', 'interview'].includes(app.status)) return null;
  let fromEmail = null;
  for (const e of app.events) {
    if (e.deadline && e.stage !== 'interview') fromEmail = e.deadline;
    else if (!e.manual) fromEmail = null;
  }
  const deadline = app.manualDeadline || fromEmail;
  return deadline && deadline !== app.deadlineDone ? deadline : null;
}

// When the interview is: the time in the latest interview email that gives one, unless
// you set or cleared it by hand after that email came ({ at, on }: the time, or null for
// "no interview", and when you changed it). A later email with a new time (the next
// round, a reschedule) wins again.
function interviewTime(app) {
  const fromEmail = app.events.filter(e => e.interviewAt && !e.manual).at(-1);
  const typed = app.manualInterview;
  if (typed && (!fromEmail || fromEmail.date <= typed.on)) return typed.at;
  return fromEmail?.interviewAt ?? null;
}

// ---- is it the same job? -------------------------------------------------------
// Emails word a role differently ("Software Engineer Intern" vs "Software Engineer Intern |
// Enterprise Technology, Summer 2027"), so two roles are the same job when one's words are
// all in the other. Words that set the level (Senior, II) or the kind of job (Intern, Co-op)
// must agree, though: "Senior Software Engineer" is a different job from "Software
// Engineer", which plain containment used to join.
const LEVEL_WORDS = {
  senior: 'senior', sr: 'senior', staff: 'staff', principal: 'principal', lead: 'lead',
  junior: 'junior', jr: 'junior', entry: 'entry', i: '1', ii: '2', iii: '3', iv: '4', v: '5',
};
const KIND_WORDS = {
  intern: 'intern', interns: 'intern', internship: 'intern', coop: 'coop',
  apprentice: 'apprentice', apprenticeship: 'apprentice', fellow: 'fellow', fellowship: 'fellow',
};
// Words that say nothing about which job: seasons and joining words. Numbers (years, job
// IDs) are left out too.
const FILLER_WORDS = new Set(['the', 'a', 'an', 'of', 'and', 'for', 'in', 'at', 'to', 'with', 'on', 'or',
  'summer', 'fall', 'spring', 'winter', 'autumn', 'role', 'position', 'opening', 'job']);
// "Engineering" and "Engineer", "Systems" and "System" are the same word here.
const stem = w => (w.length > 5 ? w.replace(/(ing|s)$/, '') : w);

function roleWords(role) {
  const levels = new Set(), kinds = new Set(), core = new Set();
  const words = String(role || '').toLowerCase().replace(/\bco-?op\b/g, 'coop').split(/[^a-z0-9]+/);
  for (const w of words) {
    if (!w || /^\d+$/.test(w) || FILLER_WORDS.has(w)) continue;
    if (LEVEL_WORDS[w]) levels.add(LEVEL_WORDS[w]);
    else if (KIND_WORDS[w]) kinds.add(KIND_WORDS[w]);
    else core.add(stem(w));
  }
  return { levels, kinds, core };
}

const sameSet = (a, b) => a.size === b.size && [...a].every(x => b.has(x));

// A role that names no actual work ("Intern", "", "Summer 2027") can't tell jobs apart, so
// it's treated like no role at all.
export const vagueRole = role => roleWords(role).core.size === 0;

export function sameRole(a, b) {
  const x = roleWords(a), y = roleWords(b);
  if (!x.core.size || !y.core.size || !sameSet(x.levels, y.levels) || !sameSet(x.kinds, y.kinds)) return false;
  const [fewer, more] = x.core.size <= y.core.size ? [x.core, y.core] : [y.core, x.core];
  return [...fewer].every(w => more.has(w));
}

// ---- two applications at the same company ----------------------------------------
// An email joins an application by thread, job ID, or company + role. Applying to the
// same place again later looks the same by name, so the date the email was sent
// decides: a "thanks for applying" email (stage applied) starts a new application when
// the one it would join had, before that email,
//   - been closed (rejected or withdrawn) at least CLOSED_GAP_DAYS earlier, or
//   - heard nothing for more than SILENT_GAP_DAYS (an offer included).
// Any other email (assessment, interview, offer, rejection) joins as before however late
// it comes, so follow-ups stay with their application. Same thread or same job ID always
// joins: those aren't decided here.
export const CLOSED_GAP_DAYS = 1;
export const SILENT_GAP_DAYS = 120;
const CLOSED = new Set(['rejected', 'withdrawn']);
const isClosed = a => CLOSED.has(a.status);
const daysBetween = (from, to) => (Date.parse(to) - Date.parse(from)) / 86_400_000;

export function startsNewApplication(app, { date, stage }) {
  if (stage !== 'applied' || !date) return false;
  const before = app.events.filter(e => e.date <= date);
  if (!before.length) return false;
  const last = before.reduce((m, e) => (e.date > m ? e.date : m), before[0].date);
  if (CLOSED.has(computeStatus(before))) return daysBetween(last, date) >= CLOSED_GAP_DAYS;
  return daysBetween(last, date) > SILENT_GAP_DAYS;
}

// The last job checked under "Check a job", which tailored resumes replaced: it held a job
// description that the page no longer has a way to clear.
function dropCheckedJob(db) {
  if (db.insights) delete db.insights.jobFit;
}

// Interview times used to be only ones you typed, kept as interviewAt. Now that emails can
// set it too (see interviewTime), one you typed lives in manualInterview.
function keepTypedInterviews(db) {
  for (const a of db.applications || []) {
    if (a.manualInterview === undefined && a.interviewAt) a.manualInterview = { at: a.interviewAt, on: new Date().toISOString() };
  }
}

// ---- re-scan support: keep what you changed by hand ---------------------------

export const userEdited = a =>
  a.events.some(e => e.manual) || a.renamed || a.notes || a.url || a.edited ||
  a.manualDeadline || a.deadlineDone || a.notifiedDeadline || a.manualInterview || a.resumeId || a.posting || a.tailoredId;

// One person's applications and sync bookkeeping, with everything that reads or
// changes them. Nothing here can reach another person's data.
export class Store {
  constructor(key, db = emptyDb(), { persist = false } = {}) {
    this.key = key;
    this.db = db;
    this.db.ignored ??= {};
    this.db.assignments ??= {};
    keepTypedInterviews(this.db);
    dropCheckedJob(this.db);
    // token -> how things looked before an action (see checkpoint). Kept in the tracker
    // too (db.undo), so a restart (every deploy) doesn't take away an Undo just offered.
    this.undoable = new Map(Object.entries(this.db.undo || {}));
    this.persist = persist;
    this.dirty = false; // saved since the last write (see flush)
    this.size = 0;      // about how big the tracker is, in characters, as last written or read
    this.saveTimer = null;
    this.writing = Promise.resolve();
    this.revision = 0;
  }

  get applications() { return this.db.applications; }

  // Every change ends with save(), so this counts changes: anything worked out from the
  // tracker can be kept until it moves (see resumePicture in server.js).
  save() {
    this.revision++;
    this.dirty = true;
    if (!this.persist) return;
    const now = Date.now();
    this.unsavedSince ??= now;
    clearTimeout(this.saveTimer);
    const wait = Math.max(0, Math.min(SAVE_DELAY_MS, this.unsavedSince + SAVE_MAX_WAIT_MS - now));
    this.saveTimer = setTimeout(() => this.flush(), wait);
  }

  // Write pending changes now (before shutdown, or when a step must be durable).
  // A failed write is noted for the Developer page and tried again shortly (with the latest
  // data), so a database hiccup doesn't lose changes that nothing else would save later.
  // Nothing saved since the last write means nothing to write: every sync and every idle
  // tracker let go flushes, and rewriting a whole unchanged tracker each time was most of
  // the server's traffic to the database.
  flush() {
    clearTimeout(this.saveTimer);
    this.unsavedSince = null;
    if (!this.persist || !this.dirty) return this.writing;
    this.dirty = false;
    const value = JSON.stringify(this.db);
    this.size = value.length;
    this.writing = this.writing
      .then(() => setKv(this.key, value, true))
      .then(() => { this.failures = 0; })
      .catch(err => {
        this.dirty = true; // still to be written
        this.failures = (this.failures || 0) + 1;
        console.error(`[store] saving ${this.key} failed: ${err.message}`);
        recordError('server', err, { userId: this.key.replace(/^db_/, ''), detail: 'Saving a tracker' });
        if (this.persist && this.failures <= RETRY_LIMIT) {
          clearTimeout(this.saveTimer);
          this.saveTimer = setTimeout(() => this.flush(), RETRY_MS * this.failures);
          this.saveTimer.unref?.();
        }
      });
    return this.writing;
  }

  discard() {
    clearTimeout(this.saveTimer);
    this.persist = false;
  }

  // A copy of the whole tracker under "<name>_<user id>".
  async backup(name) {
    await this.flush();
    await setKv(`${name}_${this.key.replace(/^db_/, '')}`, structuredClone(this.db));
  }

  readBackup(name) {
    return getKv(`${name}_${this.key.replace(/^db_/, '')}`);
  }

  // Swap in another copy of the whole tracker (a backup, say). this.db stays the same
  // object, so anything already holding it sees the change.
  replaceDb(value) {
    this.dirty = true;
    for (const k of Object.keys(this.db)) delete this.db[k];
    Object.assign(this.db, structuredClone(value));
    this.db.ignored ??= {};
    this.db.assignments ??= {};
    keepTypedInterviews(this.db);
    dropCheckedJob(this.db);
    this.undoable = new Map(Object.entries(this.db.undo || {}));
  }

  // Copy the undo list into the tracker, so it's saved with it.
  keepUndo() {
    if (this.undoable.size) this.db.undo = Object.fromEntries(this.undoable);
    else delete this.db.undo;
  }

  // Snapshot the hand-made parts of Gmail-built applications before a re-scan.
  snapshotEdits() {
    return this.db.applications
      .filter(a => a.source === 'gmail' && userEdited(a))
      .map(a => ({ messageIds: a.events.filter(e => e.messageId).map(e => e.messageId), app: structuredClone(a) }));
  }

  // Re-apply a snapshot onto the freshly rebuilt applications, matched by email.
  restoreEdits(snapshots) {
    let restored = 0, kept = 0;
    for (const { messageIds, app: old } of snapshots) {
      const target = this.db.applications.find(a => a.events.some(e => messageIds.includes(e.messageId)));
      if (!target) {
        // Its emails no longer count as an application; keep yours rather than lose it.
        this.db.applications.push(old);
        kept++;
        continue;
      }
      if (old.renamed) {
        target.aliases = [...new Set([...(target.aliases || []), ...(old.aliases || []), target.company])]
          .filter(n => n !== old.company);
        target.company = old.company;
        target.renamed = true;
      }
      if (old.edited) {
        for (const field of Object.keys(old.edited)) target[field] = old[field];
        target.edited = { ...target.edited, ...old.edited };
      }
      for (const field of ['notes', 'url', 'manualDeadline', 'deadlineDone', 'notifiedDeadline', 'manualInterview', 'resumeId', 'posting', 'fit', 'tailoredId']) {
        if (old[field]) target[field] = old[field];
      }
      const ids = new Set(target.events.map(e => e.id));
      target.events.push(...old.events.filter(e => e.manual && !ids.has(e.id)));
      refresh(target);
      restored++;
    }
    return { restored, kept };
  }

  createApplication({ company, role = '', jobId = '', url = '', notes = '', source = 'manual' }) {
    const now = new Date().toISOString();
    const app = {
      id: newId(), company, role, jobId, url, notes, source,
      createdAt: now, status: 'applied', lastActivity: now, appliedAt: now, events: [],
    };
    this.db.applications.push(app);
    return app;
  }

  // ---- undo ----------------------------------------------------------------------
  // Before an action that removes or moves things, remember how the applications it
  // touches looked. undo(token) puts them back exactly: their emails, what you'd
  // said about those emails, and the counts. Kept for UNDO_MS, saved with the tracker.
  checkpoint(appIds, { blockedSender } = {}) {
    this.pruneUndo();
    const apps = appIds.map(id => this.db.applications.find(a => a.id === id)).filter(Boolean).map(a => structuredClone(a));
    const messageIds = apps.flatMap(a => a.events.map(e => e.messageId).filter(Boolean));
    const token = newId();
    this.undoable.set(token, {
      at: Date.now(), apps, blockedSender, remove: [], drop: [],
      ignored: Object.fromEntries(messageIds.map(m => [m, this.db.ignored[m]])),
      assignments: Object.fromEntries(messageIds.map(m => [m, structuredClone(this.db.assignments[m])])),
      corrections: structuredClone(this.db.corrections || {}),
    });
    this.keepUndo();
    return token;
  }

  // An application the action created (e.g. "move to a new application"): undo removes it.
  undoAlsoRemoves(token, appId) {
    this.undoable.get(token)?.remove.push(appId);
  }

  // Timeline entries the action itself added (e.g. a status set on several applications at
  // once): undo takes them out, where entries a sync adds in the meantime are kept.
  undoAlsoDrops(token, eventIds) {
    this.undoable.get(token)?.drop.push(...eventIds);
  }

  undo(token) {
    const cp = this.undoable.get(token);
    if (!cp) return false;
    this.undoable.delete(token);
    this.keepUndo();
    const db = this.db;
    const putBack = new Set(cp.apps.map(a => a.id));
    // Emails that moved elsewhere come back with their application, so take them out
    // of wherever they went first.
    const eventIds = new Set(cp.apps.flatMap(a => a.events.map(e => e.id)));
    // Anything a sync added to these applications since then stays.
    for (const old of cp.apps) {
      const now = db.applications.find(a => a.id === old.id);
      const added = now?.events.filter(e => !eventIds.has(e.id) && !cp.drop.includes(e.id)) || [];
      if (added.length) { old.events.push(...added); refresh(old); }
    }
    db.applications = db.applications.filter(a => !putBack.has(a.id) && !cp.remove.includes(a.id));
    for (const a of db.applications) {
      if (!a.events.some(e => eventIds.has(e.id))) continue;
      a.events = a.events.filter(e => !eventIds.has(e.id));
      refresh(a);
    }
    db.applications = db.applications.filter(a => a.events.length);
    db.applications.push(...cp.apps);
    for (const [m, was] of Object.entries(cp.ignored)) if (was) db.ignored[m] = was; else delete db.ignored[m];
    for (const [m, was] of Object.entries(cp.assignments)) if (was) db.assignments[m] = was; else delete db.assignments[m];
    if (cp.blockedSender) delete db.blockedSenders?.[cp.blockedSender];
    db.corrections = cp.corrections;
    return true;
  }

  pruneUndo() {
    let gone = 0;
    for (const [token, cp] of this.undoable) if (Date.now() - cp.at > UNDO_MS && this.undoable.delete(token)) gone++;
    this.keepUndo();
    if (gone) this.save();
  }

  // Each time you fix how an email was sorted, counted by kind, so the owner can see
  // how often sorting needs help (Reports page). Counts only, nothing about the emails.
  noteCorrection(kind, n = 1) {
    this.db.corrections ??= {};
    this.db.corrections[kind] = (this.db.corrections[kind] || 0) + n;
  }

  // Senders you've said never send job emails (by domain): skipped by every sync, and
  // what's already filed from them is removed. Returns how many emails were removed.
  blockSender(domain) {
    const db = this.db;
    db.blockedSenders ??= {};
    db.blockedSenders[domain] = { at: new Date().toISOString() };
    const fromIt = e => !e.manual && e.from && senderDomain(e.from) === domain;
    let removed = 0;
    for (const a of db.applications) {
      const gone = a.events.filter(fromIt);
      if (!gone.length) continue;
      removed += gone.length;
      for (const e of gone) {
        if (e.messageId) db.ignored[e.messageId] = true;
        if (e.messageId) delete db.assignments[e.messageId];
      }
      a.events = a.events.filter(e => !fromIt(e));
      if (a.events.length) refresh(a);
    }
    db.applications = db.applications.filter(a => a.events.length);
    this.noteCorrection('senderBlocked');
    return removed;
  }

  // Start reading a sender again. Emails removed when it was blocked stay removed.
  unblockSender(domain) {
    delete this.db.blockedSenders?.[domain];
  }

  isBlocked(from) {
    const domain = senderDomain(from);
    return Boolean(domain && this.db.blockedSenders?.[domain]);
  }

  // Delete an application, remembering its emails so a re-scan doesn't bring it back.
  deleteApplication(id) {
    const gone = this.db.applications.find(x => x.id === id);
    for (const e of gone?.events || []) if (e.messageId) this.db.ignored[e.messageId] = true;
    this.db.applications = this.db.applications.filter(x => x.id !== id);
  }

  // Find which application an email belongs to: same Gmail thread first, then same
  // company (+ role when both sides know it), otherwise null.
  findApplication(email) {
    return this.matchApplication(email).app;
  }

  // Like findApplication, plus how sure the match is: `guess` is true when the email
  // was put with one of several applications at that company without a role or ID to go on.
  // Given the email's `date` and `stage`, a fresh "thanks for applying" sent after an
  // application ended doesn't join it (see startsNewApplication).
  matchApplication({ threadId, company, role, jobId, date, stage }) {
    const none = { app: null, guess: false };
    if (threadId) {
      const byThread = this.db.applications.find(a => a.events.some(e => e.threadId === threadId));
      if (byThread) return { app: byThread, guess: false, thread: true };
    }
    const key = normalizeCompany(company);
    if (!key) return none;
    // Aliases remember the names an application had before you renamed it.
    let sameCompany = this.db.applications.filter(a =>
      [a.company, ...(a.aliases || [])].some(name => normalizeCompany(name) === key));
    if (sameCompany.length === 0) return none;
    // A job ID is the strongest signal: same ID is the same job; a different ID is a different job.
    if (jobId) {
      const byId = sameCompany.find(a => a.jobId === jobId);
      if (byId) return { app: byId, guess: false };
      sameCompany = sameCompany.filter(a => !a.jobId);
    }
    if (date) sameCompany = sameCompany.filter(a => !startsNewApplication(a, { date, stage }));
    if (sameCompany.length === 0) return none;
    const several = sameCompany.length > 1;
    if (!vagueRole(role)) {
      // Same job worded slightly differently across emails counts as a match (see sameRole).
      // Applied for it more than once: the one still open, else the latest.
      const exact = sameCompany.filter(a => sameRole(a.role, role))
        .sort((a, b) => isClosed(a) - isClosed(b) || b.appliedAt.localeCompare(a.appliedAt))[0];
      if (exact) return { app: exact, guess: false };
      // A different, known role at the same company is a separate application.
      const unknownRole = sameCompany.filter(a => vagueRole(a.role));
      if (unknownRole.length) return { app: unknownRole.at(-1), guess: several, candidates: several ? sameCompany : undefined };
      // Except for assessments: they go to people who already applied, and often name the
      // test ("ACN_HackerRank_AI Native Software Engineer_CL11") rather than the job, so one
      // goes with an application still open there. `otherRole` says the role didn't match.
      if (stage === 'oa') {
        const open = sameCompany.filter(a => !isClosed(a)).sort((a, b) => b.lastActivity.localeCompare(a.lastActivity));
        if (open.length) return { app: open[0], guess: open.length > 1, candidates: open.length > 1 ? open : undefined, otherRole: true };
      }
      return none;
    }
    sameCompany.sort((a, b) => b.lastActivity.localeCompare(a.lastActivity));
    // `candidates`: the applications it could be, for something smarter than "the latest" to choose from.
    return { app: sameCompany[0], guess: several, candidates: several ? sameCompany : undefined };
  }

  // Several applications that are really one (two emails that each started their own,
  // say): every email and timeline entry moves to `keepId`, and the others go. Details the
  // kept one is missing (role, job ID, link, deadline...) come from the others, notes are
  // joined, and the others' company names become aliases so later emails still find it.
  // Every email is filed by hand to the result, so a re-scan builds the same one.
  // Returns {app} or {error, status}.
  mergeApplications(keepId, ids) {
    const db = this.db;
    const keep = db.applications.find(a => a.id === keepId);
    if (!keep) return { error: 'Application not found', status: 404 };
    const others = [...new Set(ids)].filter(id => id !== keepId)
      .map(id => db.applications.find(a => a.id === id)).filter(Boolean);
    if (!others.length) return { error: 'Choose at least two applications to merge', status: 400 };

    const notes = [keep.notes];
    for (const o of others) {
      keep.events.push(...o.events);
      for (const field of ['role', 'jobId', 'url', 'manualDeadline', 'manualInterview', 'resumeId', 'tailoredId']) {
        if (!keep[field] && o[field]) keep[field] = o[field];
      }
      // A Check fit answer belongs with the job description it was about.
      if (!keep.posting && o.posting) { keep.posting = o.posting; keep.fit = o.fit; }
      notes.push(o.notes);
      keep.aliases = [...new Set([...(keep.aliases || []), o.company, ...(o.aliases || [])])]
        .filter(n => n && n !== keep.company);
      if (o.source === 'gmail') keep.source = 'gmail';
    }
    keep.notes = [...new Set(notes.map(n => n?.trim()).filter(Boolean))].join('\n\n');
    if (!keep.aliases.length) delete keep.aliases;
    const gone = new Set(others);
    db.applications = db.applications.filter(a => !gone.has(a));

    // `separate`: these emails form their own application on a re-scan, rather than
    // joining one by name and coming apart again.
    const messageIds = keep.events.map(e => e.messageId).filter(Boolean);
    for (const m of messageIds) {
      db.assignments[m] = {
        appId: keep.id, company: keep.company, role: keep.role, jobId: keep.jobId,
        anchors: messageIds.filter(x => x !== m).slice(0, 20), separate: true,
      };
    }
    this.noteCorrection('merged', others.length);
    refresh(keep);
    return { app: keep, merged: others.length };
  }

  // Where you've said an email belongs. Kept by Gmail message id so a re-scan puts it
  // back: by application id, else by another email of that application, else by name.
  // Emails you split off into a new application or merged (`separate`) never go back by
  // name: that would put them straight back where they were split from or merged out of.
  assignedApplication(messageId) {
    const to = this.db.assignments[messageId];
    if (!to) return null;
    return this.db.applications.find(a => a.id === to.appId) ||
      this.db.applications.find(a => a.events.some(e => to.anchors?.includes(e.messageId))) ||
      (!to.separate && this.findApplication({ company: to.company, role: to.role, jobId: to.jobId })) ||
      this.createApplication({ company: to.company, role: to.role, jobId: to.jobId, source: 'gmail' });
  }

  // Your answer to "is this email filed under the right application?":
  //   confirm          it is; stop asking
  //   move, to         it belongs to another application
  //   new, company…    it's a separate application: split it off into a new one, taking
  //                    `also` (ids of more emails from this application) with it
  //   ignore           it isn't about an application at all
  // Returns {app} (where the email is now, or null), or {error, status}.
  reassignEmail(eventId, { action, to, company, role = '', jobId = '', also = [] }) {
    // Sent by the page, but anyone could send anything: only text is used as text.
    const text = (v, n) => (typeof v === 'string' ? v : '').slice(0, n);
    company = text(company, 200);
    role = text(role, 300);
    jobId = text(jobId, 100);
    const db = this.db;
    const from = db.applications.find(a => a.events.some(e => e.id === eventId));
    if (!from) return { error: 'Email not found', status: 404 };
    const event = from.events.find(e => e.id === eventId);
    const moving = [event];
    if (action === 'new' && Array.isArray(also)) {
      moving.push(...from.events.filter(e => e !== event && !e.manual && also.includes(e.id)));
    }

    let target = null;
    if (action === 'confirm') target = from;
    else if (action === 'move') target = db.applications.find(a => a.id === to);
    else if (action === 'new') {
      if (!company?.trim()) return { error: 'Company is required', status: 400 };
      // The job ID comes from the emails split off, when one of them has it.
      const id = jobId.trim() || moving.find(e => e.jobId)?.jobId || '';
      target = this.createApplication({ company: company.trim(), role: role.trim(), jobId: id, source: 'gmail' });
    } else if (action !== 'ignore') return { error: 'Unknown action', status: 400 };
    if (action === 'move' && !target) return { error: 'Application not found', status: 404 };
    this.noteCorrection({ confirm: 'confirmed', move: 'moved', new: 'moved', ignore: 'notJob' }[action], moving.length);

    if (target !== from) from.events = from.events.filter(e => !moving.includes(e));
    if (target) {
      if (target !== from) target.events.push(...moving);
      for (const e of moving) {
        e.reviewed = true;
        if (!e.messageId) continue;
        db.assignments[e.messageId] = {
          appId: target.id, company: target.company, role: target.role, jobId: target.jobId,
          anchors: target.events.filter(x => x.messageId && x !== e).map(x => x.messageId).slice(0, 5),
          ...(action === 'new' && { separate: true }),
        };
      }
      refresh(target);
    } else if (event.messageId) {
      db.ignored[event.messageId] = true;
      delete db.assignments[event.messageId];
    }
    // An application whose only email just left has nothing to show.
    if (from.events.length === 0) db.applications = db.applications.filter(a => a !== from);
    else refresh(from);
    return { app: target };
  }
}
