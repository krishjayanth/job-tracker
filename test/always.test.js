import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { inventoryOf, checkTailored, writeTailored, tailorInput, finish, buildFiles } from '../src/tailor.js';
import { applyEdit } from '../src/tailored.js';
import { initStorage } from '../src/store.js';

before(() => initStorage({ inMemory: true }));

// "Always use" is kept whatever the AI does and however full the page is.
const TEXT = `Sam Example
sam@example.com

EXPERIENCE
Harbor Labs Springfield, Illinois
Software Intern June 2026 – August 2026
• Cut API calls by 40% with a Redis cache in front of FastAPI services
• Fixed 12 bugs reported by users
Data Club Springfield, Illinois
Project Manager September 2026 – Present
• Wrote 37 evaluation tasks

TECHNICAL SKILLS
Languages: Java, Python`;
const POSTING = 'Contoso is hiring a Platform Intern to build APIs in Python with Redis.';
const fact = (id, about, text, extra) => ({ id: `fact-${id}`, about, text, who: 'me', always: true, ...extra });
const entry = (inv, title) => inv.sections.flatMap(s => s.entries).find(e => e.title === title);
const answer = entries => ({ company: '', role: '', requirements: [], eligibility: [], sectionOrder: [], skills: [], summary: '', entries });
const as = (sources, text) => ({ sources, text, bold: [], priority: 1 });
async function made(facts, entriesFor, options) {
  const inv = inventoryOf({ text: TEXT, facts, keep: options?.keep });
  const record = { ...await finish(checkTailored(answer(entriesFor(inv)), inv, POSTING), inv, options), pagesWanted: 1 };
  record.checks = (await buildFiles(record)).checks;
  const lines = title => record.doc.sections.flatMap(s => s.entries.map(e => ({ name: e.title || s.title, e }))).find(x => x.name === title)?.e.bullets.map(b => b.text) ?? [];
  return { record, lines, check: id => record.checks.find(c => c.id === id) };
}
const labsOnly = inv => [{ id: entry(inv, 'Harbor Labs').id, bullets: [as([entry(inv, 'Harbor Labs').bullets[0].id], 'Reduced API calls by 40% with a Redis cache')] }];

test('a general fact has a place of its own, never under an employer', async () => {
  const facts = [fact('gen', '', 'Won second place out of 24 teams at a campus hackathon')];
  const { lines, check } = await made(facts, labsOnly);
  assert.deepEqual(lines('Additional'), ['Won second place out of 24 teams at a campus hackathon']);
  assert.equal(check('always').status, 'pass');
  // The AI is told where it goes, and can't put it anywhere else.
  const inv = inventoryOf({ text: TEXT, facts });
  const sent = tailorInput(inv, { posting: POSTING });
  assert.equal(sent.facts[0].about, 'anything');
  assert.ok(sent.resume.find(s => s.section === 'Additional').entries.some(e => e.id === sent.facts[0].entry));
  const stolen = await made(facts, i => [{ id: entry(i, 'Harbor Labs').id, bullets: [as(['f1'], 'Won second place out of 24 teams at a campus hackathon')] }]);
  assert.ok(!stolen.lines('Harbor Labs').some(t => /hackathon/.test(t)));
  assert.deepEqual(stolen.lines('Additional'), ['Won second place out of 24 teams at a campus hackathon']);
  // One that isn't always used stays out when the AI passes it over, with no empty heading.
  const optional = await made([{ ...facts[0], always: false }], labsOnly);
  assert.deepEqual(optional.lines('Additional'), []);
});

test('a named fact the AI passed over goes in under what it is about, even one it left out', async () => {
  const { record, lines, check } = await made([fact('club', 'Data Club', 'Reviewed 90+ pull requests'), fact('new', 'Trail Finder', 'Built a hiking app in Swift')], labsOnly);
  // A page with room to spare also gets back the person's own lines.
  assert.deepEqual(lines('Data Club').filter(t => !TEXT.includes(t)), ['Reviewed 90+ pull requests']);
  assert.deepEqual(lines('Trail Finder'), ['Built a hiking app in Swift']);
  assert.equal(check('always').status, 'pass');
  assert.deepEqual(record.doc.sections[0].entries.map(e => e.title), ['Harbor Labs', 'Data Club'], 'in the order the resume has them');
});

