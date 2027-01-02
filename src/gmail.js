import fs from 'node:fs';
import path from 'node:path';
import { google } from 'googleapis';
import { refresh, newId, normalizeCompany, getKv, setKv, deleteKv } from './store.js';
import { classify } from './classify.js';
import { HIRING_SENDERS } from './jobcheck.js';
import { pickApplicationWithGroq, secondsToReadWithGroq } from './groq.js';
import { waitForAi, doneWaiting, clearWaiting, applyReading, settleReading } from './reread.js';
import { recordError } from './errors.js';
import { EXPIRED } from './accounts.js';
import { encrypt, decrypt } from './secrets.js';
import { htmlToText } from './plaintext.js';

const CREDENTIALS_FILE = path.resolve(process.env.GOOGLE_CREDENTIALS || 'credentials.json');
const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
const LOGIN_SCOPES = ['openid', 'email'];
export const INITIAL_DAYS = Number(process.env.INITIAL_SYNC_DAYS || 90);
const MAX_PER_SYNC = Number(process.env.MAX_EMAILS_PER_SYNC || 500);
export const PORT = Number(process.env.PORT || 5178);
// Where Google sends you back after signing in: PUBLIC_URL if it's a real web address,
// else the address Render gives the service (RENDER_EXTERNAL_URL), else localhost.
// Google rejects anything that isn't a proper URL ("doesn't comply with OAuth 2.0 policy").
const isWebUrl = s => /^https?:\/\/[^\s/]+\.[^\s/]+|^http:\/\/localhost(:\d+)?/.test(s || '');
export const PUBLIC_URL = [process.env.PUBLIC_URL, process.env.RENDER_EXTERNAL_URL, `http://localhost:${PORT}`]
  .find(isWebUrl).replace(/\/$/, '');
if (process.env.PUBLIC_URL && !isWebUrl(process.env.PUBLIC_URL)) {
  console.warn(`PUBLIC_URL "${process.env.PUBLIC_URL}" isn't a web address; using ${PUBLIC_URL} instead`);
}
const REDIRECT_URI = `${PUBLIC_URL}/oauth2callback`;

// Narrow the inbox down to likely application emails before classifying: anything from
// hiring software, or with an application-ish subject from anyone (employers often write
// directly). The job check in classify.js then turns away non-job "applications".
// Mail you sent yourself (a reply to a recruiter) is never news about an application.
export const BASE_QUERY = [
  '-from:me -category:promotions -category:social -from:jobalerts-noreply@linkedin.com',
  `{subject:(application OR applying OR applied OR interview OR assessment OR offer OR candidacy OR "next steps" OR "your interest") from:(${HIRING_SENDERS.join(' OR ')})}`,
].join(' ');
// Senders you've blocked are left out of the search (Gmail queries stay well under their size limit).
const blockedQuery = db => Object.keys(db.blockedSenders || {}).slice(0, 200).map(d => `-from:${d}`).join(' ');

// Google OAuth client: GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET (hosted), or a
// downloaded credentials.json (local).
function oauthConfig() {
  if (process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET) {
    return { clientId: process.env.GOOGLE_CLIENT_ID, clientSecret: process.env.GOOGLE_CLIENT_SECRET };
  }
  if (!fs.existsSync(CREDENTIALS_FILE)) return null;
  const raw = JSON.parse(fs.readFileSync(CREDENTIALS_FILE, 'utf8'));
  const { client_id, client_secret } = raw.web || raw.installed;
  return { clientId: client_id, clientSecret: client_secret };
}

export const gmailConfigured = () => Boolean(oauthConfig());

// forceRefreshOnFailure: the client only gets a new access token on its own once the old
// one's expiry date has passed. Google can cut an access token off sooner (a password
// change, a security check), and without this every sync until that hour ran out failed
// with "Request had invalid authentication credentials". With it, a 401 gets one fresh
// token and one retry; a refresh token that's really gone still ends in invalid_grant.
const newClient = () => {
  const { clientId, clientSecret } = oauthConfig();
  return new google.auth.OAuth2({ clientId, clientSecret, redirectUri: REDIRECT_URI, forceRefreshOnFailure: true });
};

