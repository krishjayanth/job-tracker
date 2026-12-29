import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fontkit from '@pdf-lib/fontkit';
import { inventoryOf, checkTailored, writeTailored, tailorInput, finish, buildFiles, dateConflicts, splitSkills, demoTailored, entryKey } from '../src/tailor.js';
import { fitDoc, writePdf, readBack, trimmedFonts, boldRuns } from '../src/resumefile.js';
import { applyEdit, checkFacts, fileName, tailoredFor, updateTailored, forgetTailored, rememberSections } from '../src/tailored.js';
import { buildDemoResumes } from '../src/demo.js';
import { initStorage, getKv } from '../src/store.js';

before(() => initStorage({ inMemory: true }));

// A made-up student, in the layout many people use: employer and place, then role and dates.
const TEXT = `Sam Example
(555) 555-0100 | Springfield, Illinois | sam@example.com | linkedin.com/in/samexample

EDUCATION
Lakeside University Springfield, Illinois
Bachelor of Science in Computer Science May 2028
• Awards: Lakeside Scholar

EXPERIENCE
Harbor Labs Springfield, Illinois
Software Intern June 2026 – August 2026
• Cut API calls by 40% with a Redis cache in front of FastAPI services
• Fixed 12 bugs reported by users
Data Club Springfield, Illinois
Project Manager September 2026 – Present
• Co-led a campus assistant to 90% accuracy on 179 questions
• Wrote 37 evaluation tasks

PROJECTS
Firewall | TypeScript, LangGraph 2026
• Blocked 91% of adversarial prompts with a 4-stage workflow

TECHNICAL SKILLS
Languages: Java, Python, TypeScript
Cloud: AWS (EC2, RDS), Docker`;
const FACTS = [
  { id: 'fact-one1', about: 'Data Club', text: 'Reviewed 90+ pull requests', who: 'me', always: true },
  { id: 'fact-two2', about: 'Data Club', text: 'The assistant answers in 2.9 seconds on average', who: 'team', always: false },
  { id: 'fact-tre3', about: 'Trail Finder', text: 'Built a hiking app in Swift used by 300 people', who: 'me', always: false },
];
const POSTING = 'Contoso is hiring a Platform Intern. You will build APIs in Python with Redis and Kubernetes. Must be graduating by May 2027. US citizenship required. Bonus: Swift.';
const inventory = (extra = {}) => inventoryOf({ text: TEXT, facts: FACTS, ...extra });
const find = (inv, title) => inv.sections.flatMap(s => s.entries).find(e => e.title === title);
const bullet = (sources, text, extra = {}) => ({ sources, text, bold: [], priority: 3, ...extra });
const answer = (entries, extra = {}) => ({ company: 'Contoso', role: 'Platform Intern', requirements: [], eligibility: [], sectionOrder: [], skills: [], summary: 'Good fit.', entries, ...extra });
const stand = (...outs) => ({ chat: { completions: { create: async req => {
  stand.sent.push(req);
  let out = outs.shift();
  if (typeof out === 'function') out = out(JSON.parse(req.messages[1].content));
  if (out instanceof Error) throw out;
  return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(out) } }] };
} } } });
stand.sent = [];

test('a resume becomes numbered pieces, with each fact under what it is about', () => {
  const inv = inventory({ keep: [entryKey({ title: 'Data Club', subtitle: 'Project Manager' })] });
  assert.equal(inv.name, 'Sam Example');
  assert.deepEqual(inv.contact.map(c => c.text), ['(555) 555-0100', 'Springfield, Illinois', 'sam@example.com', 'linkedin.com/in/samexample']);
  const club = find(inv, 'Data Club');
  assert.deepEqual([club.right, club.subtitle, club.subright], ['Springfield, Illinois', 'Project Manager', 'September 2026 – Present']);
  assert.deepEqual(inv.facts.slice(0, 2).map(f => f.entry), [club.id, club.id]);
  assert.ok(inv.keep.has(club.id));
  // A fact about something new becomes a project that can be brought in.
  assert.equal(find(inv, 'Trail Finder').fromFacts, true);
  assert.deepEqual(splitSkills('AWS (EC2, RDS), Docker, AWS (EC2, RDS)'), ['AWS (EC2, RDS)', 'Docker']);
});

