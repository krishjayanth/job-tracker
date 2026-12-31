// Resumes as LaTeX, in the format of Texas A&M's Mays Business School (see mays.js). A version
// can keep its LaTeX: nuj writes it from a resume read into sections (see structureResume in ai.js, or resumeFromLines below), the
// person can edit it, and an accepted rewrite changes the matching \resumeItem. The text the
// AI reads and the preview shows is worked out from the LaTeX (latexToText), so the two
// never drift apart. Compiling to a PDF happens elsewhere (compile.js).

import { maysOrder, DATED, LABEL } from './mays.js';

export const MAX_LATEX = 60_000;

// The format's page and commands. A LaTeX resume that doesn't have the first line's words was
// made in another format (see isMays).
const PREAMBLE = String.raw`%-------------------------
% Resume in LaTeX, in the Mays Business School format
% Made with nuj
%-------------------------

\documentclass[letterpaper,11pt]{article}

\usepackage[letterpaper,margin=0.4in]{geometry}
\usepackage[T1]{fontenc}
\usepackage[utf8]{inputenc}
\usepackage{titlesec}
\usepackage{enumitem}
\usepackage[hidelinks]{hyperref}

% Carlito has the same letter widths as Calibri, the format's font
\IfFileExists{carlito.sty}{\usepackage[sfdefault,lf]{carlito}}{\usepackage[scaled=0.92]{helvet}\renewcommand{\familydefault}{\sfdefault}}

% Ensure that the PDF is machine readable (ATS parsable)
\input{glyphtounicode}
\pdfgentounicode=1

\pagestyle{empty}
\urlstyle{same}
\setlength{\parindent}{0pt}
\setlength{\parskip}{0pt}
\setlength{\topskip}{17.5bp}
\raggedbottom
\raggedright
\AtBeginDocument{\fontsize{11bp}{13.4bp}\selectfont}

% Section headings: bold capitals over a line
\setcounter{secnumdepth}{0}
\titleformat{\section}{\bfseries}{}{0pt}{\MakeUppercase}[{\vspace{-0.75\baselineskip}\rule{\textwidth}{0.5pt}}]
\titlespacing*{\section}{0pt}{3bp}{-1bp}

%-------------------------
% Custom commands
\newcommand{\resumeName}[1]{{\centering\fontsize{20bp}{25bp}\selectfont\textbf{#1}\par}}
\newcommand{\resumeContact}[1]{\vspace{1.8bp}{\centering #1\par}}

% Something on the left, something on the right
\newcommand{\resumeRow}[2]{{\rightskip=0pt\parfillskip=0pt\noindent #1\hfill\mbox{#2}\par}}

% {employer, school or project}{place}{role, degree or tools}{dates}
\newcommand{\resumeSubheading}[4]{
  \vspace{2bp}
  \resumeRow{\textbf{#1}}{\textbf{#2}}
  \resumeRow{\textit{#3}}{\textit{#4}}
}
% {name}{dates}, for one with no second line
\newcommand{\resumeProjectHeading}[2]{
  \vspace{2bp}
  \resumeRow{\textbf{#1}}{\textit{#2}}
}

\newcommand{\resumeItemListStart}{\begin{itemize}[leftmargin=12.95bp, labelwidth=5.35bp, labelsep=4bp, align=left, nosep, label=\textbullet]}
\newcommand{\resumeItemListEnd}{\end{itemize}}
\newcommand{\resumeItem}[1]{\item {#1}}

% {label}{skills}; the label can be empty
\newcommand{\resumeSkill}[2]{\ifx\relax#1\relax\else\textbf{#1:} \fi #2\par}

%-------------------------------------------
`;
export const isMays = tex => /^%.*Mays Business School format/m.test(tex);

