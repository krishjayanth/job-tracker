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

// What the landing page's animation shows: the emails and applications that aren't faded out.
const DEMO = `[...document.querySelectorAll('.demo .reel > :is([data-off="0"], [data-off="1"], [data-off="2"])')].map(li => li.innerText.replace(/\\s+/g, ' ')).join(' | ')`;
const DEMO_AT_REST = "!document.querySelector('.token, .trail path')";

test('the landing page animation ends each lap exactly where it began', async () => {
  for (const width of [1280, 375]) {
    await check('/welcome', ['.demo'], { width, then: async page => {
      // A lap takes half a minute, so time runs 20 times faster here.
      await page.evaluate(`(() => {
        const wait = window.setTimeout, animate = Element.prototype.animate;
        window.setTimeout = (fn, ms = 0, ...rest) => wait(fn, ms / 20, ...rest);
        Element.prototype.animate = function (...args) { return Object.assign(animate.apply(this, args), { playbackRate: 20 }); };
        document.head.insertAdjacentHTML('beforeend', '<style>.reel > li { transition-duration: 28ms !important }</style>');
        document.documentElement.style.scrollBehavior = 'auto';
        document.querySelector('.demo').scrollIntoView({ block: 'center' });
        // Watched on every frame: at this speed the pause between two emails is too short to catch from outside.
        const start = ${DEMO};
        let moved = false;
        requestAnimationFrame(function look() {
          moved ||= ${DEMO} !== start;
          window.lapped = moved && ${DEMO_AT_REST} && ${DEMO} === start;
          if (!window.lapped) requestAnimationFrame(look);
        });
      })()`);
      await page.until('window.lapped', 'the lap comes back round');
      assert.ok(await page.evaluate("[...document.querySelectorAll('.demo .reel span')].every(el => { const r = el.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth; })"), `nothing sticks out at ${width}px`);
    } });
  }
});

test('the landing page animation keeps still for people who prefer reduced motion', async () => {
  await check('/welcome', ['.demo'], { motion: 'reduce', then: async page => {
    const start = await page.evaluate(DEMO);
    await page.evaluate("document.querySelector('.demo').scrollIntoView({ block: 'center' })");
    await new Promise(r => setTimeout(r, 1500));
    assert.equal(await page.evaluate(DEMO), start);
  } });
});