test('who you are is never sent to the AI', () => {
  const inv = inventory({ facts: [{ ...FACTS[0], text: 'Sam Example reviewed 90+ PRs, ask sam@example.com' }] });
  const sent = JSON.stringify(tailorInput(inv, { posting: POSTING }));
  assert.ok(!/Sam Example|sam@|555-0100|samexample/.test(sent));
  assert.match(sent, /Redis cache/);
});

test('a tailored resume only says what its pieces say, and goes back to your words otherwise', () => {
  const inv = inventory();
  const labs = find(inv, 'Harbor Labs'), club = find(inv, 'Data Club');
  const out = checkTailored(answer([
    { id: labs.id, title: 'Chief Engineer', bullets: [
      bullet([labs.bullets[0].id], 'Reduced upstream API calls by 40% by adding a Redis cache to FastAPI services', { bold: ['40%', 'Kafka'] }),
      bullet([labs.bullets[1].id], 'Resolved 12 bugs on a Kubernetes platform'),
      bullet([club.bullets[0].id], 'Reached 90% accuracy on 179 questions'), // another job's line
    ] },
    { id: club.id, bullets: [bullet(['f1'], 'Kept quality high through 90+ pull request reviews'), bullet(['f2'], 'Delivered answers in 2.9 seconds on average')] },
    { id: 'e99', bullets: [bullet(['b1'], 'Made up')] },
  ], { skills: [{ label: 'Languages', items: ['Python', 'Rust', 'Java'] }] }), inv, POSTING);
  const shown = title => out.doc.sections.flatMap(s => s.entries).find(e => e.title === title);
  const [cache, bugs, ...rest] = shown('Harbor Labs').bullets;
  assert.equal(cache.state, 'rewritten');
  assert.deepEqual(cache.bold, ['40%']);
  assert.equal(cache.was, labs.bullets[0].text);
  assert.equal(bugs.state, 'heldback');
  assert.equal(bugs.text, 'Fixed 12 bugs reported by users');
  assert.match(bugs.why, /Kubernetes/);
  assert.equal(rest.length, 0);
  assert.equal(shown('Harbor Labs').subtitle, 'Software Intern', 'titles and dates are never the AI\'s');
  assert.equal(shown('Data Club').bullets[0].state, 'new');
  assert.match(shown('Data Club').bullets[1].why, /team result/);
  assert.equal(shown('Lakeside University').bullets.length, 1, 'a school is kept even when the AI forgets it');
  // Rust isn't theirs; the skill it dropped and the line it forgot are handled.
  const skills = out.doc.sections.find(s => s.kind === 'skills').skills;
  assert.deepEqual(skills, [{ label: 'Languages', items: ['Python', 'Java'] }, { label: 'Cloud', items: ['AWS (EC2, RDS)', 'Docker'] }]);
  assert.deepEqual(out.skillsLeft, ['TypeScript']);
  // What was left out can be put back.
  assert.ok(out.spare.some(c => c.entry.title === 'Firewall' && c.bullets.length === 1));
  assert.equal(out.company, 'Contoso');
});

test('what the job asks for is quoted from the posting, and rules about who can apply are never passed over', () => {
  const inv = inventory();
  const labs = find(inv, 'Harbor Labs');
  const { requirements, eligibility } = checkTailored(answer([{ id: labs.id, bullets: [] }], {
    requirements: [
      { text: 'APIs in Python with Redis', kind: 'must', evidence: [labs.bullets[0].id] },
      { text: 'Kubernetes', kind: 'must', evidence: ['b999'] },
      { text: 'Python', kind: 'must', evidence: [] },      // plainly on the resume
      { text: 'Ten years of COBOL', kind: 'must', evidence: [] }, // not in the posting
    ],
    eligibility: [
      { text: 'Must be graduating by May 2027', status: 'conflict', note: 'Your resume says May 2028.', evidence: 'May 2028' },
    ],
  }), inv, POSTING);
  assert.deepEqual(requirements.map(r => [r.text, r.status]), [['APIs in Python with Redis', 'shown'], ['Kubernetes', 'missing'], ['Python', 'shown']]);
  assert.deepEqual(eligibility.map(r => r.status), ['conflict', 'unknown']);
  assert.match(eligibility[1].text, /citizenship/);
  // "You meet it" needs something they wrote.
  const claimed = checkTailored(answer([{ id: labs.id, bullets: [] }], { eligibility: [{ text: 'US citizenship required', status: 'meets', note: 'Sure', evidence: 'US citizen' }] }), inv, POSTING);
  assert.equal(claimed.eligibility[0].status, 'unknown');
});

