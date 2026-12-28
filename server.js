import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { initStorage, flushAll, refresh, newId, typedDeadline, getKv, setKv, deleteKv, setFile, pingStorage } from './src/store.js';
import { readiness } from './src/health.js';
import { LATEST_RELEASE, RESCAN_ID } from './src/releases.js';
import { rescanEveryoneOnce, rescanAccount } from './src/rescan-all.js';
import { addRequest, listRequests, pendingCount, setRequestStatus, tooMany } from './src/access.js';
import { isStage, stagePath } from './src/stages.js';
import { classifierName } from './src/classify.js';
import { buildWorkbook } from './src/export.js';
import { buildIcs, newFeedToken, looksLikeFeedToken, typedInterview, validTimeZone } from './src/calendar.js';
import * as gmail from './src/gmail.js';
import { looksLikeGroqKey, checkGroqKey, SERVER_KEY } from './src/groq.js';
import { initSecrets } from './src/secrets.js';
import { canBlockDomain, senderDomain } from './src/jobcheck.js';
import { addReport, listReports, openCount, setReportStatus, deleteReport, deleteReportsBy } from './src/reports.js';
import { getUser, knownUser, allUsers, userIds, releaseIdleUsers, deleteUser, joinDates, LOCAL_ID, DEMO_ID } from './src/users.js';
import { logoDomain, logoFor, knownMissing, findSites } from './src/logos.js';
import { recordError, listErrors, openErrorCount, setErrorStatus, deleteError, clearErrors, flushErrors } from './src/errors.js';
import { accountSummary, attentionFor, noteSeen } from './src/accounts.js';
import { buildDemoAccounts, buildDemoErrors, buildDemoFeedback, buildDemoResumes, demoFacts } from './src/demo.js';
import { extractText, cleanText, listVersions, addVersion, updateVersion, editText, deleteVersion, versionMeta, pdfLineChanges, saveLatex, versionFor, currentVersion, savePdf, loadPdf, removePdf, dropPdfLater, MAX_VERSIONS, MAX_TEXT } from './src/resume.js';
import { PLACEHOLDER } from './src/claims.js';
import { textPdf } from './src/textpdf.js';
import { textFields } from './src/input.js';
import { computeInsights, outcomeOf, layoutLines } from './src/insights.js';
import { BULLET, bodyOf, carryOnCount } from './src/lines.js';
import { resumeToLatex, latexToText, replaceItem, resumeFromLines, STARTER } from './src/latex.js';
import { compileLatex, CompileError, COMPILE_SERVICE } from './src/compile.js';
import { writePdfEdits, PdfEditError } from './src/pdfedit.js';
import { aiStatus, reserveRun, hashOf, findLine, reviewInput, writeReview, checkApplicationFit, demoReview, demoFit, serverUsage, structureResume, clientFor, CONSENT_VERSION, AI_KEY, DAILY_LIMIT, SERVER_DAILY_LIMIT } from './src/ai.js';
import { inventoryOf, entryKey, entryFor, writeTailored, demoTailored, finish } from './src/tailor.js';
import { filesFor, forgetFiles } from './src/tailoredfiles.js';
import { tailoredFor, updateTailored, checkFacts, sectionsKey, rememberSections, tailoredMeta, fileName, applyEdit, MAX_TAILORED } from './src/tailored.js';
import { ask, pendingFor, answer, skip, stopAsking, listAsks, summarize, markRead, unreadCount } from './src/feedback.js';
import { authEnabled, checkAuthConfig, isAllowed, markSignup, openSignup, requireLogin, signedIn, startSession, endSession, oauthState, checkOAuthState } from './src/auth.js';

const PORT = gmail.PORT;
// On Render (or any host) listen on all interfaces; locally, only on this machine.
const HOST = process.env.HOST || (process.env.RENDER ? '0.0.0.0' : '127.0.0.1');
const SYNC_MINUTES = Number(process.env.SYNC_INTERVAL_MINUTES || 5);
const GHOST_DAYS = Number(process.env.GHOST_AFTER_DAYS || 21);
const CRON_SECRET = process.env.CRON_SECRET || '';
// `npm run demo`: sample data in memory, no Gmail, no sign-in.
const DEMO = process.argv.includes('--demo');
const STARTED_AT = new Date().toISOString();
let lastCronAt = null;    // when the external pinger last called
let lastSyncPassAt = null; // when everyone's syncs last finished

const app = express();
app.set('trust proxy', 1); // Render terminates HTTPS in front of the app
// A pasted resume can be up to 40,000 characters, more than the default 100kb allows once
// it's JSON with escapes.
app.use(express.json({ limit: '200kb' }));
// Express 5 leaves req.body undefined when nothing (or no JSON) was sent; routes read
// fields from it, so an empty object instead of a crash. Upload routes still get their file.
app.use((req, res, next) => { req.body ??= {}; next(); });

// --- public routes (no sign-in needed) ---------------------------------------
// Render restarts the app when /healthz fails, which can't fix a database that's down and
// would lose changes still waiting to be written. So it only says the app is running, and
// which commit (null off Render); /healthz/ready says whether storage answers too.
app.get('/healthz', (req, res) => res.json({ ok: true, version: process.env.RENDER_GIT_COMMIT || null }));
const storageReady = readiness(pingStorage);
app.get('/healthz/ready', async (req, res) => {
  const ok = await storageReady();
  res.status(ok ? 200 : 503).json({ ok });
});

// A page that words sign-up for how it works here: open, or by invite (see markSignup).
const signupPage = file => (req, res) => res.type('html').send(markSignup(fs.readFileSync(path.resolve(file), 'utf8')));

// Landing page (/welcome), privacy policy (/privacy) and terms (/terms). Public so
// visitors and Google's OAuth review can read them without signing in.
app.get(['/welcome', '/welcome.html'], signupPage('public-site/welcome.html'));
app.use(express.static('public-site', { extensions: ['html'], index: false }));

// "Request an invite" on the landing page. Public, so: a hidden field bots fill in, a
// few tries per visitor an hour, and plain-word errors. The visitor's IP is only used
// for that limit, in memory; it isn't stored.
app.post('/api/access-requests', async (req, res) => {
  const { name, email, stage, note, website } = req.body || {};
  if (website) return res.json({ ok: true }); // the trap field: quietly ignore
  if (tooMany(req.ip)) return res.status(429).json({ error: "That's a lot of requests. Try again in an hour" });
  const { request, error, repeat } = await addRequest({ name, email, stage, note });
  if (error) return res.status(400).json({ error });
  console.log(`[access] ${repeat ? 'updated' : 'new'} invite request`);
  tellOwner();
  res.json({ ok: true, repeat: Boolean(repeat), email: request.email });
});

const loginPage = signupPage('public-login/login.html');
app.get('/login', (req, res, next) => {
  if (!authEnabled) return res.redirect('/');
  loginPage(req, res, next);
});

app.get('/logout', (req, res) => {
  endSession(res);
  res.redirect(authEnabled ? '/login' : '/');
});

// Sign in with Google; ?gmail=1 also asks for read-only Gmail access (connecting or
// reconnecting Gmail). Someone new is sent on to the Gmail screen after signing in.
app.get('/auth/google', (req, res) => {
  if (!gmail.gmailConfigured()) {
    return res.status(500).send('Google sign-in is not configured: set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET (see docs/DEPLOY.md).');
  }
  const withGmail = req.query.gmail === '1' || !authEnabled;
  res.redirect(gmail.authUrl({ withGmail, state: oauthState(res, withGmail ? 'gmail' : 'login') }));
});

app.get('/oauth2callback', async (req, res) => {
  // Only a sign-in this browser started (see oauthState). A reload of this page comes here
  // too, its cookie already used: if that first try signed them in, carry on as before.
  const mode = checkOAuthState(req, res, req.query.state);
  if (!mode) {
    if (signedIn(req)) return res.redirect('/');
    recordError('sign-in', "A sign-in came back that this browser didn't start (an old or shared link), so it was refused", { level: 'warning' });
    return res.redirect(authEnabled ? '/login?error=failed' : '/');
  }
  try {
    if (req.query.error) {
      // Said no to Gmail access after signing in: carry on without Gmail.
      if (mode === 'gmail') return res.redirect('/');
      throw new Error(String(req.query.error));
    }
    const { sub, email, tokens, grantedGmail } = await gmail.handleCallback(String(req.query.code));
    if (authEnabled && !isAllowed(email)) {
      console.warn(`[auth] sign-in refused for ${email}`);
      recordError('sign-in', 'Sign-in refused: not on ALLOWED_EMAIL', { level: 'warning' });
      return res.redirect('/login?error=denied');
    }
    const user = live(await getUser(authEnabled ? sub : LOCAL_ID, email));
    const firstConnect = !user.mailbox.connected();
    if (grantedGmail) await user.mailbox.saveTokens(tokens);
    if (authEnabled) startSession(res, { sub, email });
    if (user.isNew && !user.mailbox.connected() && mode !== 'gmail') {
      user.isNew = false;
      return res.redirect('/auth/google?gmail=1');
    }
    res.redirect('/');
    if (firstConnect && user.mailbox.connected()) runSync(user);
  } catch (err) {
    // Google's sign-in code works once. Reloading this page, or coming Back to it, sends
    // it again and Google answers invalid_grant. If that first try signed them in, there's
    // nothing wrong: carry on to the dashboard. If not, they just need to sign in again.
    if (gmail.isInvalidGrant(err)) {
      if (signedIn(req)) return res.redirect('/');
      recordError('sign-in', 'A sign-in link was used a second time (a reload or Back), so Google refused it', { level: 'warning' });
      return res.redirect(authEnabled ? '/login?error=failed' : '/');
    }
    console.error(`[auth] sign-in failed: ${err.message}`);
    recordError('sign-in', err);
    res.redirect(authEnabled ? '/login?error=failed' : '/');
  }
});

// For an external pinger (e.g. cron-job.org every 10 minutes): syncs everyone's Gmail
// and keeps a free Render service awake. Protected by CRON_SECRET instead of a login.
// The server already syncs every SYNC_MINUTES while awake, so a ping soon after a round
// only keeps it awake: another round straight away would double the calls to Gmail and
// the database for nothing.
app.all('/api/cron/sync', (req, res) => {
  const key = String(req.query.key || req.get('x-cron-key') || '');
  const ok = CRON_SECRET.length >= 16 && key.length === CRON_SECRET.length &&
    crypto.timingSafeEqual(Buffer.from(key), Buffer.from(CRON_SECRET));
  if (!ok) return res.status(401).json({ error: 'Bad or missing key' });
  lastCronAt = new Date().toISOString();
  const recent = lastSyncPassAt && Date.now() - Date.parse(lastSyncPassAt) < (SYNC_MINUTES * 60_000) / 2;
  res.status(202).json({ started: !recent }); // reply right away; pingers time out quickly
  if (!recent) runSyncAll();
});

