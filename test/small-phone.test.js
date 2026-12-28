import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { launch } from './browser/chrome.js';

// The smallest phones are 320 pixels wide. The applications table once needed more than that,
// so the whole page slid sideways under your thumb. Only a real browser can lay it out.
const PORT = 5500 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;
let server, chrome, noChrome;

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
});
after(async () => { await chrome?.close(); server?.kill(); });

for (const [address, width] of [['/#/', 320], ['/#/applications', 320], ['/#/applications', 345], ['/#/applications', 360]]) {
  test(`${address} fits a phone ${width} pixels wide`, async t => {
    if (noChrome) return t.skip(noChrome);
    const page = await chrome.open(BASE + address, { width, height: 700 });
    try {
      await page.until('document.querySelector("#rows tr[data-id] .name")?.getClientRects().length', 'the table shows');
      // The demo's deadlines have no time of day, and one that does is the longest there is.
      await page.evaluate(`(() => {
        const due = document.querySelector('#rows .due');
        [...due.childNodes].findLast(n => n.nodeType === 3).data = 'Due tomorrow, 10:30 PM';
      })()`);
      const { screen, content, name } = await page.evaluate(`({
        screen: document.documentElement.clientWidth,
        content: document.documentElement.scrollWidth,
        name: Math.max(...[...document.querySelectorAll('#rows .name')].map(n => n.clientWidth)),
      })`);
      assert.ok(content <= screen, `the page is ${content} pixels wide on a screen of ${screen}`);
      // Fitting by squeezing the names to a few letters would be no better.
      assert.ok(name >= 80, `company names get ${name} pixels`);
    } finally { await page.close(); }
  });
}