// Sign in with Google. With withGmail, the same consent screen also asks for
// read-only Gmail access. `state` (see oauthState in auth.js) comes back to the callback.
export function authUrl({ withGmail, state, loginHint }) {
  return newClient().generateAuthUrl({
    access_type: withGmail ? 'offline' : 'online',
    prompt: withGmail ? 'consent' : 'select_account',
    scope: withGmail ? [...LOGIN_SCOPES, GMAIL_SCOPE] : LOGIN_SCOPES,
    state,
    ...(loginHint && { login_hint: loginHint }),
  });
}

// Who signed in (Google's stable account id and verified email), plus Gmail access
// if they granted it. Store the tokens only once the caller has let them in.
export async function handleCallback(code) {
  const client = newClient();
  const { tokens } = await client.getToken(code);
  const ticket = await client.verifyIdToken({ idToken: tokens.id_token, audience: oauthConfig().clientId });
  const { sub, email, email_verified: verified } = ticket.getPayload();
  if (!verified) throw new Error('Google account email is not verified');
  return { sub, email, tokens, grantedGmail: (tokens.scope || '').includes(GMAIL_SCOPE) };
}

function header(msg, name) {
  return msg.payload.headers.find(h => h.name.toLowerCase() === name.toLowerCase())?.value ?? '';
}

function decode(data) {
  return Buffer.from(data, 'base64url').toString('utf8');
}

function bodyText(payload) {
  let plain = '', html = '';
  (function walk(part) {
    if (part.mimeType === 'text/plain' && part.body?.data && !plain) plain = decode(part.body.data);
    else if (part.mimeType === 'text/html' && part.body?.data && !html) html = decode(part.body.data);
    (part.parts || []).forEach(walk);
  })(payload);
  return plain || htmlToText(html);
}

// What went wrong reading Gmail, in words for the person (the page shows it as "Gmail sync
// failed: …"). Google's own message goes to the Developer page instead. The one kept
// nearly as is: the Gmail API being off, whose link the page turns into a button.
export function plainSyncError(err) {
  const message = String(err?.message || err || '');
  const enable = message.match(/https:\/\/console\.developers\.google\.com\/apis\/api\/gmail\.googleapis\.com\/\S+/)?.[0];
  if (enable) return `The Gmail API isn't turned on for this Google Cloud project. Turn it on at ${enable}`;
  const status = err?.code ?? err?.status ?? err?.response?.status;
  if (isRateLimit(err || {})) return 'Gmail asked nuj to slow down. It will try again in a few minutes';
  if (/ENOTFOUND|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|socket hang up|fetch failed|network/i.test(`${status} ${message}`)) {
    return "nuj couldn't reach Gmail. It will try again in a few minutes";
  }
  if (Number(status) >= 500) return 'Gmail had a problem on its side. nuj will try again in a few minutes';
  return 'Something went wrong reading your emails. nuj will try again in a few minutes';
}

// Gmail allows a limited number of quota units per user per minute (messages.get
// costs 5). Pace requests, and back off and retry when Google says to slow down.
const REQUEST_GAP_MS = 150;
const sleep = ms => new Promise(r => setTimeout(r, ms));

function isRateLimit(err) {
  const status = err.code ?? err.status ?? err.response?.status;
  const reasons = (err.errors || []).map(e => e.reason);
  return status === 429 ||
    (status === 403 && (reasons.some(r => /rateLimitExceeded|quotaExceeded/.test(r)) || /quota exceeded/i.test(err.message)));
}

const isGone = err => Number(err.code ?? err.status ?? err.response?.status) === 404;

export const isInvalidGrant = err => err.message === 'invalid_grant' || err.response?.data?.error === 'invalid_grant';

async function withRetry(fn, attempts = 6) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (!isRateLimit(err) || i >= attempts - 1) throw err;
      const wait = Math.min(60_000, 2_000 * 2 ** i) + Math.random() * 1000;
      console.warn(`[sync] Gmail rate limit hit, retrying in ${Math.round(wait / 1000)}s`);
      await sleep(wait);
    }
  }
}

class Stopped extends Error {}

const emailFrom = msg => ({
  from: header(msg, 'From'),
  subject: header(msg, 'Subject'),
  date: new Date(Number(msg.internalDate)).toISOString(),
  body: bodyText(msg.payload),
});

// Fetching an email and filing it by the rules, until this scan has timed its own.
const SECONDS_PER_EMAIL = 0.5;

const RESCAN_BACKUP = 'db_before_rescan';