// Someone's calendar feed (Settings → Calendar), for Google Calendar or any calendar app
// to fetch on its own. Calendar apps can't sign in, so the long random token in the
// address is the key; resetting it in Settings stops the old one.
app.get('/cal/:file', async (req, res) => {
  const token = req.params.file.replace(/\.ics$/, '');
  const userId = looksLikeFeedToken(token) && await getKv(`calfeed_${token}`);
  if (!userId) return res.status(404).send('This calendar link was turned off or reset. Get the current one from Settings in nuj.');
  const user = await getUser(userId);
  const feed = user.store.db.calendarFeed;
  if (feed?.token !== token) return res.status(404).send('This calendar link was reset. Get the current one from Settings in nuj.');
  res.set({ 'Content-Type': 'text/calendar; charset=utf-8', 'Cache-Control': 'private, no-cache' });
  res.send(buildIcs(user.store.applications, { timeZone: feed.timeZone, link: `${req.protocol}://${req.get('host')}/#/calendar` }));
});

// --- everything below requires sign-in -----------------------------------------
app.use(requireLogin);
// Resumes, facts and reviews are never kept by a browser or anything on the way to it, so the
// next person at a shared computer can't find them. (A version's own PDF may be, but only
// shows after asking the server again.)
app.use(['/api/resume', '/api/tailored', '/api/facts', '/api/insights'], (req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
});
app.use(express.static('public'));
app.use('/vendor/d3', express.static(path.resolve('node_modules/d3/dist')));
app.use('/vendor/d3-sankey', express.static(path.resolve('node_modules/d3-sankey/dist')));
// PDF.js, for showing an uploaded resume as its real pages (loaded only on that page).
app.use('/vendor/pdfjs', express.static(path.resolve('node_modules/pdfjs-dist/build')));

// Every API call works on the signed-in person's own data (req.account) and nobody else's.
app.use('/api', async (req, res, next) => {
  try {
    const id = req.user?.id ?? (DEMO ? DEMO_ID : LOCAL_ID);
    req.account = live(await getUser(id, req.user?.email ?? null));
    req.account.lastUsedAt = Date.now(); // see releaseIdle
    noteSeen(req.account);
    next();
  } catch (err) {
    next(err);
  }
});

// --- live updates (Server-Sent Events), per person ------------------------------
const clients = new Map(); // user id -> Set of open responses
// `what`: 'update' when the tracker changed (or anything else might have), 'tailored' when only
// tailored resumes or My facts did, which the rest of the dashboard doesn't show.
function broadcast(userId, what = 'update') {
  for (const res of clients.get(userId) || []) res.write(`data: ${what}\n\n`);
}
// Sync progress reaches that person's open tabs, at most every PROGRESS_MS: each message
// makes every open tab fetch the whole tracker again, which is a lot during a big sync.
// The last one in a burst still goes out, so the page never stops short of the real count.
const PROGRESS_MS = 1500;
function live(user) {
  if (!user.mailbox.onProgress?.throttled) {
    let last = 0, timer = null;
    const send = () => { last = Date.now(); timer = null; broadcast(user.id); };
    user.mailbox.onProgress = () => {
      if (timer) return;
      const wait = PROGRESS_MS - (Date.now() - last);
      if (wait <= 0) send();
      else timer = setTimeout(send, wait);
    };
    user.mailbox.onProgress.throttled = true;
  }
  return user;
}
// A fingerprint of the dashboard's own files, sent first on every live-update stream. A tab
// opened before a deploy compares it when it reconnects: different files mean it's running
// old code against a new server, so it asks to reload instead of drawing new data with old
// code (an old Resume page once crashed reading fields the server had stopped sending).
// Worked out from the files, not the start time, so a restart with no change doesn't count.
function dashboardBuild(dir = 'public') {
  const hash = crypto.createHash('sha1');
  const walk = d => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(js|css|html)$/.test(entry.name)) hash.update(entry.name).update(fs.readFileSync(full));
    }
  };
  walk(dir);
  return hash.digest('hex').slice(0, 12);
}
const BUILD = dashboardBuild();

app.get('/api/events', (req, res) => {
  const id = req.account.id;
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.flushHeaders();
  res.write(`event: build\ndata: ${BUILD}\n\n`);
  if (!clients.has(id)) clients.set(id, new Set());
  clients.get(id).add(res);
  if (canSeeReports(req.account)) ownerClients.add(res);
  // Comment pings keep proxies (like Render's) from closing an idle stream.
  const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
  req.on('close', () => {
    clearInterval(ping);
    clients.get(id)?.delete(res);
    if (!clients.get(id)?.size) clients.delete(id);
    ownerClients.delete(res);
  });
});

// The owner reads everyone's problem reports (in demo mode, whoever is looking).
const canSeeReports = user => user.owner || DEMO;
const ownerClients = new Set();
const tellOwner = () => { for (const res of ownerClients) res.write('data: reports\n\n'); };

// --- state ----------------------------------------------------------------
app.get('/api/state', async (req, res) => {
  const user = req.account;
  const reports = canSeeReports(user) ? { open: await openCount(), requests: await pendingCount(), errors: await openErrorCount(), feedback: await unreadCount() } : null;
  const db = user.store.db;
  const versions = await listVersions(user.id);
  // Companies with no logo yet get their site looked up by name in the background; open
  // pages fetch the tracker again when one turns up. Not for the demo's made-up companies.
  if (!DEMO) {
    const userId = user.id;
    // Only what the lookup needs, so the tracker itself isn't held while it runs.
    const companies = db.applications.map(a => ({ company: a.company, url: a.url, events: a.events.map(e => ({ from: e.from, manual: e.manual })) }));
    findSites(companies).then(found => found && broadcast(userId))
      .catch(err => recordError('logos', err, { userId, level: 'warning' }));
  }
  res.json({
    applications: db.applications.map(a => ({
      ...a,
      path: stagePath(a, { ghostDays: GHOST_DAYS }),
      // The resume version it was sent with (see versionFor), for its panel.
      resumeVersion: versionFor(a, versions, db.timeZone)?.id ?? null,
      // How far a re-scan of just this application's emails has got, while one runs.
      rescanProgress: user.mailbox.appProgress?.get(a.id) ?? null,
      // The company's site, for its logo (see src/logos.js); none once we know it has no icon.
      logo: (site => site && !knownMissing(site) ? site : null)(logoDomain(a)),
      // The sender domain you could block from each email (none for Gmail, hiring software...).
      events: a.events.map(e => e.from && canBlockDomain(senderDomain(e.from)) ? { ...e, blockable: senderDomain(e.from) } : e),
    })),
    blockedSenders: Object.keys(db.blockedSenders || {}).sort(),
    gmail: DEMO ? demoGmailState(db) : {
      configured: gmail.gmailConfigured(),
      connected: user.mailbox.connected(),
      lastSync: user.mailbox.lastChecked(),
      lastSyncError: db.lastSyncError,
      syncMinutes: SYNC_MINUTES,
      initialDays: gmail.INITIAL_DAYS,
      classifier: classifierName(user.groq()),
      progress: user.mailbox.progress && { ...user.mailbox.progress, secondsLeft: user.mailbox.scanSecondsLeft() },
      // Emails the rules filed because Groq had no room, which the AI is still to read.
      waitingForAi: user.mailbox.waitingForAi(),
    },
    groq: DEMO ? null : user.groqInfo(),
    // Gmail is connected but nothing has been read yet: ask how to sort first.
    needsSetup: !DEMO && user.mailbox.connected() && user.needsSetup(),
    whatsNew: whatsNewFor(user),
    // Questions the owner asked this person, shown the next time they open nuj.
    feedback: await feedbackFor(user),
    user: authEnabled ? user.email : null,
    reports,
    demo: DEMO,
    ghostDays: GHOST_DAYS,
    calendarFeed: db.calendarFeed ? { url: feedUrl(req, db.calendarFeed.token) } : null,
    // Your time zone as nuj last heard it from your browser (see PUT /api/time-zone).
    timeZone: db.timeZone ?? null,
    resumes: versions.map(({ id, name, usedFrom }) => ({ id, name, usedFrom })),
    ai: aiStatus(user, { demo: DEMO }),
  });
});

// The latest release notes, for someone who used nuj before this update and hasn't seen
// them. Only reads: someone new is marked as having seen them when their account loads
// (see noteReleaseForNewcomer in src/users.js), so loading the page never writes.
function whatsNewFor(user) {
  const db = user.store.db;
  if (DEMO || db.seenRelease === LATEST_RELEASE.id) return null;
  // Tell people whose emails are re-read with the new sorting (see rescanEveryoneOnce).
  const rescanned = db.rescanned === RESCAN_ID;
  const rereading = LATEST_RELEASE.rescan && (rescanned || (!user.owner && user.mailbox.connected()));
  const items = LATEST_RELEASE.items.filter(i => i.needs !== 'ai' || AI_KEY);
  if (!items.length) return null; // nothing in it for a server without the AI
  return {
    ...LATEST_RELEASE,
    items,
    rescan: rereading
      ? (rescanned ? 'Your application emails have been read again with the new sorting.' : "Your application emails are being read again with the new sorting; you'll see the progress on your dashboard.")
        + ' Your notes, deadlines, status changes and fixes are kept.'
      : null,
  };
}

async function feedbackFor(user) {
  const a = await pendingFor(user.id);
  return a ? { id: a.id } : null;
}
app.post('/api/feedback/:id', async (req, res) => {
  const { enjoying, rating, sorting = null, comment = '' } = req.body || {};
  const r = await answer(req.params.id, { userId: req.account.id, email: req.account.email, enjoying, rating, sorting, comment });
  if (r.error) return res.status(400).json({ error: r.error });
  tellOwner();
  res.json({ ok: true });
});
app.post('/api/feedback/:id/skip', async (req, res) => {
  if (await skip(req.params.id, req.account.id)) tellOwner();
  res.json({ ok: true });
});

app.post('/api/whats-new/seen', (req, res) => {
  req.account.store.db.seenRelease = LATEST_RELEASE.id;
  req.account.store.save();
  res.json({ ok: true });
});

// Your time zone, from your browser: deadlines in emails ("by Oct 9 at 11:59 PM") are read
// as times where you are, not where the server is. Emails already read keep their deadline.
app.put('/api/time-zone', (req, res) => {
  const timeZone = req.body?.timeZone;
  if (!validTimeZone(timeZone)) return res.status(400).json({ error: "That isn't a time zone nuj knows" });
  if (req.account.store.db.timeZone !== timeZone) {
    req.account.store.db.timeZone = timeZone;
    req.account.store.save();
  }
  res.json({ timeZone });
});

// --- calendar feed ----------------------------------------------------------
const feedUrl = (req, token) => `${req.protocol}://${req.get('host')}/cal/${token}.ics`;

// Make (or reset) your calendar feed's address. The time zone is yours, so a deadline
// at the end of your day shows as an all-day event on the right date.
app.post('/api/calendar-feed', async (req, res) => {
  const db = req.account.store.db;
  const timeZone = validTimeZone(req.body?.timeZone) ? req.body.timeZone : 'UTC';
  if (db.calendarFeed) await deleteKv(`calfeed_${db.calendarFeed.token}`);
  const token = newFeedToken();
  await setKv(`calfeed_${token}`, req.account.id);
  db.calendarFeed = { token, timeZone, createdAt: new Date().toISOString() };
  changed(req.account);
  res.json({ url: feedUrl(req, token) });
});

