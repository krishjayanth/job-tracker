import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { inventoryOf, checkTailored, tailorInput, finish, buildFiles, mend, entryKey } from '../src/tailor.js';
import { applyEdit, checkFacts, factsRev, saveFacts, tailoredFor, updateTailored } from '../src/tailored.js';
import { startTailoring } from '../src/tailorjobs.js';
import { CONSENT_VERSION } from '../src/ai.js';
import { initStorage } from '../src/store.js';

before(() => initStorage({ inMemory: true }));

// The finish on a tailored resume: full stops, last lines, a set number of bullets, and one
// more go at whatever the checks found.
const TEXT = `Sam Example
sam@example.com

EDUCATION
Lakeside University Springfield, Illinois
Bachelor of Science May 2028
• Awards: Lakeside Scholar.

EXPERIENCE
Harbor Labs Springfield, Illinois
Software Intern June 2026 – August 2026
• Cut API calls by 40% with a Redis cache in front of FastAPI services.
• Fixed 12 bugs reported by users of the booking page.
Data Club Springfield, Illinois
Project Manager September 2026 – Present
• Co-led a campus assistant to 90% accuracy on 179 questions.
• Wrote 37 evaluation tasks for the assistant and its documentation.
• Turned 190 campus pages into 541 passages that people can search.
• Built a chat page in React that remembers earlier questions.

TECHNICAL SKILLS
Languages: Java, Python`;
const POSTING = 'Contoso is hiring a Platform Intern to build APIs in Python with Redis.';
const CLUB = entryKey({ title: 'Data Club', subtitle: 'Project Manager' });
const entry = (inv, title) => inv.sections.flatMap(s => s.entries).find(e => e.title === title);
const as = (sources, text, priority = 4) => ({ sources, text, bold: [], priority });
const answer = entries => ({ company: '', role: '', requirements: [], eligibility: [], sectionOrder: [], skills: [], summary: '', entries });
const inventory = (n, facts = []) => inventoryOf({ text: TEXT, facts, keep: [CLUB], counts: n ? { [CLUB]: n } : {} });
async function made(inv, entries) {
  const checked = checkTailored(answer(entries), inv, POSTING);
  checked.proofread = { state: 'complete', asked: 1, read: 1 };
  const record = { ...await finish(checked, inv), pagesWanted: 1 };
  return { ...record, checks: (await buildFiles(record)).checks };
}
const lines = (r, title) => r.doc.sections.flatMap(s => s.entries).find(e => e.title === title)?.bullets ?? [];
const check = (r, id) => r.checks.find(c => c.id === id);
// An AI that gives these answers in turn, and keeps what it was sent.
function stand(...outs) {
  const sent = [];
  return { sent, chat: { completions: { create: async req => {
    const asked = JSON.parse(req.messages[1].content);
    sent.push({ name: req.response_format.json_schema.name, asked });
    let out = outs.shift();
    if (typeof out === 'function') out = out(asked);
    if (out instanceof Error) throw out;
    return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(out) } }] };
  } } } };
}
const honest = ({ bullets }) => ({ bullets: bullets.map(b => ({ id: b.id, honest: true, problem: '', text: b.text })) });

test('no bullet ends in a full stop, whoever wrote it, and that alone is not shown as a change', async () => {
  const inv = inventory();
  const labs = entry(inv, 'Harbor Labs');
  const r = await made(inv, [{ id: labs.id, bullets: [as([labs.bullets[0].id], 'Reduced API calls by 40% with a Redis cache.')] }]);
  const all = r.doc.sections.flatMap(s => s.entries.flatMap(e => e.bullets));
  assert.ok(all.length > 5);
  for (const b of all) assert.doesNotMatch(b.text, /\.$/);
  for (const b of all.filter(x => x.state === 'same')) assert.equal(b.was, b.text);
  // Ones left out too, so putting one back matches; and an abbreviation keeps its dot.
  for (const b of r.cut.flatMap(c => c.bullets)) assert.doesNotMatch(b.text, /\.$/);
  const abbr = inventoryOf({ text: TEXT.replace('booking page.', 'booking page for Contoso Inc.') });
  assert.ok((await made(abbr, [])).cut.concat().flatMap(c => c.bullets).concat(lines(await made(abbr, [{ id: entry(abbr, 'Harbor Labs').id, bullets: [] }]), 'Harbor Labs')).some(b => b.text.endsWith('Contoso Inc.')));
});

