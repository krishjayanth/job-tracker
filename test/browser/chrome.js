// Just enough of a browser driver to open nuj's pages in the Chrome (or Edge) already on
// this computer, over its debugging connection. No test dependency, like the other suites.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PLACES = [
  process.env.CHROME_PATH,
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
];

export async function launch() {
  const exe = PLACES.find(p => p && fs.existsSync(p));
  if (!exe) throw new Error('No Chrome found. Set CHROME_PATH to where it is.');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'nuj-chrome-'));
  const chrome = spawn(exe, [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--window-size=1280,900',
    // Only nuj itself is reachable, so a font or logo site having a bad day can't fail a check.
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    // CI's machine doesn't allow Chrome's sandbox; it only ever opens nuj's own pages.
    ...(process.env.CI ? ['--no-sandbox'] : []), 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });

  const address = await new Promise((resolve, reject) => {
    let said = '';
    const timer = setTimeout(() => reject(new Error(`Chrome didn't start: ${said}`)), 30_000);
    chrome.once('error', reject);
    chrome.once('exit', code => reject(new Error(`Chrome stopped (${code}): ${said}`)));
    chrome.stderr.on('data', d => {
      said += d;
      const m = said.match(/DevTools listening on (ws:\S+)/);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
  });

  const ws = new WebSocket(address);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('Could not connect to Chrome')); });
  let lastId = 0;
  const waiting = new Map(); // command id -> { resolve, reject }
  const pages = new Map(); // session id -> its event handler
  ws.onmessage = ({ data }) => {
    const msg = JSON.parse(data);
    if (!msg.id) return pages.get(msg.sessionId)?.(msg.method, msg.params);
    const { resolve, reject } = waiting.get(msg.id);
    waiting.delete(msg.id);
    if (msg.error) reject(new Error(msg.error.message)); else resolve(msg.result);
  };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    waiting.set(++lastId, { resolve, reject });
    ws.send(JSON.stringify({ id: lastId, method, params, sessionId }));
  });

  return {
    // A new tab at `url`. `problems` collects what went wrong on it: errors thrown, errors
    // logged, and anything nuj itself failed to serve.
    async open(url, { width = 1280, height = 900, motion = 'no-preference' } = {}) {
      const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
      const problems = [];
      const own = new URL(url).origin;
      pages.set(sessionId, (method, p) => {
        if (method === 'Runtime.exceptionThrown') {
          problems.push(p.exceptionDetails.exception?.description || p.exceptionDetails.text);
        } else if (method === 'Runtime.consoleAPICalled' && p.type === 'error') {
          problems.push(`console: ${p.args.map(a => a.description ?? a.value).join(' ')}`);
        } else if (method === 'Network.responseReceived' && p.response.status >= 400 && p.response.url.startsWith(own)) {
          problems.push(`${p.response.status} ${p.response.url.slice(own.length)}`);
        }
      });
      const cmd = (method, params) => send(method, params, sessionId);
      await Promise.all([cmd('Runtime.enable'), cmd('Network.enable'), cmd('Page.enable'),
        cmd('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }),
        cmd('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: motion }] })]);
      await cmd('Page.navigate', { url });
      const evaluate = async expression => {
        const r = await cmd('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
        return r.result.value;
      };
      return {
        problems, evaluate,
        // Waits until `expression` is true on the page. It may throw until the page has loaded.
        async until(expression, what = expression) {
          for (const end = Date.now() + 15_000; Date.now() < end; await new Promise(r => setTimeout(r, 50))) {
            if (await evaluate(expression).catch(() => false)) return;
          }
          throw new Error(`Never happened: ${what}. Problems on the page: ${problems.join('; ') || 'none'}`);
        },
        // A real key press, which goes wherever the focus is.
        async press(key) {
          const text = { Enter: '\r', ' ': ' ' }[key];
          const code = { Tab: 9, Enter: 13, ' ': 32 }[key];
          await cmd('Input.dispatchKeyEvent', { type: 'keyDown', key, windowsVirtualKeyCode: code, ...(text && { text }) });
          await cmd('Input.dispatchKeyEvent', { type: 'keyUp', key, windowsVirtualKeyCode: code });
        },
        close: () => send('Target.closeTarget', { targetId }),
      };
    },
    async close() {
      const gone = new Promise(r => chrome.once('exit', r));
      send('Browser.close').catch(() => {}); // it may go before it answers, so only its exit counts
      await gone;
      // Windows can hold a profile's files for a moment after Chrome goes.
      try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* a temp folder */ }
    },
  };
}