app.delete('/api/calendar-feed', async (req, res) => {
  const db = req.account.store.db;
  if (db.calendarFeed) await deleteKv(`calfeed_${db.calendarFeed.token}`);
  db.calendarFeed = null;
  changed(req.account);
  res.json({ ok: true });
});

function demoGmailState(db) {
  return { configured: true, connected: true, lastSync: db.lastSync, lastSyncError: null, syncMinutes: SYNC_MINUTES, classifier: 'demo data', progress: null };
}

// Save this person's tracker and tell their open tabs.
function changed(user) {
  user.store.save();
  broadcast(user.id);
}

// --- applications CRUD ----------------------------------------------------
function addManualStatus(a, stage) {
  if (!isStage(stage) || stage === a.status) return;
  a.events.push({ id: newId(), date: new Date().toISOString(), stage, manual: true, subject: 'Status changed manually' });
}

app.post('/api/applications', (req, res) => {
  const { fields, error } = textFields(req.body, ['company', 'role', 'jobId', 'url', 'notes'], { required: ['company'] });
  if (error) return res.status(400).json({ error });
  const status = req.body.status ?? 'applied';
  if (!isStage(status)) return res.status(400).json({ error: 'Unknown status' });
  const a = req.account.store.createApplication(fields);
  a.events.push({ id: newId(), date: new Date().toISOString(), stage: 'applied', manual: true, subject: 'Added manually' });
  if (status !== 'applied') addManualStatus(a, status);
  refresh(a);
  changed(req.account);
  res.json(a);
});

const MAX_POSTING = 20_000;

app.patch('/api/applications/:id', async (req, res) => {
  const a = req.account.store.applications.find(x => x.id === req.params.id);
  if (!a) return res.status(404).json({ error: 'Not found' });
  // The resume it was sent with ("" goes back to working it out from the dates) and a
  // job description you pasted, both for Resume insights. Checked before anything changes.
  const { resumeId, posting } = req.body;
  if (typeof resumeId === 'string' && resumeId && !(await listVersions(req.account.id)).some(v => v.id === resumeId)) {
    return res.status(400).json({ error: 'That resume version was deleted' });
  }
  if (typeof posting === 'string' && cleanText(posting).length > MAX_POSTING) {
    return res.status(400).json({ error: `That job description is very long. Keep it under ${MAX_POSTING.toLocaleString('en-US')} characters` });
  }
  const { fields, error } = textFields(req.body, ['company', 'role', 'jobId', 'url', 'notes']);
  if (error) return res.status(400).json({ error });
  if (fields.company === '') return res.status(400).json({ error: "The company name can't be empty" });
  if (req.body.status !== undefined && !isStage(req.body.status)) return res.status(400).json({ error: 'Unknown status' });
  if (req.body.deadline !== undefined && typeof req.body.deadline !== 'string') return res.status(400).json({ error: 'Not a valid deadline' });
  if (typeof req.body.deadline === 'string' && req.body.deadline && !typedDeadline(req.body.deadline, req.account.store.db.timeZone)) {
    return res.status(400).json({ error: 'Give the deadline a date' });
  }
  const interviewAt = typeof req.body.interviewAt === 'string' ? typedInterview(req.body.interviewAt) : undefined;
  if (req.body.interviewAt && !interviewAt) return res.status(400).json({ error: 'Give the interview a date and a time' });
  // A Check fit answer was about the old job description or resume, so it goes.
  if (typeof resumeId === 'string' && (resumeId || null) !== (a.resumeId ?? null)) delete a.fit;
  if (typeof posting === 'string' && cleanText(posting) !== (a.posting ?? '')) delete a.fit;
  if (typeof resumeId === 'string') a.resumeId = resumeId || null;
  if (typeof posting === 'string') a.posting = cleanText(posting);
  if (fields.company && fields.company !== a.company) {
    a.aliases = [...new Set([...(a.aliases || []), a.company])];
    a.renamed = true;
  }
  for (const [key, value] of Object.entries(fields)) {
    // Remember hand-corrected role/ID so a re-scan doesn't overwrite them.
    if ((key === 'role' || key === 'jobId') && value !== (a[key] || '')) a.edited = { ...a.edited, [key]: true };
    a[key] = value;
  }
  if (req.body.status) {
    // Changing what an email set counts as a correction to the sorting.
    if (a.source === 'gmail' && isStage(req.body.status) && req.body.status !== a.status) req.account.store.noteCorrection('statusChanged');
    addManualStatus(a, req.body.status);
  }
  // Deadline: a date and time (or "YYYY-MM-DD" for the end of that day) sets your own;
  // "" or done=true clears the current one.
  if (typeof req.body.deadline === 'string') {
    const typed = typedDeadline(req.body.deadline, req.account.store.db.timeZone);
    if (typed) {
      a.manualDeadline = typed;
      a.deadlineDone = null;
    } else {
      a.deadlineDone = a.deadline;
      a.manualDeadline = null;
    }
  }
  if (req.body.deadlineDone === true) {
    a.deadlineDone = a.deadline;
    a.manualDeadline = null;
  }
  if (req.body.deadlineDone === false) a.deadlineDone = null; // undo "done" on an email's deadline
  // Interview: a date and time sets it; "" clears it.
  if (interviewAt !== undefined) a.manualInterview = { at: interviewAt, on: new Date().toISOString() };
  refresh(a);
  changed(req.account);
  res.json(a);
});

// Remove a status change you made by hand, so the emails decide the status again.
// Emails can't be removed this way ("Filed correctly?" moves or removes them instead).
app.delete('/api/applications/:id/events/:eventId', (req, res) => {
  const a = req.account.store.applications.find(x => x.id === req.params.id);
  if (!a) return res.status(404).json({ error: 'Not found' });
  const e = a.events.find(x => x.id === req.params.eventId);
  if (!e) return res.status(404).json({ error: 'That timeline entry is already gone' });
  if (!e.manual) return res.status(400).json({ error: 'Only changes you made can be removed' });
  if (a.events.length === 1) return res.status(400).json({ error: "An application needs at least one entry. Delete the application instead" });
  a.events = a.events.filter(x => x !== e);
  refresh(a);
  changed(req.account);
  res.json({ app: a, removed: e });
});

// Put back a change removed above (Undo).
app.post('/api/applications/:id/events', (req, res) => {
  const a = req.account.store.applications.find(x => x.id === req.params.id);
  if (!a) return res.status(404).json({ error: 'Not found' });
  const { id, date, stage, subject } = req.body || {};
  if (!isStage(stage) || Number.isNaN(Date.parse(date))) return res.status(400).json({ error: 'Not a valid timeline entry' });
  if (!a.events.some(x => x.id === id)) {
    a.events.push({ id: typeof id === 'string' && id ? id : newId(), date: new Date(date).toISOString(), stage, manual: true, subject: String(subject || 'Status changed manually') });
  }
  refresh(a);
  changed(req.account);
  res.json({ app: a });
});

// Confirm or correct which application an email belongs to (see Store#reassignEmail).
app.post('/api/emails/:eventId/assign', (req, res) => {
  const store = req.account.store;
  const body = req.body || {};
  // Moving or removing an email can be undone; confirming it needs no undo.
  const from = store.applications.find(a => a.events.some(e => e.id === req.params.eventId));
  const undo = body.action !== 'confirm' && from ? store.checkpoint([from.id, body.to].filter(Boolean)) : null;
  const { app: a, error, status } = store.reassignEmail(req.params.eventId, body);
  if (error) return res.status(status).json({ error });
  if (undo && body.action === 'new' && a) store.undoAlsoRemoves(undo, a.id);
  changed(req.account);
  res.json({ app: a, undo });
});

// Put things back as they were before a delete, move or ignore (the Undo in the page's message).
app.post('/api/undo/:token', (req, res) => {
  if (!req.account.store.undo(req.params.token)) return res.status(410).json({ error: 'Too late to undo that' });
  changed(req.account);
  res.json({ ok: true });
});

// Never read a sender again ("Ignore everything from simplebills.com"), and undo that.
app.post('/api/blocked-senders', (req, res) => {
  const domain = String(req.body?.domain || '').trim().toLowerCase();
  if (!canBlockDomain(domain)) return res.status(400).json({ error: "That sender can't be blocked: it's a shared email service or hiring software" });
  const store = req.account.store;
  const touched = store.applications.filter(a => a.events.some(e => e.from && senderDomain(e.from) === domain)).map(a => a.id);
  const undo = store.checkpoint(touched, { blockedSender: domain });
  const removed = store.blockSender(domain);
  changed(req.account);
  res.json({ domain, removed, undo });
});
app.delete('/api/blocked-senders/:domain', (req, res) => {
  req.account.store.unblockSender(String(req.params.domain).toLowerCase());
  changed(req.account);
  res.json({ ok: true });
});

// Excel export of the given applications (in the order shown), or all of them.
app.post('/api/export', async (req, res) => {
  const all = req.account.store.applications;
  const ids = Array.isArray(req.body.ids) ? req.body.ids : null;
  const byId = new Map(all.map(a => [a.id, a]));
  const apps = ids ? ids.map(id => byId.get(id)).filter(Boolean) : all;
  const buffer = await buildWorkbook(apps);
  const name = String(req.body.filename || 'job-applications').replace(/[^\w .-]/g, '') || 'job-applications';
  res.set({
    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition': `attachment; filename="${name}.xlsx"`,
  });
  res.send(Buffer.from(buffer));
});

// Several applications at once, from the table's selection: give them all one status, or
// delete them. One checkpoint covers the lot, so a single Undo puts every one back.
app.post('/api/applications/bulk', (req, res) => {
  const store = req.account.store;
  const { action, status } = req.body || {};
  const ids = Array.isArray(req.body?.ids) ? [...new Set(req.body.ids.filter(id => typeof id === 'string'))] : [];
  const apps = ids.map(id => store.applications.find(a => a.id === id)).filter(Boolean);
  if (!apps.length) return res.status(400).json({ error: 'Nothing selected' });
  if (action !== 'status' && action !== 'delete') return res.status(400).json({ error: 'Unknown action' });
  if (action === 'status' && !isStage(status)) return res.status(400).json({ error: 'Unknown status' });
  const undo = store.checkpoint(apps.map(a => a.id));
  for (const a of apps) {
    if (action === 'delete') {
      if (a.source === 'gmail') store.noteCorrection('deleted');
      store.deleteApplication(a.id);
    } else {
      if (a.source === 'gmail' && status !== a.status) store.noteCorrection('statusChanged');
      const before = a.events.length;
      addManualStatus(a, status);
      if (a.events.length > before) store.undoAlsoDrops(undo, [a.events.at(-1).id]);
      refresh(a);
    }
  }
  changed(req.account);
  res.json({ ok: true, count: apps.length, undo });
});

