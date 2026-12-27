import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { launch } from './chrome.js';

// Every main page, opened in a real browser against the demo. The other suites never run
// the dashboard's scripts, so a page that throws as it loads would pass them all.
const PORT = 5900 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;
let server, chrome;

before(async () => {
  server = spawn(process.execPath, ['server.js', '--demo'], {
    env: { ...process.env, PORT: String(PORT), ALLOWED_EMAIL: '', RENDER: '', DATABASE_URL: '' }, stdio: 'ignore',
  });
  for (let i = 0; ; i++) {
    if ((await fetch(`${BASE}/healthz`).catch(() => null))?.ok) break;
    if (i > 200) throw new Error('the demo server did not start');
    await new Promise(r => setTimeout(r, 100));
  }
  chrome = await launch();
});
after(async () => { await chrome?.close(); server?.kill(); });

const visible = sel => `(() => { const el = document.querySelector(${JSON.stringify(sel)}); return Boolean(el && el.getClientRects().length && el.innerText.trim()); })()`;

// Opens a page, waits for what it should show, does `then`, and fails on any problem.
async function check(address, shows, { then, ...size } = {}) {
  const page = await chrome.open(BASE + address, size);
  try {
    for (const sel of shows) await page.until(visible(sel), `${sel} shows on ${address}`);
    await then?.(page);
    await new Promise(r => setTimeout(r, 300)); // anything that fails just after it shows
    assert.deepEqual(page.problems, [], `problems on ${address}`);
  } finally { await page.close(); }
}

for (const [address, shows] of [
  ['/welcome', ['h1']],
  ['/privacy', ['h1', '#retention']],
  ['/terms', ['h1']],
  ['/#/', ['#kpis', '#action-list', 'tr[data-id]']],
  ['/#/applications', ['tr[data-id]']],
  ['/#/calendar', ['#view-calendar']],
  ['/#/resume', ['#view-resume']],
  ['/#/reports', ['#view-reports']],
  ['/#/developer', ['#view-developer']],
  ['/#/settings', ['#view-settings']],
]) test(`${address} opens without errors`, () => check(address, shows));

test('the chart is drawn', () => check('/#/', [], {
  then: page => page.until('document.querySelectorAll("#sankey svg path").length > 5', 'the chart has its flows'),
}));

test('an application opens in the details panel, and closes', () => check('/#/applications', ['tr[data-id]'], {
  async then(page) {
    await page.evaluate('document.querySelector("tr[data-id]").click()');
    await page.until('document.querySelector("#drawer").classList.contains("open")', 'the panel opens');
    await page.until(visible('#drawer-title'), 'the panel has a title');
    await page.evaluate('closeDrawer()');
    await page.until('!document.querySelector("#drawer").classList.contains("open")', 'the panel closes');
  },
}));

test('moving between pages by the sidebar works', () => check('/#/', ['tr[data-id]'], {
  async then(page) {
    for (const view of ['calendar', 'resume', 'settings', 'dashboard']) {
      await page.evaluate(`document.querySelector('.side-link[data-view="${view}"]').click()`);
      await page.until(visible(`#view-${view}`), `${view} shows`);
    }
  },
}));

test('the dashboard works at phone size', () => check('/#/', ['#kpis', '#action-list'], { width: 375, height: 812 }));