test("a team's result still says so", async () => {
  const { lines } = await made([fact('t1', 'Data Club', 'The assistant answers in 2.9 seconds on average', { who: 'team' }), fact('t2', 'Data Club', 'Won a grant with the club team', { who: 'team' })], labsOnly);
  assert.deepEqual(lines('Data Club').filter(t => !TEXT.includes(t)), ['The assistant answers in 2.9 seconds on average (team result)', 'Won a grant with the club team']);
});

test('a fact lost when its line went back to your own words is put in by itself', async () => {
  const { lines, check } = await made([fact('merged', 'Harbor Labs', 'The cache serves 300 requests a minute')], inv => {
    const [b] = entry(inv, 'Harbor Labs').bullets;
    return [{ id: entry(inv, 'Harbor Labs').id, bullets: [as([b.id, 'f1'], 'Cut API calls by 95% with Kafka serving 300 requests a minute')] }];
  });
  assert.deepEqual(lines('Harbor Labs').filter(t => !/^Fixed/.test(t)), ['Cut API calls by 40% with a Redis cache in front of FastAPI services', 'The cache serves 300 requests a minute']);
  assert.equal(check('always').status, 'pass');
});

test('the second read cannot lose one either', async () => {
  const inv = inventoryOf({ text: TEXT, facts: [fact('merged', 'Harbor Labs', 'The cache serves 300 requests a minute')] });
  const labs = entry(inv, 'Harbor Labs');
  const outs = [
    answer([{ id: labs.id, bullets: [as([labs.bullets[0].id, 'f1'], 'Cut API calls by 40% with a Redis cache serving 300 requests a minute')] }]),
    ({ bullets }) => ({ bullets: bullets.map(b => ({ id: b.id, honest: false, problem: 'Two claims', text: 'Used Kubernetes' })) }),
  ];
  const client = { chat: { completions: { create: async req => { const o = outs.shift(); return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(typeof o === 'function' ? o(JSON.parse(req.messages[1].content)) : o) } }] }; } } } };
  const { doc } = await finish(await writeTailored(inv, { posting: POSTING }, { client }), inv);
  assert.ok(doc.sections.flatMap(s => s.entries.flatMap(e => e.bullets)).some(b => b.text === 'The cache serves 300 requests a minute'));
});

test('on a page with no room, optional lines go and always-used facts stay', async () => {
  const wordy = i => `Delivered feature ${i} for weekly users by building services in front of a database and a cache shared by several teams across the company`;
  const text = TEXT.replace('• Fixed 12 bugs reported by users', Array.from({ length: 40 }, (_, i) => `• ${wordy(i)}`).join('\n'));
  const facts = [fact('a', 'Harbor Labs', 'Mentored nobody but learned a lot'), fact('b', '', 'Speaks three languages')];
  const inv = inventoryOf({ text, facts });
  const labs = entry(inv, 'Harbor Labs');
  const r = await finish(checkTailored(answer([{ id: labs.id, bullets: labs.bullets.slice(1, 9).map(b => ({ ...as([b.id], b.text), priority: 5 })) }]), inv, POSTING), inv);
  const shown = r.doc.sections.flatMap(s => s.entries.flatMap(e => e.bullets.map(b => b.text)));
  assert.equal(r.pages, 1);
  for (const f of facts) assert.ok(shown.includes(f.text), f.text);
});

test('when even those do not fit, it says what to do about it', async () => {
  const long = i => `Always tell people about achievement ${i}, which took a long while to finish and a great deal of careful work with databases, caches and people across the whole company`;
  const facts = Array.from({ length: 40 }, (_, i) => fact(`n${i}`, 'Harbor Labs', long(i)));
  const { record, check } = await made(facts, () => []);
  assert.ok(record.pages > 1);
  assert.equal(check('always').status, 'pass', 'none was dropped quietly');
  assert.match(check('pages').note, /always use or keep.*two pages/);
  // Taken out by hand, the list says so and how to put it right.
  const id = record.doc.sections[0].entries[0].bullets[0].id;
  await applyEdit(record, { op: 'remove', id });
  const after = (await buildFiles(record)).checks.find(c => c.id === 'always');
  assert.equal(after.status, 'fail');
  assert.match(after.note, /Put it back/);
});

