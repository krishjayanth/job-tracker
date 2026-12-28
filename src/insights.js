// What the AI is told about how your applications went (see reviewInput in ai.js): which
// moved forward, grouped by the resume they were sent with, the kind of role and level.
// nuj doesn't judge the resume itself: reading it, its skills and the job descriptions is
// all left to the AI. Also the preview's line layout. Worked out on each request.
import { stagePath } from './stages.js';
import { roleFunction, roleLevel } from './roles.js';
import { versionFor, currentVersion } from './resume.js';
import { BULLET, carriesOn } from './lines.js';

// Below this many finished applications, a group's rate says more about luck than the resume.
export const MIN_GROUP = 5;

// forward: reached an assessment or interview (or an offer)
// stalled: rejected before that, or no reply for weeks
// pending: still waiting, or withdrawn before hearing anything; left out of the rates
export function outcomeOf(app, { ghostDays }) {
  const path = app.path ?? stagePath(app, { ghostDays });
  if (path.includes('oa') || path.includes('interview') || app.status === 'offer') return 'forward';
  if (app.status === 'rejected' || path.at(-1) === 'no_response') return 'stalled';
  return 'pending';
}

// Reaching an interview is the stronger sign: for internships an online assessment often
// goes to everyone who applies.
export function reachedInterview(app, { ghostDays }) {
  const path = app.path ?? stagePath(app, { ghostDays });
  return path.includes('interview') || app.status === 'offer';
}

function groupBy(apps, keyOf, outcomes, interviews) {
  const groups = new Map();
  for (const a of apps) {
    const key = keyOf(a);
    if (key == null) continue;
    const g = groups.get(key) ?? { key, total: 0, counted: 0, forward: 0, interviews: 0, ids: [] };
    g.total++;
    g.ids.push(a.id);
    const o = outcomes.get(a.id);
    if (o !== 'pending') g.counted++;
    if (o === 'forward') g.forward++;
    if (interviews.has(a.id)) g.interviews++;
    groups.set(key, g);
  }
  return [...groups.values()]
    .map(g => ({ ...g, rate: g.counted >= MIN_GROUP ? g.forward / g.counted : null }))
    .sort((a, b) => (b.rate ?? -1) - (a.rate ?? -1) || b.total - a.total);
}

// ---- the resume preview ---------------------------------------------------------------
const HEADING = /^\s*(summary|profile|objective|about( me)?|(work |professional |relevant )?experience|employment( history)?|work history|education|(technical )?skills|technologies|tools|projects?|personal projects|activities|leadership|volunteer(ing)?|awards?|honou?rs|certifications?|publications|interests|languages|coursework|achievements|extracurriculars?)\s*:?\s*$/i;
const CONTACT = /@|https?:|www\.|linkedin|github|\+?\d[\d ()-]{7,}|·|\|/i;