// A sync that finds nothing new still moves lastSync on, but writing the whole tracker every
// few minutes just for that was most of the server's traffic to the database. So it's saved
// only this often (or along with anything else); the next sync's search starts a day before
// lastSync anyway, so a few hours more of overlap costs nothing. The page shows the latest
// check (lastChecked), which is kept in memory.
const LAST_SYNC_SAVE_MS = 6 * 3600_000;

// One person's Gmail connection and syncing. `user` supplies their tracker (store)
// and their Groq client (groq(), keyRejected()).
export class Mailbox {
  constructor(user) {
    this.user = user;
    this.tokenKey = `gmail_token_${user.id}`;
    this.token = null;    // stored Gmail sign-in (refresh token etc.)
    this.client = null;
    this.syncing = null;
    this.progress = null; // { mode: 'sync' | 'rescan', done, total } while working
    this.appProgress = new Map(); // application id -> { done, total } while its emails are re-read
    this.scanStart = null; // { at, done } when this scan's emails were counted, for the time left
    this.catchingUp = null; // the AI reading emails that were waiting for it
    this.checkedAt = null;  // when a sync last finished looking, saved or not (see LAST_SYNC_SAVE_MS)
    this.stopped = false;
    this.onProgress = () => {};
  }

  // The Gmail sign-in is kept encrypted (like a Groq key): its refresh token can read the
  // whole inbox, so a copy of the database alone mustn't hand it out. One saved before that
  // is plain JSON; it's read as it is and sealed straight away.
  async load() {
    const saved = await getKv(this.tokenKey);
    if (saved?.sealed) {
      const opened = decrypt(saved.sealed);
      this.token = opened ? JSON.parse(opened) : null;
      // Unreadable means SESSION_SECRET changed: Gmail shows as off until they connect again.
      if (!opened) recordError('gmail', "A Gmail sign-in couldn't be read (SESSION_SECRET changed?); they need to connect Gmail again", { userId: this.user.id, level: 'warning' });
    } else {
      this.token = saved;
      // Sealing it is tidying up: if it fails, it's still read as it is and tried again next load.
      if (saved) await this.storeToken().catch(err => console.error(`[gmail] sealing a saved sign-in failed: ${err.message}`));
    }
    await this.recoverRescan();
    return this;
  }

  // Async, so a failure to encrypt is a rejected promise for the caller, never a throw
  // inside the client's 'tokens' event.
  async storeToken() {
    await setKv(this.tokenKey, { sealed: encrypt(JSON.stringify(this.token)) });
  }

  // A re-scan cut off part-way (the server restarted, say) leaves the tracker half
  // rebuilt and without your edits. Go back to the backup it took first; the next
  // re-scan then starts over from there.
  async recoverRescan() {
    const store = this.user.store;
    if (!store.db.rescanStartedAt) return;
    const backup = await store.readBackup(RESCAN_BACKUP);
    if (backup) store.replaceDb(backup);
    else delete store.db.rescanStartedAt;
    store.save();
    await store.flush();
    console.warn(`[rescan] ${this.user.id}: a re-scan was cut off part-way; ${backup ? 'put back as it was before' : 'no backup to put back'}`);
    recordError('rescan', 'A re-scan was cut off part-way and the tracker was put back as it was before it', { userId: this.user.id, level: 'warning' });
  }

  connected() {
    return Boolean(this.token?.refresh_token || this.token?.access_token);
  }

  async saveTokens(tokens) {
    // Google only sends a refresh_token the first time, so merge rather than overwrite.
    this.token = { ...this.token, ...tokens };
    this.client = null;
    await this.storeToken();
  }

  getClient() {
    if (this.client) return this.client;
    this.client = newClient();
    this.client.setCredentials(this.token);
    this.client.on('tokens', tokens => {
      this.token = { ...this.token, ...tokens };
      this.storeToken().catch(err => console.error(`[gmail] saving token failed: ${err.message}`));
    });
    return this.client;
  }

  // Forget the Gmail access; with revoke, also tell Google to cancel it.
  async disconnect({ revoke = true } = {}) {
    const token = this.token?.refresh_token || this.token?.access_token;
    if (revoke && token) {
      await newClient().revokeToken(token).catch(err => console.warn(`[gmail] revoking access failed: ${err.message}`));
    }
    this.token = null;
    this.client = null;
    await deleteKv(this.tokenKey);
  }

  // Stop any sync in progress and wait for it (before deleting the account).
  async stop() {
    this.stopped = true;
    await this.syncing?.catch(() => {});
  }