// Merge applications that are really one into `keep` (see Store#mergeApplications), with Undo.
app.post('/api/applications/merge', (req, res) => {
  const store = req.account.store;
  const ids = Array.isArray(req.body?.ids) ? [...new Set(req.body.ids.filter(id => typeof id === 'string'))] : [];
  const keep = req.body?.keep;
  if (typeof keep !== 'string' || !ids.includes(keep)) return res.status(400).json({ error: 'Choose which application to keep' });
  const found = ids.filter(id => store.applications.some(a => a.id === id));
  if (found.length < 2) return res.status(400).json({ error: 'Choose at least two applications to merge' });
  const undo = store.checkpoint(found);
  const { app: a, merged, error, status } = store.mergeApplications(keep, found);
  if (error) {
    store.undoable.delete(undo);
    store.keepUndo();
    return res.status(status).json({ error });
  }
  changed(req.account);
  res.json({ app: a, count: merged + 1, undo });
});

app.delete('/api/applications/:id', (req, res) => {
  const store = req.account.store;
  const undo = store.checkpoint([req.params.id]);
  if (store.applications.find(x => x.id === req.params.id)?.source === 'gmail') store.noteCorrection('deleted');
  store.deleteApplication(req.params.id);
  changed(req.account);
  res.json({ ok: true, undo });
});

// --- resume insights --------------------------------------------------------
// Your resume versions (their text, and a PDF to show the pages) and the AI's review of
// them. nuj itself doesn't grade the resume or read its skills: the AI does all of that,
// told only the resume, how applications went and the job descriptions you pasted.
// Changes tell your open tabs, like any other.
const UPLOAD_LIMIT = '5mb';

// The versions, the numbers behind them, and what the AI would be told for a review (with
// a fingerprint of it, so asking again when nothing changed doesn't use a run). An open
// Resume page asks again on every live update (every 1.5 seconds during a sync), so the
// answer is kept until the tracker or the versions change, or the hour turns
// (applications go quiet with time).
const pictures = new WeakMap(); // store -> { key, versions, picture }
async function resumePicture(user) {
  const versions = await listVersions(user.id);
  const timeZone = user.store.db.timeZone;
  const key = `${user.store.revision}|${Math.floor(Date.now() / 3_600_000)}|${timeZone}`;
  const kept = pictures.get(user.store);
  if (kept?.key === key && kept.versions === versions && kept.apps === user.store.applications) return kept.picture;
  const apps = user.store.applications.map(a => ({ ...a, path: stagePath(a, { ghostDays: GHOST_DAYS }) }));
  const insights = computeInsights(apps, versions, { ghostDays: GHOST_DAYS, timeZone });
  const current = versions.find(v => v.id === insights.currentId);
  const input = current && reviewInput({
    resumeText: current.text, versionName: current.name, insights,
    apps: [...apps].sort((a, b) => b.appliedAt.localeCompare(a.appliedAt)).map(a => ({
      role: a.role || 'Not known', outcome: outcomeOf(a, { ghostDays: GHOST_DAYS }), version: versionFor(a, versions, timeZone).name,
      posting: a.posting || '',
    })),
  });
  const picture = { versions, insights, current, input, inputHash: input ? hashOf(input) : null };
  pictures.set(user.store, { key, versions, apps: user.store.applications, picture });
  return picture;
}

// One version laid out for the preview. The only highlights are the bullets the AI's
// review is about, which the page adds itself. `pdfEdits`: lines changed by rewrites you
// accepted since its PDF was saved, with the words the PDF still shows there, so the page
// can draw the new ones over them.
const previewOf = version => ({
  versionId: version.id, name: version.name, lines: layoutLines(version.text),
  pdfEdits: version.pdf ? pdfLineChanges(version) : [],
});

// What the page needs from the numbers: how many applications there are, which version is
// current, and which applications went out with each version (for "Show applications").
// The rest is only for the AI (see resumePicture).
const pageInsights = insights => ({
  total: insights.total,
  currentId: insights.currentId,
  byVersion: insights.byVersion.map(({ key, total, ids }) => ({ key, total, ids })),
});

// The saved review, with each graded bullet found in the version it was written for (they
// move if you edit the text; one whose line is gone, say after "Use this", has no line).
function placedReview(saved, versions, inputHash) {
  if (!saved) return null;
  const text = versions.find(v => v.id === saved.versionId)?.text ?? '';
  const { inputHash: _, ...review } = saved;
  return {
    ...review,
    upToDate: saved.inputHash === inputHash,
    bullets: saved.bullets.map(b => ({ ...b, at: findLine(text, b.line) })),
  };
}

app.get('/api/resume', async (req, res) => {
  const { versions, insights, current, inputHash } = await resumePicture(req.account);
  res.json({
    versions: versions.map(versionMeta),
    insights: pageInsights(insights),
    limits: { versions: MAX_VERSIONS, text: MAX_TEXT },
    ai: aiStatus(req.account, { demo: DEMO }),
    // upToDate: nothing the review was based on has changed since.
    review: placedReview(req.account.store.db.insights?.review, versions, inputHash),
    preview: current ? previewOf(current) : null,
    // Tailored resumes, My facts, and what's on the resume they can be about.
    tailor: await tailorPage(req.account, current),
    // Building resumes in LaTeX: which service compiles them, and whether you've allowed it.
    latex: { service: COMPILE_SERVICE, consent: Boolean(req.account.store.db.latexConsent) },
  });
});

// One version with its text; ?preview=1 lays it out for the preview instead.
app.get('/api/resume/:id', async (req, res) => {
  const version = (await listVersions(req.account.id)).find(v => v.id === req.params.id);
  if (!version) return res.status(404).json({ error: 'That version was deleted' });
  res.json(req.query.preview ? previewOf(version) : version);
});

// Read the text out of a PDF or Word file, for you to check before saving. The file
// itself is never stored.
app.post('/api/resume/extract', express.raw({ type: () => true, limit: UPLOAD_LIMIT }), async (req, res) => {
  if (tooMany(`resume:${req.account.id}`, { max: 30 })) return res.status(429).json({ error: "That's a lot of uploads. Try again in an hour" });
  if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'Choose a file to upload' });
  const result = await extractText(req.body);
  if (result.error) return res.status(400).json({ error: result.error });
  res.json(result);
});

app.post('/api/resume', async (req, res) => {
  const { version, error } = await addVersion(req.account.id, req.body || {});
  if (error) return res.status(400).json({ error });
  broadcast(req.account.id);
  res.json(versionMeta(version));
});

app.patch('/api/resume/:id', async (req, res) => {
  const body = req.body || {};
  const existing = (await listVersions(req.account.id)).find(v => v.id === req.params.id);
  if (!existing) return res.status(404).json({ error: 'That version was deleted' });
  // A LaTeX version's text comes from its LaTeX, so it's the LaTeX that gets edited.
  if (typeof body.latex === 'string') {
    const blocked = latexBlocked(req.account);
    if (blocked) return res.status(blocked.status).json(blocked.body);
    const { name, usedFrom } = body;
    const pdf = await compileOrError(body.latex);
    if (pdf.error) return res.status(422).json(pdf);
    if (name !== undefined || usedFrom !== undefined) {
      const r = await updateVersion(req.account.id, req.params.id, { name, usedFrom });
      if (r.error) return res.status(r.status || 400).json({ error: r.error });
    }
    const saved = await saveLatex(req.account.id, req.params.id, { latex: body.latex, text: latexToText(body.latex), pdf: pdf.pdf });
    if (saved.error) return res.status(saved.status || 400).json({ error: saved.error });
    broadcast(req.account.id);
    return res.json(versionMeta(saved.version));
  }
  if (existing.latex && body.text !== undefined) return res.status(400).json({ error: 'This version is in LaTeX. Edit its LaTeX instead' });
  const { version, error, status } = await updateVersion(req.account.id, req.params.id, body);
  if (error) return res.status(status || 400).json({ error });
  broadcast(req.account.id);
  res.json(versionMeta(version));
});

// Deleting returns the version, so the page's Undo can add it back as it was (its PDF
// is kept until the Undo has passed).
app.delete('/api/resume/:id', async (req, res) => {
  const timeZone = req.account.store.db.timeZone;
  const before = await listVersions(req.account.id);
  const { removed, error, status } = await deleteVersion(req.account.id, req.params.id);
  if (error) return res.status(status || 400).json({ error });
  if (removed.pdf) dropPdfLater(req.account.id, removed.id);
  // Its applications now count toward another version: say which, so it's no surprise.
  const after = await listVersions(req.account.id);
  const moved = req.account.store.applications.filter(a => versionFor(a, before, timeZone)?.id === removed.id);
  const to = new Map();
  for (const a of moved) {
    const name = versionFor(a, after, timeZone)?.name;
    if (name) to.set(name, (to.get(name) ?? 0) + 1);
  }
  broadcast(req.account.id);
  res.json({ removed, moved: { count: moved.length, to: [...to].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null } });
});

// Put a suggested rewrite into the version's text, in place of the line it rewrites. The
// line keeps its bullet. Returns the text from before, for Undo.
app.post('/api/resume/:id/rewrite', async (req, res) => {
  const { from, to } = req.body || {};
  if (typeof from !== 'string' || typeof to !== 'string' || !to.trim() || to.length > 600 || /[\r\n]/.test(to)) {
    return res.status(400).json({ error: "That rewrite can't be used as it is. Copy it instead" });
  }
  // "[X%]" is a blank for the person to fill in: it must never reach a resume they send.
  if (PLACEHOLDER.test(to)) return res.status(400).json({ error: 'Fill in the [ ] with your real number first, or take it out' });
  const latexVersion = (await listVersions(req.account.id)).find(v => v.id === req.params.id && v.latex);
  if (latexVersion) {
    const blocked = latexBlocked(req.account);
    if (blocked) return res.status(blocked.status).json(blocked.body);
    const latex = replaceItem(latexVersion.latex, from, to.trim());
    if (!latex) return res.status(400).json({ error: "That line isn't in this version any more" });
    const pdf = await compileOrError(latex);
    if (pdf.error) return res.status(422).json(pdf);
    const saved = await saveLatex(req.account.id, latexVersion.id, { latex, text: latexToText(latex), pdf: pdf.pdf });
    if (saved.error) return res.status(saved.status || 400).json({ error: saved.error });
    broadcast(req.account.id);
    // Undo puts the LaTeX back (and compiles it again).
    return res.json({ version: versionMeta(saved.version), before: saved.before, kind: 'latex' });
  }
  const result = await editText(req.account.id, req.params.id, text => {
    const lines = text.split('\n');
    const i = findLine(text, from);
    if (i < 0) return { error: "That line isn't in this version any more" };
    // A bullet that wrapped in the PDF comes out as several lines; the rewrite is for all of
    // it, so they all go, and the PDF is told the whole old bullet (see lines.js).
    const bullet = lines[i].match(BULLET)?.[0] ?? '';
    const span = 1 + carryOnCount(lines, i);
    const was = lines.slice(i, i + span).map(bodyOf).join(' ');
    lines.splice(i, span, bullet + to.trim());
    return { text: lines.join('\n'), pdfEdit: { from: was, to: to.trim() } };
  });
  if (result.error) return res.status(result.status || 400).json({ error: result.error });
  broadcast(req.account.id);
  res.json({ version: versionMeta(result.version), before: result.before });
});

