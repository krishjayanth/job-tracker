// LLM classifier via GroqCloud (https://console.groq.com). Each person brings their own
// API key (the server's GROQ_API_KEY covers only the owner). Without one, emails are
// sorted by the built-in rules. Default model: openai/gpt-oss-20b, with strict JSON-schema output.
import Groq from 'groq-sdk';
import { recordError } from './errors.js';
import { readyIn, sending, answered, refused, secondsToRead } from './pace.js';

export const MODEL = process.env.GROQ_MODEL || 'openai/gpt-oss-20b';
export const SERVER_KEY = process.env.GROQ_API_KEY || '';

// The free tier allows ~8K tokens/minute and ~200K/day for this model, so keep each
// request lean: an excerpt of the email (where the facts are). Medium reasoning reads
// tricky emails noticeably better; set GROQ_REASONING_EFFORT=low to spend fewer tokens.
const MAX_BODY_CHARS = 3_500;
const REASONING_EFFORT = process.env.GROQ_REASONING_EFFORT || 'medium';
const MAX_WAIT_SECONDS = 60; // longer than this and the email waits for a later sync
const MAX_ATTEMPTS = 3;

// One client per key, reused across syncs.
const clients = new Map();
export function groqClient(apiKey) {
  if (!apiKey) return null;
  if (!clients.has(apiKey)) clients.set(apiKey, new Groq({ apiKey, maxRetries: 0, timeout: 60_000 }));
  return clients.get(apiKey);
}

export const forgetClient = apiKey => clients.delete(apiKey);

// Groq keys look like gsk_ followed by letters and digits.
export const looksLikeGroqKey = key => /^gsk_[A-Za-z0-9]{20,}$/.test(key);

// Does Groq accept this key? true, false (rejected), or throws when Groq can't be reached.
export async function checkGroqKey(apiKey) {
  try {
    await new Groq({ apiKey, maxRetries: 1, timeout: 15_000 }).models.list();
    return true;
  } catch (err) {
    if (err.status === 401 || err.status === 403) return false;
    throw err;
  }
}

// Properties are generated in this order, so the model works through the email
// ("reasoning") before it commits to the answers.
const SCHEMA = {
  type: 'object',
  properties: {
    reasoning: { type: 'string' },
    is_job_application_email: { type: 'boolean' },
    stage: { type: 'string', enum: ['applied', 'oa', 'interview', 'offer', 'rejected', 'withdrawn'] },
    company: { type: 'string' },
    role: { type: 'string' },
    job_id: { type: 'string' },
    deadline: { type: 'string' },
    summary: { type: 'string' },
    confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
  },
  required: ['reasoning', 'is_job_application_email', 'stage', 'company', 'role', 'job_id', 'deadline', 'summary', 'confidence'],
  additionalProperties: false,
};