test('an entry gets exactly the bullets it was set to have', async () => {
  const inv = inventory(4);
  assert.equal(tailorInput(inv, { posting: POSTING }).resume.flatMap(s => s.entries ?? []).find(e => e.title === 'Data Club').exactBullets, 4);
  const club = entry(inv, 'Data Club');
  const [a, b, c, d] = club.bullets.map(x => x.id);
  // The AI gave three: the one it left out comes back.
  const three = await made(inv, [{ id: club.id, bullets: [as([a], 'Co-led a campus assistant to 90% accuracy across 179 questions'), as([b], 'Created 37 evaluation tasks for the assistant and its documentation'), as([c], 'Converted 190 campus pages into 541 passages that people can search')] }]);
  assert.equal(lines(three, 'Data Club').length, 4);
  assert.equal(check(three, 'count').status, 'pass');
  // Set to two: the least important go, but can be put back by hand.
  const two = await made(inventory(2), [{ id: club.id, bullets: [as([a], 'Co-led a campus assistant to 90% accuracy across 179 questions', 5), as([b], 'Created 37 evaluation tasks for the assistant and its documentation', 1), as([c], 'Converted 190 campus pages into 541 passages that people can search', 4)] }]);
  assert.deepEqual(lines(two, 'Data Club').map(x => x.sources[0].id), [a, c]);
  assert.deepEqual(two.cut.filter(x => x.entry.title === 'Data Club').flatMap(x => x.bullets.map(y => y.sources[0].id)).sort(), [b, d].sort());
  const back = two.cut.find(x => x.entry.title === 'Data Club');
  await applyEdit(two, { op: 'restore', id: back.id });
  const after = (await buildFiles(two)).checks.find(x => x.id === 'count');
  assert.deepEqual([after.status, after.note], ['fail', 'Data Club has 3, not 2.']);
  // Two joined into one leaves too few, and it says so.
  const joined = await made(inv, [{ id: club.id, bullets: [as([a, b], 'Co-led a campus assistant to 90% accuracy on 179 questions and 37 evaluation tasks'), as([c], 'Converted 190 campus pages into 541 passages that people can search'), as([d], 'Shipped a chat page in React that remembers earlier questions')] }]);
  assert.equal(lines(joined, 'Data Club').length, 3);
  assert.match(check(joined, 'count').note, /has 3, not 4/);
});

test('a fact that is always used is never the bullet that goes', async () => {
  const inv = inventory(1, [{ id: 'fact-one1', about: 'Data Club', text: 'Reviewed 90+ pull requests', who: 'me', always: true }]);
  const r = await made(inv, [{ id: entry(inv, 'Data Club').id, bullets: [as([entry(inv, 'Data Club').bullets[0].id], 'Co-led a campus assistant to 90% accuracy across 179 questions', 5)] }]);
  assert.deepEqual(lines(r, 'Data Club').map(b => b.text), ['Reviewed 90+ pull requests']);
});

