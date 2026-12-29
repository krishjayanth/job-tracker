// Whether a line written by the AI only says things the person has already said. Every
// rewrite (the review's, Check fit's, a tailored resume's) goes through here before anyone
// sees it. The AI is asked to be honest too, but asking isn't a check: told a posting wants
// Kubernetes, a model will happily add Kubernetes.
//
// It's deliberately strict: a number, a named tool, a lead role or a business result has to
// be in the words the line rests on. A line held back by mistake costs the person a nicer
// sentence; one let through by mistake costs them an interview.
import { BULLET, bodyOf, carryOnCount } from './lines.js';

// A blank for the person to fill in ("[X%]", "[N]"). Never allowed to reach a resume.
export const PLACEHOLDER = /\[[^\]\n]{0,24}\]/;

// One spelling for names written several ways.
const SAME = {
  postgres: 'postgresql', k8s: 'kubernetes', golang: 'go', js: 'javascript', ts: 'typescript', nodejs: 'node', reactjs: 'react',
  vuejs: 'vue', nextjs: 'next', expressjs: 'express', sklearn: 'scikit', cpp: 'c++', csharp: 'c#', tf: 'terraform',
};
const norm = word => {
  let w = word.toLowerCase().replace(/’/g, "'").replace(/'s$/, '').replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}+#]+$/gu, '').replace(/\.js$/, '');
  if (SAME[w]) return SAME[w];
  if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') && !LOWER_TOOLS.has(w)) w = w.slice(0, -1);
  return w;
};
// Words, with "CI/CD" and "React-based" as two each. Dots inside a name stay ("Node.js").
const wordsIn = text => String(text ?? '').split(/[\s/–—-]+/).map(w => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}+#%]+$/gu, '')).filter(Boolean);

// Whether `text` names `term`, as whole words: "Java" isn't in "JavaScript", and "Go" isn't
// in "Google".
export function hasTerm(text, term) {
  const want = wordsIn(term).map(norm);
  if (!want.length) return false;
  const have = wordsIn(text).map(norm);
  return have.some((_, i) => want.every((w, k) => have[i + k] === w));
}

// Tools people write in small letters. Only words that mean nothing else: "react", "go" and
// "spark" are left to the capital letter that names them.
const LOWER_TOOLS = new Set(`kubernetes docker terraform ansible jenkins kafka redis mongodb postgresql mysql sqlite graphql grpc pytorch tensorflow
  pandas numpy scikit python javascript typescript java kotlin scala django fastapi angular svelte webpack hadoop airflow snowflake databricks tableau
  figma storybook selenium playwright cypress pytest linux azure aws gcp firebase supabase elasticsearch grafana prometheus langchain langgraph`.split(/\s+/));

const NUMBER_WORDS = { two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9', ten: '10', eleven: '11', twelve: '12' };
// Amounts with no digits in them, by how they start.
const AMOUNTS = ['dozen', 'hundred', 'thousand', 'million', 'billion', 'doubl', 'tripl', 'quadrupl', 'halv', 'tenfold', 'twofold'];
// Being in charge of something or someone.
const LEADING = ['led', 'lead', 'leading', 'leader', 'manag', 'direct', 'head', 'spearhead', 'found', 'supervis', 'oversaw', 'overs', 'own', 'mentor', 'architect', 'captain', 'president', 'co-found', 'chair'];
const LEADING_CLAIM = /\b(led|leading|managed|managing|directed|directing|headed|spearheaded|spearheading|founded|supervised|supervising|oversaw|overseeing|owned|owning|mentored|mentoring|architected|architecting)\b/i;
// Results a business would measure, with other words that say the same thing.
const RESULTS = {
  revenue: ['revenue', 'sale'], sales: ['sale', 'revenue'], profit: ['profit'], conversion: ['conver', 'sign-up', 'signup'], retention: ['retention', 'retain', 'churn'],
  churn: ['churn', 'retention'], engagement: ['engage', 'active'], latency: ['latency', 'load time', 'response time', 'faster', 'speed', 'second', ' ms'],
  throughput: ['throughput', 'per second', 'per minute'], uptime: ['uptime', 'availab', 'downtime'], downtime: ['downtime', 'uptime', 'outage'],
  satisfaction: ['satisf', 'rating'], accuracy: ['accura', 'correct'], adoption: ['adopt', 'user', 'download', 'used by'], productivity: ['productiv', 'hours', 'saving', 'saved'],
};

const digitsIn = text => new Set((String(text ?? '').match(/\d+(?:[.,]\d+)*/g) ?? []).map(n => n.replace(/,/g, '')));
const percentsIn = text => new Set([...String(text ?? '').matchAll(/(\d+(?:[.,]\d+)*)\+?\s?(?:%|percent)/gi)].map(m => m[1].replace(/,/g, '')));

// What `line` claims that `evidence` doesn't: [{ kind, term }], empty when it all holds up.
// `evidence`: the person's own words the line rests on. `results: false` leaves out the
// business results, for a suggestion whose measure is a blank the person fills in.
export function unsupported(line, evidence, { results = true } = {}) {
  const text = String(line ?? '').replace(new RegExp(PLACEHOLDER, 'g'), ' ');
  const source = String(evidence ?? '');
  const low = source.toLowerCase();
  const have = new Set(wordsIn(source).map(norm));
  const out = [];
  const add = (kind, term) => { if (!out.some(x => x.kind === kind && x.term.toLowerCase() === term.toLowerCase())) out.push({ kind, term }); };

  const digits = digitsIn(source);
  for (const w of have) if (NUMBER_WORDS[w]) digits.add(NUMBER_WORDS[w]);
  for (const n of digitsIn(text)) if (!digits.has(n)) add('number', n);
  // "40 bugs" doesn't back up "40%".
  const percents = percentsIn(source);
  for (const n of percentsIn(text)) if (digits.has(n) && !percents.has(n)) add('number', `${n}%`);

  const words = wordsIn(text);
  words.forEach((word, i) => {
    const w = norm(word);
    if (!w || have.has(w) || /^\d/.test(word)) return;
    if (NUMBER_WORDS[w]) { if (!digits.has(NUMBER_WORDS[w])) add('number', word); return; }
    if (AMOUNTS.some(a => w.startsWith(a))) { if (!AMOUNTS.some(a => w.startsWith(a) && low.includes(a))) add('number', word); return; }
    // A name: a capital past the first word, a capital or a symbol inside it, or a tool that
    // is often written small.
    const named = (i > 0 && /^\p{Lu}/u.test(word)) || /^.+\p{Lu}/u.test(word) || /[+#]|\w\.\w/.test(word) || LOWER_TOOLS.has(w);
    if (named) add('name', word);
  });

  const lead = text.match(LEADING_CLAIM);
  if (lead) {
    const sourceWords = low.split(/[^\p{L}-]+/u);
    const led = sourceWords.filter(w => LEADING.some(l => (l.length <= 4 ? w === l || w === `${l}s` || w === `co-${l}` || (l === 'own' && /^own(ed|er|ing)$/.test(w)) || (l === 'head' && w === 'headed') : w.startsWith(l))));
    if (!led.length) add('lead', lead[0]);
    // Sharing the lead isn't having it.
    else if (led.every(w => w.startsWith('co-')) && !/\bco-/i.test(text)) add('lead', lead[0]);
  }
  if (results) {
    for (const [word, says] of Object.entries(RESULTS)) {
      if (new RegExp(`\\b${word}\\b`, 'i').test(text) && !says.some(s => low.includes(s))) add('result', word);
    }
  }
  return out;
}

// ---- the same facts, but saying something else -------------------------------------------------
// A line can use only the person's own words and numbers and still not say what they said:
// "Cut API calls by 40%" isn't "Cut costs by 40%", helping isn't doing, and a plan isn't a
// result. Like the rest, strict: what's unclear goes back to their own words.
const NOT = /\b(?:not|never|cannot|unable to|failed to|\w+n['’]t)\b/i;
const NONE = /\b(?:without|no|none|zero|nothing)\b|\w-free\b/i;
const PEOPLE = '(?:engineers?|people|colleagues?|students?|developers?|designers?|others|classmates?|members?|staff|peers?|analysts?|researchers?|volunteers?)';
const SERVED = '(?:customers?|patients?|clients?|guests?|residents?|visitors?|shoppers?|students?|families|children|callers|users?)';
// The person's own part in it: at the start, or after "and". Not what the thing they made does
// ("a tool that helped students"), nor helping people as the job itself ("Assisted 50 customers").
const HELPED = new RegExp(`(?:^\\W*|\\band\\s+|[,;]\\s*)(?:help(?:ed|ing)?|assist(?:ed|ing)?|support(?:ed|ing)|contribut(?:ed?|ing)|participat(?:ed|ing)|shadow(?:ed|ing))\\b(?!\\s+(?:[\\w+,-]+\\s+){0,3}${SERVED}\\b)|^\\W*work(?:ed|ing)\\s+(?:alongside|with\\s+(?:[\\w-]+\\s+){0,3}${PEOPLE})\\b`, 'i');
const SHARED = new RegExp(`\\b(?:help(?:ed|ing)|assist(?:ed|ing)|contribut(?:ed|ing|or|ions?)|shadow(?:ed|ing)|participat(?:ed|ing)|co-\\w+|co(?:authored|founded|wrote|led|developed|created)|collaborat\\w*|partnered|partnering|teammates?|alongside|join(?:ed|ing)|part of|(?:in|on|with) (?:a|an|the|my|our)\\s+(?:[\\w-]+\\s+){0,2}team|team of|with (?:[\\w-]+\\s+){0,3}${PEOPLE})\\b|(?:^\\W*|\\b(?:and|by)\\s+)support(?:ed|ing)\\b`, 'i');
// Said of something that wasn't, or isn't yet, done. "Proposed and built" was.
const UNSURE = [/\b(?:planned|proposed|intended to|planning to)\b(?! and \w+)/i, /(?<!^\W*)\b(?:estimated|projected|expected|potential(?:ly)?|forecast(?:ed)?)\b|^\W*(?:estimated|projected|expected|forecast(?:ed)?)\b(?=.*%)/i,
  /\b(?:prototyp\w*|mock-?ups?|proof of concept)\b/i, /\bup to\b/i, /\b(?:aim(?:ed|ing)|attempt(?:ed|ing)|tried|trying|hop(?:ed|ing)|work(?:ed|ing) toward) /i];
const UNFINISHED = /\b(?:currently|in progress|ongoing)\b/i, FINISHED = /^\W*(?!\w+ing\b)(?:\w+ed|built|led|wrote|made|ran|cut|shipped|won|grew|drove)\b/i;
const UP = /\b(?:increas\w+|rais(?:ed|ing)|gr[eo]w\w*|boost\w*|improv\w+)\b/i, DOWN = /\b(?:cut(?:ting)?|reduc\w+|decreas\w+|lower\w*|shr[aiu]nk\w*|drop\w*)\b/i;
// What a number counts: the words just before it and after it, up to where how it was done starts.
const HOW = /^(?:by|with|using|via|through|from|after|while|when|and|which|that|for|across|in|on|at)$/;
const FILLER = new Set('a an the of to by its their our my this these more less than over about around nearly almost only just per each every up down total new was were is are it be been as'.split(' '));
const stem = w => ALIKE.get(w) ?? w.replace(/(?:ing|ed|es|er|e)$/, '');
// Different words for the same thing being counted.
const ALIKE = new Map([['record', 'row', 'entry'], ['student', 'class', 'learner', 'pupil'], ['user', 'people', 'person', 'customer', 'visitor', 'member'], ['day', 'daily'], ['week', 'weekly'], ['month', 'monthly'], ['year', 'yearly', 'annually', 'annual'],
  ['bug', 'defect', 'issue', 'error', 'mistake'], ['sale', 'revenue'], ['hire', 'employee', 'recruit', 'starter'], ['cost', 'spend', 'spending'], ['time', 'latency'], ['test', 'testing']].flatMap(([first, ...others]) => [[first, first], ...others.map(o => [o, first])]));
function counted(text) {
  const out = new Map(); // number -> the words it goes with
  for (const part of String(text ?? '').split(/[;:()]|,(?!\d)|\.(?!\d)|\n/)) {
    const words = part.split(/[\s/–—-]+/).filter(Boolean);
    words.forEach((w, i) => {
      // Not the digit in a name ("EC2", "OAuth2").
      const n = /^[^\p{L}]*\d/u.test(w) ? w.match(/\d+(?:[.,]\d+)*/)[0].replace(/,/g, '') : null;
      if (!n || /^(?:19|20)\d\d$/.test(n)) return;
      const near = [];
      const take = x => { const k = stem(norm(x)); if (k.length > 1 && !FILLER.has(norm(x)) && !/\d/.test(x) && !UP.test(x) && !DOWN.test(x)) near.push(k); };
      // "Saved the team by caching 40%": what's before a "by" only counts when the number follows it.
      for (let k = i - 1, seen = 0; k >= 0 && seen < 5; k--, seen++) { if (HOW.test(words[k].toLowerCase()) && k !== i - 1) break; take(words[k]); }
      // "$50K in sales": what it's an amount of can come after an "in" or "of".
      const next = /^(?:in|of)$/.test(words[i + 1]?.toLowerCase()) ? i + 2 : i + 1;
      for (let k = next, seen = 0; k < words.length && seen < 3 && !HOW.test(words[k].toLowerCase()); k++, seen++) take(words[k]);
      out.set(n, [...(out.get(n) ?? []), ...near]);
    });
  }
  return out;
}

// What `line` changes about `source`, the person's own words it rests on: [{ kind, term }] as
// unsupported() gives.
export function changedMeaning(line, source) {
  const text = String(line ?? ''), from = String(source ?? '');
  const out = [];
  for (const re of [NOT, NONE]) {
    if (re.test(from) !== re.test(text)) out.push({ kind: 'not', term: (from.match(re) ?? text.match(re))[0] });
  }
  if (HELPED.test(from) && !SHARED.test(text)) out.push({ kind: 'helped', term: from.match(HELPED)[0] });
  for (const re of UNSURE) if (re.test(from) && !re.test(text)) out.push({ kind: 'unsure', term: from.match(re)[0] });
  if (UNFINISHED.test(from) && !UNFINISHED.test(text) && FINISHED.test(text)) out.push({ kind: 'unsure', term: from.match(UNFINISHED)[0] });
  const was = counted(from);
  for (const [n, words] of counted(text)) {
    const own = was.get(n);
    if (own?.length && words.length && !words.some(w => own.some(o => o === w || (w.length > 3 && o.length > 3 && (o.startsWith(w) || w.startsWith(o)))))) out.push({ kind: 'measure', term: n });
  }
  if (/\d/.test(text) && ((UP.test(text) && DOWN.test(from) && !UP.test(from) && !DOWN.test(text)) || (DOWN.test(text) && UP.test(from) && !DOWN.test(from) && !UP.test(text)))) {
    out.push({ kind: 'direction', term: (text.match(UP) ?? text.match(DOWN))[0] });
  }
  return out;
}

// The same in words for the person (and for the AI, asked to put a line right).
export function explainUnsupported(list) {
  const of = kind => list.filter(x => x.kind === kind).map(x => `"${x.term}"`).join(', ');
  return [
    of('number') && `the number ${of('number')} isn't in your resume or facts for this`,
    of('name') && `${of('name')} isn't mentioned in your resume or facts for this`,
    of('lead') && `nothing says you ${list.find(x => x.kind === 'lead').term.toLowerCase()} this on your own`,
    of('result') && `nothing says this changed ${of('result').replaceAll('"', '')}`,
    of('not') && `one says ${of('not')} and the other doesn't`,
    of('helped') && `you said ${of('helped')}, and this reads as yours alone`,
    of('unsure') && `it leaves out ${of('unsure')}`,
    of('measure') && `the number ${of('measure')} was about something else`,
    of('direction') && `${of('direction')} is the other way round`,
  ].filter(Boolean).join('; ');
}

// What line `i` of a resume's text rests on: the whole bullet (with any lines it wrapped
// onto) and the title lines over it, which name the job and often the tools.
export function evidenceAt(text, i) {
  const lines = String(text).split('\n');
  if (!lines[i]) return '';
  const own = lines.slice(i, i + 1 + carryOnCount(lines, i)).map(bodyOf).join(' ');
  if (!BULLET.test(lines[i])) return own;
  let at = i - 1;
  // Past this job's other bullets, and the lines they wrapped onto, to its title.
  while (at >= 0 && lines[at].trim()) {
    if (BULLET.test(lines[at])) { at--; continue; }
    let b = at - 1;
    while (b >= 0 && lines[b].trim() && !BULLET.test(lines[b])) b--;
    if (b >= 0 && BULLET.test(lines[b]) && carryOnCount(lines, b) >= at - b) { at = b; continue; }
    break;
  }
  const titles = [];
  while (at >= 0 && titles.length < 2 && lines[at].trim() && !BULLET.test(lines[at])) titles.unshift(lines[at--].trim());
  return [...titles, own].join('\n');
}