test('the second read can put a line right, but not past the same checks', async () => {
  const inv = inventory();
  const labs = find(inv, 'Harbor Labs');
  stand.sent = [];
  const out = await writeTailored(inv, { posting: POSTING }, { client: stand(
    answer([{ id: labs.id, bullets: [
      bullet([labs.bullets[0].id], 'Transformed the platform by cutting API calls 40% with Redis'),
      bullet([labs.bullets[1].id], 'Resolved 12 bugs on a Kubernetes platform'),
    ] }]),
    ({ bullets: [one, two] }) => ({ bullets: [
      { id: one.id, honest: false, problem: 'Transformed is too much', text: 'Cut API calls by 40% by adding a Redis cache to FastAPI services' },
      { id: two.id, honest: false, problem: 'No Kubernetes', text: 'Resolved 12 user-reported bugs and doubled uptime' },
    ] }),
  ) });
  assert.equal(stand.sent.length, 2);
  assert.ok(!JSON.stringify(stand.sent).includes('sam@example.com'));
  const [a, b] = out.doc.sections.flatMap(s => s.entries).find(e => e.title === 'Harbor Labs').bullets;
  assert.equal(a.text, 'Cut API calls by 40% by adding a Redis cache to FastAPI services');
  assert.equal(b.text, 'Fixed 12 bugs reported by users', 'a fix that invents something is no fix');
  assert.deepEqual(out.proofread, { state: 'complete', asked: 2, read: 2 });

  // When the second read fails, the resume says it wasn't done.
  const alone = await writeTailored(inv, { posting: POSTING }, { client: stand(
    answer([{ id: labs.id, bullets: [bullet([labs.bullets[0].id], 'Reduced API calls by 40% with a Redis cache')] }]), Object.assign(new Error('x'), { status: 500 }),
  ) });
  assert.deepEqual(alone.proofread, { state: 'failed', asked: 1, read: 0 });
});

// A resume too long for a page, to see what goes.
const long = n => ({
  name: 'Sam Example', contact: [{ text: 'sam@example.com', url: 'mailto:sam@example.com' }],
  sections: [{ id: 's1', title: 'Experience', kind: 'entries', skills: [], entries: ['Labs', 'Club', 'Shop'].map((title, j) => ({
    id: `e${j}`, title, right: 'Springfield, IL', subtitle: 'Engineer', subright: '2026', tech: '',
    bullets: Array.from({ length: n }, (_, i) => ({ id: `${title}${i}`, text: `Delivered feature ${i} of ${title} for weekly users by building services in front of a database and a cache shared by several teams across the company`, bold: [], sources: [], priority: i === 0 ? 5 : j === 2 ? 1 : 3 })),
  })) }, { id: 's2', title: 'Skills', kind: 'skills', entries: [], skills: [{ label: 'Tools', items: Array.from({ length: 40 }, (_, i) => `Tool ${i}`) }] }],
});

test('the page is filled, never overrun, by cutting the least important lines', async () => {
  const r = await fitDoc(long(9));
  assert.equal(r.pages, 1);
  assert.ok(r.fill > 0.9, `filled ${r.fill}`);
  const left = new Set(r.doc.sections[0].entries.flatMap(e => e.bullets.map(b => b.id)));
  assert.ok(['Labs0', 'Club0'].every(id => left.has(id)), 'the most important stay');
  assert.ok(r.cut.filter(c => c.entry.title === 'Shop').length > r.cut.filter(c => c.entry.title === 'Labs').length);
  assert.ok(r.cutSkills.length > 0 && r.cutSkills.at(-1) !== 'Tool 0');
  // Kept jobs lose nothing, even the least important one.
  const kept = await fitDoc(long(9), { keep: new Set(['e2']) });
  assert.equal(kept.doc.sections[0].entries.find(e => e.id === 'e2').bullets.length, 9);
  // Two pages when that's what was asked for.
  assert.equal((await fitDoc(long(9), { pages: 2 })).cut.length, 0);
  // After a change by hand nothing goes: it says it's too long instead.
  const byHand = await fitDoc(long(9), { trim: false });
  assert.equal(byHand.cut.length, 0);
  assert.equal(byHand.pages, 2);
});

