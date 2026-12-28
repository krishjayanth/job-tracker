import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { launch } from './chrome.js';

// A tailored resume in a real browser: reviewed on a phone and by keyboard, and still there
// once the resume it was made from is gone.
const PORT = 6100 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;
let server, chrome, id;

const call = async (method, path, body) => {
  const res = await fetch(BASE + path, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  assert.ok(res.ok, `${method} ${path} ${res.status}`);
  return res.json();
};
before(async () => {
  server = spawn(process.execPath, ['server.js', '--demo'], { env: { ...process.env, PORT: String(PORT), ALLOWED_EMAIL: '', RENDER: '', DATABASE_URL: '' }, stdio: 'ignore' });
  for (let i = 0; ; i++) {
    if ((await fetch(`${BASE}/healthz`).catch(() => null))?.ok) break;
    if (i > 200) throw new Error('the demo server did not start');
    await new Promise(r => setTimeout(r, 100));
  }
  await call('POST', '/api/insights/consent', { allow: true });
  id = (await call('POST', '/api/tailored', { posting: 'Contoso is hiring a Platform Intern to work on AWS, Terraform and Kubernetes with React. US citizenship required.', company: 'Contoso' })).id;
  for (let i = 0; i < 100 && (await call('GET', `/api/tailored/${id}`)).state === 'working'; i++) await new Promise(r => setTimeout(r, 100));
  chrome = await launch();
});
after(async () => { await chrome?.close(); server?.kill(); });

const shows = sel => `Boolean(document.querySelector(${JSON.stringify(sel)})?.getClientRects().length)`;
const top = sel => `document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect().top`;
// Presses Tab until what has the focus matches, as someone without a mouse would.
async function tabTo(page, sel) {
  for (let i = 0; i < 120; i++) {
    await page.press('Tab');
    if (await page.evaluate(`document.activeElement.matches(${JSON.stringify(sel)})`)) return;
  }
  throw new Error(`Tab never reaches ${sel}`);
}

test('on a phone the checks come before the preview, and nothing runs off the side', async () => {
  const page = await chrome.open(`${BASE}/#/resume`, { width: 390, height: 844 });
  await page.until(shows('[data-tailor-open]'));
  await page.evaluate(`document.querySelector('[data-tailor-open]').click()`);
  await page.until(shows('.tailor-page img'), 'the preview draws');
  assert.ok(await page.evaluate(`${top('.tl-checks')} < ${top('.tailor-page')} && ${top('.tailor-page')} < ${top('#tl-changes')}`));
  assert.ok(await page.evaluate('document.documentElement.scrollWidth <= innerWidth'));
  assert.deepEqual(page.problems, []);
  await page.close();
});

test('it can be opened, read and changed with a keyboard alone', async () => {
  const page = await chrome.open(`${BASE}/#/resume`, { width: 1366, height: 650 }); // a laptop's height
  await page.until(shows('[data-tailor-open]'));
  await tabTo(page, '[data-tailor-open]');
  await page.press('Enter');
  await page.until(shows('.tailor-page img'), 'the preview draws');
  // Beside each other on a wide screen, with the checks still first in order.
  assert.ok(await page.evaluate(`Math.abs(${top('.tailor-first')} - ${top('.tailor-preview')}) < 2`));
  await tabTo(page, '.tailor-text summary');
  assert.ok(await page.evaluate(`(r => r.top >= 0 && r.bottom <= innerHeight)(document.activeElement.getBoundingClientRect())`), 'what has the focus can be seen');
  await page.press('Enter');
  const { doc } = await call('GET', `/api/tailored/${id}`);
  const words = await page.evaluate(`document.querySelector('.tailor-words').innerText`);
  for (const b of doc.sections.flatMap(s => s.entries.flatMap(e => e.bullets))) assert.ok(words.includes(b.text), b.text);
  await tabTo(page, '[data-tailor-line-edit]');
  await page.press('Enter');
  await page.until(`document.activeElement.matches('[data-tailor-field="line"]')`, 'the line is ready to type in');
  assert.deepEqual(page.problems, []);
  await page.close();
});

test('each line shows everything it rests on', async () => {
  const page = await chrome.open(`${BASE}/#/resume`);
  await page.until(shows('[data-tailor-open]'));
  const html = await page.evaluate(`changeHtml({ id: 'x', state: 'rewritten', text: 'New <b>words</b>', was: 'Old words', sources: [
    { id: 'b1', text: 'Old words' }, { id: 'b2', text: 'Another line' }, { id: 'f1', text: 'A team fact', fact: true, who: 'team' }] })`);
  for (const part of ['Before: </span>Old words', 'New &lt;b&gt;', 'Also based on', 'Another line <span class="v-tag">Your resume', 'A team fact <span class="v-tag">My facts', '>Team<']) assert.ok(html.includes(part), part);
  assert.equal(html.split('Old words').length, 2, 'the wording it replaced is only shown once');
  await page.close();
});

test('with every version deleted, saved ones can still be opened, changed and downloaded', async () => {
  for (const v of (await call('GET', '/api/resume')).versions) await call('DELETE', `/api/resume/${v.id}`);
  const page = await chrome.open(`${BASE}/#/resume`);
  await page.until(shows('[data-tailor-open]'), 'the list still shows');
  assert.ok(await page.evaluate(`${shows('#resume-drop')} && !document.querySelector('[data-tailor-form]')`), 'a new one needs a resume first');
  for (const tab of ['facts', 'versions', 'tailor']) {
    await page.evaluate(`document.querySelector('[data-resume-tab="${tab}"]').click()`);
    await page.until(`document.querySelector('[data-resume-tab="${tab}"]').getAttribute('aria-pressed') === 'true'`);
  }
  await page.evaluate(`document.querySelector('[data-tailor-open]').click()`);
  await page.until(shows('.tailor-page img'), 'the preview draws');
  await page.evaluate(`document.querySelector('[data-tailor-op="remove"]').click()`);
  await page.until(shows('[data-tailor-op="undo"]'), 'it can be changed');
  assert.equal((await fetch(`${BASE}/api/tailored/${id}/docx`)).status, 200);
  // One that failed can't be tried again yet, so it doesn't offer to (it would only be lost).
  assert.ok(await page.evaluate(`!tailorRecordHtml({ ...tailorRecord, state: 'failed', error: 'x' }).includes('data-tailor-retry')`));
  // In an application's panel it's still there to download.
  assert.ok(await page.evaluate(`fitFieldHtml({ id: 'a', tailoredId: 'b' }).includes('/api/tailored/b/pdf') && fitFieldHtml({ id: 'a' }) === ''`));
  // Without the AI either, as on a server with no key.
  await page.evaluate(`tailorOpen = null; resume.ai.available = false; resume.versions = []; renderResume()`);
  assert.ok(await page.evaluate(shows('[data-tailor-open]')));
  assert.deepEqual(page.problems, []);
  await page.close();
});