const STUB = 'Reduced API calls by 40% with a Redis cache placed carefully in front of the FastAPI services for the whole team here quickly';
test('a last line of a word or two is found, and one more go at it is used when the page is better for it', async () => {
  const inv = inventory();
  const labs = entry(inv, 'Harbor Labs');
  const r = await made(inv, [{ id: labs.id, bullets: [as([labs.bullets[0].id], STUB)] }]);
  assert.equal(check(r, 'stubs').status, 'fail');
  assert.match(check(r, 'stubs').note, /^1 line does/);
  const id = lines(r, 'Harbor Labs')[0].id;
  const ai = stand({ bullets: [{ id, text: 'Reduced API calls by 40% with a Redis cache in front of FastAPI services.' }], added: [] }, honest);
  const better = await mend(r, inv, { client: ai });
  assert.equal(check(better, 'stubs').status, 'pass');
  assert.equal(lines(better, 'Harbor Labs')[0].text, 'Reduced API calls by 40% with a Redis cache in front of FastAPI services');
  assert.deepEqual(ai.sent.map(s => s.name), ['resume_mend', 'resume_proofread'], 'one try, read twice');
  assert.equal(ai.sent[1].asked.bullets.length, 1, 'only the line that changed is read again');
  assert.match(ai.sent[0].asked.bullets.find(b => b.id === id).problems[0], /at least \d+ letters shorter/);
  assert.doesNotMatch(JSON.stringify(ai.sent), /Sam Example|sam@/);
  assert.equal(lines(r, 'Harbor Labs')[0].text, STUB, 'the first one is left as it was');
});

test('the second go is dropped when it says too much, is not read twice, or fixes nothing', async () => {
  const inv = inventory();
  const labs = entry(inv, 'Harbor Labs');
  const r = await made(inv, [{ id: labs.id, bullets: [as([labs.bullets[0].id], STUB)] }]);
  const id = lines(r, 'Harbor Labs')[0].id;
  const says = text => ({ bullets: [{ id, text }], added: [] });
  assert.equal(check(r, 'stubs').status, 'fail', 'there is something to mend');
  const fine = 'Reduced API calls by 40% with a Redis cache in front of FastAPI services';
  assert.equal(await mend(r, inv, { client: stand(says('Reduced API calls by 40% with Redis on Kubernetes'), honest) }), null, 'a tool nobody mentioned');
  assert.equal(await mend(r, inv, { client: stand(says(fine), { bullets: [] }) }), null, 'no second read');
  assert.equal(await mend(r, inv, { client: stand(says(fine), new Error('x')) }), null, 'the second read failed');
  assert.equal(await mend(r, inv, { client: stand({ bullets: [{ id: 'nope', text: fine }], added: [{ entry: labs.id, sources: ['b1'], text: fine }] }, honest) }), null, 'lines and entries it was not asked about');
  assert.equal(await mend(r, inv, { client: stand(says(STUB.replace('Reduced', 'Lowered')), honest) }), null, 'no better');
  // With nothing to put right, the AI isn't asked at all.
  const none = stand();
  assert.equal(await mend({ ...r, checks: r.checks.map(c => ({ ...c, status: 'pass' })) }, inv, { client: none }), null);
  assert.equal(none.sent.length, 0);
});

test('a bullet that joined two is split to reach the number set', async () => {
  const inv = inventory(4);
  const club = entry(inv, 'Data Club');
  const [a, b, c, d] = club.bullets.map(x => x.id);
  const r = await made(inv, [{ id: club.id, bullets: [as([a, b], 'Co-led a campus assistant to 90% accuracy on 179 questions and 37 evaluation tasks'), as([c], 'Converted 190 campus pages into 541 passages that people can search'), as([d], 'Shipped a chat page in React that remembers earlier questions')] }]);
  const id = lines(r, 'Data Club')[0].id;
  const better = await mend(r, inv, { client: stand(asked => {
    assert.deepEqual(asked.short.map(s => [s.name, s.more]), [['Data Club', 1]]);
    return { bullets: [{ id, text: 'Co-led a campus assistant to 90% accuracy across 179 questions' }], added: [
      { entry: club.id, sources: [b], text: 'Created 37 evaluation tasks for the assistant and its documentation' },
      { entry: club.id, sources: [b], text: 'Drafted 37 evaluation tasks for the assistant' }] };
  }, honest) });
  assert.equal(check(better, 'count').status, 'pass');
  assert.equal(lines(better, 'Data Club').length, 4, 'and no more than that');
});