const SYSTEM = `You read one email from a job seeker's inbox and work out which of their job applications it is about and what it means for it.

Work through the email before answering, and write that thinking in "reasoning" (2-4 short sentences):
1. Who actually sent it and who is hiring? Hiring software (Workday, Greenhouse, iCIMS, Lever, Ashby, HackerRank, CodeSignal, HireVue, LinkedIn, Indeed) sends on an employer's behalf; find the employer in the subject, greeting, signature, links or body. A staffing agency or recruiter writing about a client counts as the client only if the client is named.
2. What is the email asking the candidate to do, or telling them? Judge by what it says, not by single words: "interview" in a subject can be an assessment, "thank you for applying" can open a rejection, "offer" can mean "offer you the chance to take a test".
3. Which job is it? Look for the title and any requisition/job ID anywhere in the email, including footers and links.

Then fill in:
- is_job_application_email: true only if the email is about the recipient's own application for a job (employment, an internship or a co-op): confirmation, assessment, interview, offer, rejection, withdrawal. false for any other kind of application, however it's worded: apartments and rentals, utilities and bill-splitting services, bank accounts, credit cards and loans, insurance, school or university admissions, scholarships, visas and permits, memberships, and student clubs, societies, fraternities and sororities or volunteer roles, even when they hold "interviews" for "positions" like analyst or treasurer. Also false for job alerts, newsletters, marketing, event invites and recruiter outreach for jobs they didn't apply to. If the email never says it's about a job, it isn't one.
- stage:
  - applied: application received/submitted, or a status update with no new step.
  - oa: anything the candidate completes on their own without a live person: online assessments, coding tests, take-homes, personality or game-based tests, and AI interviews or recorded one-way video interviews (HireVue, Modern Hire, Spark Hire and similar), even when the email calls them an "interview".
  - interview: a conversation with a real person: phone screen, recruiter call, live video, technical or onsite interview, or scheduling one.
  - offer: an actual job offer.
  - rejected: they will not move forward (even if it thanks them for applying or for completing an assessment).
  - withdrawn: the candidate withdrew.
- company: the hiring company's commonly used name as written in the email, e.g. "Fidelity Investments", "Southwest Airlines". Sender addresses like fmr@myworkday.com use internal codes; find the real name in the text. Never the hiring software. Empty string if the email never names the employer.
- role: the job title only, without location, dates or ID. Empty string if not stated.
- job_id: the job/requisition/posting ID copied exactly as written (e.g. "R-574294", "JR2026958", "200046156"). Empty string if none. Never a phone number, zip code, candidate ID or year.
- deadline: when the candidate must act by (complete the assessment, reply, pick a time), as YYYY-MM-DD, worked out from the email's date if it says "within 5 days". Empty string if there is none. Not a date the company promises to reply by.
- summary: one short line saying what the email means for the candidate, e.g. "HireVue video interview to complete by Oct 30", "Rejected after the online assessment", "Application received for Data Analyst Intern".
- confidence: high if the employer and the stage are both clear from the email; medium if you had to infer one of them; low if you are guessing which employer or job this is.`;

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---- asking, within Groq's limits --------------------------------------------------
// About what a request counts as: its text, and room to think and answer.
const tokensIn = req => Math.ceil(req.messages.reduce((n, m) => n + m.content.length, 0) / 3.5) + 800;

// The answer, or null when Groq has no room for it (see pace.js). With `wait`, a short wait
// is waited out; without, it's asked only if it can go now. `onLimited` hears about a null.
async function ask(client, req, { wait = true, onLimited } = {}) {
  const tokens = tokensIn(req);
  for (let attempt = 1; ; attempt++) {
    const seconds = readyIn(client, req.model, tokens);
    if (seconds > (wait ? MAX_WAIT_SECONDS : 0)) break;
    if (seconds > 0) await sleep(seconds * 1000 + 250);
    sending(client, req.model, tokens);
    try {
      const call = client.chat.completions.create(req);
      const { data, response } = call.withResponse ? await call.withResponse() : { data: await call };
      answered(client, req.model, response?.headers, data.usage);
      return data;
    } catch (err) {
      if (err.status !== 429) throw err;
      const seconds = refused(client, req.model, err);
      // Expected on the free plan and made up for later, so it isn't an error to look into.
      if (seconds > MAX_WAIT_SECONDS) console.log(`[groq] limit reached; asking again in ${Math.round(seconds)}s`);
      if (!wait || attempt >= MAX_ATTEMPTS) break;
    }
  }
  onLimited?.();
  return null;
}

// About how long the AI needs for this many emails, in seconds.
export const secondsToReadWithGroq = (client, emails) => secondsToRead(client, MODEL, emails);

// Groq itself being down or out of reach, rather than refusing this one email.
export const groqDown = err => err.status >= 500 || err instanceof Groq.APIConnectionError;

