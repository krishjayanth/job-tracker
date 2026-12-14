import { test } from 'node:test';
import assert from 'node:assert/strict';
import { unsupported, hasTerm, evidenceAt, explainUnsupported, PLACEHOLDER } from '../src/claims.js';

const terms = (line, evidence, opts) => unsupported(line, evidence, opts).map(x => `${x.kind}:${x.term}`);

test('a tool, number, lead role or result the person never mentioned is caught', () => {
  const api = 'Built a REST API for order tracking used by the support team';
  assert.deepEqual(terms('Built a REST API in Go on Kubernetes with terraform, leading the platform team', api), ['name:Go', 'name:Kubernetes', 'name:terraform', 'lead:leading']);
  assert.deepEqual(terms('Raised revenue by 40% across the storefront', 'Reduced page load time by 40% across the storefront'), ['result:revenue']);
  assert.deepEqual(terms('Built a tracker serving ten thousand users, doubling throughput', 'Built a tracker'), ['number:ten', 'number:thousand', 'number:doubling', 'result:throughput']);
  assert.deepEqual(terms('Cut load time by 45%', 'Cut load time by 40%'), ['number:45']);
  assert.deepEqual(terms('Cut bugs by 40%', 'Fixed 40 bugs'), ['number:40%']);
  assert.deepEqual(terms('Led the release', 'Co-led the release'), ['lead:Led']);
});

test('the same facts in other words pass', () => {
  assert.deepEqual(terms('Served 1,200 people by shipping a React front end on a Node.js REST API', 'Built REST APIs (nodejs) and a React front end used by 1200 people'), []);
  assert.deepEqual(terms('Coordinated three teams using Postgres', 'Worked with 3 teams on PostgreSQL'), []);
  assert.deepEqual(terms('Co-led delivery through 90+ PR reviews', 'Co-led a campus assistant with 90+ PR reviews'), []);
  assert.deepEqual(terms('Led 5 engineers', 'Project Manager\nManaged 5 engineers'), []);
  assert.deepEqual(terms('Cut latency by 40%', 'Cut page load time by 40%'), []);
  // A blank for the person to fill in is a question, not a claim.
  assert.deepEqual(terms('Built the sign-up page, raising conversion by [X%]', 'Built the sign-up page', { results: false }), []);
  assert.ok(PLACEHOLDER.test('raising use by [X%]') && !PLACEHOLDER.test('raising use by 40%'));
});

test('a word is only found whole', () => {
  assert.equal(hasTerm('We use JavaScript and Google Cloud', 'Java'), false);
  assert.equal(hasTerm('We use JavaScript and Google Cloud', 'Go'), false);
  assert.equal(hasTerm('You will own REST APIs and CI/CD', 'REST API'), true);
  assert.equal(hasTerm('You will own REST APIs and CI/CD', 'CI/CD'), true);
  assert.equal(hasTerm('C++ and C#', 'C'), false);
});

test("a line rests on its whole bullet and its job's title, not on other jobs", () => {
  const text = 'EXPERIENCE\nIntern June 2025\nAcme\n• Built an app used by 1,000\npeople each week\n• Wrote tests\nLead, Other Place\n• Ran Kubernetes';
  assert.equal(evidenceAt(text, 5), 'Intern June 2025\nAcme\nWrote tests');
  assert.match(evidenceAt(text, 3), /used by 1,000 people each week$/);
  assert.ok(!evidenceAt(text, 5).includes('Kubernetes'));
});

test('what was held back is said in plain words', () => {
  assert.match(explainUnsupported(unsupported('Led 5 people with Rust', 'Helped people')), /"5".*"Rust".*nothing says you led/);
});