// Ways to reach someone, wherever they are on a resume.
const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
const PHONE = /(?:\+?\d{1,3}[\s.-]?)?(?:\(\d{3}\)|\b\d{3})[\s.-]?\d{3}[\s.-]\d{4}\b/g;
const PROFILE = /(?:https?:\/\/)?(?:www\.)?(?:linkedin\.com|github\.com|gitlab\.com)\/[\w./%-]+/gi;
const reaches = line => [EMAIL, PHONE, PROFILE].some(re => line.search(re) >= 0);
// A line that's only a town: "College Station, TX", "Frisco, Texas".
const TOWN = /^\s*[A-Z][\w.' -]{1,30},\s*(?:[A-Z]{2}|[A-Z][a-z]+(?: [A-Z][a-z]+)?)(?:,? \d{5})?\s*$/;

// What kind of line each is, for laying the preview out like a resume. `headerEnd` is where
// the first heading or bullet is: contact details can run over several lines above it.
function lineKind(line, i, firstText, headerEnd) {
  if (!line.trim()) return 'blank';
  if (i === firstText && !HEADING.test(line)) return reaches(line) ? 'contact' : 'name';
  if (BULLET.test(line)) return 'bullet';
  if (HEADING.test(line) || (/^[^a-z]{3,40}$/.test(line.trim()) && /[A-Z]/.test(line))) return 'heading';
  if (i <= firstText + 3 && CONTACT.test(line)) return 'contact';
  if (i < headerEnd && (reaches(line) || TOWN.test(line))) return 'contact';
  return 'text';
}

// Every line of a resume with what kind of line it is, for laying the preview out like a
// resume (and the demo's PDFs). `at` is where a bullet's own text starts. A line that only
// carries a wrapped bullet on is 'cont', laid out as part of that bullet rather than as a
// line of its own (see lines.js). The page marks only the bullets the AI's review is about;
// it doesn't judge lines itself.
export function layoutLines(text) {
  const lines = text.split('\n');
  const firstText = lines.findIndex(l => l.trim());
  const firstPart = lines.findIndex((l, i) => i >= firstText && (BULLET.test(l) || HEADING.test(l)));
  const headerEnd = firstPart < 0 ? Math.min(lines.length, firstText + 4) : Math.min(firstPart, firstText + 12);
  const out = [];
  lines.forEach((line, i) => {
    let kind = lineKind(line, i, firstText, headerEnd);
    const prev = out[i - 1];
    if ((kind === 'text' || kind === 'heading') && (prev?.kind === 'bullet' || prev?.kind === 'cont') && carriesOn(prev.text, line)) kind = 'cont';
    out.push({ kind, text: line, at: kind === 'bullet' ? line.match(BULLET)[0].length : 0 });
  });
  return out;
}

// Ways to reach someone that are only looked for when taking them out, not when laying a resume
// out: a phone written with a country code ("+44 20 7946 0958", but not "C++17 2022 - 2023"),
// any web address, and a street address ("2024 Mount St. Mary's" is a year and a college).
const PHONE_ABROAD = /(?<![\w+])\+\d(?:[\s().-]*\d){7,14}/g;
const LINK = /\b(?:https?:\/\/|www\.)[^\s,;|)]+/gi;
const HOUSE = String.raw`\b(?!(?:19|20)\d\d\b)\d{1,6}[A-Z]?\s+(?:[NSEW]\.?\s+)?(?:[A-Z][\w'-]*\s+){1,3}`;
const FLAT = String.raw`(?:,?\s*(?:Apt|Unit|Suite|#)\.?\s*\w+)?`;
const STREET = new RegExp(String.raw`${HOUSE}(?:Street|St(?!\.?\s+[A-Z])|Avenue|Ave|Road|Rd|Lane|Ln|Boulevard|Blvd|Parkway|Pkwy)\b\.?${FLAT}`, 'g');
// These words mean other things too ("12 Data Drive events"), so only at the top of a resume.
const STREET_ON_TOP = new RegExp(String.raw`${HOUSE}(?:Drive|Dr|Court|Ct|Place|Pl|Terrace|Way|Circle|Cir|Trail|Highway|Hwy)\b\.?${FLAT}`, 'g');
// A site of their own, by its ending. Tools named like one aren't.
const SITE = /^(?:www\.)?(?:[a-z\d-]+\.)+(?:com|io|dev|org|me|net|app|co|ai|xyz|tech|site|page|info|edu|design|codes?|studio|online|website|blog|name|us|uk|ca|in|de|fr|eu|au|nz|ie|sg|nl|es|it|ch|se|no|pl|br|jp)(?:\/\S*)?$/i;
const TOOL = /^(?:asp|ado|vb|ml)\.net$|^(?:socket|draw)\.io$/i;
const exactly = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');

