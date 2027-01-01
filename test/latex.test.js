import { test } from 'node:test';
import assert from 'node:assert/strict';
import { escapeLatex, resumeToLatex, latexToText, replaceItem, resumeFromLines, inlineText, isMays, STARTER } from '../src/latex.js';
import { compileLatex, firstError, CompileError } from '../src/compile.js';
import { layoutLines } from '../src/insights.js';

const resume = {
  name: 'Sam Example',
  contact: [{ text: 'sam@example.com', url: 'mailto:sam@example.com' }, { text: 'github.com/sam', url: 'https://github.com/sam' }],
  sections: [
    { title: 'Experience', kind: 'entries', entries: [{ title: 'Full Stack & Technical Lead', date: 'Feb 2026 – Present', subtitle: 'MaroonLife', location: 'College Station, TX', bullets: ['Cut API calls 40%+ with Redis & caching', 'Shipped an app to 1,000+ users', "Honors: Dean's List"] }] },
    { title: 'Projects', kind: 'projects', entries: [{ title: 'nuj', tech: 'Node.js, D3', date: '2026', bullets: ['Built a job tracker for 15 users'] }] },
    { title: 'Technical Skills', kind: 'skills', skills: [{ label: 'Languages', value: 'JavaScript, C++, C#' }] },
  ],
};

test("special characters are escaped so LaTeX prints them, and read back as they were", () => {
  assert.equal(escapeLatex('40% & $5 #1 a_b {x} ~ ^'), '40\\% \\& \\$5 \\#1 a\\_b \\{x\\} \\textasciitilde{} \\textasciicircum{}');
  assert.equal(escapeLatex('2024 – 2026 “quoted” | x 🚀'), '2024 -- 2026 ``quoted\'\' $|$ x '); // pdflatex has no emoji
  assert.equal(inlineText(escapeLatex('Cut 40% & more | C# — fast')), 'Cut 40% & more | C# — fast');
});