test('a second go never loses, repeats or half-finishes anything', async () => {
  const FIXED = 'Reduced API calls by 40% with a Redis cache in front of FastAPI services';
  // Harbor Labs always has a short last line the AI does fix, so something is better each time.
  const start = async (n, clubLines, facts = []) => {
    const inv = inventory(n, facts);
    const labs = entry(inv, 'Harbor Labs'), club = entry(inv, 'Data Club');
    const r = await made(inv, [{ id: labs.id, bullets: [as([labs.bullets[0].id], STUB)] }, { id: club.id, bullets: clubLines(club.bullets.map(b => b.id)) }]);
    assert.equal(check(r, 'stubs').status, 'fail');
    return { inv, r, club, labsId: lines(r, 'Harbor Labs')[0].id, before: lines(r, 'Data Club').map(b => b.text) };
  };
  const club = r => lines(r, 'Data Club').map(b => b.text);
  const JOINED = 'Co-led a campus assistant to 90% accuracy on 179 questions and 37 evaluation tasks';
  const three = ([a, b, c, d]) => [as([a, b], JOINED), as([c], 'Converted 190 campus pages into 541 passages that people can search'), as([d], 'Shipped a chat page in React that remembers earlier questions')];

  // The new half of a split falls through: the joined line stays whole.
  const split = await start(4, three);
  const id = lines(split.r, 'Data Club')[0].id;
  const half = { id, text: 'Co-led a campus assistant to 90% accuracy across 179 questions' };
  const b = split.club.bullets.map(x => x.id);
  const lost = await mend(split.r, split.inv, { client: stand({ bullets: [{ id: split.labsId, text: FIXED }, half], added: [{ entry: split.club.id, sources: [b[1]], text: 'Created 37 evaluation tasks on Kubernetes' }] }, honest) });
  assert.equal(lines(lost, 'Harbor Labs')[0].text, FIXED, 'the other job still gets its fix');
  assert.deepEqual(club(lost), split.before);

  // The second read turns a line down: neither its fallback nor a repeat goes in.
  const refuse = which => asked => ({ bullets: asked.bullets.map(x => (which(x) ? { id: x.id, honest: false, problem: 'Too much', text: x.text } : { id: x.id, honest: true, problem: '', text: x.text })) });
  const down = await mend(split.r, split.inv, { client: stand({ bullets: [{ id: split.labsId, text: FIXED }, half], added: [{ entry: split.club.id, sources: [b[1]], text: 'Created 37 evaluation tasks for the assistant and its documentation' }] }, refuse(x => /Co-led/.test(x.text))) });
  assert.deepEqual(club(down), split.before);
  const again = await mend(split.r, split.inv, { client: stand({ bullets: [{ id: split.labsId, text: FIXED }], added: [{ entry: split.club.id, sources: [b[2]], text: 'Made 541 passages that people can search from 190 campus pages' }] }, honest) });
  assert.deepEqual(club(again), split.before, 'something the page already says');

  // An always-used fact can't be shortened into needing to be put in again.
  const FACT = 'Reviewed 90+ pull requests and kept the release notes current for all 14 people on the platform rota';
  const kept = await start(0, ([a]) => [as([a], 'Co-led a campus assistant to 90% accuracy across 179 questions')], [{ id: 'fact-one1', about: 'Data Club', text: FACT, who: 'me', always: true }]);
  const factId = lines(kept.r, 'Data Club').find(x => x.text === FACT).id;
  const record = { ...kept.r, counts: [{ id: kept.club.id, n: 8, name: 'Data Club' }] }; // so its lines are shown to the AI
  const fact = await mend(record, kept.inv, { client: stand({ bullets: [{ id: kept.labsId, text: FIXED }, { id: factId, text: 'Reviewed 90+ pull requests and kept the release notes current' }], added: [] }, honest) });
  assert.deepEqual(club(fact), kept.before);
  assert.equal(new Set(lines(fact, 'Data Club').map(x => x.id)).size, kept.before.length);
});