  // Reading Gmail right now (a sync, a re-scan, or one application's emails again).
  busy() {
    return Boolean(this.syncing || this.progress || this.appProgress.size || this.catchingUp);
  }

  // When Gmail was last checked, for the page: a sync that found nothing doesn't always save it.
  lastChecked() {
    const saved = this.user.store.db.lastSync;
    return this.checkedAt && (!saved || this.checkedAt > saved) ? this.checkedAt : saved ?? null;
  }

  isRescanning() {
    return this.progress?.mode === 'rescan';
  }

  // Pull new matching emails, classify them, and fold them into applications.
  // Concurrent callers share the in-flight sync.
  sync() {
    if (!this.syncing) {
      this.syncing = this.drain({ mode: 'sync' }).finally(() => { this.syncing = null; this.progress = null; });
      this.syncing.then(() => this.catchUp(), () => {});
    }
    return this.syncing;
  }

  // Rebuild every Gmail-based application from scratch with the current classifier,
  // then put back everything you changed by hand. Covers your whole history (at least
  // as far back as your oldest application), not just the last INITIAL_DAYS.
  rescan() {
    const store = this.user.store;
    const job = (async () => {
      if (this.syncing) await this.syncing.catch(() => {});
      const db = store.db;
      this.progress = { mode: 'rescan', done: 0, total: 0 };
      this.onProgress();
      // The backup is what a re-scan that fails or is cut off goes back to, so your edits
      // are never lost with it. While the tracker is marked rescanStartedAt, it's the only
      // good copy (see recoverRescan).
      await store.backup(RESCAN_BACKUP);
      const before = structuredClone(db);
      db.rescanStartedAt = new Date().toISOString();

      db.setupDone = true; // about to clear lastSync and processed; this isn't a new account
      const snapshots = store.snapshotEdits();
      const oldest = db.applications.flatMap(a => a.events).map(e => Date.parse(e.date)).reduce((m, t) => Math.min(m, t), Date.now());
      const sinceEpoch = Math.floor(Math.min(oldest, Date.now() - INITIAL_DAYS * 86_400_000) / 1000) - 86_400;

      // Manually added applications stay, minus emails that the re-scan will re-attach.
      db.applications = db.applications
        .filter(a => a.source !== 'gmail')
        .map(a => refresh({ ...a, events: a.events.filter(e => e.manual || !e.messageId) }));
      db.processed = {};
      db.lastSync = null;
      clearWaiting(db);
      store.save();

      try {
        const result = await this.drain({ mode: 'rescan', sinceEpoch });
        const restore = store.restoreEdits(snapshots);
        delete db.rescanStartedAt;
        store.save();
        await store.flush();
        return { ...result, ...restore, applications: db.applications.length };
      } catch (err) {
        // Put everything back as it was, keeping why it failed (Gmail's sign-in expired,
        // say) on show. Anything changed during the re-scan goes with it.
        const { lastSyncError } = db;
        store.replaceDb(before);
        db.lastSyncError = lastSyncError;
        store.save();
        await store.flush();
        throw err;
      }
    })();
    this.syncing = job.finally(() => { this.syncing = null; this.progress = null; });
    this.syncing.then(() => this.catchUp(), () => {});
    return this.syncing;
  }

  // Re-read one application's emails with the current classifier and update how each
  // was read (stage, deadline, summary). Emails stay on this application; your status
  // changes, notes and "yes, it's this one" answers are kept.
  // Its progress ({ done, total }) shows on the application's panel while it runs.
  async rescanApplication(app) {
    const total = app.events.filter(e => !e.manual && e.messageId).length;
    this.appProgress.set(app.id, { done: 0, total });
    this.onProgress();
    try {
      return await this.rescanOne(app);
    } finally {
      this.appProgress.delete(app.id);
    }
  }

  isRescanningApplication(id) {
    return this.appProgress.has(id);
  }

