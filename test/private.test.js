import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { inventoryOf, writeTailored } from '../src/tailor.js';
import { clientFor, structureResume, checkApplicationFit, reviewInput } from '../src/ai.js';
import { scrub, personOf, withoutContact } from '../src/insights.js';
import { initStorage } from '../src/store.js';

before(() => initStorage({ inMemory: true }));

// Made-up details, repeated in every kind of field a resume has.
const TEXT = `Sam Example
(555) 555-0100 | 42 Harbor View Drive | sam@example.com | linkedin.com/in/samexample | samexample.dev

EXPERIENCE
Harbor Labs, call +44 20 7946 0958 Springfield, Illinois
Software Intern June 2026 – August 2026
• Cut API calls by 40% with a Redis cache, see https://demo.samexample.dev/cache
• Fixed 12 bugs reported to sam@example.com by users

PROJECTS
Sam Example Portfolio | TypeScript, samexample.dev 2026
• Published 14 posts on samexample.dev

TECHNICAL SKILLS
Languages: Java, Python
Contact: sam.other@example.com, github.com/samexample, 555-555-0100`;
const FACTS = [{ id: 'fact-one1', about: 'Harbor Labs', text: 'Ran the help desk from 42 Harbor View Drive, sam@example.com', who: 'me', always: true }];
const POSTING = 'Contoso is hiring a Platform Intern to build APIs in Python with Redis. Write to jobs@contoso.example.';
const SECRET = /Sam Example|sam@|sam\.other|555-0100|7946|samexample|Harbor View/i;

// A stand-in AI that keeps everything it's sent. `outs`: an answer for each request.
function stand(...outs) {
  const sent = [];
  const create = async (req, options) => {
    sent.push(req);
    assert.equal(options?.maxRetries ?? 0, 0);
    let out = outs.shift();
    if (typeof out === 'function') out = await out(JSON.parse(req.messages[1].content));
    if (out instanceof Error) throw out;
    return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(out) } }] };
  };
  return { sent, chat: { completions: { create } } };
}
const inventory = () => inventoryOf({ text: TEXT, facts: FACTS });
const written = inv => ({
  company: '', role: '', requirements: [], eligibility: [], sectionOrder: [], skills: [], summary: '',
  entries: inv.sections.flatMap(s => s.entries).map(e => ({ id: e.id, bullets: e.bullets.map(b => ({ sources: [b.id], text: `Really ${b.text}`, bold: [], priority: 3 })) })),
});
const proof = ({ bullets }) => ({ bullets: bullets.map(b => ({ id: b.id, honest: true, problem: '', text: b.text })) });

test('no request holds a name or a way to reach someone, whichever field it was in', async () => {
  const ai = stand({ sections: [] });
  await structureResume(TEXT, { client: ai });
  await checkApplicationFit({ resumeText: TEXT, posting: POSTING, role: '', company: '' }, { client: stand({ score: 50 }) });
  const inv = inventory();
  const tailoring = stand(written(inv), proof);
  await writeTailored(inv, { posting: POSTING }, { client: tailoring });
  assert.equal(tailoring.sent.length, 2, 'the writer and the second reader');
  for (const { messages } of [...ai.sent, ...tailoring.sent]) assert.doesNotMatch(messages[1].content, SECRET);
  // What the work is stays, and so does the posting, which isn't theirs.
  const first = tailoring.sent[0].messages[1].content;
  for (const kept of ['Redis cache', 'Fixed 12 bugs', 'June 2026', 'Springfield, Illinois', 'TypeScript', 'jobs@contoso.example']) assert.ok(first.includes(kept), kept);
});

test('ordinary words and figures are left alone', () => {
  const person = personOf('Sam Example | Full-Stack Developer | React | Node.js | ASP.NET\nTexas A&M | 2022 - 2026 | samexample.dev\nExperience\n• Built things');
  for (const line of ['Led 12 Data Drive events for 1,200 people', 'Built with Node.js and ASP.NET from 2024 – 2026', 'Moved 1000000 rows in 40 minutes', 'Raised $1,250,000 in 2025',
    'Ran 3 user tests a week', 'Software Intern 2022 - 2026', 'Ray Tracer | C++17 2022 - 2023', 'Ray Tracer C++20 (2024 - 2025)', "2024 Mount St. Mary's University",
    'June 2025 Wall Street Prep, Financial Modeling', 'Scored +12 points over 3 weeks', 'Example-driven docs for Samsung']) {
    assert.equal(scrub(line, person), line);
  }
  assert.equal(scrub('Post it to 7 West Oak Street, Apt 4'), 'Post it to [address]');
});