// ---- is this about a job at all? -------------------------------------------------
// Only asked when the free checks can't tell (see jobcheck.js). A short excerpt and little
// thinking, so it costs a fraction of the full read and saves that read entirely for the
// rental and utility emails it turns away. It uses the main model unless GROQ_GATE_MODEL
// names a smaller one: Groq retired llama-3.1-8b-instant (August 2026) and names
// gpt-oss-20b, the main model, as its replacement.
export const GATE_MODEL = process.env.GROQ_GATE_MODEL || MODEL;
const GATE_SYSTEM = `You decide whether an email is about the recipient's own application for a JOB (employment, internship, co-op) with an employer.
Answer false for every other kind of application or account: apartments, rentals and housing; utilities and bill-splitting services; banks, credit cards, loans and insurance; schools, admissions and scholarships; visas and permits; memberships and subscriptions; student clubs, societies, fraternities and sororities, even when they "interview" for "positions". Also false for job alerts and newsletters.
Reply with JSON only: {"job": true or false, "why": "a few words"}`;

// true / false, or undefined when Groq can't answer now (the full read then decides).
// Groq retires models now and then. When a small GROQ_GATE_MODEL is gone, the job check
// moves to the main model until the server restarts, instead of failing on every unclear
// email.
let configured = GATE_MODEL;
let gateGone = false;
const modelGone = err => err.status === 404 || err.error?.error?.code === 'model_not_found' || err.code === 'model_not_found';
export const gateModel = () => (gateGone ? MODEL : configured);
export function resetGateModelForTests(model = GATE_MODEL) { configured = model; gateGone = false; }
// Models that think before they answer, which counts towards the token limit: they get
// low effort and room to finish, where a small plain model needs only a few tokens.
const thinks = model => model === MODEL || /gpt-oss|qwen3|deepseek-r1/i.test(model);

export async function isJobEmailWithGroq(client, { from, subject, body }, { userId = null, wait } = {}) {
  const model = gateModel();
  try {
    const res = await ask(client, {
      model,
      temperature: 0,
      ...(thinks(model) ? { reasoning_effort: 'low', max_completion_tokens: 400 } : { max_completion_tokens: 60 }),
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: GATE_SYSTEM },
        { role: 'user', content: `From: ${from}\nSubject: ${subject}\n\n${body.slice(0, 700)}` },
      ],
    }, { wait });
    if (!res) return undefined;
    const out = JSON.parse(res.choices[0]?.message?.content || '{}');
    return typeof out.job === 'boolean' ? out.job : undefined;
  } catch (err) {
    if (err.status === 401 || err.status === 403) throw err; // the key itself is bad
    if (model !== MODEL && modelGone(err)) {
      gateGone = true;
      console.warn(`[groq] ${model} isn't available; the job check uses ${MODEL} instead`);
      recordError('groq', `${model} isn't available on Groq; the job check uses ${MODEL} instead. Set GROQ_GATE_MODEL to another model from Groq's list, or remove it to use ${MODEL}`, { level: 'warning' });
      return isJobEmailWithGroq(client, { from, subject, body }, { userId, wait });
    }
    console.warn(`[groq] job check failed: ${err.message}`);
    recordError('groq', err, { userId, level: 'warning', detail: 'The job check; the full read decided instead' });
    return undefined;
  }
}

// ---- which of your applications is it? ----------------------------------------------
// When you have several applications at one company and the email names no role or ID,
// show the model those applications and let it pick, instead of guessing the latest.
const PICK_SCHEMA = {
  type: 'object',
  properties: { reasoning: { type: 'string' }, choice: { type: 'integer' }, confidence: { type: 'string', enum: ['high', 'medium', 'low'] } },
  required: ['reasoning', 'choice', 'confidence'],
  additionalProperties: false,
};