test('a capital at the end is not an abbreviation, and a real one keeps its dot', async () => {
  const own = ['Wrote a compiler in C.', 'Led budget planning for campus R&D.', 'Ran the desk from 9 a.m. to 5 p.m.', 'Moved to the U.S.', 'Sold books, mugs, etc.'];
  const inv = inventoryOf({ text: `EXPERIENCE\nHarbor Labs Springfield, Illinois\nSoftware Intern June 2026 – August 2026\n${own.map(t => `• ${t}`).join('\n')}`, keep: ['harbor labs software intern'] });
  const r = await made(inv, []);
  assert.deepEqual(lines(r, 'Harbor Labs').map(b => b.text), ['Wrote a compiler in C', 'Led budget planning for campus R&D', ...own.slice(2)]);
});

test('counts are checked, belong to what is always kept, and are part of what two tabs can disagree on', async () => {
  const body = { facts: [], keep: ['Data Club Project Manager'], counts: { 'Data Club Project Manager': 4, Elsewhere: 3 } };
  assert.deepEqual(checkFacts(body).counts, { [CLUB]: 4 });
  for (const n of [0, 9, 2.5, '4', null]) assert.deepEqual(checkFacts({ ...body, counts: { [CLUB]: n } }).counts, {});
  const first = await saveFacts('counts', { ...checkFacts(body), rev: factsRev(await tailoredFor('counts')) });
  assert.deepEqual(first.counts, { [CLUB]: 4 });
  assert.notEqual(first.rev, factsRev({ facts: [], keep: [CLUB], counts: { [CLUB]: 3 } }));
  // A page from before counts leaves them alone; no longer keeping it takes its count away.
  const same = await saveFacts('counts', { ...checkFacts({ facts: [], keep: [CLUB] }), rev: first.rev });
  assert.deepEqual(same.counts, { [CLUB]: 4 });
  assert.deepEqual((await saveFacts('counts', { ...checkFacts({ facts: [], keep: [] }), rev: same.rev })).counts, {});
});

test('making a resume uses the better one, and keeps the first when the extra go fails', async () => {
  const run = async (id, mended) => {
    const user = { id, owner: true, holds: 0, store: { db: { insights: { consent: { at: 'x', version: CONSENT_VERSION } } }, save() {} } };
    const record = { id: 'one', state: 'working', createdAt: new Date().toISOString(), company: 'Contoso', role: '', url: '', posting: POSTING, pagesWanted: 1 };
    await updateTailored(id, d => { d.list.push(record); });
    const ai = { chat: { completions: { create: async req => {
      const asked = req.response_format.json_schema.name === 'resume_sections' ? null : JSON.parse(req.messages[1].content);
      const out = { resume_sections: () => ({ sections: [] }), resume_proofread: () => honest(asked), resume_mend: () => mended(asked),
        tailored_resume: () => { const e = asked.resume.flatMap(s => s.entries ?? []).find(x => x.title === 'Harbor Labs'); return answer([{ id: e.id, bullets: [as([e.bullets[0].id], STUB)] }]); } }[req.response_format.json_schema.name]();
      return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(out) } }] };
    } } } };
    await startTailoring(user, record, { id: 'v', text: TEXT }, { given: ai, waitMs: 1 });
    return (await tailoredFor(id)).list[0];
  };
  const fixed = await run('mend-ok', asked => ({ bullets: [{ id: asked.bullets[0].id, text: 'Reduced API calls by 40% with a Redis cache in front of FastAPI services' }], added: [] }));
  assert.equal(fixed.state, 'ready', fixed.error);
  assert.equal(check(fixed, 'stubs').status, 'pass');
  const kept = await run('mend-bad', () => { throw Object.assign(new Error('x'), { status: 500 }); });
  assert.equal(kept.state, 'ready', kept.error);
  assert.equal(lines(kept, 'Harbor Labs')[0].text, STUB);
});
