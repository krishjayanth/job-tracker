import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { launch } from './browser/chrome.js';

// The lists are drawn again after every change, and the row you were on went with the old
// ones. Someone using the keyboard or a screen reader was then put back at the top of the
// page each time they changed something. Only a real browser keeps track of the focus.
const PORT = 6200 + Math.floor(Math.random() * 90);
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

const PANEL_OPEN = 'document.querySelector("#drawer").classList.contains("open")';
const ON_CLOSE = `${PANEL_OPEN} && document.activeElement.matches("#drawer [data-close]")`;
// Counts how often the page is drawn, so a test can wait until a change has come round.
const COUNT_DRAWS = '(() => { const draw = render; window.draws = 0; render = () => { draw(); window.draws++; }; })()';
const ESCAPE = 'void document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))';

// Opens `address`, puts the focus on the second thing `sel` finds, and does `then`. At the end
// of some months the calendar has only one thing left on it, and then it's that one.
async function onSecond(t, address, sel, then, motion = 'reduce') {
  if (noChrome) return t.skip(noChrome);
  const page = await chrome.open(BASE + address, { motion });
  try {
    await page.until(`document.querySelector(${JSON.stringify(sel)})?.getClientRects().length`, `${sel} shows`);
    await page.evaluate(COUNT_DRAWS);
    const id = await page.evaluate(`(() => {
      const [first, second] = document.querySelectorAll(${JSON.stringify(sel)});
      const el = second || first;
      el.focus();
      window.old = el;
      return el.dataset.id || el.dataset.open || el.dataset.pick || el.dataset.statusFor;
    })()`);
    // The same place in the list, drawn again since.
    const back = () => page.until(`(() => {
      const el = document.activeElement;
      return !window.old.isConnected && el.matches(${JSON.stringify(sel)}) && Object.values(el.dataset).includes(${JSON.stringify(id)});
    })()`, `the focus is back on ${sel}`);
    await then(page, back, id);
    assert.deepEqual(page.problems, []);
  } finally { await page.close(); }
}

// Enter once opened the panel and, still the same key press, clicked the Close button it had
// moved to. With less motion asked for, it never moved into the panel at all.
for (const motion of ['no-preference', 'reduce']) {
  test(`Enter on a row opens the panel and moves into it (motion: ${motion})`, t => onSecond(t, '/#/applications', '#rows tr[data-id]', async page => {
    await page.press('Enter');
    await new Promise(r => setTimeout(r, 400)); // long enough to have closed again
    assert.ok(await page.evaluate(ON_CLOSE), 'the panel is open, on its Close button');
  }, motion));
}

for (const [where, address, sel] of [
  ['the table', '/#/applications', '#rows tr[data-id]'],
  ['Needs your action', '/#/', '#action-list .action-item[data-open]'],
  ['the calendar\'s list', '/#/calendar', '#agenda .agenda-row[data-open]'],
  ['the calendar\'s month', '/#/calendar', '#cal-grid .cal-chip[data-open]'],
]) {
  test(`closing the panel after a change goes back to the same place in ${where}`, t => onSecond(t, address, sel, async (page, back) => {
    await page.press('Enter');
    await page.until(PANEL_OPEN, 'the panel opens');
    // Still in the notes when it closes, so they're saved and the page drawn after that.
    await page.evaluate('document.querySelector("#f-notes").focus()');
    await page.evaluate('document.execCommand("insertText", false, "Spoke to the recruiter")');
    await page.evaluate('window.draws = 0');
    await page.evaluate(ESCAPE);
    await page.until('window.draws > 0', 'the change comes round');
    await back();
  }));
}

test('closing goes back to the row when the panel was drawn again while open', t => onSecond(t, '/#/applications', '#rows tr[data-id]', async (page, back, id) => {
  await page.press('Enter');
  await page.until(PANEL_OPEN, 'the panel opens');
  await page.evaluate(`load().then(() => openById(${JSON.stringify(id)}))`); // as moving or checking an email does
  await page.evaluate(ESCAPE);
  await back();
}));

test('an update leaves you on the row, tick box or status you were on', async t => {
  for (const sel of ['#rows tr[data-id]', '#rows [data-pick]', '#rows [data-status-for]']) {
    await onSecond(t, '/#/applications', sel, async (page, back) => {
      await page.evaluate('load()');
      await back();
    });
  }
});

test('an update leaves you on the button you were on in the panel', t => onSecond(t, '/#/applications', '#rows tr[data-id]', async page => {
  await page.press('Enter');
  await page.until(ON_CLOSE, 'the panel opens on its Close button');
  await page.evaluate('load()');
  assert.ok(await page.evaluate('document.activeElement.matches("#drawer [data-close]")'), 'still on Close');
}));

test('an update never takes the focus from a box you are typing in', t => onSecond(t, '/#/applications', '#rows tr[data-id]', async page => {
  await page.evaluate('document.querySelector("#search").focus()');
  await page.evaluate('load()');
  assert.equal(await page.evaluate('document.activeElement.id'), 'search');
}));