// --- resumes in LaTeX (Jake's Resume format; see latex.js and compile.js) ------------------
// The LaTeX is sent to an online compiler to make the PDF, so it's asked first, separately
// from OpenAI: someone can build in LaTeX without the AI.
app.post('/api/resume/latex-consent', (req, res) => {
  if (typeof req.body?.allow !== 'boolean') return res.status(400).json({ error: 'Choose whether nuj may send your resume' });
  const db = req.account.store.db;
  db.latexConsent = !req.body.allow ? null : { at: new Date().toISOString(), service: COMPILE_SERVICE };
  changed(req.account);
  res.json({ latex: { service: COMPILE_SERVICE, consent: Boolean(db.latexConsent) } });
});

function latexBlocked(user) {
  if (!user.store.db.latexConsent) return { status: 403, body: { error: `Allow nuj to send your resume's LaTeX to ${COMPILE_SERVICE} first`, needsLatexConsent: true } };
  if (tooMany(`latex:${user.id}`, { max: 60 })) return { status: 429, body: { error: "That's a lot of rebuilding. Try again in an hour" } };
  return null;
}

// The PDF, or { error, line } in plain words (LaTeX's own message for a mistake in the LaTeX).
async function compileOrError(latex) {
  try {
    return { pdf: await compileLatex(latex) };
  } catch (err) {
    if (err instanceof CompileError) return { error: err.message, line: err.line };
    throw err;
  }
}

// Rebuild a version in Jake's format, as a new version (the original stays as it was). The AI
// sorts the resume into sections when you've allowed it (and it doesn't send your name or
// contact details; nuj fills those in itself); otherwise nuj's own rules do.
app.post('/api/resume/:id/latex', async (req, res) => {
  const user = req.account;
  const blocked = latexBlocked(user);
  if (blocked) return res.status(blocked.status).json(blocked.body);
  const versions = await listVersions(user.id);
  const source = versions.find(v => v.id === req.params.id);
  if (!source) return res.status(404).json({ error: 'That version was deleted' });
  if (versions.length >= MAX_VERSIONS) return res.status(400).json({ error: `You can keep up to ${MAX_VERSIONS} versions. Delete one to make room for the LaTeX one` });
  const read = resumeFromLines(layoutLines(source.text));
  let resume = read;
  let by = 'rules';
  const ai = aiStatus(user, { demo: DEMO });
  if (ai.available && ai.consent && !DEMO) {
    const run = await reserveRun(user);
    if (!run.error) {
      try {
        const sections = await structureResume(source.text, { client: await aiClient(user) });
        if (sections) { resume = { ...read, sections: sections.sections }; by = 'ai'; } else await run.release();
      } catch {
        await run.release();
      }
    }
  }
  // The AI can take a minute: this yes may have been taken back meanwhile.
  const still = latexBlocked(user);
  if (still) return res.status(still.status).json(still.body);
  const latex = resumeToLatex(resume);
  const pdf = await compileOrError(latex);
  if (pdf.error) return res.status(502).json({ error: pdf.error });
  const name = `${source.name} (Jake's format)`.slice(0, 60);
  // Starts today: it's the resume you'll send from now on. The original keeps the
  // applications it went out with.
  const { version, error } = await addVersion(user.id, { name, text: latexToText(latex) });
  if (error) return res.status(400).json({ error });
  const saved = await saveLatex(user.id, version.id, { latex, text: latexToText(latex), pdf: pdf.pdf });
  if (saved.error) return res.status(saved.status || 400).json({ error: saved.error });
  broadcast(user.id);
  res.json({ version: versionMeta(saved.version), by });
});

// A new version from Jake's own example, to fill in, for someone with no resume yet.
app.post('/api/resume/latex-starter', async (req, res) => {
  const user = req.account;
  const blocked = latexBlocked(user);
  if (blocked) return res.status(blocked.status).json(blocked.body);
  if ((await listVersions(user.id)).length >= MAX_VERSIONS) return res.status(400).json({ error: `You can keep up to ${MAX_VERSIONS} versions. Delete one to add another` });
  const pdf = await compileOrError(STARTER);
  if (pdf.error) return res.status(502).json({ error: pdf.error });
  const { version, error } = await addVersion(user.id, { name: "Jake's Resume", text: latexToText(STARTER) });
  if (error) return res.status(400).json({ error });
  const saved = await saveLatex(user.id, version.id, { latex: STARTER, text: latexToText(STARTER), pdf: pdf.pdf });
  if (saved.error) return res.status(saved.status || 400).json({ error: saved.error });
  broadcast(user.id);
  res.json({ version: versionMeta(saved.version) });
});

// A company's logo, fetched once by the server for everyone (see src/logos.js). Only for a
// site one of your own applications points to, so this can't be used to fetch anything else.
app.get('/api/logo/:site', async (req, res) => {
  const site = String(req.params.site).toLowerCase();
  if (!req.account.store.db.applications.some(a => logoDomain(a) === site)) return res.status(404).end();
  try {
    const logo = await logoFor(site);
    // Browsers keep the answer, a missing logo included, so a redraw doesn't ask again.
    res.set({ 'Cache-Control': 'private, max-age=604800', 'X-Content-Type-Options': 'nosniff' });
    if (!logo) return res.status(404).end();
    res.type(logo.type).send(logo.data);
  } catch (err) {
    recordError('logos', err, { userId: req.account.id, level: 'warning' });
    res.status(502).end();
  }
});

// A version's PDF: shown on the page as its real pages. Only a PDF is kept.
app.get('/api/resume/:id/pdf', async (req, res) => {
  const pdf = await loadPdf(req.account.id, req.params.id);
  if (!pdf) return res.status(404).json({ error: 'This version has no PDF' });
  res.set({ 'Content-Type': 'application/pdf', 'Cache-Control': 'private, no-cache', 'Content-Disposition': 'inline' });
  res.send(pdf);
});

app.put('/api/resume/:id/pdf', express.raw({ type: () => true, limit: UPLOAD_LIMIT }), async (req, res) => {
  if (tooMany(`resume-pdf:${req.account.id}`, { max: 20 })) return res.status(429).json({ error: "That's a lot of uploads. Try again in an hour" });
  if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'Choose a PDF to upload' });
  const { version, error, status } = await savePdf(req.account.id, req.params.id, req.body);
  if (error) return res.status(status || 400).json({ error });
  broadcast(req.account.id);
  res.json(versionMeta(version));
});

// A copy of the PDF with the rewrites you accepted written into it: the old lines' text is
// taken out of the page and the new wording put in its place (see pdfedit.js). Where each
// line sits comes from the page, which already worked it out to draw the preview.
app.post('/api/resume/:id/pdf/edited', async (req, res) => {
  if (tooMany(`resume-pdf-edit:${req.account.id}`, { max: 30 })) return res.status(429).json({ error: "That's a lot of downloads. Try again in an hour" });
  const version = (await listVersions(req.account.id)).find(v => v.id === req.params.id);
  if (!version?.pdf) return res.status(404).json({ error: 'This version has no PDF' });
  const changes = pdfLineChanges(version);
  if (!changes.length) return res.status(400).json({ error: "You haven't changed any lines since this PDF was saved" });
  const share = n => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1.5;
  // The look of the old line's font, as the page read it: the copy is written in the closest
  // standard font. Anything unexpected is plain sans-serif.
  const styleOf = st => ({
    family: ['serif', 'sans-serif', 'monospace'].includes(st?.family) ? st.family : 'sans-serif',
    bold: st?.bold === true, italic: st?.italic === true,
  });
  const places = Array.isArray(req.body?.places) ? req.body.places : [];
  const edits = [];
  for (const c of changes) {
    const place = places.find(x => x?.at === c.at);
    const boxes = Array.isArray(place?.boxes) ? place.boxes.slice(0, 6) : [];
    if (!boxes.length || !boxes.every(b => Number.isInteger(b?.page) && b.page >= 0 && ['l', 't', 'w', 'h'].every(k => share(b[k])))) {
      return res.status(400).json({ error: "nuj couldn't find every changed line in this PDF, so it didn't write a copy. Upload the new PDF instead" });
    }
    edits.push({ right: share(place.right) ? place.right : 0, style: styleOf(place.style), from: c.from, to: version.text.split('\n')[c.at].replace(/^\s*(?:[•●▪◦‣■□*–-]|\d+[.)])\s+/, '').trim(), boxes });
  }
  const pdf = await loadPdf(req.account.id, version.id);
  if (!pdf) return res.status(404).json({ error: 'This version has no PDF' });
  try {
    const out = await writePdfEdits(pdf, edits);
    const name = `${version.name.replace(/[^\w .,()-]+/g, '').trim() || 'Resume'} (edited).pdf`;
    res.set({ 'Content-Type': 'application/pdf', 'Cache-Control': 'private, no-store', 'Content-Disposition': `attachment; filename="${name}"` });
    res.send(out);
  } catch (err) {
    if (!(err instanceof PdfEditError)) recordError('server', err, { userId: req.account.id, detail: 'Writing an edited PDF' });
    res.status(422).json({ error: err instanceof PdfEditError ? err.message : "nuj couldn't write the edited PDF. Upload the new PDF instead" });
  }
});

app.delete('/api/resume/:id/pdf', async (req, res) => {
  await removePdf(req.account.id, req.params.id);
  broadcast(req.account.id);
  res.json({ ok: true });
});

// --- AI for resume insights (src/ai.js) -------------------------------------------
// Uses the server's OpenAI key, with a daily limit for everyone but the owner. Nothing is
// sent until you've allowed it once.
app.post('/api/insights/consent', (req, res) => {
  // Only a plain yes is a yes: a request that got garbled on the way isn't one.
  if (typeof req.body?.allow !== 'boolean') return res.status(400).json({ error: 'Choose whether nuj may send your resume' });
  const db = req.account.store.db;
  db.insights ??= {};
  db.insights.consent = !req.body.allow ? null : { at: new Date().toISOString(), version: CONSENT_VERSION };
  changed(req.account);
  res.json({ ai: aiStatus(req.account, { demo: DEMO }) });
});

// For this person's requests to OpenAI: stops the moment they take back their yes.
const aiClient = user => clientFor(() => aiStatus(user, { demo: DEMO }).consent);

// Checks shared by both AI actions. Returns an error to send, or null.
function aiBlocked(user) {
  const ai = aiStatus(user, { demo: DEMO });
  if (!ai.available) return { status: 400, body: { error: "AI reviews aren't set up on this server" } };
  if (!ai.consent) return { status: 403, body: { error: 'Allow nuj to send your resume to OpenAI first', needsConsent: true } };
  return null;
}

// Grade the current resume. Asking again when nothing it rests on has changed gives back
// the review you have, without using a run.
app.post('/api/insights/review', async (req, res) => {
  const user = req.account;
  const blocked = aiBlocked(user);
  if (blocked) return res.status(blocked.status).json(blocked.body);
  const { input, inputHash, current } = await resumePicture(user);
  if (!input) return res.status(400).json({ error: 'Add your resume first' });
  const db = user.store.db;
  if (db.insights.review?.inputHash === inputHash) return res.json({ cached: true, ai: aiStatus(user, { demo: DEMO }) });
  const run = await reserveRun(user);
  if (run.error) return res.status(run.status).json({ error: run.error, ai: aiStatus(user, { demo: DEMO }) });
  let review;
  try {
    review = DEMO ? demoReview(input) : await writeReview(input, { client: await aiClient(user) });
    if (!review) throw new Error("The AI's review didn't come back complete. Try again later");
  } catch (err) {
    await run.release();
    return res.status(502).json({ error: err.message });
  }
  // The score you had before, so the page can show how far a rewrite moved it.
  const previous = db.insights.review ? { score: db.insights.review.score, at: db.insights.review.at, version: db.insights.review.version } : null;
  db.insights.review = { ...review, inputHash, at: new Date().toISOString(), version: current.name, versionId: current.id, previous };
  delete db.insights.suggestions; // what came before reviews
  changed(user);
  res.json({ ai: aiStatus(user, { demo: DEMO }) });
});