  async rescanOne(app) {
    if (this.syncing) await this.syncing.catch(() => {});
    const gmail = google.gmail({ version: 'v1', auth: this.getClient() });
    const emails = app.events.filter(e => !e.manual && e.messageId);
    let changed = 0, notJob = 0;
    for (const e of emails) {
      const { data: msg } = await withRetry(() => gmail.users.messages.get({ userId: 'me', id: e.messageId, format: 'full' }));
      await sleep(REQUEST_GAP_MS);
      let later = false;
      const again = () => { later = true; };
      const result = await classify(emailFrom(msg), { ...this.readingOptions(), onLimited: again, onUnread: again });
      if (later) waitForAi(this.user.store.db, e.messageId); else doneWaiting(this.user.store.db, e.messageId);
      // Counted once it's read, like a full re-scan. Few emails, so each one is told.
      const progress = this.appProgress.get(app.id);
      if (progress) { progress.done++; this.onProgress(); }
      if (!result) { notJob++; continue; }
      const before = JSON.stringify([e.stage, e.deadline, e.interviewAt, e.summary]);
      // Which application it belongs to was settled when you confirmed it.
      applyReading(e, result, e.reviewed ? result.review.filter(r => r.about !== 'application') : result.review);
      if (!app.edited?.role && !app.role && result.role) app.role = result.role;
      if (!app.edited?.jobId && !app.jobId && result.jobId) app.jobId = result.jobId;
      if (JSON.stringify([e.stage, e.deadline, e.interviewAt, e.summary]) !== before) changed++;
    }
    refresh(app);
    this.user.store.save();
    return { emails: emails.length, changed, notJob };
  }

  // How this person's emails are read: their Groq key, their own address, and their time
  // zone (from their browser) for deadlines.
  readingOptions() {
    const user = this.user;
    return { groq: user.groq(), self: user.email, onKeyRejected: () => user.keyRejected(), userId: user.id, timeZone: user.store.db.timeZone };
  }

  // Which of these same-company applications an email is about, by the model, or null
  // when there's no key or it can't tell.
  async pickApplication(email, candidates = [], opts = {}) {
    const groq = this.user.groq();
    if (!groq || candidates.length < 2) return null;
    try {
      const i = await pickApplicationWithGroq(groq, email, candidates.map(a => ({
        role: a.role, jobId: a.jobId, status: a.status, appliedAt: a.appliedAt,
        subjects: a.events.filter(e => !e.manual && e.subject).slice(-4).map(e => e.subject),
      })), { userId: this.user.id, ...opts });
      return i >= 0 ? candidates[i] : null;
    } catch (err) {
      if (err.status === 401 || err.status === 403) this.user.keyRejected();
      return null;
    }
  }

  // ---- reading what had to wait for the AI ------------------------------------------
  // Groq's free plan reads only so many emails a minute and a day. A sync never waits for
  // it: the rules file what it has no room for, and those emails are read again here, the
  // newest first, as fast as the limits allow. When the day's allowance is used up this
  // stops, and a later sync carries on; the list is saved, so a restart loses nothing.
  catchUp() {
    if (this.catchingUp || this.stopped || !this.waitingForAi()) return this.catchingUp;
    this.catchingUp = this.readWaiting()
      .catch(err => {
        // A sign-in that expired is told by the next sync.
        if (!isInvalidGrant(err)) recordError('sync', err, { userId: this.user.id, detail: 'Reading emails that waited for the AI' });
      })
      .finally(() => { this.catchingUp = null; this.onProgress(); });
    return this.catchingUp;
  }

  async readWaiting() {
    const store = this.user.store;
    const gmail = google.gmail({ version: 'v1', auth: this.getClient() });
    const off = () => this.stopped || !this.connected();
    for (;;) {
      if (this.syncing) await this.syncing.catch(() => {}); // a sync and new emails come first
      const groq = this.user.groq();
      const id = store.db.awaitingAi?.at(-1);
      if (off() || !groq || !id) return;
      let msg = null;
      if (!store.db.ignored[id]) {
        try {
          ({ data: msg } = await withRetry(() => gmail.users.messages.get({ userId: 'me', id, format: 'full' })));
        } catch (err) {
          if (!isGone(err)) throw err; // deleted from Gmail: nothing to read
        }
      }
      if (msg) {
        const email = emailFrom(msg);
        let limited = false, unread = false;
        const opts = { wait: true, onLimited: () => { limited = true; }, onUnread: () => { unread = true; } };
        const result = store.isBlocked(email.from) ? null : await classify(email, { ...this.readingOptions(), ...opts });
        // No room left for now, or the key was refused or changed meanwhile. One that had its
        // turn without a usable answer goes even so, or it would hold up the ones behind it.
        if ((limited && !unread) || off() || this.user.groq() !== groq) return;
        while (this.syncing || this.appProgress.size) {
          if (this.syncing) await this.syncing.catch(() => {});
          else await sleep(500);
        }
        // Stopped, deleted by you, or read by a re-scan while this one was being read.
        if (off()) return;
        if (!store.db.awaitingAi?.includes(id)) continue;
        // Still no usable answer: it stays as the rules filed it, or it would be asked about forever.
        if (!store.db.ignored[id] && !unread) {
          const filed = store.db.applications.some(a => a.events.some(e => e.messageId === id));
          if (filed) {
            await settleReading(store, { id, threadId: msg.threadId, date: email.date }, result, {
              pick: candidates => this.pickApplication(email, candidates, opts), stopped: off,
            });
          } else if (result) {
            await this.fileEmail(msg, email, result, opts); // the rules hadn't seen it was about a job
          }
          if (off()) return;
        }
      }
      doneWaiting(store.db, id);
      store.save();
      this.onProgress();
    }
  }