test('however the top of the resume is laid out, its details are taken out further down', () => {
  const rest = '\nEXPERIENCE\nHarbor Labs\n• Wrote posts on samexample.dev\n• Ran the help line on 5555550100\n• Made the Sam Example Portfolio';
  for (const top of [
    'Sam Example | sam@example.com | samexample.dev | 555-555-0100',
    'Sam Example | Software Engineer\nsam@example.com, 555-555-0100, samexample.dev',
    'Sam Q. Example\nsam@example.com 555-555-0100 samexample.dev',
    'SAM EXAMPLE\n42 Harbor View Drive\nsamexample.dev\n(555) 555-0100',
    'Sam Example\nPortfolio: https://samexample.dev/ · +1 555 555 0100',
  ]) {
    const sent = withoutContact(top + rest);
    assert.doesNotMatch(sent, /Sam|samexample|Harbor View|0100/i, top);
    assert.match(sent, /Wrote posts on \[contact\]\n• Ran the help line on \[(contact|phone)\]\n• Made the \[Name\] Portfolio/, top);
  }
});

test('a resume named after its owner is not sent by that name', () => {
  const sent = reviewInput({
    resumeText: TEXT, versionName: 'Sam Example Resume 2026', apps: [{ role: 'Intern', outcome: 'pending', version: 'Sam Example Resume 2026' }],
    insights: { total: 1, counted: 0, forward: 0, interviews: 0, mainKinds: [], byVersion: [{ name: 'Sam Example Resume 2026', total: 1, counted: 0, forward: 0, interviews: 0 }], byFunction: [], byLevel: [] },
  });
  assert.doesNotMatch(JSON.stringify(sent), SECRET);
  assert.equal(sent.currentVersion, '[Name] Resume 2026');
});

test('taking details out stays quick on a long, odd resume', () => {
  const odd = [`${'a.io|'.repeat(400)}`, ...Array(300).fill('Ab '.repeat(40) + '+1 2 3 4 5 6 '.repeat(5))].join('\n').slice(0, 40_000);
  const start = performance.now();
  withoutContact(odd);
  assert.ok(performance.now() - start < 3000);
});

test('nothing more is sent once someone takes back their yes', async () => {
  const inv = inventory();
  // Taken back while the first answer is being written.
  let yes = true;
  const ai = stand(() => { yes = false; return written(inv); }, proof);
  await assert.rejects(writeTailored(inv, { posting: POSTING }, { client: await clientFor(() => yes, ai) }), { kind: 'consent', message: /no longer allow/ });
  assert.equal(ai.sent.length, 1);
  // During the second read: no finished resume either.
  yes = true;
  const late = stand(written(inv), () => { yes = false; return Object.assign(new Error('x'), { status: 500 }); }, proof);
  await assert.rejects(writeTailored(inv, { posting: POSTING }, { client: await clientFor(() => yes, late, { waitMs: 1 }) }), { kind: 'consent' });
  assert.equal(late.sent.length, 2, 'not even the second try');
  // Already taken back.
  const never = stand({ sections: [] });
  await assert.rejects(structureResume(TEXT, { client: await clientFor(() => false, never) }), { kind: 'consent' });
  assert.equal(never.sent.length, 0);
});

test('a passing problem is tried once more, and a refusal is not', async () => {
  const failing = status => Object.assign(new Error('x'), { status });
  const busy = stand(failing(429), { sections: [] });
  await structureResume(TEXT, { client: await clientFor(() => true, busy, { waitMs: 1 }) });
  assert.equal(busy.sent.length, 2);
  // A wait OpenAI asks for is waited out, but not a long one.
  const asks = s => Object.assign(failing(429), { headers: new Headers({ 'retry-after': s }) });
  const soon = stand(asks('0.05'), { sections: [] });
  const start = performance.now();
  await structureResume(TEXT, { client: await clientFor(() => true, soon, { waitMs: 1 }) });
  assert.ok(performance.now() - start >= 45);
  const long = stand(asks('60'), { sections: [] });
  await assert.rejects(structureResume(TEXT, { client: await clientFor(() => true, long, { waitMs: 1 }) }), /busy/);
  assert.equal(long.sent.length, 1);
  const refused = stand(failing(400), { sections: [] });
  await assert.rejects(structureResume(TEXT, { client: await clientFor(() => true, refused, { waitMs: 1 }) }));
  assert.equal(refused.sent.length, 1);
});