test('the finished files are checked by reading them back', async () => {
  const r = await fitDoc(long(9));
  const pdf = await writePdf(r.doc, r.spacing);
  const found = await readBack(r.doc, pdf);
  assert.deepEqual([found.pages, found.sizes, found.tidy, found.readable, found.skillsOneLine], [1, [11, 20], true, true, true]);
  const over = await fitDoc(long(9), { trim: false });
  assert.equal((await readBack(over.doc, await writePdf(over.doc, over.spacing))).pages, 2);
});

// The text of a PDF can read back perfectly while its letters show as blanks, if the font
// inside lost their shapes (pdf-lib's own trimming does that to this font).
test('every letter a resume uses has a shape in the fonts', async () => {
  for (const [style, bytes] of Object.entries(await trimmedFonts())) {
    const font = fontkit.create(bytes);
    for (const c of 'ABCXYZabcdefghijklmnopqrstuvwxyz0123456789%$&+#/()•–“”é') {
      assert.ok(font.glyphForCodePoint(c.codePointAt(0)).path.commands.length, `${style} "${c}" is blank`);
    }
  }
  // Letters no font here has are left out rather than shown as boxes, and never quietly.
  const doc = long(1);
  doc.sections[0].entries[0].bullets[0].text = 'Shipped 🚀 a non‑breaking café site';
  const found = await readBack(doc, await writePdf(doc, 1));
  assert.equal(found.readable, false);
  assert.deepEqual(found.lost, [{ where: 'a line under "Labs"', letters: '🚀' }]);
  doc.sections[0].entries[0].bullets[0].text = 'Shipped a non‑breaking café site';
  assert.equal((await readBack(doc, await writePdf(doc, 1))).readable, true);
});

test('bold marks only the phrase, and a fact that disagrees with the resume is asked about', async () => {
  assert.deepEqual(boldRuns('Cut calls by 40%, fast', ['40%']), [{ text: 'Cut calls by ' }, { text: '40%', bold: true }, { text: ', fast' }]);
  const inv = inventory({ facts: [{ id: 'grad-fact', about: '', text: 'I graduate in May 2029', who: 'me', always: false }] });
  const [c] = dateConflicts(inv, inv.facts);
  assert.deepEqual([c.resume, c.fact], ['May 2028', 'May 2029']);
  assert.deepEqual(dateConflicts(inv, inventory().facts), []);
});

async function demoRecord({ facts = FACTS, keep = [] } = {}) {
  const inv = inventory({ facts, keep });
  const checked = demoTailored(inv, { posting: POSTING });
  const record = { ...await finish(checked, inv, { pages: 1 }), pagesWanted: 1, company: 'Contoso' };
  return Object.assign(record, await buildFiles(record));
}

test('the checklist reports what it found, and what it could not check', async () => {
  const club = entryKey({ title: 'Data Club', subtitle: 'Project Manager' });
  const r = await demoRecord({ keep: [club] });
  const by = Object.fromEntries(r.checks.map(c => [c.id, c]));
  assert.equal(by.pages.status, 'fail'); // a short resume doesn't fill a page, and it says so
  assert.match(by.pages.note, /fills \d+% of the page/);
  for (const id of ['size', 'backed', 'tidy', 'readable', 'word', 'skills', 'keep', 'always']) assert.equal(by[id].status, 'pass', id);
  assert.equal(by.second.status, 'unknown');
  assert.equal(r.docx.subarray(0, 2).toString(), 'PK');
  assert.equal(fileName(r, 'pdf'), 'Sam_Example_Contoso.pdf');
});