// A graded bullet or a point from your applications: Done, Skip, or back to open (Undo).
app.patch('/api/insights/review/items/:id', (req, res) => {
  const review = req.account.store.db.insights?.review;
  const item = [...(review?.bullets || []), ...(review?.fromApplications || [])].find(x => x.id === req.params.id);
  if (!item) return res.status(404).json({ error: 'That part of the review is gone. Grade your resume again' });
  if (!['open', 'done', 'dismissed'].includes(req.body?.state)) return res.status(400).json({ error: 'Unknown choice' });
  item.state = req.body.state;
  item.decidedAt = item.state === 'open' ? null : new Date().toISOString();
  changed(req.account);
  res.json({ ok: true });
});

// ---- tailored resumes (src/tailor.js, kept by src/tailored.js) --------------------------------
// From a job description to a finished one-page resume, as a PDF and a Word file. The resume
// it's made from is never changed. Making one takes a minute or two, so it's done in the
// background: the page shows each step as live updates tell it to look again.

// What the Resume page needs: the list, My facts, and the jobs, schools and projects on the
// current resume, for saying what a fact is about and what's always kept.
async function tailorPage(user, current) {
  const { facts, keep, list, sections } = await tailoredFor(user.id);
  const inv = current && inventoryOf({ text: current.text, sections: sections[sectionsKey(current.text)] ?? null });
  const entries = (inv?.sections ?? []).flatMap(s => s.entries).filter(e => e.title || e.subtitle);
  return {
    facts, keep,
    // `kept`: what it's called in the always-keep list, if it's there.
    entries: entries.map(e => ({ key: entryKey(e), name: [e.title, e.subtitle].filter(Boolean).join(', '), kept: keep.find(k => entryFor(k, entries) === e) ?? null })),
    list: list.map(tailoredMeta).reverse(),
  };
}

app.put('/api/facts', async (req, res) => {
  const { facts, keep, error } = checkFacts(req.body);
  if (error) return res.status(400).json({ error });
  await updateTailored(req.account.id, data => { Object.assign(data, { facts, keep }); });
  broadcast(req.account.id, 'tailored');
  res.json({ facts, keep });
});

app.post('/api/tailored', async (req, res) => {
  const user = req.account;
  const blocked = aiBlocked(user);
  if (blocked) return res.status(blocked.status).json(blocked.body);
  const { fields, error } = textFields(req.body, ['company', 'role', 'url']);
  if (error) return res.status(400).json({ error });
  const from = req.body.applicationId ? user.store.applications.find(a => a.id === req.body.applicationId) : null;
  if (req.body.applicationId && !from) return res.status(404).json({ error: 'That application was deleted' });
  const posting = cleanText(typeof req.body.posting === 'string' ? req.body.posting : '');
  if (posting.length < 40) return res.status(400).json({ error: 'Paste the whole job description' });
  if (posting.length > MAX_POSTING) return res.status(400).json({ error: `That job description is very long. Keep it under ${MAX_POSTING.toLocaleString('en-US')} characters` });
  const versions = await listVersions(user.id);
  if (!versions.length) return res.status(400).json({ error: 'Add your resume first' });
  // The current version stands in only when none was named: one that was chosen and has since
  // been deleted is never swapped for another without asking.
  const { versionId } = req.body;
  const version = versionId === undefined ? currentVersion(versions, { timeZone: user.store.db.timeZone }) : versions.find(v => v.id === versionId);
  if (!version) return res.status(409).json({ error: 'The resume version you chose was deleted. Choose another one', versionGone: true });
  const { list } = await tailoredFor(user.id);
  if (list.some(t => t.state === 'working')) return res.status(409).json({ error: 'nuj is still making your last one. Wait for it to finish first' });
  if (list.length >= MAX_TAILORED) return res.status(400).json({ error: `You can keep up to ${MAX_TAILORED} tailored resumes. Delete one you don't need` });
  const run = await reserveRun(user);
  if (run.error) return res.status(run.status).json({ error: run.error, ai: aiStatus(user, { demo: DEMO }) });
  const now = new Date().toISOString();
  const record = {
    id: crypto.randomUUID(), createdAt: now, updatedAt: now, state: 'working', step: 'reading',
    company: fields.company || from?.company || '', role: fields.role || from?.role || '', url: fields.url || from?.url || '', posting,
    versionId: version.id, versionName: version.name, applicationId: from?.id ?? null, pagesWanted: req.body.pages === 2 ? 2 : 1,
  };
  const saved = await updateTailored(user.id, data => {
    if (data.list.some(t => t.state === 'working')) return { error: 'nuj is still making your last one. Wait for it to finish first' };
    data.list.push(record);
  }).catch(async err => { await run.release(); throw err; });
  if (saved.error) { await run.release(); return res.status(409).json({ error: saved.error }); }
  broadcast(user.id);
  res.status(202).json({ id: record.id, ai: aiStatus(user, { demo: DEMO }) });
  // The account stays loaded until it's done (see releaseIdleUsers).
  user.holds++;
  makeTailored(user, record, version, run)
    .catch(err => recordError('insights', err, { userId: user.id, detail: 'Tailoring a resume' }))
    .finally(() => { user.holds--; });
});

// Change one tailored resume, if it's still there (it may have been deleted meanwhile).
const patchTailored = (userId, id, fn) => updateTailored(userId, async data => {
  const t = data.list.find(x => x.id === id);
  if (!t) return { error: 'That tailored resume was deleted', status: 404 };
  const result = await fn(t);
  return result?.error ? result : { record: t };
});

async function makeTailored(user, record, version, run) {
  const step = async name => { await patchTailored(user.id, record.id, t => { t.step = name; }); broadcast(user.id, 'tailored'); };
  try {
    const { facts, keep, sections: read } = await tailoredFor(user.id);
    const hash = sectionsKey(version.text);
    let sections = read[hash] ?? null;
    if (!sections && !DEMO) {
      // Read once for each resume; nuj's own rules do if the AI can't.
      sections = (await structureResume(version.text, { client: await aiClient(user) }).catch(() => null))?.sections ?? null;
      if (sections) await rememberSections(user.id, hash, sections);
    }
    const inv = inventoryOf({ text: version.text, sections, facts, keep });
    const job = { posting: record.posting, company: record.company, role: record.role };
    let steps = Promise.resolve();
    const checked = DEMO ? demoTailored(inv, job) : await writeTailored(inv, job, { client: await aiClient(user), onStep: name => { steps = steps.then(() => step(name)); } });
    await steps;
    await step('fitting');
    const done = { ...await finish(checked, inv, { pages: record.pagesWanted }), pagesWanted: record.pagesWanted };
    const { checks } = await filesFor(user.id, { ...record, ...done });
    const result = await patchTailored(user.id, record.id, t => {
      Object.assign(t, done, { checks, state: 'ready', step: null, updatedAt: new Date().toISOString(), company: t.company || checked.company, role: t.role || checked.role });
    });
    const a = result.record && user.store.applications.find(x => x.id === record.applicationId);
    if (a) { a.tailoredId = record.id; changed(user); }
  } catch (err) {
    await run.release();
    // Messages from ask() are written for the person; anything else is nuj's own fault.
    const known = /^The AI/.test(err.message);
    if (!known) recordError('insights', err, { userId: user.id, detail: 'Tailoring a resume' });
    await patchTailored(user.id, record.id, t => Object.assign(t, { state: 'failed', step: null, error: known ? err.message : "nuj couldn't put this one together. Try again" }) && undefined);
    broadcast(user.id); // the run it gave back shows on other pages too
  }
  broadcast(user.id, 'tailored');
}

const findTailored = async req => (await tailoredFor(req.account.id)).list.find(t => t.id === req.params.id);

app.get('/api/tailored/:id', async (req, res) => {
  const record = await findTailored(req);
  if (!record) return res.status(404).json({ error: 'That tailored resume was deleted' });
  const { previous, ...rest } = record;
  res.json({ ...rest, canUndo: Boolean(previous) });
});

app.get('/api/tailored/:id/:kind', async (req, res) => {
  const { kind } = req.params;
  if (!['pdf', 'docx'].includes(kind)) return res.status(404).json({ error: 'Not found' });
  if (tooMany(`tailored-file:${req.account.id}`, { max: 300 })) return res.status(429).json({ error: "That's a lot of downloads. Try again in an hour" });
  const record = await findTailored(req);
  if (record?.state !== 'ready') return res.status(404).json({ error: "That tailored resume isn't ready" });
  const files = await filesFor(req.account.id, record);
  const save = req.query.view === undefined;
  res.set({
    'Content-Type': kind === 'pdf' ? 'application/pdf' : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': `${save ? 'attachment' : 'inline'}; filename="resume.${kind}"; filename*=UTF-8''${encodeURIComponent(fileName(record, kind))}`,
  });
  res.send(files[kind]);
});

// A change by hand: a line reworded, put back or taken out, or which date is right. Also the
// company and role, which name the files.
app.patch('/api/tailored/:id', async (req, res) => {
  const { fields, error } = textFields(req.body, ['company', 'role']);
  if (error) return res.status(400).json({ error });
  const result = await patchTailored(req.account.id, req.params.id, async t => {
    if (t.state !== 'ready') return { error: "That tailored resume isn't ready", status: 409 };
    Object.assign(t, fields);
    if (req.body.op === undefined) return undefined;
    const edit = await applyEdit(t, req.body);
    if (edit.error) return edit;
    t.checks = (await filesFor(req.account.id, t)).checks;
  });
  if (result.error) return res.status(result.status ?? 400).json({ error: result.error });
  broadcast(req.account.id, 'tailored');
  res.json({ ok: true });
});

app.delete('/api/tailored/:id', async (req, res) => {
  const user = req.account;
  const result = await updateTailored(user.id, data => {
    const at = data.list.findIndex(t => t.id === req.params.id);
    if (at < 0) return { error: 'That tailored resume was already deleted' };
    data.list.splice(at, 1);
  });
  if (result.error) return res.status(404).json({ error: result.error });
  forgetFiles(user.id, req.params.id);
  for (const a of user.store.applications) if (a.tailoredId === req.params.id) delete a.tailoredId;
  changed(user);
  broadcast(user.id, 'tailored');
  res.json({ ok: true });
});

