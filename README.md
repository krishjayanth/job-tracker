# nuj

[![CI](https://github.com/krishjayanth/job-tracker/actions/workflows/ci.yml/badge.svg)](https://github.com/krishjayanth/job-tracker/actions/workflows/ci.yml)
![Node 22+](https://img.shields.io/badge/node-22%2B-339933?logo=node.js&logoColor=white)

**A job-application tracker that keeps itself up to date by reading your Gmail.** It finds every confirmation,
assessment invite, interview request, offer and rejection, groups them into applications, and shows where each
one stands, what needs your attention next, and where your search as a whole is going.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/dashboard-dark.png">
  <img alt="Dashboard: a Sankey chart of where 37 applications went, a 'needs your action' list with assessment deadlines, and the applications table" src="docs/dashboard.png">
</picture>

## Why I built it

Applying to dozens of internships meant the real status of each application was spread across hundreds of
automated emails from Workday, Greenhouse, HackerRank and others. Spreadsheets went stale within a week. This
tracker replaces the spreadsheet: it reads the inbox (read-only), works out what each email means, and updates
itself every few minutes.

## Try it in 30 seconds

```bash
npm install
npm run demo
```

Then open http://localhost:5178. Demo mode loads a made-up job search (39 applications at fictional companies,
plus two versions of a sample resume) into memory, so you can click around, edit, filter, export and try Resume
insights without a Google account or an OpenAI key. Nothing is saved.

## What it does

- **Reads Gmail automatically.** It checks every few minutes using read-only access, then classifies each
  application email with an LLM that rule-based checks verify.
- **Shows where applications went.** A Sankey chart traces every application from *Applied* through
  *Assessment* and *Interview* to *Offer*, *Rejected*, *Withdrawn* or *No response*. Click a stage to filter.
- **Lists what needs your action.** Deadlines parsed from the emails ("expires in 5 days", "complete by Oct 9
  at 11:59 PM"), interviews in the next two weeks, new offers, and any email nuj wasn't sure how to file. You
  can set or change a deadline's date and time yourself; a date with no time means the end of that day.
- **Nudges about silence.** Applications with no reply for three weeks move to *No response*, where you can
  close them all at once (with Undo) or follow up.
- **Puts dates on a calendar.** Deadlines and the interview times you enter show on a Calendar page and in a
  private feed that Google Calendar (or any calendar app) can subscribe to.
- **Makes a resume for each job.** Paste a job description and nuj turns your resume into a finished one-page
  version for it: bullets rewritten around what the employer needs, the strongest work first, fitted to the page at
  11 point, as a PDF and a Word file. Every line has to rest on your resume or on **My facts** (numbers, projects
  and corrections you keep beside it); one that claims more goes back to your own words, with the reason. It shows
  which requirements you don't meet, flags rules like graduation dates and citizenship, and runs its checks on the
  finished files. Your main resume is never changed.
- **Grades your resume.** Upload versions of your resume (PDF or Word) and nuj tracks
  which one each application went out with. An AI review acts as a strict recruiter: a score out of 100 and a
  letter grade, five rubric scores, every bullet that misses the XYZ formula ("Accomplished X as measured by Y, by
  doing Z") with a rewrite, skills you list but never show, and the biggest weakness. Check fit in an application's
  panel gives a match score, the top missing keywords and three red flags.
- **Rebuilds it in LaTeX.** One click remakes an uploaded resume in the Texas A&M Mays Business School format (or start
  from its example): the AI sorts your own words into its sections, an online LaTeX compiler builds the PDF, and from then
  on "Use this" and Edit LaTeX change the source and rebuild it, so the PDF is always real LaTeX.
- **Edits your PDF as you go.** "Use this" puts a rewrite into your resume and draws it over your real PDF, and
  "Download edited PDF" writes your accepted rewrites into a copy of your own file. Compare any two versions line
  by line.
- **Fixes split applications.** When two emails about the same job each started their own application, tick
  both and choose **Merge** (or open one and choose **Merge with…**, which lists the same company's applications
  first). You pick which one to keep; every email, timeline entry and note moves into it, its other name keeps
  catching later emails, and one Undo splits them apart again.
- **Keeps your corrections.** Renames, merges, moved emails, status changes, notes and deadlines survive a full
  re-scan of the inbox.
- **Updates live and exports.** Changes stream to every open tab, and the table exports to Excel. A tab left
  open across an update asks to be reloaded rather than running old code.
- **Acts on several at once.** Tick applications in the table (Shift-click for a range, Space on a focused
  row) to give them all one status, merge them into one, export just those, or delete them, with a single Undo.
- **Sign up in one click.** With `SIGNUP=open`, "Sign up with Google" on the landing page is all it takes: no
  form or invite. Leave it off and nuj stays invite-only, with a request form on the landing page.
- **A Developer page for whoever runs it.** Every account's health (Gmail connected or expired, how emails are
  sorted, last seen, last sync) and a grouped log of errors from syncing, Groq, the server and people's browsers,
  with sync, re-scan and delete-account actions. Counts and dates only: nobody's applications or emails.
- **Asks how it's going.** From the Developer page, ask one person or everyone: the next time they open nuj
  they see three quick questions (enjoying it, a 1–5 rating, is sorting right) and can leave a comment. The
  answers, averages and splits show on the Developer page, where you mark them read.
- **Keyboard first.** ⌘K (Ctrl+K elsewhere) opens a command menu that finds any application by company,
  role or job ID, jumps between pages, filters by stage, and runs actions like Sync, Export or the theme switch.

![Application drawer with details and an email timeline](docs/drawer.png)

## Architecture

One Node.js process serves the dashboard, the API and the live updates, and runs every person's Gmail sync.
Each person's tracker is a single JSON document held in memory while they use it.

```mermaid
flowchart LR
    subgraph Clients["Clients"]
        direction TB
        UI["Dashboard<br/>vanilla JS · D3 Sankey · PDF.js"]
        Cal["Calendar app<br/>private .ics feed"]
        Cron["External pinger<br/>every 10 min"]
    end

    subgraph Server["Node.js 22 · Express 5 · one process"]
        direction TB
        Auth["Google sign-in<br/>HMAC session cookie"]
        API["REST API<br/>per-user isolation · Undo tokens"]
        SSE["Live updates<br/>Server-Sent Events"]
        Sync["Sync engine<br/>resumable · paced · re-scan with backup"]
        Cls["Sorting<br/>job check → LLM → rule guard rails"]
        Match["Matching<br/>thread · job ID · company + role"]
        Store["Store<br/>in-memory JSON · status derived from events"]
        Resume["Resume tools<br/>review · fit · LaTeX · PDF edits"]
        Auth --> API
        API --> Sync --> Cls --> Match --> Store
        API --> Store
        API --> Resume --> Store
        Store -. "broadcast" .-> SSE
    end

    subgraph External["Outside services"]
        direction TB
        Gmail[("Gmail API<br/>read-only")]
        Groq[("Groq<br/>gpt-oss-20b")]
        OpenAI[("OpenAI<br/>after consent")]
        TeX[("LaTeX compiler<br/>after consent")]
    end

    PG[("Postgres on Supabase<br/>jsonb + bytea · RLS on")]

    UI <== "REST" ==> API
    SSE -. "data: update" .-> UI
    Cal -- "/cal/:file" --> API
    Cron -- "/api/cron/sync" --> Sync
    Sync -- "list + get messages" --> Gmail
    Cls -- "strict JSON schema" --> Groq
    Resume -- "structured outputs" --> OpenAI
    Resume -- "LaTeX source" --> TeX
    Store -- "debounced upsert" --> PG

    classDef ext fill:#f4f4f5,stroke:#a1a1aa,color:#18181b
    classDef db fill:#ecfdf5,stroke:#10b981,color:#064e3b
    class Gmail,Groq,OpenAI,TeX ext
    class PG db
```

### How an email becomes an application

A sync runs on a timer, from the **Sync** button, or when an external pinger calls it (which also keeps Render's
free tier awake). Each email goes through these steps:

```mermaid
flowchart TD
    A["New email in Gmail"] --> B{"From a hiring platform, or<br/>an application-like subject?"}
    B -- "no, or a sender you ignore" --> X1["Skipped"]
    B -- yes --> C{"About a job at all?<br/>free checks, then a quick LLM question"}
    C -- "no (landlord, bank, school…)" --> X2["Skipped, remembered"]
    C -- yes --> D["Classify<br/>Groq: stage, company, role, job ID,<br/>deadline, summary, confidence"]
    D --> E["Guard rails<br/>names must appear in the email;<br/>rules' offer / rejection win;<br/>rules alone if the LLM is down"]
    E --> F{"Filed by you before?<br/>moved, split or merged"}
    F -- yes --> H["That application"]
    F -- no --> G{"Match by thread → job ID<br/>→ company + role"}
    G -- "one match" --> H
    G -- "several fit" --> P["Groq picks from the short list,<br/>else flagged for you"] --> H
    G -- "none, or a fresh application<br/>after a closed / silent one" --> N["New application"]
    H --> S["Recompute status from the timeline"]
    N --> S
    S --> L["Save + live update to every open tab"]
    L --> R{"Unsure or misfiled?"}
    R -- "Needs your action" --> U["You confirm, move, split,<br/>mark not a job, or merge"]
    U -. "kept through every re-scan" .-> F
```

1. **Narrow the inbox.** A Gmail search keeps only emails from hiring platforms or with application-related subjects,
   minus any senders you've chosen to ignore.
2. **Is it about a job at all?** Free checks run first: hiring software counts as a job, and housing, utility,
   banking, school and similar wording with nothing about a job is dropped, so a landlord's "thank you for your
   application" never becomes an application. When that's unclear and there's a Groq key, a quick question to the
   model, with a short excerpt and little thinking, answers just that before the full read is spent on it.
   ([`src/jobcheck.js`](src/jobcheck.js))
3. **Classify each email.** Groq first writes out its reasoning (who is hiring, what the email asks, which job), then
   returns the stage, company, role, job ID, deadline, a one-line summary and its confidence as strict JSON. AI and
   recorded video interviews (HireVue and the like) count as assessments. Hand-tuned rules then check it, and they
   handle the email alone if the LLM is unavailable.
4. **Match it to an application.** An email you've already filed by hand goes where you said. Otherwise: by Gmail
   thread, then company plus job ID, then company plus role. The date the email was sent tells a second application
   at the same company apart: a new "thanks for applying" starts a new application if the old one was rejected or
   withdrawn before it, or had been silent for over 120 days; follow-ups (assessments, interviews, offers) always
   join. If several applications at one company still fit, Groq is shown that short list and picks one.
5. **Ask when unsure.** When the model was unsure, the rules disagree, or the email could belong to several
   applications, it's flagged in "Needs your action" so you can confirm it, move it, split it (with any of its other
   emails) into a new application, or merge two applications that turned out to be one job. Your answers are
   kept through a re-scan.
6. **Derive status from the timeline.** Status is never stored directly. It's recomputed from the application's
   events, so a late "thanks for applying" email can't undo an interview and a manual correction always wins.
7. **Save and broadcast.** The change is persisted and pushed to every open browser over Server-Sent Events.

### Where an application can go

Status only moves forward, except into a closing stage or when you set it by hand. This is also why the Sankey
chart can never loop back on itself.

```mermaid
stateDiagram-v2
    direction LR
    [*] --> Applied
    Applied --> Assessment
    Applied --> Interview
    Assessment --> Interview
    Interview --> Offer
    Applied --> Rejected
    Assessment --> Rejected
    Interview --> Rejected
    Applied --> Withdrawn
    Assessment --> Withdrawn
    Interview --> Withdrawn
    Applied --> NoResponse: 21 days of silence
    NoResponse: No response
    Offer --> [*]
    Rejected --> [*]
    Withdrawn --> [*]
```

## Engineering highlights

- **LLM output treated as untrusted.** The model reads the email as a whole, while narrow regex rules act as guard
  rails: a company name or job ID is only accepted if it literally appears in the email, it can never be the
  hiring-software vendor, and the rules' rejection and offer checks override the model.
  ([`src/classify.js`](src/classify.js))
- **Graceful degradation.** Groq's free tier allows about 8K tokens a minute. Requests are kept lean (an excerpt of
  the email; `GROQ_REASONING_EFFORT` trades accuracy for tokens) and spaced to fit what Groq says is left ([`src/pace.js`](src/pace.js)). A sync never waits for it: an email there's no room for
  is filed by the rules straight away and joins a saved list, which the AI works through as the limits allow, keeping
  hand edits ([`src/reread.js`](src/reread.js)). The dashboard estimates the time left for both.
- **Resumable, quota-aware sync.** Each processed message is recorded right away, so an interrupted sync picks up
  where it stopped. The sync window only advances once the backlog is cleared, and Gmail calls are paced with
  exponential backoff on 429s. ([`src/gmail.js`](src/gmail.js))
- **Re-scan without losing work.** Reclassifying the whole inbox snapshots every hand edit, rebuilds applications
  from scratch, then re-attaches the edits by matching Gmail message IDs. Emails you moved, split off or merged are
  filed by message ID, each pointing at the others in its group, so whichever arrives first rebuilds the
  application and the rest join it. A backup is written first, and a
  re-scan that fails or is cut off by a restart puts the tracker back exactly as it was.
  ([`src/store.js`](src/store.js))
- **Monotonic status and an acyclic chart.** Status moves forward only, unless an application reaches a terminal
  stage or you correct it by hand. The Sankey path is built so it can never form a cycle.
  ([`src/stages.js`](src/stages.js))
- **Undo for anything that moves data.** Deleting, moving an email, merging or a bulk change takes a checkpoint of
  the applications it touches (and what you'd said about their emails). Undo puts them back exactly, keeps any email a
  sync added in the meantime, and survives a restart because checkpoints are saved with the tracker.
  ([`src/store.js`](src/store.js))
- **Accounts without a user table.** Each person who signs in gets their own tracker document, Gmail connection
  and Groq key, keyed by Google's account ID. Every API call works on a per-user `Store` object, so one person's
  request can't reach another's data. Groq keys are checked on save, and both they and Gmail sign-ins are stored
  AES-256-GCM encrypted.
  ([`src/users.js`](src/users.js))
- **Cheap persistence.** Each tracker is one JSON document in memory. Writes are debounced into a single
  Postgres `jsonb` upsert and flushed on shutdown, so syncing 500 emails is one write, not 500. The same interface
  falls back to atomic local file writes or, in demo mode, memory only.
- **Resume AI held to what it can prove.** nuj doesn't grade resumes itself; OpenAI does, given the resume
  without your name or contact details, how your applications went and the job descriptions you pasted. Its
  answer is checked before you see it: a bullet it grades must really be in your resume, a keyword must really be
  in the posting, a listed skill must really be listed, and a rewrite can't add a number, tool, lead role or
  business result your line didn't have ([`src/claims.js`](src/claims.js)).
  Nothing is sent until you allow it, and you're asked again if what's sent ever grows. ([`src/ai.js`](src/ai.js))
- **Tailoring that can't invent.** The AI gets the resume as numbered pieces and must say which ones each line
  rests on. It never writes a title, employer or date: nuj fills those in. Each line is checked against its pieces,
  then a second AI read looks for exaggeration, and its fixes go through the same checks.
  ([`src/tailor.js`](src/tailor.js))
- **A page that's measured, not guessed.** Tailored resumes come in the format of Texas A&M's Mays Business
  School, whatever format yours is in. nuj lays the page out itself with Carlito, which has exactly
  Calibri's letter widths, so it knows how full the page is before it's made, cuts the least important line rather
  than shrinking the type, and the Word file breaks at the same words. The finished PDF is then opened again and
  checked. ([`src/resumefile.js`](src/resumefile.js))
- **Editing a PDF without leaving the old words in.** Covering a line in white would leave its text in the file,
  where applicant tracking software still reads it. Instead nuj follows each piece of text in the page's
  drawing instructions to where it lands, takes out the changed lines, and writes the new wording in the same
  place, so the reading order is unchanged. It reads the copy back and refuses rather than give one that still
  holds the old wording or would print over the next line. ([`src/pdfedit.js`](src/pdfedit.js))
- **Small security surface.** One Google sign-in both identifies the user and grants read-only Gmail access, with
  the ID token verified server-side. Sessions are stateless HMAC-signed cookies compared in constant time. When
  hosted, the server refuses to start without an owner's email and a strong secret, and sign-up is closed
  unless you open it.
  ([`src/auth.js`](src/auth.js))

## Tech stack

| Area | Choice |
|---|---|
| Server | Node.js 22+ (ES modules), Express 5 |
| Data | PostgreSQL on Supabase (`jsonb`, row-level security on), or local JSON files |
| Integrations | Gmail API (`googleapis`), Google OAuth 2.0 / OpenID Connect, Groq (`gpt-oss-20b`), OpenAI (structured outputs) |
| Resumes | `unpdf` and `mammoth` to read uploads (in a worker thread), PDF.js to show pages, `pdf-lib` to write edits and tailored PDFs (with the free Carlito font, and Noto Sans for Chinese, Japanese and Korean), `jszip` for Word files |
| Frontend | Vanilla JavaScript, D3 + d3-sankey, CSS custom properties (light and dark, following the system) |
| Live updates | Server-Sent Events |
| Export | ExcelJS |
| Testing / CI | `node:test`, GitHub Actions (Node 22 and 24, plus a demo-mode smoke test) |
| Hosting | Render (Blueprint in [`render.yaml`](render.yaml)) |

No frontend framework or build step: the browser loads plain scripts, and D3 and PDF.js are served straight from
`node_modules`.

## Tests

```bash
npm test
```

There are 269 tests, written with the built-in `node:test` runner and no test dependencies. They cover:

- the rules classifier: stages, companies, roles, job IDs, and deadline parsing across dates, times and year rollover
- status and Sankey-path logic
- matching emails to applications, confirming or moving an email you've checked, and merging applications
  (details carried over, Undo, and surviving a re-scan)
- merging the LLM's answer with the rules (AI/HireVue interviews as assessments, review flags, deadlines)
- the job check and the sorting steps, with a stand-in Groq client: non-job "applications" never reach the model
- a labeled set of 32 emails, which the rules must sort with no misses
- ignoring senders, problem reports, and counting fixes to sorting
- the error log (grouping, no email addresses, reopening when an error comes back) and account health summaries
- feedback questions: who sees them, answering once, "Not now", asking again, and the summary
- deadline tracking
- re-scan edit preservation
- session cookies, including tampered, unauthorized and pre-accounts ones, sign-in links, and open or invite-only sign-up
- storage keys that can't reach outside a person's own files
- accounts: separate data per person, moving single-user data to the owner, encrypted Groq keys, account deletion
- letting go of idle trackers (saved first, loaded again later), and Undo surviving a restart
- the API routes, against the server in demo mode: what they accept and refuse, bulk actions, merging and Undo
- checks on what the API is sent (text, lengths, web links only) and plain-worded sync errors
- resume versions: reading PDF and Word files (with a time limit), PDFs kept as files, which version an
  application went out with (in your own time zone), and cleaning up after deletes and restarts
- the AI review and tailoring, with a stand-in OpenAI client: what's sent (never your name), and what's kept of
  the answer (real bullets, real keywords, no made-up numbers), plus asking for consent again
- what counts as backed up: invented tools, numbers, lead roles and results are caught, honest rewording isn't
- tailored resumes, with a stand-in AI: what's sent, lines held back, the second read, fitting the page, the files read
  back (and that every letter really shows), changes by hand with Undo, and going with the account
- editing a PDF: the old wording gone from the page and the file, reading order kept, too-long rewrites refused
- LaTeX resumes: writing and reading back the Mays format, escaping, changing one bullet, LaTeX's own errors, and the
  routes against a stand-in compiler (nothing is sent before consent)
- the dashboard fingerprint that tells an open tab a newer version is live

CI runs them on every push, then boots the app in demo mode and checks the API. It also opens every main page in a real
browser (`npm run test:browser`), and backs up and restores a throwaway Postgres (`npm run test:db`).

### Measuring sorting

```bash
npm run eval            # the built-in rules
npm run eval -- --groq  # Groq too (needs GROQ_API_KEY)
```

Scores [`test/fixtures/emails.json`](test/fixtures/emails.json) (job vs. not a job, stage, company) and lists every
miss. When sorting gets an email wrong, add a version of it there so the fix stays fixed. The owner's Reports page
also shows how often people fix sorting across all accounts.

## Project layout

| Path | What's there |
|---|---|
| [`server.js`](server.js) | Express app: routes, auth gate, SSE, sync scheduling, graceful shutdown |
| [`src/gmail.js`](src/gmail.js) | OAuth client; each person's Gmail sync and re-scan engine |
| [`src/classify.js`](src/classify.js) | The sorting steps: job check, Groq or rules, merging the two |
| [`src/jobcheck.js`](src/jobcheck.js) | Is an email about a job? Hiring-software senders, job and non-job wording |
| [`src/groq.js`](src/groq.js) | Groq client: the job check, the full read, and picking between applications |
| [`src/pace.js`](src/pace.js) | Keeping within Groq's limits: spacing requests, pausing, and estimating the time left |
| [`src/reread.js`](src/reread.js) | Emails waiting for the AI, and putting its later reading in place of the rules' |
| [`src/reports.js`](src/reports.js) | Problem reports people send, for the owner |
| [`src/errors.js`](src/errors.js) | Error log for the owner's Developer page: grouped, counted, no email addresses |
| [`src/feedback.js`](src/feedback.js) | "How's nuj going?" questions the owner sends, and the answers |
| [`src/accounts.js`](src/accounts.js) | Each account's health for the Developer page: counts and dates only |
| [`src/rules.js`](src/rules.js) | Rule-based classifier: stages, companies, roles, job IDs, deadlines |
| [`src/stages.js`](src/stages.js) | Pipeline stages, status and chart-path logic |
| [`src/store.js`](src/store.js) | Persistence, application matching, merging, Undo, re-scan snapshots |
| [`src/auth.js`](src/auth.js) | Sign-in sessions and the login middleware |
| [`src/users.js`](src/users.js) | Accounts: each person's tracker, mailbox and Groq key; account deletion |
| [`src/secrets.js`](src/secrets.js) | Encryption for stored Groq keys and Gmail sign-ins |
| [`src/export.js`](src/export.js) | Excel export |
| [`src/calendar.js`](src/calendar.js) | The Calendar page's items and the private calendar feed |
| [`src/zones.js`](src/zones.js) | Dates in each person's own time zone |
| [`src/resume.js`](src/resume.js) | Resume versions, their PDFs, reading uploads, and rewrites accepted since a PDF was saved |
| [`src/extract-worker.js`](src/extract-worker.js) | Reads an uploaded PDF or Word file in a time-limited worker thread |
| [`src/insights.js`](src/insights.js) | How applications went by resume version and kind of role, for the AI; the preview's line layout |
| [`src/roles.js`](src/roles.js) | Sorting job titles into kinds of role and levels |
| [`src/ai.js`](src/ai.js) | The resume review and tailoring on OpenAI: limits, consent, and checking the answers |
| [`src/claims.js`](src/claims.js) | Whether a rewritten line only says what the person already said |
| [`src/tailor.js`](src/tailor.js) | Tailoring a resume to one job: what the AI is asked, checking it, the checklist |
| [`src/resumefile.js`](src/resumefile.js) | Laying a tailored resume out on the page, its PDF and Word files, and reading them back |
| [`src/tailored.js`](src/tailored.js) | Keeping tailored resumes and My facts, and changes by hand |
| [`src/pdfedit.js`](src/pdfedit.js) | Writing accepted rewrites into a copy of a resume PDF |
| [`src/mays.js`](src/mays.js) | The Mays Business School format's rules: what goes in each corner of an entry |
| [`src/latex.js`](src/latex.js) | The Mays format in LaTeX: writing a resume as LaTeX, reading its text back, changing a bullet |
| [`src/compile.js`](src/compile.js) | Compiling LaTeX into a PDF on an online LaTeX compiler |
| [`src/lines.js`](src/lines.js) | Telling when a bullet wrapped onto another line |
| [`src/textpdf.js`](src/textpdf.js) | Plain PDFs of the demo's resumes |
| [`src/releases.js`](src/releases.js) | The "What's new" note, and the one-time re-scan after a sorting change |
| [`src/rescan-all.js`](src/rescan-all.js) | That one-time re-scan of everyone's emails |
| [`src/access.js`](src/access.js) | Invite requests from the landing page, and rate limits |
| [`src/dbcopy.js`](src/dbcopy.js) | Copying every row between two databases (`npm run copy-db`) |
| [`src/backup.js`](src/backup.js) | Encrypted backups of the database, and putting one back |
| [`src/health.js`](src/health.js) | Whether storage answers, for `/healthz/ready` |
| [`src/demo.js`](src/demo.js) | Sample data for demo mode |
| [`public/`](public/) | Dashboard: `index.html`, `styles.css`, and its scripts in `public/js/` (one per page or part, loaded in order) |
| [`src/input.js`](src/input.js) | Checks on the text fields the API is sent |
| [`test/`](test/) | Test suites, and the labeled emails in `test/fixtures/` |
| [`scripts/needs-approval.js`](scripts/needs-approval.js) | Which pull requests wait for the owner (see [docs/AUTONOMY.md](docs/AUTONOMY.md)) |
| [`scripts/eval.js`](scripts/eval.js) | Scores sorting on the labeled emails |

## Deploy your own

It runs on free tiers (Render, Supabase, Groq, Google Cloud); Resume insights' AI also needs an OpenAI key. See **[docs/DEPLOY.md](docs/DEPLOY.md)** for the
step-by-step setup and every configuration option.
