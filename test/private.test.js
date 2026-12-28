import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { inventoryOf, writeTailored } from '../src/tailor.js';
import { clientFor, structureResume, checkApplicationFit } from '../src/ai.js';
import { scrub, withoutContact } from '../src/insights.js';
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
  for (const line of ['Led 12 Data Drive events for 1,200 people', 'Built with Node.js and ASP.NET from 2024 – 2026', 'Moved 1000000 rows in 40 minutes', 'Raised $1,250,000 in 2025', 'Ran 3 user tests a week']) {
    assert.equal(scrub(line, { name: 'Sam Example', contact: [{ text: 'Springfield, Illinois' }, { text: 'samexample.dev' }] }), line);
  }
  assert.equal(scrub('Post it to 7 West Oak Street, Apt 4'), 'Post it to [address]');
  assert.match(withoutContact('Sam Example\nsamexample.dev | sam@example.com\nExperience\n• Wrote samexample.dev'), /• Wrote \[contact\]/);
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
  const refused = stand(failing(400), { sections: [] });
  await assert.rejects(structureResume(TEXT, { client: await clientFor(() => true, refused, { waitMs: 1 }) }));
  assert.equal(refused.sent.length, 1);
});
