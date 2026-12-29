import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { launch } from './browser/chrome.js';

// Search once needed the exact accents and apostrophes, so "nestle" missed Nestlé, and an
// iPhone, which types a curly apostrophe, couldn't find McDonald's. The search runs in the
// page, so it's tried there.
const PORT = 5300 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;
const ADDED = [
  { company: "McDonald's", role: 'Crew Data Analyst' },
  { company: "L'Oréal", role: 'Brand Intern' },
  // The accent kept apart from its letter, as some emails send it.
  { company: 'Nestle\u0301', role: 'Supply Intern' },
  { company: 'Großmann & Ørbæk', role: 'Engineer' },
  { company: 'ΟΔΟΣ', role: 'Planner' },
  { company: 'がくしゃ', role: 'Translator' },
  { company: 'Plainville', role: 'Clerk', notes: `${'Æ'.repeat(40)} met José at the fair` },
];
let server, chrome, page, noChrome;

before(async () => {
  try { chrome = await launch(); } catch (err) {
    // A computer without Chrome can still run the rest; GitHub's always has it.
    if (process.env.CI || !/^No Chrome found/.test(err.message)) throw err;
    noChrome = err.message;
    return;
  }
  server = spawn(process.execPath, ['server.js', '--demo'], {
    env: { ...process.env, PORT: String(PORT), ALLOWED_EMAIL: '', RENDER: '', DATABASE_URL: '' }, stdio: 'ignore',
  });
  for (let i = 0; ; i++) {
    if ((await fetch(`${BASE}/healthz`).catch(() => null))?.ok) break;
    if (i > 200) throw new Error('the demo server did not start');
    await new Promise(r => setTimeout(r, 100));
  }
  for (const app of ADDED) {
    const res = await fetch(`${BASE}/api/applications`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(app) });
    assert.ok(res.ok, `added ${app.company}`);
  }
  page = await chrome.open(`${BASE}/#/applications`, { motion: 'reduce' });
  await page.until('document.querySelector("#rows tr[data-id] .name")', 'the table shows');
});
after(async () => { await chrome?.close(); server?.kill(); });

// Types into the table's search: the companies left, and what's marked in their names.
const search = text => page.evaluate(`(() => {
  const box = document.querySelector('#search');
  box.value = ${JSON.stringify(text)};
  box.dispatchEvent(new Event('input'));
  return [...document.querySelectorAll('#rows .name')].map(n => [n.textContent, [...n.querySelectorAll('mark')].map(m => m.textContent).join('|')]);
})()`);

for (const [typed, company, marked] of [
  ['mcdonald’s', "McDonald's", "McDonald's"],
  ['McDonalds', "McDonald's", "McDonald's"],
  ['mcdonald', "McDonald's", 'McDonald'],
  ['loreal', "L'Oréal", "L'Oréal"],
  ['oréal', "L'Oréal", 'Oréal'],
  ['nestle', 'Nestlé', 'Nestlé'],
  ['nestlé', 'Nestlé', 'Nestlé'],
  ['grossmann orbaek', 'Großmann & Ørbæk', 'Großmann|Ørbæk'],
  ['οδος', 'ΟΔΟΣ', 'ΟΔΟΣ'],
  ['がく', 'がくしゃ', 'がく'],
]) {
  test(`searching for ${typed} finds and marks ${company}`, async t => {
    if (noChrome) return t.skip(noChrome);
    assert.deepEqual(await search(typed), [[company, marked]]);
  });
}

test('a different letter in Japanese still counts as different', async t => {
  if (noChrome) return t.skip(noChrome);
  assert.deepEqual(await search('かく'), []);
});

test('an apostrophe on its own shows everything rather than nothing', async t => {
  if (noChrome) return t.skip(noChrome);
  assert.ok((await search('’')).length > 30);
});

test('a match in the notes shows the part of the notes that matched', async t => {
  if (noChrome) return t.skip(noChrome);
  assert.equal((await search('jose'))[0]?.[0], 'Plainville');
  assert.equal(await page.evaluate('document.querySelector("#rows .match-note mark").textContent'), 'José');
});

test('in the command menu, a name after an apostrophe counts as the start of a word', async t => {
  if (noChrome) return t.skip(noChrome);
  const [after, start, inside] = await page.evaluate(`[wordScore('angel', "D'Angelo Foods"), wordScore('angel', 'Los Angeles Paper'), wordScore('ngel', "D'Angelo Foods")]`);
  assert.equal(after, start);
  assert.ok(after > inside);
});

test('the command menu finds them too', async t => {
  if (noChrome) return t.skip(noChrome);
  for (const [typed, company] of [['mcdonald’s', "McDonald's"], ['nestle', 'Nestlé'], ['loreal', "L'Oréal"]]) {
    const first = await page.evaluate(`(() => {
      openCmdk();
      cmdkInput.value = ${JSON.stringify(typed)};
      cmdkInput.dispatchEvent(new Event('input'));
      const label = cmdkList.querySelector('.cmdk-label')?.textContent.normalize('NFC');
      cmdk.close();
      return label;
    })()`);
    assert.equal(first, company);
  }
  assert.deepEqual(page.problems, []);
});