// "I applied with this": adds the application, with the job description and this resume. It
// counts toward the version it was made from.
app.post('/api/tailored/:id/application', async (req, res) => {
  const user = req.account;
  const record = await findTailored(req);
  if (record?.state !== 'ready') return res.status(404).json({ error: "That tailored resume isn't ready" });
  if (user.store.applications.some(a => a.id === record.applicationId)) return res.json({ id: record.applicationId });
  const company = record.company.trim();
  if (!company) return res.status(400).json({ error: 'Add the company name first' });
  const a = user.store.createApplication({ company, role: record.role, url: record.url });
  a.events.push({ id: newId(), date: new Date().toISOString(), stage: 'applied', manual: true, subject: 'Added manually' });
  Object.assign(a, { posting: record.posting, tailoredId: record.id });
  if ((await listVersions(user.id)).some(v => v.id === record.versionId)) a.resumeId = record.versionId;
  refresh(a);
  changed(user);
  await patchTailored(user.id, record.id, t => { t.applicationId = a.id; });
  broadcast(user.id, 'tailored');
  res.json({ id: a.id });
});

// How well the resume this went out with fits its pasted job description.
app.post('/api/applications/:id/fit', async (req, res) => {
  const user = req.account;
  const a = user.store.applications.find(x => x.id === req.params.id);
  if (!a) return res.status(404).json({ error: 'Not found' });
  const blocked = aiBlocked(user);
  if (blocked) return res.status(blocked.status).json(blocked.body);
  if (!a.posting) return res.status(400).json({ error: 'Paste the job description first' });
  const version = versionFor(a, await listVersions(user.id), user.store.db.timeZone);
  if (!version) return res.status(400).json({ error: 'Add your resume first' });
  // 'tailor': answers from before tailoring (no score) are asked again.
  const key = hashOf(['tailor', a.posting, version.id, version.updatedAt]);
  if (a.fit?.key === key) return res.json({ fit: a.fit, cached: true, ai: aiStatus(user, { demo: DEMO }) });
  const run = await reserveRun(user);
  if (run.error) return res.status(run.status).json({ error: run.error, ai: aiStatus(user, { demo: DEMO }) });
  let result;
  try {
    const args = { resumeText: version.text, posting: a.posting, role: a.role, company: a.company };
    result = DEMO ? demoFit(args) : await checkApplicationFit(args, { client: await aiClient(user) });
  } catch (err) {
    await run.release();
    return res.status(502).json({ error: err.message });
  }
  a.fit = { key, at: new Date().toISOString(), versionName: version.name, ...result };
  changed(user);
  res.json({ fit: a.fit, ai: aiStatus(user, { demo: DEMO }) });
});

// --- Gmail ----------------------------------------------------------------
app.post('/api/sync', async (req, res) => {
  const user = req.account;
  if (DEMO) {
    user.store.db.lastSync = new Date().toISOString();
    broadcast(user.id);
    return res.json({ added: 0, demo: true });
  }
  if (user.mailbox.isRescanning()) return res.status(202).json({ rescanning: true });
  if (user.needsSetup()) return res.status(409).json({ error: 'Choose how nuj should read your emails first' });
  try {
    const result = await user.mailbox.sync();
    broadcast(user.id);
    res.json(result);
  } catch (err) {
    broadcast(user.id);
    res.status(500).json({ error: user.store.db.lastSyncError || gmail.plainSyncError(err) });
  }
});

// Re-read every email with the current classifier, keeping your edits. Runs in the
// background; progress comes through /api/state and live updates.
app.post('/api/rescan', (req, res) => {
  const user = req.account;
  if (DEMO) return res.status(400).json({ error: 'Re-scan reads Gmail, so it is off in demo mode' });
  if (!user.mailbox.connected()) return res.status(400).json({ error: 'Connect Gmail first' });
  if (user.mailbox.isRescanning()) return res.status(409).json({ error: 'A re-scan is already running' });
  user.mailbox.rescan()
    .then(r => console.log(`[rescan] ${user.id}: ${r.applications} applications, ${r.restored} with edits restored, ${r.kept} kept as-is`))
    .catch(err => console.error(`[rescan] ${user.id} failed: ${err.message}`))
    .finally(() => broadcast(user.id));
  res.status(202).json({ started: true });
});

// The first-run choice is made (a Groq key saved, or the built-in rules): start reading.
app.post('/api/setup', (req, res) => {
  const user = req.account;
  user.finishSetup();
  res.json({ ok: true });
  broadcast(user.id);
  runSync(user);
});

// Re-read just this application's emails, for when one was sorted wrong.
app.post('/api/applications/:id/rescan', async (req, res) => {
  const user = req.account;
  const a = user.store.applications.find(x => x.id === req.params.id);
  if (!a) return res.status(404).json({ error: 'Not found' });
  if (DEMO) return res.status(400).json({ error: 'Re-scan reads Gmail, so it is off in demo mode' });
  if (!user.mailbox.connected()) return res.status(400).json({ error: 'Connect Gmail first' });
  if (user.mailbox.isRescanning()) return res.status(409).json({ error: 'A full re-scan is running. This application is included' });
  if (user.mailbox.isRescanningApplication(a.id)) return res.status(409).json({ error: "This application's emails are already being re-scanned" });
  if (!a.events.some(e => !e.manual && e.messageId)) return res.status(400).json({ error: 'This application has no Gmail emails to re-read' });
  try {
    const result = await user.mailbox.rescanApplication(a);
    broadcast(user.id);
    res.json(result);
  } catch (err) {
    recordError('rescan', err, { userId: user.id, detail: "One application's emails" });
    res.status(500).json({ error: gmail.plainSyncError(err) });
  }
});

app.post('/api/disconnect', async (req, res) => {
  await req.account.mailbox.disconnect();
  broadcast(req.account.id);
  res.json({ ok: true });
});

// --- problem reports ------------------------------------------------------------
// Anyone signed in can send one; only the owner can read and manage them.
app.post('/api/reports', async (req, res) => {
  const { kind, message, context } = req.body || {};
  const { report, error } = await addReport({ userId: req.account.id, email: req.account.email, kind, message, context });
  if (error) return res.status(400).json({ error });
  console.log(`[reports] new ${report.kind} report from ${report.email || report.userId}`);
  tellOwner();
  res.json({ ok: true });
});

const ownerOnly = (req, res, next) => canSeeReports(req.account) ? next() : res.status(403).json({ error: 'Only the person who runs this nuj can do that' });
app.get('/api/reports', ownerOnly, async (req, res) => res.json({ reports: await listReports() }));
// Re-read someone's emails with the current sorting, from their problem report. Their own
// edits are kept and a backup is made first, as with their Settings button.
app.post('/api/accounts/:id/rescan', ownerOnly, async (req, res) => {
  if (DEMO) return res.status(400).json({ error: 'Re-scan reads Gmail, so it is off in demo mode' });
  const user = await knownUser(req.params.id);
  const r = await rescanAccount(user && live(user), { onDone: u => broadcast(u.id) });
  if (r.error) return res.status(r.status).json({ error: r.error });
  res.status(202).json({ started: true });
});
app.get('/api/access-requests', ownerOnly, async (req, res) => res.json({ requests: await listRequests() }));
app.patch('/api/access-requests/:id', ownerOnly, async (req, res) => {
  const r = await setRequestStatus(req.params.id, req.body?.status);
  if (!r) return res.status(404).json({ error: 'Not found' });
  tellOwner();
  res.json(r);
});

// How sorting is doing across everyone: emails filed, and how often people fix them.
// Totals only; nothing about anyone's applications or emails.
app.get('/api/reports/stats', ownerOnly, async (req, res) => {
  const people = DEMO ? [req.account] : await allUsers();
  const corrections = {};
  let emails = 0, withAi = 0;
  for (const user of people) {
    const db = user.store.db;
    if (user.groq()) withAi++;
    emails += db.applications.reduce((n, a) => n + a.events.filter(e => !e.manual).length, 0);
    for (const [kind, n] of Object.entries(db.corrections || {})) corrections[kind] = (corrections[kind] || 0) + n;
  }
  res.json({ accounts: people.length, withAi, emails, corrections });
});
app.patch('/api/reports/:id', ownerOnly, async (req, res) => {
  const r = await setReportStatus(req.params.id, req.body?.status);
  if (!r) return res.status(404).json({ error: 'Not found' });
  tellOwner();
  res.json(r);
});
app.delete('/api/reports/:id', ownerOnly, async (req, res) => {
  await deleteReport(req.params.id);
  tellOwner();
  res.json({ ok: true });
});

// --- errors from people's browsers ------------------------------------------------
// The dashboard sends what crashed (a message and where), so it reaches the Developer
// page without anyone having to report it. A few an hour per person is plenty.
app.post('/api/client-errors', (req, res) => {
  const { message, where, view } = req.body || {};
  if (!message || tooMany(`client-errors:${req.account.id}`, { max: 30 })) return res.status(204).end();
  recordError('browser', String(message), { userId: req.account.id, detail: [where, view].filter(Boolean).join(' · ') });
  res.status(204).end();
});

// --- the Developer page (owner only) -----------------------------------------------
// How the server is doing, every account's health, and what went wrong. Counts and dates
// only: nothing here shows anyone's applications or emails.
app.get('/api/dev/overview', ownerOnly, async (req, res) => {
  const [errors, joined, reports] = await Promise.all([listErrors(), joinDates(), listReports()]);
  const openErrors = {}, openReports = {};
  for (const g of errors) if (g.status === 'open') for (const id of g.users) openErrors[id] = (openErrors[id] || 0) + 1;
  for (const r of reports) if (r.status === 'open' && r.userId) openReports[r.userId] = (openReports[r.userId] || 0) + 1;
  const people = DEMO ? [req.account] : (await allUsers()).filter(u => u.id !== LOCAL_ID || !authEnabled);
  const accounts = people.map(u => accountSummary(u, {
    joinedAt: joined[u.id] ?? null,
    allowed: !authEnabled || isAllowed(u.email),
    errors: openErrors[u.id] || 0,
    reports: openReports[u.id] || 0,
  }));
  if (DEMO) accounts.push(...buildDemoAccounts().map(a => ({ ...a, attention: attentionFor(a) })));
  const emails = Object.fromEntries(accounts.map(a => [a.id, a.email]));
  const asks = await listAsks();
  // Resume insights' AI, as counts: today's runs and how many people hit their limit.
  const aiUsage = await serverUsage();
  const withResume = (await Promise.all(people.map(u => listVersions(u.id)))).filter(v => v.length).length;
  for (const a of accounts) {
    const waiting = asks.find(x => !x.stoppedAt && x.userIds.includes(a.id) && !x.answers.some(y => y.userId === a.id) && !x.skipped.includes(a.id));
    a.feedbackAsked = waiting ? waiting.createdAt : null;
  }
  res.json({
    server: {
      startedAt: STARTED_AT,
      version: (process.env.RENDER_GIT_COMMIT || '').slice(0, 7) || null,
      node: process.version,
      storage: DEMO ? 'memory' : process.env.DATABASE_URL ? 'postgres' : 'files',
      memoryMb: Math.round(process.memoryUsage().rss / 1_048_576),
      syncMinutes: SYNC_MINUTES,
      lastSyncPassAt,
      lastCronAt,
      cronConfigured: CRON_SECRET.length >= 16,
      demo: DEMO,
      insights: { available: Boolean(AI_KEY) || DEMO, runs: aiUsage.runs, serverLimit: SERVER_DAILY_LIMIT, dailyLimit: DAILY_LIMIT, limited: aiUsage.limited.length, withResume },
    },
    accounts,
    // Each error with the addresses of the accounts it hit, for reading at a glance.
    errors: errors.map(g => ({ ...g, emails: g.users.map(id => emails[id] || null) })),
    feedback: {
      summary: summarize(asks),
      asks: asks.map(({ userIds, skipped, answers, ...rest }) => ({
        ...rest, asked: userIds.length, skipped: skipped.length,
        // An account without an address (running locally, or the demo) goes by its ID.
        who: userIds.length === 1 ? emails[userIds[0]] || userIds[0] : null,
        answers: answers.map(x => ({ ...x, askId: rest.id, email: emails[x.userId] || x.email || (x.userId in emails ? x.userId : null) })),
      })),
    },
  });
});