// Who a resume is about, from the lines over its first heading: patterns for their name and
// their own details, to take out wherever else they turn up. However the top is laid out:
// name alone, name and job title, or everything on one line.
export function personOf(text) {
  const lines = String(text ?? '').split('\n');
  const first = lines.findIndex(l => l.trim());
  if (first < 0 || HEADING.test(lines[first])) return [];
  const body = lines.findIndex((l, i) => i >= first && (BULLET.test(l) || HEADING.test(l)));
  const top = lines.slice(first, body < 0 ? first + 4 : Math.min(body, first + 12)).map(l => l.trim()).filter(Boolean);
  const out = [];
  const add = (source, to) => out.push({ re: new RegExp(`(?<![\\p{L}\\p{N}_])${source}(?![\\p{L}\\p{N}_])`, 'giu'), to });

  const name = top[0].split(/\s*[|·•,]\s*|\s+[–—-]\s+|\t/)[0].replace(EMAIL, '').trim();
  const words = name.split(/\s+/);
  if (words.length >= 2 && words.length <= 5 && words.every(w => /^\p{Lu}[\p{L}.'’-]*$/u.test(w))) {
    // With or without what's in the middle ("Sam Q. Example").
    add(`${exactly(words[0])}(?:\\s+[\\p{L}.'’-]+){0,${Math.max(1, words.length - 2)}}?\\s+${exactly(words.at(-1))}`, '[Name]');
  } else if (name.length > 3 && !SITE.test(name) && !/\d/.test(name)) add(exactly(name), '[Name]');

  const details = new Set();
  for (const line of top) {
    for (const m of line.matchAll(STREET_ON_TOP)) details.add(exactly(m[0].trim()));
    for (const word of line.replace(EMAIL, ' ').split(/[\s,|·•()<>;]+/)) {
      const site = word.replace(/^https?:\/\//i, '').replace(/[./]+$/, '');
      if (SITE.test(site) && !TOOL.test(site)) details.add(exactly(site));
    }
    // Their number however it's written further down: "5555550100", "555.555.0100".
    for (const m of line.match(/\+?\d[\d\s().-]{6,}\d/g) ?? []) {
      const digits = m.replace(/\D/g, '');
      const years = /^(?:(?:19|20)\d\d){2}$/.test(digits);
      if (!years && digits.length >= 8 && digits.length <= 15) {
        const spaced = d => [...d].join('[\\s().-]*');
        // The country code may be left off.
        details.add(digits.length > 10 ? `(?:\\+?${spaced(digits.slice(0, -10))}[\\s().-]*)?${spaced(digits.slice(-10))}` : spaced(digits));
      }
    }
  }
  for (const d of [...details].slice(0, 20)) add(d, '[contact]');
  return out;
}

// Emails, phone numbers, links, street addresses and the person's own name and details taken
// out of any text of theirs. `person`: what personOf found. A town stays: jobs have those too.
export function scrub(text, person = []) {
  let out = String(text ?? '').replace(EMAIL, '[email]').replace(PROFILE, '[link]').replace(LINK, '[link]').replace(PHONE, '[phone]').replace(PHONE_ABROAD, '[phone]').replace(STREET, '[address]');
  for (const { re, to } of person) out = out.replace(re, to);
  return out;
}
// The same for everything inside a list or an object, whatever its fields are called, so a
// field added later can't be forgotten.
export function scrubAll(value, person) {
  if (typeof value === 'string') return scrub(value, person);
  if (Array.isArray(value)) return value.map(v => scrubAll(v, person));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrubAll(v, person)]));
  return value;
}
export const nameOn = text => layoutLines(text).find(l => l.kind === 'name')?.text.trim() ?? '';

// The resume without the name and contact lines at the top, for sending to OpenAI: the
// review doesn't need to know who you are or how to reach you. The same details further down
// (a footer, a second page's header) go too.
export function withoutContact(text) {
  const person = personOf(text);
  return layoutLines(text)
    .map(l => (l.kind === 'name' ? '[Name]' : l.kind === 'contact' ? '[Contact details]' : scrub(l.text, person)))
    .join('\n');
}

// ---- everything the AI is told ------------------------------------------------------
// `apps` are the person's applications, `versions` their resume versions (with text).
// `timeZone` is theirs: start dates are days on their own calendar.
export function computeInsights(apps, versions, { ghostDays, timeZone }) {
  const outcomes = new Map(apps.map(a => [a.id, outcomeOf(a, { ghostDays })]));
  const interviews = new Set(apps.filter(a => reachedInterview(a, { ghostDays })).map(a => a.id));
  const counted = apps.filter(a => outcomes.get(a.id) !== 'pending');
  const forward = counted.filter(a => outcomes.get(a.id) === 'forward').length;
  const byVersion = versions.length
    ? groupBy(apps, a => versionFor(a, versions, timeZone)?.id, outcomes, interviews).map(g => ({ ...g, name: versions.find(v => v.id === g.key).name }))
    : [];
  const byFunction = groupBy(apps, a => roleFunction(a.role), outcomes, interviews);
  const byLevel = groupBy(apps, a => roleLevel(a.role), outcomes, interviews);
  const current = currentVersion(versions, { timeZone });
  return {
    total: apps.length,
    counted: counted.length,
    pending: apps.length - counted.length,
    forward,
    interviews: interviews.size,
    rate: counted.length ? forward / counted.length : null,
    byVersion,
    byFunction,
    byLevel,
    // The kinds of role most of the applications are for.
    mainKinds: byFunction.filter(g => g.key !== 'Not known').sort((a, b) => b.total - a.total).slice(0, 2).map(g => g.key),
    currentId: current?.id ?? null,
  };
}