  // How the AI is getting on with what waited for it: { left, total, secondsLeft }, or null.
  waitingForAi() {
    const { awaitingAi, awaitingAiTotal } = this.user.store.db;
    const groq = this.user.groq();
    if (!groq || !awaitingAi?.length) return null;
    return { left: awaitingAi.length, total: Math.max(awaitingAiTotal || 0, awaitingAi.length), secondsLeft: secondsToReadWithGroq(groq, awaitingAi.length) };
  }

  // About how long until this scan is through, going by how it has gone so far.
  scanSecondsLeft(now = Date.now()) {
    const p = this.progress;
    if (!p?.total || !this.scanStart) return null;
    const read = p.done - this.scanStart.done;
    const each = read >= 5 ? (now - this.scanStart.at) / 1000 / read : SECONDS_PER_EMAIL;
    return Math.round((p.total - p.done) * each);
  }

  // Put a newly read email with the application it belongs to, or start one.
  async fileEmail(msg, email, result, opts) {
    const store = this.user.store;
    const { company, role, jobId = '' } = result;
    let review = result.review;
    // An email you've already filed yourself goes where you said.
    let app = store.assignedApplication(msg.id);
    const assigned = Boolean(app);
    if (!app) {
      const match = store.matchApplication({ threadId: msg.threadId, company, role, jobId, date: email.date, stage: result.stage });
      // A reply in a thread you already have settles which application it is.
      if (match.thread) review = review.filter(r => r.about !== 'application');
      // Several applications at this company and nothing in the email to tell them apart:
      // with a key, let the model choose from that short list; otherwise ask you.
      const picked = match.guess ? await this.pickApplication(email, match.candidates, opts) : null;
      if (match.guess && !picked) review.push({ about: 'application', text: `You have several applications at ${match.app.company}, and this email doesn't say which job it's about.` });
      else if (match.otherRole && !match.guess) review.push({ about: 'application', text: `This assessment names "${role}", not "${match.app.role}", so it was put with your open application at ${match.app.company}.` });
      app = picked || match.app || store.createApplication({ company, role, jobId, source: 'gmail' });
      if (!app.role && role) app.role = role;
      if (!app.jobId && jobId) app.jobId = jobId;
      // "CapitalOne" (from a sender address) -> "Capital One" (from a subject), unless you renamed it.
      if (!app.renamed && !/\s/.test(app.company) && /\s/.test(result.company) &&
          normalizeCompany(app.company) === normalizeCompany(result.company)) {
        app.company = result.company;
      }
    }
    app.events.push({
      id: newId(), date: email.date, stage: result.stage, subject: email.subject,
      from: email.from, snippet: msg.snippet, messageId: msg.id, threadId: msg.threadId, jobId,
      ...(result.deadline && { deadline: result.deadline }),
      ...(result.interviewAt && { interviewAt: result.interviewAt }),
      ...(result.summary && { summary: result.summary }),
      ...(result.reasoning && { reasoning: result.reasoning }),
      ...(review.length && { review }),
      ...(assigned && { reviewed: true }),
    });
    refresh(app);
  }

  // Keep going in batches until the backlog (e.g. the first 90-day scan) is cleared.
  async drain(opts) {
    let added = 0, scanned = 0, result;
    do {
      result = await this.runSync(opts);
      added += result.added ?? 0;
      scanned += result.scanned ?? 0;
    } while (result.remaining > 0);
    return { ...result, added, scanned };
  }