const LABS = '• Fixed 12 bugs reported by users';
test('resting on a fact is not telling it, and nothing is said twice', async () => {
  // The AI cites the fact but leaves it out of the line.
  const cited = await made([fact('m', 'Harbor Labs', 'The cache serves 300 requests a minute')], inv => {
    const e = entry(inv, 'Harbor Labs');
    return [{ id: e.id, bullets: [as([e.bullets[0].id, 'f1'], 'Reduced API calls by 40% using a Redis cache')] }];
  });
  assert.ok(cited.lines('Harbor Labs').includes('The cache serves 300 requests a minute'));
  // A line that does tell it in other words is enough.
  const told = await made([fact('m', 'Data Club', 'Reviewed 90+ pull requests')], inv => [{ id: entry(inv, 'Data Club').id, bullets: [as(['f1'], 'Kept quality high through 90+ pull request reviews')] }]);
  assert.equal(told.lines('Data Club').filter(t => /90\+/.test(t)).length, 1);
  // Already on the resume in the same words, or written down twice.
  const twice = await made([fact('d', 'Harbor Labs', LABS.slice(2)), fact('x', '', 'Speaks three languages'), fact('y', '', 'Speaks three languages')], labsOnly);
  assert.equal(twice.lines('Harbor Labs').filter(t => t === LABS.slice(2)).length, 1);
  assert.deepEqual(twice.lines('Additional'), ['Speaks three languages']);
  assert.equal(twice.check('always').status, 'pass');
});

test("a team's result says so however it got onto the page, and a long fact is never cut off", async () => {
  const facts = [fact('t', 'Data Club', 'The assistant answers in 2.9 seconds on average', { who: 'team' }), fact('w', 'Data Club', 'Cut page load time by 45% with Redis', { who: 'team' })];
  const { lines } = await made(facts, inv => [{ id: entry(inv, 'Data Club').id, bullets: [as(['f1'], 'Built an assistant that answers in 2.9 seconds')] }]);
  assert.deepEqual(lines('Data Club').filter(t => /2\.9|45%/.test(t)), ['The assistant answers in 2.9 seconds on average (team result)', 'Cut page load time by 45% with Redis (team result)']);
  const long = `${'Improved the pipeline and its many steps, '.repeat(11)}and finished it`;
  assert.ok((await made([fact('l', 'Data Club', long)], labsOnly)).lines('Data Club').includes(long));
});

test('a graduation date goes beside the school, never as a second date', async () => {
  const text = `${TEXT}\n\nEDUCATION\nLakeside University Springfield, Illinois\nBachelor of Science May 2026`;
  const build = async f => {
    const inv = inventoryOf({ text, facts: [f] });
    const r = { ...await finish(checkTailored(answer(labsOnly(inv)), inv, POSTING), inv), pagesWanted: 1 };
    const words = () => JSON.stringify(r.doc.sections.map(s => s.entries.map(({ title, right, subtitle, subright, bullets }) => [title, right, subtitle, subright, bullets.map(b => b.text)])));
    return { r, words };
  };
  const plain = await build(fact('g', '', 'Graduating in December 2026'));
  assert.ok(!plain.words().includes('December 2026'));
  assert.equal(plain.r.conflicts.length, 1);
  // One that says more is used, with the date that was chosen.
  const more = await build(fact('g', 'Lakeside University', 'Graduating with highest honors in December 2026'));
  assert.ok(more.words().includes('highest honors in December 2026'));
  await applyEdit(more.r, { op: 'date', value: 'May 2026' });
  assert.ok(more.words().includes('highest honors in May 2026') && !more.words().includes('December'));
});

test('who may apply is compared with the job, and only printed when it is always used', () => {
  const visa = extra => inventoryOf({ text: TEXT, facts: [fact('v', '', 'Needs visa sponsorship from 2027', extra)] });
  assert.equal(visa({ always: false }).facts[0].entry, null);
  assert.ok(!visa({ always: false }).sections.some(s => s.title === 'Additional'));
  assert.ok(visa({}).facts[0].entry);
  // A resume with an Additional section of its own keeps the one.
  const own = inventoryOf({ text: `${TEXT}\n\nADDITIONAL\n• Plays chess`, sections: [{ title: 'Additional', kind: 'list', entries: [], skills: [], items: ['Plays chess'] }], facts: [fact('s', '', 'Speaks three languages')] });
  assert.equal(own.sections.filter(s => s.title === 'Additional').length, 1);
});
