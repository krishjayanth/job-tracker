import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reasons, onlySmallUpdates, isNew, MAX_LINES } from '../scripts/needs-approval.js';

const file = (filename, patch = '+const a = 1;', more = {}) => ({ filename, status: 'modified', additions: 1, deletions: 0, patch, ...more });

test('everyday changes go through: rules, wording, looks, tests, screenshots', () => {
  assert.deepEqual(reasons([
    file('src/rules.js', "+  [/thank you for applying/i, 'applied'],"),
    file('test/fixtures/emails.json'), file('public/ios.css', '+.panel { gap: 8px; }'),
    file('public/js/calendar.js', "+const r = await fetch('/api/state');"),
    file('server.js', "+  res.json({ ok: true });"), file('README.md'),
    file('docs/dashboard.png', undefined, { patch: undefined, additions: 0 }),
  ]), []);
});

test('files about accounts, data, privacy and the rules themselves need a yes', () => {
  for (const name of ['src/auth.js', 'src/users.js', 'src/store.js', 'src/ai.js', 'src/groq.js', 'src/tailor.js', 'public-site/privacy.html', 'public-login/login.html',
    'render.yaml', 'CLAUDE.md', 'docs/AUTONOMY.md', '.github/workflows/ci.yml', '.claude/settings.json', 'scripts/needs-approval.js',
    'test/needs-approval.test.js', 'test/browser/pages.test.js', '.npmrc']) {
    assert.equal(reasons([file(name)]).length, 1, name);
  }
});

test('risky lines need a yes in any app file, whether added or taken out', () => {
  for (const line of ['-  requireLogin(req, res, next);', "+app.get('/export', (req, res) => res.json(everything));", '+await deleteKv(key);',
    '+await pool.query("DELETE FROM app_state")', '-if (!db.latexConsent) return;', "+export const RESCAN_ID = 'b';", '+await fetch(url);',
    "+await fetch('https://example.com');", '+const k = process.env.NEW_KEY;', "+import { exec } from 'node:child_process';"]) {
    assert.equal(reasons([file('server.js', line)]).length, 1, line);
  }
  assert.deepEqual(reasons([file('server.js', ' app.use(requireLogin);\n+const a = 1;')]), [], 'lines around the change do not count');
});

test('moving a guarded file, or taking a test away, needs a yes', () => {
  assert.ok(reasons([file('src/login.js', '', { status: 'renamed', previous_filename: 'src/auth.js' })]).length);
  assert.match(reasons([file('test/store.test.js', '-x', { status: 'removed' })])[0], /test file taken away/);
});

test('a yes ends when the contents may have changed, not when a label or title does', () => {
  for (const e of [{ action: 'synchronize' }, { action: 'reopened' }, { action: 'edited', changes: { base: { ref: { from: 'other' } } } }]) assert.ok(isNew(e));
  for (const e of [{ action: 'labeled' }, { action: 'edited', changes: { title: { from: 'x' } } }]) assert.equal(isNew(e), false);
});

test('large changes need a yes, not counting tests and the lock file', () => {
  assert.equal(reasons([file('public/styles.css', '+a', { additions: MAX_LINES + 1 })]).length, 1);
  assert.deepEqual(reasons([file('test/a.test.js', '+a', { additions: 5000 }), file('package-lock.json', '+a', { additions: 5000 })]), []);
  assert.match(reasons([file('src/rules.js', undefined, { patch: undefined, additions: 400 })])[0], /too big/);
});

test('packages: small updates go through; new, major, older and command changes need a yes', () => {
  const change = (a, b) => `-    ${a},\n+    ${b},`;
  assert.ok(onlySmallUpdates(change('"pg": "^8.23.1"', '"pg": "^8.24.0"')));
  assert.ok(onlySmallUpdates(change('"x": "^0.4.1"', '"x": "^0.4.2"')));
  for (const patch of [change('"pg": "^8.23.1"', '"pg": "^9.0.0"'), change('"x": "^0.4.1"', '"x": "^0.5.0"'), change('"pg": "^8.23.1"', '"pg": "^8.22.0"'),
    '+    "left-pad": "^1.0.0",', '-    "pg": "^8.23.1",', change('"start": "node server.js"', '"start": "node other.js"'),
    change('"pg": "^8.23.1"', '"pg": "github:someone/pg"'), '']) {
    assert.equal(onlySmallUpdates(patch), false, patch);
  }
});

test('a package that comes from somewhere other than npm needs a yes', () => {
  const from = url => reasons([file('package-lock.json', `+      "resolved": "${url}",`)]);
  assert.deepEqual(from('https://registry.npmjs.org/pg/-/pg-8.24.0.tgz'), []);
  assert.equal(from('https://example.com/pg.tgz').length, 1);
});