  async runSync({ mode, sinceEpoch } = {}) {
    const store = this.user.store;
    const db = store.db;
    if (!this.connected() || this.stopped) return { added: 0, skipped: true };
    if (this.user.needsSetup()) return { added: 0, skipped: true, needsSetup: true };
    // A sync that runs means the choice was made (a re-scan clears lastSync).
    if (!db.setupDone) { db.setupDone = true; store.save(); }
    const gmail = google.gmail({ version: 'v1', auth: this.getClient() });

    // Re-scan a day of overlap so nothing slips between syncs; processed ids dedupe.
    const since = db.lastSync
      ? `after:${Math.floor(Date.parse(db.lastSync) / 1000) - 86_400}`
      : sinceEpoch ? `after:${sinceEpoch}` : `newer_than:${INITIAL_DAYS}d`;
    const q = `${since} ${BASE_QUERY} ${blockedQuery(db)}`.trim();

    try {
      const ids = [];
      let pageToken;
      do {
        const res = await withRetry(() => gmail.users.messages.list({ userId: 'me', q, maxResults: 100, pageToken }));
        ids.push(...(res.data.messages || []).map(m => m.id));
        pageToken = res.data.nextPageToken;
      } while (pageToken);

      // Gmail lists newest first; process oldest first so timelines build in order.
      // Emails from applications you deleted stay deleted.
      const unprocessed = ids.filter(id => !db.processed[id] && !db.ignored[id]).reverse();
      const batch = unprocessed.slice(0, MAX_PER_SYNC);
      if (batch.length) {
        const done = this.progress?.mode === mode ? this.progress.done : 0;
        if (!done) this.scanStart = { at: Date.now(), done };
        this.progress = { mode, done, total: done + unprocessed.length };
        this.onProgress();
      }

      let added = 0;
      for (const id of batch) {
        if (this.stopped) throw new Stopped();
        // Never held up by Groq's limits: what it has no room for is read again by catchUp().
        const opts = { wait: false, onLimited: () => waitForAi(db, id), onUnread: () => waitForAi(db, id) };
        const { data: msg } = await withRetry(() => gmail.users.messages.get({ userId: 'me', id, format: 'full' }));
        await sleep(REQUEST_GAP_MS);
        const email = emailFrom(msg);
        // Blocked after this search began, or beyond the search's exclusion list.
        const result = store.isBlocked(email.from) ? null
          : await classify(email, { ...this.readingOptions(), ...opts });
        // Saved per message so an interrupted sync resumes where it left off.
        db.processed[msg.id] = true;
        // Counted once it's read, not when it starts, so the page's "312 of 840 emails"
        // never runs ahead of what's actually done.
        if (this.progress) {
          this.progress.done++;
          if (this.progress.done % 5 === 0) this.onProgress();
        }
        if (!result) {
          store.save();
          continue;
        }

        await this.fileEmail(msg, email, result, opts);
        added++;
        store.save();
      }

      // Only advance the sync window once the backlog is cleared; otherwise the next
      // run's narrower query would skip older emails still waiting to be processed.
      const remaining = unprocessed.length - batch.length;
      const now = new Date().toISOString();
      if (remaining === 0) this.checkedAt = now;
      const due = !db.lastSync || Date.parse(now) - Date.parse(db.lastSync) >= LAST_SYNC_SAVE_MS;
      // Written only when something changed (see LAST_SYNC_SAVE_MS).
      let changed = batch.length > 0 || db.lastSyncError != null;
      if (remaining === 0 && (changed || due)) { db.lastSync = now; changed = true; }
      db.lastSyncError = null;
      if (changed) store.save();
      return { added, scanned: batch.length, remaining };
    } catch (err) {
      if (err instanceof Stopped) return { added: 0, stopped: true };
      // Google revoked or expired the refresh token. Forget it so the next sign-in
      // asks for Gmail access again instead of reusing the dead token.
      if (isInvalidGrant(err)) {
        await this.disconnect({ revoke: false });
        db.lastSyncError = EXPIRED;
        store.save();
        recordError('gmail', EXPIRED, { userId: this.user.id, level: 'warning' });
      } else {
        const said = plainSyncError(err);
        // The same failure every few minutes (Gmail down for an hour) is written once.
        if (said !== db.lastSyncError) { db.lastSyncError = said; store.save(); }
        recordError('sync', err, { userId: this.user.id, detail: mode === 'rescan' ? 'during a re-scan' : '' });
      }
      throw err;
    }
  }
}