app.patch('/api/dev/errors/:id', ownerOnly, async (req, res) => {
  const g = await setErrorStatus(req.params.id, req.body?.status);
  if (!g) return res.status(404).json({ error: 'Not found' });
  tellOwner();
  res.json(g);
});
app.post('/api/dev/errors/clear', ownerOnly, async (req, res) => {
  const cleared = await clearErrors(req.body?.errors);
  tellOwner();
  res.json({ cleared });
});
app.delete('/api/dev/errors/:id', ownerOnly, async (req, res) => {
  await deleteError(req.params.id);
  tellOwner();
  res.json({ ok: true });
});

// Ask one person, or everyone with access, how nuj is going. They see the questions the
// next time they open it. Everyone means everyone but you (in demo mode, you too, to try it).
app.post('/api/dev/feedback', ownerOnly, async (req, res) => {
  const to = String(req.body?.to || '');
  let userIds;
  if (to === 'everyone') {
    userIds = DEMO
      ? [req.account.id, ...buildDemoAccounts().filter(a => a.allowed).map(a => a.id)]
      : (await allUsers()).filter(u => u.id !== LOCAL_ID && !u.owner && isAllowed(u.email)).map(u => u.id);
  } else {
    const known = DEMO ? (to === req.account.id || buildDemoAccounts().some(a => a.id === to)) : Boolean(await knownUser(to));
    if (!known) return res.status(404).json({ error: 'No account with that ID' });
    userIds = [to];
  }
  const r = await ask({ userIds, everyone: to === 'everyone' });
  if (r.error) return res.status(400).json({ error: r.error });
  console.log(`[feedback] asked ${userIds.length} account(s)`);
  res.json({ asked: userIds.length });
});
// Mark answers read (or unread again): { items: [{ askId, userId }], read }.
app.post('/api/dev/feedback/read', ownerOnly, async (req, res) => {
  const items = Array.isArray(req.body?.items) ? req.body.items.slice(0, 1000) : [];
  const changed = await markRead(items.map(i => ({ askId: String(i?.askId), userId: String(i?.userId) })), req.body?.read !== false);
  tellOwner();
  res.json({ changed });
});
app.post('/api/dev/feedback/:id/stop', ownerOnly, async (req, res) => {
  const a = await stopAsking(req.params.id);
  if (!a) return res.status(404).json({ error: 'Not found' });
  res.json({ ok: true });
});

// Check someone's Gmail now instead of waiting for the next round.
app.post('/api/accounts/:id/sync', ownerOnly, async (req, res) => {
  if (DEMO) return res.status(400).json({ error: 'Syncing reads Gmail, so it is off in demo mode' });
  const user = await knownUser(req.params.id);
  if (!user) return res.status(404).json({ error: 'No account with that ID' });
  if (!user.mailbox.connected()) return res.status(400).json({ error: "Their Gmail isn't connected" });
  if (user.needsSetup()) return res.status(400).json({ error: "They haven't chosen how to sort their emails yet" });
  res.status(202).json({ started: true });
  runSync(live(user));
});

// Delete someone's account when they ask (the privacy policy promises it within 30 days),
// the same as their own "Delete my account". Your own is deleted from Settings.
app.delete('/api/accounts/:id', ownerOnly, async (req, res) => {
  if (DEMO) return res.status(400).json({ error: 'There are no accounts to delete in demo mode' });
  const user = await knownUser(req.params.id);
  if (!user) return res.status(404).json({ error: 'No account with that ID' });
  if (user.owner) return res.status(400).json({ error: 'Delete your own account from Settings' });
  await deleteUser(user.id);
  await deleteReportsBy(user.id);
  console.log(`[users] deleted ${user.id} (by the owner)`);
  broadcast(user.id); // their open tabs reload
  tellOwner();
  res.json({ ok: true });
});

// --- your Groq key and your account -----------------------------------------
app.put('/api/groq-key', async (req, res) => {
  if (DEMO) return res.status(400).json({ error: 'Groq keys are off in demo mode' });
  const key = String(req.body.key || '').trim();
  if (!looksLikeGroqKey(key)) return res.status(400).json({ error: "That doesn't look like a Groq API key. They start with gsk_" });
  try {
    if (!await checkGroqKey(key)) return res.status(400).json({ error: "Groq didn't accept that key. Check it was copied in full" });
  } catch (err) {
    return res.status(502).json({ error: `Couldn't reach Groq to check the key (${err.message}). Try again in a minute` });
  }
  await req.account.setGroqKey(key);
  broadcast(req.account.id);
  res.json(req.account.groqInfo());
});

app.delete('/api/groq-key', async (req, res) => {
  await req.account.removeGroqKey();
  broadcast(req.account.id);
  res.json(req.account.groqInfo());
});

// Delete everything nuj keeps for you and cancel its Gmail access.
app.delete('/api/account', async (req, res) => {
  if (DEMO) return res.status(400).json({ error: 'There is no account to delete in demo mode' });
  const { id } = req.account;
  await deleteUser(id);
  await deleteReportsBy(id);
  console.log(`[users] deleted ${id}`);
  endSession(res);
  res.json({ ok: true });
  broadcast(id); // other open tabs reload and find themselves signed out
});

// Anything a route didn't handle itself: noted for the Developer page, and a plain
// message for the person instead of a stack trace.
app.use((err, req, res, next) => {
  if (err.type === 'entity.too.large') {
    return res.status(413).json({ error: req.path.startsWith('/api/resume') ? 'That file is too big. nuj takes resumes up to 5 MB' : "That's more than nuj can take in one go" });
  }
  console.error(`[server] ${req.method} ${req.path}: ${err.stack || err.message}`);
  recordError('server', err, { userId: req.account?.id ?? null, detail: `${req.method} ${req.route?.path ?? req.path}` });
  if (res.headersSent) return next(err);
  res.status(err.status && err.status < 500 ? err.status : 500).json({ error: 'Something went wrong on our side. Try again in a moment' });
});
process.on('unhandledRejection', err => {
  console.error(`[server] unhandled: ${err?.stack || err}`);
  recordError('server', err ?? 'Unhandled rejection', { detail: 'Not tied to a request' });
});

// --- background syncing ---------------------------------------------------------
async function runSync(user) {
  if (user.mailbox.isRescanning() || !user.mailbox.connected()) return;
  try {
    const { added = 0 } = await user.mailbox.sync();
    if (added) console.log(`[sync] ${user.id}: ${added} new email update(s)`);
  } catch (err) {
    console.error(`[sync] ${user.id} failed: ${err.message}`);
  }
  broadcast(user.id);
}

// One person at a time, so syncs don't pile up on Groq or Gmail. People taken off
// ALLOWED_EMAIL keep their data but stop syncing.
// Loaded one at a time and let go again when idle, so a pass never holds everyone's tracker.
let syncingAll = null;
function runSyncAll() {
  if (DEMO || syncingAll) return syncingAll;
  syncingAll = (async () => {
    const ids = authEnabled ? (await userIds()).filter(id => id !== LOCAL_ID) : [LOCAL_ID];
    for (const id of ids) {
      const user = await getUser(id);
      if (authEnabled && !isAllowed(user.email)) continue;
      await runSync(live(user));
      await releaseIdle();
    }
    lastSyncPassAt = new Date().toISOString();
  })().catch(err => console.error(`[sync] ${err.message}`)).finally(() => { syncingAll = null; });
  return syncingAll;
}

// Trackers nobody has used for IDLE_MINUTES (and with no tab open) leave memory; see
// releaseIdleUsers. The next request or sync loads them again.
const IDLE_MS = Number(process.env.IDLE_MINUTES || 30) * 60_000;
async function releaseIdle() {
  try {
    await releaseIdleUsers({ idleMs: IDLE_MS, keep: user => clients.has(user.id) });
  } catch (err) {
    recordError('server', err, { detail: 'Letting go of idle trackers' });
  }
}

// Once after an update to sorting, everyone else's emails are read again (src/rescan-all.js).
async function rescanAll() {
  try {
    const people = (await allUsers()).filter(u => u.id !== LOCAL_ID && isAllowed(u.email));
    // Each waits its turn, so none may be let go of meanwhile (see releaseIdle).
    for (const u of people) u.holds++;
    try {
      await rescanEveryoneOnce(people.map(live), { onUser: user => broadcast(user.id) });
    } finally {
      for (const u of people) u.holds--;
    }
  } catch (err) {
    console.error(`[rescan-all] ${err.message}`);
  }
}

// --- start up / shut down ---------------------------------------------------
if (DEMO && authEnabled) throw new Error('Demo mode runs without sign-in; unset ALLOWED_EMAIL to use it');
checkAuthConfig();
await initStorage({ demo: DEMO });
if (DEMO) {
  await setKv('errors', buildDemoErrors());
  await setKv('feedback', buildDemoFeedback());
  // The demo's resumes as real PDFs, so the preview shows pages like an upload would.
  const resumes = buildDemoResumes();
  for (const v of resumes) {
    const pdf = textPdf(v.text);
    await setFile(`resume_pdf_${DEMO_ID}_${v.id}`, pdf);
    v.pdf = { size: pdf.length, at: v.updatedAt };
  }
  await setKv(`resumes_${DEMO_ID}`, resumes);
  await setKv(`tailored_${DEMO_ID}`, demoFacts());
}
await initSecrets();

app.listen(PORT, HOST, () => {
  console.log(`nuj running at ${gmail.PUBLIC_URL} (listening on ${HOST}:${PORT})`);
  if (DEMO) return console.log('Demo mode: sample data, kept in memory only. Nothing is read from Gmail or saved.');
  console.log(`Storage: ${process.env.DATABASE_URL ? 'Postgres' : 'local files in data/'} · Groq: ${SERVER_KEY ? 'server key for the owner, others add their own' : 'each person adds their own key'} · sign-in: ${authEnabled ? `Google, ${openSignup ? 'open to anyone' : 'invite only'}` : 'off (local)'}`);
  runSyncAll();
  setInterval(runSyncAll, SYNC_MINUTES * 60_000);
  setInterval(releaseIdle, 10 * 60_000).unref();
  // After the start-up sync has had its turn.
  if (authEnabled) setTimeout(rescanAll, 60_000);
});

// Render stops the old instance on every deploy; write pending changes first.
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, async () => {
    await Promise.all([flushAll(), flushErrors()]);
    process.exit(0);
  });
}
