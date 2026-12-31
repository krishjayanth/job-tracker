# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

nuj is a job-application tracker that reads a person's Gmail (read-only), classifies application emails, and
groups them into applications. README.md covers features and the sync pipeline in depth; docs/DEPLOY.md lists
every environment variable.

## Commands

```bash
npm run demo        # sample data in memory, no Gmail/sign-in, http://localhost:5178 (best way to see UI changes)
npm run dev         # node --watch with .env
npm start           # real run with .env (needs GOOGLE_CLIENT_ID/SECRET)
npm test            # all suites: node --test "test/*.test.js"
node --test test/store.test.js                          # one file
node --test --test-name-pattern="findApplication" test/store.test.js   # one test by name
npm run test:browser   # opens every main page of the demo in the installed Chrome or Edge, headless
npm run test:db     # backup and restore against a local Postgres (TEST_DATABASE_URL); CI runs it
npm run check-live -- <commit>   # after a merge: waits until the site runs it, then checks it
npm run eval        # score the rules classifier on test/fixtures/emails.json
npm run eval -- --groq   # also score Groq (needs GROQ_API_KEY)
```

`.claude/launch.json` defines `nuj` and `nuj-demo` preview servers (port 5178). There is no build step, linter
or bundler. CI (`.github/workflows/ci.yml`) runs `npm test` on Node 22 and 24, then boots `--demo` and checks
`/healthz` and that `/api/state` returns 30+ applications — keep demo data (`src/demo.js`) above that. It also runs `test:browser` and `test:db`,
and `.github/workflows/approval.yml` holds changes that need the owner's yes.

## Working without review

Read [`docs/AUTONOMY.md`](docs/AUTONOMY.md) before opening or merging a pull request: it says what may be merged
without the owner, what waits for the `approved-by-owner` label, and when to stop. Every merge to `main` goes live.

## Architecture

Node 22+ ES modules, Express 5, one process. Frontend is vanilla JS in `public/js/`: plain (non-module) scripts
loaded in order by `index.html`, sharing one global scope, so top-level code may only use what an earlier file
defines (functions called later can use anything). D3 is served from `node_modules` via `/vendor/*`. No framework.

- **`server.js`** holds every route. Order matters: public routes (`/healthz`, `public-site/` landing pages,
  `/login`, OAuth callback, `/api/cron/sync`, `/cal/:file` calendar feed) come first, then `requireLogin`, then
  the dashboard (`public/`) and `/api/*`. Owner-only routes use the `ownerOnly` middleware (which also lets anyone through in demo mode).
- **Per-user isolation.** A middleware sets `req.account` (a `User` from `src/users.js`) for every `/api` call;
  handlers must only touch `req.account.store` / `req.account.mailbox`. Users are keyed by Google's `sub`;
  without `ALLOWED_EMAIL` there's one user `local`, in demo mode `demo`. The owner is the first
  `ALLOWED_EMAIL` (or `local`) and is the only one who can use the server's `GROQ_API_KEY` and see Reports.