test('lines can be reworded, taken out and put back, with one Undo', async () => {
  const r = await demoRecord();
  const labs = () => r.doc.sections.flatMap(s => s.entries).find(e => e.title === 'Harbor Labs').bullets;
  const first = { ...labs()[0] };
  assert.match((await applyEdit(r, { op: 'edit', id: first.id, text: 'Cut calls by [X%]' })).error, /real number/);
  assert.deepEqual(await applyEdit(r, { op: 'edit', id: first.id, text: 'Cut API calls nearly in half with Redis' }), {});
  assert.equal(labs()[0].state, 'edited');
  const { checks } = await buildFiles(r);
  assert.equal(checks.find(c => c.id === 'backed').status, 'unknown', 'your own edits are yours to stand behind');
  await applyEdit(r, { op: 'undo' });
  assert.equal(labs()[0].text, first.text);

  const before = r.cut.length;
  await applyEdit(r, { op: 'remove', id: labs()[1].id });
  assert.equal(labs().length, 1);
  assert.equal(r.cut.length, before + 1);
  await applyEdit(r, { op: 'restore', id: r.cut[0].id });
  assert.equal(labs().length, 2);
  assert.ok((await applyEdit(r, { op: 'explode' })).error);
});

test('a date is only changed to the one you choose', async () => {
  const r = await demoRecord({ facts: [{ id: 'grad-fact', about: '', text: 'Graduating May 2029', who: 'me', always: false }] });
  const school = () => r.doc.sections.flatMap(s => s.entries).find(e => e.title === 'Lakeside University');
  assert.equal(school().subright, 'May 2028');
  assert.equal(r.checks.find(c => c.id === 'dates').status, 'fail');
  assert.ok((await applyEdit(r, { op: 'date', value: 'May 2026' })).error);
  await applyEdit(r, { op: 'date', value: 'May 2029' });
  assert.equal(school().subright, 'May 2029');
  assert.equal((await buildFiles(r)).checks.some(c => c.id === 'dates'), false);
});

test("the demo's own resume fits the page with its checks passing", async () => {
  const { text } = buildDemoResumes()[1];
  const inv = inventoryOf({ text });
  const checked = demoTailored(inv, { posting: 'Platform intern: Go, Kubernetes, Terraform and AWS. React and Redis a plus.' });
  const lines = checked.doc.sections.flatMap(s => s.entries.flatMap(e => e.bullets));
  assert.ok(lines.some(b => b.state === 'rewritten') && lines.some(b => b.state === 'heldback'));
  assert.ok(!lines.some(b => /Kubernetes/.test(b.text)));
  const r = await finish(checked, inv);
  assert.equal(r.pages, 1);
});

test('facts are checked before they are kept', () => {
  assert.match(checkFacts({ facts: 'x', keep: [] }).error, /Reload/);
  assert.match(checkFacts({ facts: [{ text: 'a'.repeat(501) }], keep: [] }).error, /500/);
  assert.match(checkFacts({ facts: [{ text: 'Cut costs by [X%]' }], keep: [] }).error, /real number/);
  const ok = checkFacts({ facts: [{ text: '  Led  5  people ', about: 'Club', who: 'x', always: 'yes' }, { text: ' ' }], keep: ['Data Club', 'Data Club', 4] });
  assert.deepEqual(ok.facts.map(({ id, ...f }) => f), [{ about: 'Club', text: 'Led 5 people', who: 'me', always: false }]);
  assert.deepEqual(ok.keep, ['data club']);
});

test('tailored resumes go with the account, and nothing is written back after', async () => {
  await updateTailored('leaver', d => { d.list.push({ id: 'one', state: 'working' }); });
  await forgetTailored('leaver');
  await rememberSections('leaver', 'h', [{ title: 'Experience' }]);
  assert.equal(await getKv('tailored_leaver'), null);
  assert.deepEqual((await tailoredFor('leaver')).list, []);
});

test('the fonts and file libraries nuj needs are its own dependencies', () => {
  const { dependencies } = JSON.parse(fs.readFileSync('package.json', 'utf8'));
  for (const name of ['@pdf-lib/fontkit', '@expo-google-fonts/carlito', '@expo-google-fonts/noto-sans-sc', '@expo-google-fonts/noto-sans-kr', 'subset-font', 'jszip']) assert.ok(dependencies[name], name);
});