test('a resume written in the Mays format has its employer and place on top, and reads back as the same text', () => {
  const tex = resumeToLatex(resume);
  assert.ok(isMays(tex) && isMays(STARTER));
  assert.ok(!isMays('% Resume in LaTeX\n\\documentclass{article}'));
  // Read with the role on top, as many resumes have it, and written the format's way round.
  assert.match(tex, /\\resumeSubheading\s*\{MaroonLife\}\{College Station, TX\}\s*\{Full Stack \\& Technical Lead\}\{Feb 2026 -- Present\}/);
  assert.match(tex, /\\resumeSubheading\s*\{nuj\}\{\}\s*\{Node\.js, D3\}\{2026\}/);
  assert.match(tex, /\\resumeItem\{\\textbf\{Honors:\} Dean's List\}/);
  assert.match(tex, /\\resumeSkill\{Languages\}\{JavaScript, C\+\+, C\\#\}/);
  const text = latexToText(tex);
  assert.equal(text, [
    'Sam Example',
    'sam@example.com | github.com/sam',
    '',
    'Experience',
    'MaroonLife College Station, TX',
    'Full Stack & Technical Lead Feb 2026 – Present',
    '• Cut API calls 40%+ with Redis & caching',
    '• Shipped an app to 1,000+ users',
    "• Honors: Dean's List",
    '',
    'Projects',
    'nuj',
    'Node.js, D3 2026',
    '• Built a job tracker for 15 users',
    '',
    'Technical Skills',
    'Languages: JavaScript, C++, C#',
  ].join('\n'));
  assert.match(latexToText(STARTER), /^Alex Example\n/);
  // Its example, read back from its own text, is the same resume again.
  assert.equal(resumeToLatex(resumeFromLines(layoutLines(latexToText(STARTER)))), STARTER);
});

// What someone saved before nuj made everything in the Mays format: other page, same commands.
const OLDER = String.raw`\documentclass[letterpaper,11pt]{article}
\newcommand{\resumeItem}[1]{\item\small{{#1 \vspace{-2pt}}}}
\newcommand{\resumeSubHeadingListStart}{\begin{itemize}[leftmargin=0.15in, label={}]}
\begin{document}
\begin{center}
    \textbf{\Huge \scshape Sam Example} \\ \vspace{1pt}
    \small \href{mailto:sam@example.com}{\underline{sam@example.com}} $|$ 555-555-0100
\end{center}
\section{Experience}
  \resumeSubHeadingListStart
    \resumeSubheading
      {Software Intern}{June 2026 -- August 2026}
      {Harbor Labs}{Springfield, IL}
      \resumeItemListStart
        \resumeItem{Fixed 12 bugs reported by users}
      \resumeItemListEnd
    \resumeProjectHeading
      {\textbf{Trail Finder} $|$ \emph{Swift, Go}}{2026}
  \resumeSubHeadingListEnd
\section{Skills}
 \begin{itemize}[leftmargin=0.15in, label={}]
    \small{\item{
     \textbf{Languages}{: Java, SQL}
    }}
 \end{itemize}
\end{document}`;
test('a LaTeX resume saved in another format still reads and changes, and can be rebuilt in this one', () => {
  assert.equal(isMays(OLDER), false);
  const text = latexToText(OLDER);
  assert.equal(text, 'Sam Example\nsam@example.com | 555-555-0100\n\nExperience\nSoftware Intern June 2026 – August 2026\nHarbor Labs Springfield, IL\n• Fixed 12 bugs reported by users\nTrail Finder | Swift, Go 2026\n\nSkills\nLanguages: Java, SQL');
  assert.ok(replaceItem(OLDER, 'Fixed 12 bugs reported by users', 'Fixed 12 bugs').includes('\\resumeItem{Fixed 12 bugs}'));
  assert.match(resumeToLatex(resumeFromLines(layoutLines(text))), /\\resumeSubheading\s*\{Harbor Labs\}\{Springfield, IL\}\s*\{Software Intern\}\{June 2026 -- August 2026\}/);
});

test('an accepted rewrite changes only the matching \\resumeItem, escaped', () => {
  const tex = resumeToLatex(resume);
  const out = replaceItem(tex, 'Cut API calls 40%+ with Redis & caching', 'Cut API calls by 40%+ & latency by [X%] with Redis');
  assert.ok(out.includes('\\resumeItem{Cut API calls by 40\\%+ \\& latency by [X\\%] with Redis}'));
  assert.ok(out.includes('\\resumeItem{Shipped an app to 1,000+ users}'), 'the other bullets stay');
  assert.equal(replaceItem(tex, 'A bullet that is not on this resume at all', 'x'), null);
});

test("without the AI, a resume's lines are sorted into sections by simple rules", () => {
  const text = 'Sam Example\nsam@example.com | github.com/sam\n\nEDUCATION\nTexas A&M University College Station, TX\nBSc Computer Science Expected May 2028\nEXPERIENCE\nFull Stack Lead February 2026 – September 2026\nMaroonLife College Station, TX\n• Shipped a campus app to 1,000+\ndownloads by leading 5+ engineers\nPROJECTS\nnuj | Node.js, D3 October 2026 – Present\n• Built a tracker\nTECHNICAL SKILLS\nLanguages: JavaScript, Python';
  const r = resumeFromLines(layoutLines(text));
  assert.equal(r.name, 'Sam Example');
  assert.deepEqual(r.contact.map(c => c.text), ['sam@example.com', 'github.com/sam']);
  assert.deepEqual(r.sections.map(s => [s.title, s.kind]), [['Education', 'entries'], ['Experience', 'entries'], ['Projects', 'projects'], ['Technical Skills', 'skills']]);
  assert.deepEqual(r.sections[0].entries[0], { title: 'Texas A&M University', date: 'College Station, TX', subtitle: 'BSc Computer Science', location: 'Expected May 2028', tech: '', bullets: [] });
  assert.deepEqual(r.sections[1].entries[0].bullets, ['Shipped a campus app to 1,000+ downloads by leading 5+ engineers']);
  assert.deepEqual([r.sections[2].entries[0].title, r.sections[2].entries[0].tech], ['nuj', 'Node.js, D3']);
  assert.deepEqual(r.sections[3].skills, [{ label: 'Languages', value: 'JavaScript, Python' }]);
});

test('a project whose tools have a line of their own is one project, and a city keeps its own name', () => {
  const r = resumeFromLines(layoutLines('Sam Example\nEXPERIENCE\nAcme Data Club Austin, Texas\nLead May 2026 – Present\n• Ran it\nPROJECTS\nJob Tracker College Station, Texas\nNode.js, Express, PostgreSQL October 2026 – Present\n• Built it\nTrailhead, a trip planner (React, Node.js)\n• Built that too'));
  assert.deepEqual([r.sections[0].entries[0].title, r.sections[0].entries[0].date], ['Acme Data Club', 'Austin, Texas']);
  assert.deepEqual(r.sections[1].entries.map(e => [e.title, e.subtitle, e.location, e.tech]), [
    ['Job Tracker', 'Node.js, Express, PostgreSQL', 'October 2026 – Present', ''],
    ['Trailhead, a trip planner', '', '', 'React, Node.js'],
  ]);
});

test("LaTeX's first error is told in its own words, with the line", () => {
  assert.deepEqual(firstError('This is pdfTeX\n./main.tex:42: Undefined control sequence.\nl.42 \\foo'), { message: 'Undefined control sequence.', line: 42 });
  assert.deepEqual(firstError('blah\n! Missing } inserted.\n<inserted text>\nl.7 x'), { message: 'Missing } inserted.', line: 7 });
  assert.equal(firstError('all fine'), null);
});

// A stand-in for the compile service.
const respond = (status, type, body) => async () => new Response(body, { status, headers: { 'content-type': type } });

test('compiling gives the PDF, a plain reason for a LaTeX mistake, and a plain one when the service fails', async () => {
  const pdf = await compileLatex('x', { fetchImpl: respond(201, 'application/pdf', '%PDF-1.7 fake') });
  assert.equal(pdf.toString(), '%PDF-1.7 fake');
  const log = JSON.stringify({ error: 'COMPILATION_ERROR', log_files: { 'main.log': '! Undefined control sequence.\nl.12 \\oops' } });
  await assert.rejects(compileLatex('x', { fetchImpl: respond(400, 'application/json', log) }),
    err => err instanceof CompileError && err.line === 12 && /line 12.*Undefined control sequence/.test(err.message));
  await assert.rejects(compileLatex('x', { fetchImpl: respond(502, 'text/html', 'Bad gateway') }), /couldn't build the PDF just now/);
  await assert.rejects(compileLatex('x', { fetchImpl: respond(429, 'text/plain', 'slow down') }), /busy/);
  await assert.rejects(compileLatex('x', { fetchImpl: async () => { throw new TypeError('fetch failed'); } }), /isn't answering/);
});

test('sections that are only bullets, and lines on their own, compile as bullet lists', async () => {
  const tex = resumeToLatex({ name: 'Sam', contact: [], sections: [
    { title: 'Awards', kind: 'list', items: ["Dean's List", 'Hackathon winner'] },
    { title: 'Activities', kind: 'entries', entries: [{ title: 'Hackathon lead: organised a 24-hour hackathon for 150 students', date: '', subtitle: '', location: '', bullets: [] }] },
  ] });
  // Every \resumeItem is inside a list.
  const body = tex.slice(tex.indexOf('\\begin{document}'));
  assert.equal(body.match(/\\resumeItemListStart/g).length, body.match(/\\resumeItemListEnd/g).length);
  assert.match(tex, /\\resumeItemListStart\s*\\resumeItem\{\\textbf\{Hackathon lead:\} organised/);
  assert.equal(latexToText(tex), "Sam\n\nAwards\n• Dean's List\n• Hackathon winner\n\nActivities\n• Hackathon lead: organised a 24-hour hackathon for 150 students");
});

test('odd bullets, bare skills lines and letters the fonts lack all survive the trip', () => {
  const skills = ['Python, SQL, Java', 'React, Node.js, Flask', 'Git, Docker'];
  const tex = resumeToLatex({ name: 'Linh Nguyễn', contact: [{ text: 'example.com/~linh', url: 'https://example.com/~linh' }], sections: [
    { title: 'Activities', kind: 'list', items: ['[2024] Led a team', '[Volunteer led team', 'Moved to Phở Street with Zoë'] },
    { title: 'Skills', kind: 'skills', skills: skills.map(value => ({ label: '', value })) },
  ] });
  // LaTeX would take a bracket straight after \\item for a label of its own.
  assert.match(tex, /\\newcommand\{\\resumeItem\}\[1\]\{\\item \{#1\}\}/);
  assert.equal(latexToText(tex), `Linh Nguyen\nexample.com/~linh\n\nActivities\n• [2024] Led a team\n• [Volunteer led team\n• Moved to Pho Street with Zoë\n\nSkills\n${skills.join('\n')}`);
  // Lines someone separated by hand stay separate too.
  assert.equal(latexToText('\\begin{document}\\section{Skills}\nJava\\par\nGit\\par\n\\end{document}'), 'Skills\nJava\nGit');
});

test('a changed bullet keeps its label in bold', () => {
  const tex = '\\begin{document}\\resumeItem{\\textbf{Awards:} Lakeside Scholar}\\resumeItem{Result: shipped it on time}';
  assert.ok(replaceItem(tex, 'Awards: Lakeside Scholar', 'Awards: Lakeside Scholar 2026').includes('\\resumeItem{\\textbf{Awards:} Lakeside Scholar 2026}'));
  assert.ok(replaceItem(tex, 'Result: shipped it on time', 'Result: shipped it early').includes('\\resumeItem{Result: shipped it early}'));
});

test("the next project is never taken for the last one's tools", () => {
  const read = lines => resumeFromLines(layoutLines(`Sam Example\nPROJECTS\n${lines.join('\n')}`)).sections[0].entries.map(e => [e.title, e.subtitle, e.location, e.bullets.length]);
  assert.deepEqual(read(['Trail Finder, 2026', 'Chess Engine, 2025', 'Bot, 2024']).length, 3);
  assert.deepEqual(read(['Trail Finder', 'Portfolio Site, 2025', '• Built it']).map(e => [e[0].replace(/,.*/, ''), e[3]]), [['Trail Finder', 0], ['Portfolio Site', 1]]);
  assert.deepEqual(read(['Trail Finder Springfield, IL', 'Chess Engine 2025', '• Built it']).map(e => e[3]), [0, 1]);
  assert.deepEqual(read(['Trail Finder', 'React March 2026', '• Built it']), [['Trail Finder', 'React', 'March 2026', 1]]);
  assert.deepEqual(read(['Trail Finder', 'Swift, Go 2026', '• Built it']), [['Trail Finder', 'Swift, Go', '2026', 1]]);
});