- **Storage (`src/store.js`).** A key-value table of JSON values: Postgres `app_state` when `DATABASE_URL` is set,
  else files in `data/`, else memory (demo/tests). Each tracker is one document `db_<userId>` held in memory by
  a `Store`; mutate `store.db` then call `store.save()` (debounced write; `flushAll()` on SIGTERM). Shared
  data (user registry, reports, access requests, calendar-feed tokens) goes through `getKv`/`setKv`, with
  read-modify-write serialized through a promise chain (see `src/access.js`, `src/users.js`). Hosted on
  Supabase: connect through `poolOptions()` (it applies `DATABASE_CA`, Supabase's own certificate) and keep
  row-level security on `app_state` and `app_files` (`prepareTable()`), since Supabase exposes public tables through its API.
  Binary files (resume PDFs) go through `getFile`/`setFile` into `app_files` (`bytea`; `.bin` files in `data/`), not as base64 JSON.
  `npm run copy-db` copies every row between two databases (`SOURCE_DATABASE_URL` → `DATABASE_URL`).
- **Status is derived, never stored directly.** After changing an application's events, call `refresh(app)`;
  it recomputes `status` (via `computeStatus` in `src/stages.js`), dates, deadline and `needsReview`. Manual
  edits are events with `manual: true` and always win. `stagePath` builds the Sankey path and must stay acyclic.
- **Sorting pipeline.** `src/gmail.js` `Mailbox` lists/fetches messages (resumable: each message recorded in
  `db.processed`), then `src/classify.js` runs the job check (`src/jobcheck.js`), Groq (`src/groq.js`) or the
  rules (`src/rules.js`), and `mergeWithRules` treats LLM output as untrusted (company/job ID must literally
  appear in the email; rules' offer/rejection override). `Store.matchApplication` files the email to an
  application. Without a Groq key everything falls back to rules.
  A sync never waits for Groq's limits (`src/pace.js` spaces requests): what there's no room for is filed by the rules
  and queued in `db.awaitingAi`, and `Mailbox.catchUp()` reads it with the AI after each sync (`src/reread.js` puts the
  reading in place, leaving hand edits and confirmed emails alone).
- **Resume insights' AI (`src/ai.js`).** nuj doesn't judge resumes itself: OpenAI writes the review (score, rubric,
  XYZ bullet audit) and Check fit, and `checkReview`/`checkFit` keep only what holds up (quoted lines really in the
  resume, keywords really in the posting, no rewrite saying more than its line: `unsupported` in `src/claims.js`).
  A rewrite with a blank (`[X%]`) is never written into a resume: the page asks for the real number first. Only the outcome
  grouping in `src/insights.js` is worked out on the server. Sending OpenAI anything new means raising
  `CONSENT_VERSION` (everyone is asked again) and updating the consent dialog and privacy policy.
- **Tailored resumes (`src/tailor.js`, `src/tailored.js`, `src/resumefile.js`).** `POST /api/tailored` answers 202 and
  works in the background (`src/tailorjobs.js`), broadcasting each step; it always ends ready or failed, within a time limit. The resume and My facts become numbered pieces
  (`inventoryOf`); the AI returns lines with the pieces they rest on, never titles, employers or dates.
  `checkTailored` sends unsupported lines back to the person's own words, `proofread` is a second AI read that goes
  through the same checks, and `finish` fits the page by cutting the lowest-priority lines, never the 11 pt type. The page is the Mays
  Business School format (`src/mays.js`), like the LaTeX one: `maysOrder` puts each entry's employer and place over its role and dates, however it was read. When a check still fails that wording could fix, `mend` gives the AI one more go at those lines and keeps it only if the page is better. The
  main resume is never changed. Files aren't stored: `buildFiles` makes them from the saved record each time and the
  checklist is run on the files. Fonts are trimmed with `subset-font`, not pdf-lib's own subsetting, which silently
  blanks most of Carlito's letters while the text still reads back; look at a rendered page after touching this.
- **LaTeX resumes (`src/latex.js`, `src/compile.js`).** A version can keep `latex` (the Mays format; older ones in another format still work). Its text is
  always `latexToText(latex)` and its PDF is the LaTeX compiled (`saveLatex` saves all three together, after a compile
  worked), so edits and "Use this" change the LaTeX (`replaceItem`) and recompile. Compiling sends the LaTeX to
  `LATEX_COMPILE_URL` (LaTeX-on-HTTP), only after `db.latexConsent`; tests point it at a stand-in server.
- **Accepted rewrites and the PDF (`src/pdfedit.js`).** "Use this" records each swapped line in `version.pdf.edits`;
  which still hold is read off the text (`pdfEditsFor`), so Undo needs nothing extra and a change by hand marks the PDF
  stale. The preview draws them over the PDF, and "Download edited PDF" removes the old lines' text from the page's
  content stream and writes the new wording in the same place (reading order matters to tracking software). It refuses
  rather than give a copy that still holds the old wording or would print over the next line.
- **Re-scan keeps hand edits.** `Store.snapshotEdits()` / `restoreEdits()` re-attach edits by Gmail message ID
  after rebuilding applications. Anything new a user can edit must be included there to survive a re-scan.
  While `db.rescanStartedAt` is set, the `db_before_rescan_<id>` backup is the only good copy: a failed re-scan
  reverts to the pre-scan state, and `Mailbox.recoverRescan()` restores the backup on load after a restart.
- **Live updates.** Any change should end with `broadcast(user.id)` (SSE `data: update`), which makes open tabs
  refetch `/api/state` (the page merges overlapping loads). Undo-able actions use `store.checkpoint(...)` and
  return an undo token; checkpoints are saved in the tracker (`db.undo`), so they survive a restart.
- **Input.** Check request fields with `textFields` (`src/input.js`) before changing anything, so a bad field
  never leaves an application half-updated. Links must be http(s).
- **Memory.** Idle trackers are released (`releaseIdleUsers`); work that waits its turn on a user bumps
  `user.holds` so it isn't released meanwhile. Don't keep `User` objects past a request or task.
- **Errors and the Developer page.** Call `recordError(source, err, { userId, level, detail })` from
  `src/errors.js` where something fails; it groups by a fingerprint of the message, strips email addresses and
  never throws. The owner-only `/api/dev/overview` combines it with `accountSummary()` (`src/accounts.js`). Keep
  that page to counts and dates: the privacy policy promises no one reads others' applications or emails.
- **Health.** `/healthz` only says the app is running, and which commit: Render restarts the app when it fails, so it
  must not depend on the database. `/healthz/ready` (`src/health.js`) answers 503 when storage can't be read.
- **Backups (`src/backup.js`).** `npm run backup` writes every row to one encrypted file on this computer;
  `npm run restore` puts one back. Never upload one from CI: the repository is public, and so are its artifacts.
- **Releases.** `src/releases.js`: bump `LATEST_RELEASE.id` to show a "What's new" once (copy written for users,
  not developers); change `RESCAN_ID` to re-read everyone's (non-owner) emails once after a sorting change.

## Conventions

- Tests use `node:test` + `node:assert/strict` only, no test dependencies; Groq is replaced by a stand-in
  client, storage by `initStorage({ inMemory: true })` or `new Store('db_test')`.
- Sorting fixes are test-first: add the misread email (anonymized, fictional company) to
  `test/fixtures/emails.json`, which the rules must sort with no misses.
- User-facing text (UI, error messages returned by the API, release notes) is plain, non-technical wording.
  Commit subjects follow the same style ("Let the owner re-scan one account from its problem report").
- Comments explain *why* in full sentences; match that density.
- `.impeccable/config.json` records accepted design-checker exceptions (such as the Geist font).
  The landing page (`public-site/`) uses Space Grotesk like the dashboard (Geist Mono for code), and ports 21st.dev
  components to plain JS/CSS in `site.js`/`site.css` (no React there). Its product shot is captured from
  `npm run demo`. The dashboard's look is `public/ios.css`, loaded over `styles.css`:
  Space Grotesk, a pure black dark theme, Liquid Glass on what floats (sidebar, top bar controls, details panel)
  and glass lines instead of cards. Removing that one `<link>` brings back the plain `styles.css` look.
