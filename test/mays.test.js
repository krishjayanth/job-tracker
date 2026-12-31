import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { inventoryOf, maysOrder, checkTailored, finish, buildFiles } from '../src/tailor.js';
import { initStorage } from '../src/store.js';

before(() => initStorage({ inMemory: true }));

// Tailored resumes come in the Mays Business School format, however the resume was read.
const corners = (e, section = 'Experience') => { const r = maysOrder({ right: '', subtitle: '', subright: '', tech: '', ...e }, section); return [r.title, r.right, r.subtitle, r.subright, r.tech]; };
const PLACE = 'Springfield, Illinois', WHEN = 'June 2026 – August 2026';

test('employer and place go over role and dates, whichever way round they were read', () => {
  const mays = ['Harbor Labs', PLACE, 'Software Intern', WHEN, ''];
  assert.deepEqual(corners({ title: 'Software Intern', right: WHEN, subtitle: 'Harbor Labs', subright: PLACE }), mays, "Jake's order");
  assert.deepEqual(corners({ title: 'Harbor Labs', right: PLACE, subtitle: 'Software Intern', subright: WHEN }), mays, 'already so');
  assert.deepEqual(corners({ title: 'Harbor Labs', right: WHEN, subtitle: 'Software Intern', subright: PLACE }), mays, 'only the dates on top');
  assert.deepEqual(corners({ title: 'Software Intern', right: WHEN, subtitle: 'Harbor Labs' }), ['Harbor Labs', '', 'Software Intern', WHEN, ''], 'no place given');
  // A role it has no word for is still the one its dates were beside.
  assert.deepEqual(corners({ title: 'Community Outreach', right: WHEN, subtitle: 'Food Bank', subright: PLACE }), ['Food Bank', PLACE, 'Community Outreach', WHEN, '']);
  // An employer whose name has a role's word in it, with nothing to say which is which, stays.
  assert.deepEqual(corners({ title: 'Engineer Supply', right: PLACE, subtitle: 'Sales Associate', subright: WHEN }), ['Engineer Supply', PLACE, 'Sales Associate', WHEN, '']);
});

test("a project's tools go under its name, and a school over its degree", () => {
  assert.deepEqual(corners({ title: 'Trail Finder', right: 'October 2026 – Present', subright: PLACE, tech: 'Swift, Go' }, 'Projects'), ['Trail Finder', PLACE, 'Swift, Go', 'October 2026 – Present', '']);
  assert.deepEqual(corners({ title: 'Trail Finder', right: '2026', tech: 'Swift' }, 'Projects'), ['Trail Finder', '', 'Swift', '2026', '']);
  assert.deepEqual(corners({ title: 'Trail Finder', right: '2026' }, 'Projects'), ['Trail Finder', '2026', '', '', ''], 'nothing for a second line');
  assert.deepEqual(corners({ title: 'Test Engineer Quiz', right: '2026', subtitle: 'Class project', subright: '' }, 'Projects').slice(0, 3), ['Test Engineer Quiz', '', 'Class project'], 'names are never swapped');
  const mays = ['Lakeside University', PLACE, 'Bachelor of Science in Biology', 'May 2028', ''];
  assert.deepEqual(corners({ title: 'Lakeside University', right: PLACE, subtitle: 'Bachelor of Science in Biology', subright: 'May 2028' }, 'Education'), mays);
  assert.deepEqual(corners({ title: 'Bachelor of Science in Biology', right: 'May 2028', subtitle: 'Lakeside University', subright: PLACE }, 'Education'), mays);
});

const TEXT = `Sam Example
sam@example.com

EDUCATION
Lakeside University Springfield, Illinois
Bachelor of Science May 2028
• Awards: Lakeside Scholar

EXPERIENCE
Software Intern June 2026 – August 2026
Harbor Labs Springfield, Illinois
• Fixed 12 bugs reported by users

PROJECTS
Trail Finder | Swift, Go 2026
• Published an app to 300 people

TECHNICAL SKILLS
Languages: Java, Python`;
const SECTIONS = [
  { title: 'EDUCATION', kind: 'entries', skills: [], items: [], entries: [{ title: 'Lakeside University', date: PLACE, subtitle: 'Bachelor of Science', location: 'May 2028', tech: '', bullets: ['Awards: Lakeside Scholar'] }] },
  { title: 'EXPERIENCE', kind: 'entries', skills: [], items: [], entries: [{ title: 'Software Intern', date: WHEN, subtitle: 'Harbor Labs', location: PLACE, tech: '', bullets: ['Fixed 12 bugs reported by users'] }] },
  { title: 'PROJECTS', kind: 'projects', skills: [], items: [], entries: [{ title: 'Trail Finder', date: '2026', subtitle: '', location: '', tech: 'Swift, Go', bullets: ['Published an app to 300 people'] }] },
  { title: 'TECHNICAL SKILLS', kind: 'skills', skills: [{ label: 'Languages', value: 'Java, Python' }], items: [], entries: [] },
];

test("a resume read in Jake's order comes out in the Mays format, in both files", async () => {
  // What was always kept, or written about, under the old order is still found.
  const inv = inventoryOf({ text: TEXT, sections: SECTIONS, keep: ['software intern harbor labs'], counts: { 'software intern harbor labs': 1 }, facts: [{ id: 'fact-one1', about: 'Software Intern, Harbor Labs', text: 'Ran the help desk', who: 'me', always: false }] });
  const labs = inv.sections[1].entries[0];
  assert.deepEqual([labs.title, inv.keep.has(labs.id), inv.counts.get(labs.id), inv.facts[0].entry], ['Harbor Labs', true, 1, labs.id]);

  const checked = checkTailored({ sectionOrder: ['s4', 's3', 's2', 's1'], entries: inv.sections.flatMap(s => s.entries).map(e => ({ id: e.id, bullets: e.bullets.map(b => ({ sources: [b.id], text: b.text, bold: [], priority: 3 })) })) }, inv, 'x');
  checked.proofread = { state: 'complete' };
  const record = { ...await finish(checked, inv), pagesWanted: 1 };
  assert.deepEqual(record.doc.sections.map(s => s.title), SECTIONS.map(s => s.title), "sections stay in the resume's own order");
  assert.deepEqual(record.doc.sections[0].entries[0].bullets[0].bold, ['Awards:']);

  const { docx, checks } = await buildFiles(record);
  for (const id of ['size', 'bold', 'tidy', 'readable', 'word', 'skills']) assert.equal(checks.find(c => c.id === id).status, 'pass', id);
  const xml = await (await JSZip.loadAsync(docx)).file('word/document.xml').async('string');
  assert.match(xml, /<w:pgMar w:top="576" w:right="576" w:bottom="576" w:left="576"/, '0.4 inches all round');
  const style = text => { const run = [...xml.matchAll(/<w:r>[\s\S]*?<\/w:r>/g)].map(m => m[0]).find(r => r.includes(`>${text}<`)); return `${run.includes('<w:b/>') ? 'bold' : ''}${run.includes('<w:i/>') ? 'italic' : ''}`; };
  assert.deepEqual(['Harbor Labs', PLACE, 'Software Intern', WHEN, 'Swift, Go', 'Awards:'].map(style), ['bold', 'bold', 'italic', 'italic', 'italic', 'bold']);
  assert.ok(xml.indexOf('Harbor Labs') < xml.indexOf('Software Intern'));
});