// Returns the index into `candidates`, or -1 when it can't tell (or Groq can't answer now).
export async function pickApplicationWithGroq(client, { from, subject, body }, candidates, { userId = null, wait, onLimited } = {}) {
  const list = candidates.map((a, i) =>
    `${i}. ${a.role || 'role unknown'}${a.jobId ? ` (job ID ${a.jobId})` : ''}, status ${a.status}, applied ${a.appliedAt.slice(0, 10)}; emails: ${a.subjects.join(' | ') || 'none'}`).join('\n');
  try {
    const res = await ask(client, {
      model: MODEL,
      temperature: 0,
      reasoning_effort: 'low',
      max_completion_tokens: 600,
      response_format: { type: 'json_schema', json_schema: { name: 'pick_application', strict: true, schema: PICK_SCHEMA } },
      messages: [
        { role: 'system', content: 'A job seeker has several applications at the same company. Decide which one this email is about, using the role, job ID, dates and the subjects of earlier emails. Reply with the number of the application, or -1 if the email could be about more than one of them.' },
        { role: 'user', content: `Applications:\n${list}\n\nEmail:\nFrom: ${from}\nSubject: ${subject}\n\n${body.slice(0, 1500)}` },
      ],
    }, { wait, onLimited });
    if (!res) return -1;
    const out = JSON.parse(res.choices[0]?.message?.content || '{}');
    const i = Number.isInteger(out.choice) ? out.choice : -1;
    return i >= 0 && i < candidates.length && out.confidence !== 'low' ? i : -1;
  } catch (err) {
    if (err.status === 401 || err.status === 403) throw err;
    console.warn(`[groq] picking an application failed: ${err.message}`);
    recordError('groq', err, { userId, level: 'warning', detail: 'Picking between applications; left for the person to check' });
    return -1;
  }
}

// ---- read the email ---------------------------------------------------------------

// Groq took the request, but the model didn't finish an answer in the form asked for.
const badAnswer = err => err instanceof SyntaxError
  || (err.status === 400 && (err.error?.error?.code ?? err.code) === 'json_validate_failed');

// Returns {isJob, stage, company, role, jobId, deadline, summary, confidence, reasoning},
// or undefined when Groq can't answer now. An email whose answer comes back empty, cut short
// or malformed is asked about once more. The second go thinks less, which leaves more of the
// token limit for the answer. `onUnread` hears about it when that didn't help either, or
// when there was no room for it (`onLimited` then hears too).
export async function classifyWithGroq(client, email, { wait, onLimited, onUnread } = {}) {
  if (!client) return undefined;
  let failed, asked = false;
  for (const effort of [REASONING_EFFORT, 'low']) {
    try {
      const res = await ask(client, readRequest(email, effort), { wait, onLimited });
      if (!res && !asked) return undefined;
      if (!res) break;
      asked = true;
      failed = null;
      const choice = res.choices[0];
      if (choice.finish_reason === 'stop' && choice.message.content) return readingFrom(JSON.parse(choice.message.content));
    } catch (err) {
      if (!badAnswer(err)) throw err;
      asked = true;
      failed = err;
    }
  }
  onUnread?.();
  if (failed) throw failed;
  return undefined;
}

function readRequest({ from, subject, date, body }, effort) {
  return {
    model: MODEL,
    temperature: 0,
    reasoning_effort: effort,
    max_completion_tokens: 2048,
    response_format: { type: 'json_schema', json_schema: { name: 'application_email', strict: true, schema: SCHEMA } },
    messages: [
      { role: 'system', content: SYSTEM },
      { role: 'user', content: `From: ${from}\nDate: ${date}\nSubject: ${subject}\n\n${body.slice(0, MAX_BODY_CHARS)}` },
    ],
  };
}

function readingFrom(out) {
  return {
    isJob: out.is_job_application_email,
    stage: out.stage,
    company: out.company.trim(),
    role: out.role.trim(),
    jobId: out.job_id.trim(),
    deadline: out.deadline.trim(),
    summary: out.summary.trim(),
    confidence: out.confidence,
    reasoning: out.reasoning.trim(),
  };
}