// ---- writing LaTeX ----------------------------------------------------------------------
// Characters LaTeX treats as commands, and typography pdflatex is happier spelling out.
const ESCAPES = { '\\': '\\textbackslash{}', '&': '\\&', '%': '\\%', $: '\\$', '#': '\\#', _: '\\_', '{': '\\{', '}': '\\}', '~': '\\textasciitilde{}', '^': '\\textasciicircum{}' };
const TYPOGRAPHY = { '–': '--', '—': '---', '‘': '`', '’': "'", '“': '``', '”': "''", '…': '\\ldots{}', '•': '\\textbullet{}', '|': '$|$', '<': '\\textless{}', '>': '\\textgreater{}', ' ': '~' };
export const escapeLatex = s => String(s ?? '')
  .replace(/[\\&%$#_{}~^]/g, c => ESCAPES[c])
  .replace(/[–—‘’“”…•|<> ]/g, c => TYPOGRAPHY[c])
  // A letter pdflatex's fonts don't have goes in without its accent ("Nguyễn" as "Nguyen"), and
  // anything else they lack (emoji, symbols) is left out rather than stopping the build.
  .replace(/[^\x00-\u017f–-‟…]/gu, c => c.normalize('NFD').replace(/[^\x20-\x7e]/g, ''));

const url = s => String(s).replace(/[\\{}%#]/g, '');

// `resume`: { name, contact: [{ text, url? }], sections: [{ title, kind, entries, skills, items }] }
//   kind 'entries' or 'projects': entries [{ title, date, subtitle, location, tech, bullets }],
//     whichever way round they were read (see maysOrder)
//   kind 'skills': skills [{ label, value }]
//   kind 'list': items [string]
// A bullet's words, with a label ("Awards:") in bold as the format has it.
const withLabel = b => {
  const label = String(b).match(LABEL)?.[0];
  return label ? `\\textbf{${escapeLatex(label)}}${escapeLatex(String(b).slice(label.length))}` : escapeLatex(b);
};

export function resumeToLatex(resume) {
  const out = [PREAMBLE, '\\begin{document}', '', `\\resumeName{${escapeLatex(resume.name || 'Your Name')}}`];
  const contact = (resume.contact || []).filter(c => c?.text).map(c => (c.url ? `\\href{${url(c.url)}}{${escapeLatex(c.text)}}` : escapeLatex(c.text)));
  if (contact.length) out.push(`\\resumeContact{${contact.join(' \\textbar{} ')}}`);
  out.push('');
  const item = b => `  \\resumeItem{${withLabel(b)}}`;
  const bulletList = list => (list?.length ? ['\\resumeItemListStart', ...list.map(item), '\\resumeItemListEnd'] : []);
  for (const s of resume.sections || []) {
    out.push(`\\section{${escapeLatex(s.title)}}`);
    if (s.kind === 'skills') {
      out.push(...(s.skills || []).map(k => `\\resumeSkill{${escapeLatex(k.label)}}{${escapeLatex(k.value)}}`), '');
      continue;
    }
    out.push(...bulletList(s.items));
    for (const e of s.entries || []) {
      // A line on its own (no dates, no second line, no bullets) can be a whole sentence, which
      // reads better as a bullet than as a title.
      if (!e.date && !e.subtitle && !e.location && !e.tech && !e.bullets?.length) { out.push(...bulletList([e.title])); continue; }
      const m = maysOrder({ title: e.title || '', right: e.date || '', subtitle: e.subtitle || '', subright: e.location || '', tech: e.tech || '' }, s.title, s.kind);
      const [title, right, under, underRight] = [[m.title, m.tech].filter(Boolean).join(' | '), m.right, m.subtitle, m.subright].map(escapeLatex);
      if (under || underRight) out.push('\\resumeSubheading', `  {${title}}{${right}}`, `  {${under}}{${underRight}}`);
      else if (title || right) out.push('\\resumeProjectHeading', `  {${title}}{${right}}`);
      out.push(...bulletList(e.bullets));
    }
    out.push('');
  }
  out.push('\\end{document}', '');
  return out.join('\n');
}

// The format filled with a made-up example, for someone with no resume yet to write over.
export const STARTER = resumeToLatex({
  name: 'Alex Example',
  contact: [{ text: '(555) 555-0100' }, { text: 'College Station, Texas' }, { text: 'alex@example.com', url: 'mailto:alex@example.com' }, { text: 'linkedin.com/in/alexexample', url: 'https://linkedin.com/in/alexexample' }],
  sections: [
    { title: 'Education', kind: 'entries', entries: [{ title: 'Lakeside University', date: 'Springfield, Illinois', subtitle: 'Bachelor of Science in Computer Science', location: 'May 2028', bullets: ['Awards: Lakeside Scholar', 'Relevant Coursework: Data Structures and Algorithms, Databases, Statistics'] }] },
    { title: 'Experience', kind: 'entries', entries: [
      { title: 'Harbor Labs', date: 'Springfield, Illinois', subtitle: 'Software Engineering Intern', location: 'June 2026 – August 2026', bullets: ['Cut page load time by 45% by caching search results in Redis', 'Caught 12 bugs before release by writing 60 automated tests for the booking page'] },
      { title: 'Data Club', date: 'Springfield, Illinois', subtitle: 'Vice President', location: 'September 2025 – Present', bullets: ['Doubled attendance to 80 students a week by starting hands-on workshops'] },
    ] },
    { title: 'Projects', kind: 'projects', entries: [{ title: 'Trail Finder', date: 'Springfield, Illinois', subtitle: 'React, Node.js, PostgreSQL', location: 'March 2026', bullets: ['Helped 300 hikers plan trips by building a map of trail conditions from public data'] }] },
    { title: 'Technical Skills', kind: 'skills', skills: [
      { label: 'Languages', value: 'Python, JavaScript, SQL, Java' },
      { label: 'Frameworks', value: 'React, Node.js, Flask' },
      { label: 'Tools', value: 'Git, Docker, PostgreSQL, Redis' },
    ] },
  ],
});

// ---- reading LaTeX back -----------------------------------------------------------------
// A small reader for what nuj writes and what people usually change in it:
// commands and their {braced} arguments. Anything else is read as plain text.

// The argument starting at `src[i]` (an opening brace), and where it ends.
function braced(src, i) {
  let depth = 0;
  for (let j = i; j < src.length; j++) {
    if (src[j] === '\\') { j++; continue; }
    if (src[j] === '{') depth++;
    else if (src[j] === '}' && --depth === 0) return { text: src.slice(i + 1, j), end: j + 1 };
  }
  return { text: src.slice(i + 1), end: src.length };
}

// `count` braced arguments after position `i`, skipping spaces and newlines between them.
function args(src, i, count) {
  const out = [];
  let at = i;
  for (let n = 0; n < count; n++) {
    while (/\s/.test(src[at] ?? '')) at++;
    if (src[at] !== '{') break;
    const a = braced(src, at);
    out.push(a.text);
    at = a.end;
  }
  return { args: out, end: at };
}

const UNESCAPE = [
  [/~/g, ' '], // before the written-out tilde, which is one
  [/\\textbackslash\{\}/g, '\\'], [/\\textasciitilde\{\}/g, '~'], [/\\textasciicircum\{\}/g, '^'], [/\\ldots\{\}/g, '…'],
  [/\\textbullet\{\}/g, '•'], [/\\textbar\{\}/g, '|'], [/\\textless\{\}/g, '<'], [/\\textgreater\{\}/g, '>'], [/\$\|\$/g, '|'],
  [/\\([&%$#_{}])/g, '$1'], [/---/g, '—'], [/--/g, '–'], [/``/g, '“'], [/''/g, '”'], [/`/g, '‘'],
];

// LaTeX inline markup as the words a reader sees: commands dropped, their arguments kept.
export function inlineText(tex) {
  let s = String(tex ?? '');
  s = s.replace(/%[^\n]*/g, (m, off) => (s[off - 1] === '\\' ? m : '')); // comments, not \%
  s = s.replace(/\\href\s*\{[^}]*\}/g, ''); // a link's address; its text follows in braces
  s = s.replace(/\\(?:vspace|hspace)\*?\s*\{[^}]*\}/g, '');
  s = s.replace(/\\\\/g, ' ');
  for (const [re, to] of UNESCAPE) s = s.replace(re, to);
  s = s.replace(/\\[a-zA-Z]+\*?/g, ''); // \textbf, \small, \underline…
  s = s.replace(/[{}]/g, '');
  return s.replace(/\s+/g, ' ').trim();
}

// Commands that shape the page rather than say anything.
const LAYOUT = /^\\(?:documentclass|usepackage|input|pagestyle|fancyhf|fancyfoot|renewcommand|newcommand|addtolength|urlstyle|raggedbottom|raggedright|setlength|titleformat|pdfgentounicode|begin|end|IfFileExists|setcounter|titlespacing|AtBeginDocument|fontsize|par|resumeSubHeadingListStart|resumeSubHeadingListEnd|resumeItemListStart|resumeItemListEnd|vspace|hspace)\b/;

// The resume's text, line by line, as nuj's other parts expect it (a name first, headings,
// "• " bullets), worked out from the LaTeX between \begin{document} and \end{document}.
export function latexToText(tex) {
  const start = tex.indexOf('\\begin{document}');
  const end = tex.lastIndexOf('\\end{document}');
  const body = tex.slice(start < 0 ? 0 : start + '\\begin{document}'.length, end < 0 ? tex.length : end);
  const lines = [];
  let i = 0;
  while (i < body.length) {
    const rest = body.slice(i);
    const cmd = rest.match(/^\\([a-zA-Z]+)\*?/);
    if (cmd) {
      const name = cmd[1];
      const at = i + cmd[0].length;
      if (name === 'section') {
        const a = args(body, at, 1);
        lines.push('', inlineText(a.args[0]));
        i = a.end;
        continue;
      }
      if (name === 'resumeSubheading') {
        const a = args(body, at, 4);
        const [t, d, sub, loc] = a.args.map(inlineText);
        lines.push([t, d].filter(Boolean).join(' '), [sub, loc].filter(Boolean).join(' '));
        i = a.end;
        continue;
      }
      if (name === 'resumeSubSubheading' || name === 'resumeProjectHeading') {
        const a = args(body, at, 2);
        lines.push(a.args.map(inlineText).filter(Boolean).join(' '));
        i = a.end;
        continue;
      }
      if (name === 'resumeSkill') {
        const a = args(body, at, 2);
        const [label, value] = a.args.map(inlineText);
        lines.push([label && `${label}:`, value].filter(Boolean).join(' '));
        i = a.end;
        continue;
      }
      if (name === 'resumeName' || name === 'resumeContact') {
        const a = args(body, at, 1);
        lines.push(inlineText(a.args[0]));
        i = a.end;
        continue;
      }
      if (name === 'resumeItem' || name === 'resumeSubItem') {
        const a = args(body, at, 1);
        lines.push(`• ${inlineText(a.args[0])}`);
        i = a.end;
        continue;
      }
      if (name === 'item') {
        // A plain \item, as in the skills list: up to the next \item or the list's end.
        const next = body.slice(at).search(/\\item\b|\\end\{itemize\}|\\resume/);
        const chunk = body.slice(at, next < 0 ? body.length : at + next);
        for (const part of chunk.split(/\\\\|\\par\b/)) {
          const text = inlineText(part);
          if (text) lines.push(text);
        }
        i = next < 0 ? body.length : at + next;
        continue;
      }
      if (LAYOUT.test(rest)) {
        const a = args(body, at, name === 'begin' && /^\\begin\{tabular/.test(rest) ? 2 : 1);
        i = a.end > at ? a.end : at;
        // An environment's [options], like the skills list's [leftmargin=0.15in, label={}].
        if (name === 'begin' && body[i] === '[') i = body.indexOf(']', i) + 1 || body.length;
        continue;
      }
    }
    // Plain text up to the next command that starts a new piece (the header, mostly).
    const next = body.slice(i + 1).search(/\\(?:section|resume[A-Za-z]*|item|begin|end)\b/);
    const chunk = body.slice(i, next < 0 ? body.length : i + 1 + next);
    for (const part of chunk.split(/\\\\|\\par\b/)) {
      const text = inlineText(part);
      if (text) lines.push(text);
    }
    i = next < 0 ? body.length : i + 1 + next;
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// ---- changing one bullet ------------------------------------------------------------------
const loose = s => String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}+#%]+/gu, ' ').trim();

// The LaTeX with the \resumeItem whose words are `from` changed to say `to` (escaped), or
// null when no bullet says that.
export function replaceItem(tex, from, to) {
  const want = loose(from);
  if (want.length < 8) return null;
  // Only in the document itself: the preamble uses \resumeItem{#1} to define other commands.
  const re = /\\resume(?:Sub)?Item\s*\{/g;
  re.lastIndex = Math.max(0, tex.indexOf('\\begin{document}'));
  let m;
  while ((m = re.exec(tex))) {
    const open = m.index + m[0].length - 1;
    const a = braced(tex, open);
    const have = loose(inlineText(a.text));
    if (have === want || (have.length >= 12 && (have.includes(want) || want.includes(have)))) {
      // A label that was bold stays bold.
      return `${tex.slice(0, open + 1)}${/^\s*\\textbf\{[^{}]*:\}/.test(a.text) ? withLabel(to) : escapeLatex(to)}${tex.slice(a.end - 1)}`;
    }
  }
  return null;
}

// ---- a resume read from its own lines, when there's no AI ----------------------------------
// A rough reading of the resume's lines (see layoutLines in insights.js): headings start
// sections, a line with a date range starts an entry, bullets belong to the entry above,
// "Label: things" lines under a skills heading become skills. The AI does this far better;
// this is what's used without it (and in the demo).
const DATE_AT_END = /\s+((?:(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+)?(?:19|20)\d{2}\s*[–—-]+\s*(?:(?:(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+)?(?:19|20)\d{2}|present|current)|(?:expected\s+)?(?:(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+)(?:19|20)\d{2})\s*$/i;
// Dates in brackets after the title: "Developer Intern, Harbor Point (Summer 2025)".
const DATE_IN_BRACKETS = /\s*\(([^()]*\b(?:19|20)\d{2}\b[^()]*)\)\s*$/;
// A city and a state ("College Station, TX" or "Texas"), or Remote. With no columns left in
// the text, "Data Club Springfield, TX" could end anywhere, so a city only has a second word
// when the first is one that cities start with.
const STATES = 'Alabama|Alaska|Arizona|Arkansas|California|Colorado|Connecticut|Delaware|Florida|Georgia|Hawaii|Idaho|Illinois|Indiana|Iowa|Kansas|Kentucky|Louisiana|Maine|Maryland|Massachusetts|Michigan|Minnesota|Mississippi|Missouri|Montana|Nebraska|Nevada|New Hampshire|New Jersey|New Mexico|New York|North Carolina|North Dakota|Ohio|Oklahoma|Oregon|Pennsylvania|Rhode Island|South Carolina|South Dakota|Tennessee|Texas|Utah|Vermont|Virginia|Washington|West Virginia|Wisconsin|Wyoming';
const CITY_STARTS = 'Ann|Baton|Boca|Cape|Cedar|Chapel|College|Colorado|Coral|Corpus|Council|Daytona|Des|East|El|Elk|Fort|Fountain|Grand|Great|Green|Iowa|Jefferson|Jersey|Kansas|King|La|Lake|Las|Little|Long|Los|Menlo|Mountain|New|Newport|North|Oak|Oklahoma|Overland|Palm|Palo|Park|Pine|Quad|Rancho|Rapid|Redwood|Rio|Rock|Round|Saint|San|Santa|Silver|Sioux|South|St|State|Sterling|Stone|Sugar|Thousand|Twin|Union|Virginia|Walnut|West|White|Winston';
const PLACE_AT_END = new RegExp(`\\s+((?:Salt Lake City|(?:(?:${CITY_STARTS})\\.?\\s)?[A-Z][a-z]+)\\.?,\\s*(?:[A-Z]{2}|${STATES})|Remote)\\s*$`);
// "Coursework: ...", "Awards: ...": a detail of the entry above, not one of its own.
const DETAIL = /^(?:relevant |selected |key )?(?:coursework|courses|awards?|honou?rs|gpa|activities|minor|concentration|thesis|tech(?:nologies)?|tools|stack)\s*:/i;

// "Swift, Go 2026": a project's tools and its date, not the name of another project. Only when
// every word before the date is a tool people list, since taking the next project for tools
// would put its bullets under the wrong name.
const TOOL = /^(?:python|java|javascript|typescript|c|c\+\+|c#|go|golang|rust|ruby|php|swift|kotlin|scala|r|matlab|sql|html5?|css3?|html\/css|bash|react(?: native)?|next\.?js|vue(?:\.js)?|angular|svelte|node(?:\.js)?|express(?:\.js)?|flask|django|fastapi|spring(?: boot)?|rails|laravel|\.net|asp\.net|d3(?:\.js)?|three\.js|jquery|tailwind(?: css)?|bootstrap|postgres(?:ql)?|mysql|sqlite|mongodb|redis|firebase|supabase|graphql|rest apis?|docker|kubernetes|terraform|aws|azure|gcp|google cloud|heroku|vercel|git|github actions|ci\/cd|linux|tensorflow|pytorch|keras|scikit-learn|pandas|numpy|opencv|langchain|langgraph|openai(?: api)?|mcp|hugging face|excel|tableau|power bi|figma|unity|unreal(?: engine)?|blender|arduino|raspberry pi|ros|solidworks|autocad|expo|electron|selenium|playwright)$/i;
function onlyTools(text) {
  const date = text.match(DATE_AT_END) ?? text.match(/\s+(?:(?:spring|summer|fall|autumn|winter)\s+)?(?:19|20)\d\d\s*$/i);
  return Boolean(date) && text.slice(0, date.index).split(/\s*,\s*/).every(t => TOOL.test(t.trim()));
}

export function resumeFromLines(lines) {
  const resume = { name: '', contact: [], sections: [] };
  let section = null;
  let entry = null;
  for (const l of lines) {
    const text = l.text.trim();
    if (!text) continue;
    if (l.kind === 'name') { resume.name = text; continue; }
    if (l.kind === 'contact') {
      for (const part of text.split(/\s*[|·•]\s*/)) if (part) resume.contact.push({ text: part, url: /@/.test(part) ? `mailto:${part}` : /\.(com|io|dev|org|me)\b/.test(part) ? `https://${part.replace(/^https?:\/\//, '')}` : undefined });
      continue;
    }
    if (l.kind === 'heading') {
      const title = text.replace(/\s+/g, ' ');
      const kind = /skill|technolog|tools/i.test(title) ? 'skills' : /project/i.test(title) ? 'projects' : 'entries';
      section = { title: title.charAt(0) + title.slice(1).toLowerCase().replace(/\b(\w)/g, (m, c, off) => (off ? c.toUpperCase() : c)), kind, entries: [], skills: [], items: [] };
      resume.sections.push(section);
      entry = null;
      continue;
    }
    // Words before any heading: what the person says about themselves, or a resume with no
    // headings at all, whose bullets are its experience.
    if (!section) { section = { title: l.kind === 'bullet' ? 'Experience' : 'Summary', kind: 'entries', entries: [], skills: [], items: [] }; resume.sections.push(section); }
    if (l.kind === 'bullet') {
      if (!entry) { section.items.push(l.text.slice(l.at).trim()); continue; }
      entry.bullets.push(l.text.slice(l.at).trim());
      continue;
    }
    if (l.kind === 'cont') {
      const list = entry ? entry.bullets : section.items;
      if (list.length) list[list.length - 1] += ` ${text}`;
      continue;
    }
    if (section.kind === 'skills') {
      const [label, ...value] = text.split(':');
      section.skills.push(value.length ? { label: label.trim(), value: value.join(':').trim() } : { label: '', value: text });
      continue;
    }
    if (entry && DETAIL.test(text)) { entry.bullets.push(text); continue; }
    // A project is often one line, but some (the Mays format) give its tools and dates a second.
    const commas = (text.match(/,/g) ?? []).length;
    const secondLine = section.kind !== 'projects' || (!entry?.tech && (commas >= 2 || (!DATED.test(entry?.date ?? '') && onlyTools(text))));
    if (!entry || entry.subtitle || entry.bullets.length || !secondLine) {
      // A new entry. Its first line is a title with, at the right, its dates or its place.
      const end = text.match(DATE_AT_END) || text.match(PLACE_AT_END) || text.match(DATE_IN_BRACKETS);
      entry = { title: end ? text.slice(0, end.index).trim() : text, date: end ? end[1] : '', subtitle: '', location: '', tech: '', bullets: [] };
      if (section.kind === 'projects') {
        const [name, ...tech] = entry.title.split(/\s+\|\s+/);
        entry.title = name;
        entry.tech = tech.join(', ');
        // "Trailhead, a trip planner (React, Node.js)": the tools in brackets.
        const inBrackets = !entry.tech && name.match(/^(.+?)\s*\(([^()]*,[^()]*)\)$/);
        if (inBrackets) [, entry.title, entry.tech] = inBrackets;
      }
      section.entries.push(entry);
      continue;
    }
    // The entry's second line: where, and when or where.
    const place = text.match(PLACE_AT_END) || text.match(DATE_AT_END);
    const year = !place && section.kind === 'projects' && text.match(/\s+((?:19|20)\d\d)\s*$/);
    const right = place || year;
    entry.subtitle = right ? text.slice(0, right.index).trim() : text;
    entry.location = right ? right[1] : '';
  }
  for (const s of resume.sections) if (s.kind !== 'skills' && !s.entries.length && s.items.length) s.kind = 'list';
  return resume;
}
