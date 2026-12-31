import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import ExcelJS from 'exceljs';
import { textPdf } from '../src/textpdf.js';

// The routes, against the real server in demo mode (sample data in memory, no sign-in).
// Each run uses its own port, so it can't collide with a server you have open.
const PORT = 5600 + Math.floor(Math.random() * 300);
const BASE = `http://127.0.0.1:${PORT}`;
let server;

// A stand-in for the online LaTeX compiler: a PDF for good LaTeX, LaTeX's complaint for
// LaTeX with \oops in it. It keeps what it's sent, to check nothing goes without consent.
const compiled = [];
const compiler = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    const tex = JSON.parse(body).resources[0].content;
    compiled.push(tex);
    if (tex.includes('\\oops')) {
      res.writeHead(400, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'COMPILATION_ERROR', log_files: { 'main.log': '! Undefined control sequence.\nl.9 \\oops' } }));
    }
    res.writeHead(201, { 'content-type': 'application/pdf' });
    res.end(textPdf('Compiled resume'));
  });
});

before(async () => {
  await new Promise(r => compiler.listen(0, '127.0.0.1', r));
  server = spawn(process.execPath, ['server.js', '--demo'], {
    env: { ...process.env, PORT: String(PORT), ALLOWED_EMAIL: '', RENDER: '', DATABASE_URL: '', LATEX_COMPILE_URL: `http://127.0.0.1:${compiler.address().port}/builds/sync` },
    stdio: 'ignore',
  });
  for (let i = 0; i < 200; i++) { // up to 20 seconds: slower while every suite runs at once
    try {
      if ((await fetch(`${BASE}/healthz`)).ok) return;
    } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('the demo server did not start');
});
after(() => { server?.kill(); compiler.close(); });

async function call(method, path, body) {
  const res = await fetch(BASE + path, {
    method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}
const firstApp = async () => (await call('GET', '/api/state')).body.applications[0];

test('the health checks say the app is running and its storage answers', async () => {
  const up = await call('GET', '/healthz');
  assert.equal(up.status, 200);
  assert.equal(up.body.ok, true);
  assert.ok('version' in up.body);
  const ready = await call('GET', '/healthz/ready');
  assert.deepEqual([ready.status, ready.body], [200, { ok: true }]);
});

test('the state has the demo applications, each with its chart path', async () => {
  const { status, body } = await call('GET', '/api/state');
  assert.equal(status, 200);
  assert.ok(body.applications.length >= 30);
  assert.ok(body.applications.every(a => Array.isArray(a.path) && a.path[0] === 'applied'));
  // No application's emails are being re-read, so no panel shows a progress bar.
  assert.ok(body.applications.every(a => a.rescanProgress === null));
});

test('adding an application checks what it was sent', async () => {
  assert.equal((await call('POST', '/api/applications', {})).status, 400);
  assert.equal((await call('POST', '/api/applications', { company: { x: 1 } })).status, 400);
  assert.equal((await call('POST', '/api/applications', { company: 'Acme', url: 'javascript:alert(1)' })).status, 400);
  assert.equal((await call('POST', '/api/applications', { company: 'Acme', status: 'hired' })).status, 400);
  const ok = await call('POST', '/api/applications', { company: '  Acme  ', role: 'Intern', status: 'interview' });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.company, 'Acme');
  assert.equal(ok.body.status, 'interview');
});

test('a bad field changes nothing, even alongside good ones', async () => {
  const a = await firstApp();
  const r = await call('PATCH', `/api/applications/${a.id}`, { role: 'Changed role', interviewAt: 'next tuesday' });
  assert.equal(r.status, 400);
  assert.equal((await firstApp()).role, a.role);
  assert.equal((await call('PATCH', `/api/applications/${a.id}`, { company: '' })).status, 400);
  assert.equal((await call('PATCH', `/api/applications/${a.id}`, { notes: 'x'.repeat(10_001) })).status, 400);
  assert.equal((await call('PATCH', `/api/applications/${a.id}`, { status: 'nope' })).status, 400);
});

test('an edit saves, and an empty request body is fine', async () => {
  const a = await firstApp();
  const r = await call('PATCH', `/api/applications/${a.id}`, { notes: 'Recruiter: Pat', url: 'https://jobs.example.com/1' });
  assert.equal(r.status, 200);
  assert.equal(r.body.notes, 'Recruiter: Pat');
  const res = await fetch(`${BASE}/api/applications/${a.id}`, { method: 'PATCH' });
  assert.equal(res.status, 200);
});

test('deleting several at once is put back by one Undo', async () => {
  const { body } = await call('GET', '/api/state');
  const ids = body.applications.slice(0, 3).map(a => a.id);
  const del = await call('POST', '/api/applications/bulk', { action: 'delete', ids });
  assert.equal(del.status, 200);
  assert.equal(del.body.count, 3);
  const gone = (await call('GET', '/api/state')).body.applications;
  assert.ok(!gone.some(a => ids.includes(a.id)));
  assert.equal((await call('POST', `/api/undo/${del.body.undo}`)).status, 200);
  const back = (await call('GET', '/api/state')).body.applications;
  assert.ok(ids.every(id => back.some(a => a.id === id)));
  assert.equal((await call('POST', `/api/undo/${del.body.undo}`)).status, 410); // once only
});

test('bulk actions refuse what they do not know', async () => {
  assert.equal((await call('POST', '/api/applications/bulk', { action: 'delete', ids: [] })).status, 400);
  const a = await firstApp();
  assert.equal((await call('POST', '/api/applications/bulk', { action: 'explode', ids: [a.id] })).status, 400);
  assert.equal((await call('POST', '/api/applications/bulk', { action: 'status', status: 'hired', ids: [a.id] })).status, 400);
});

test('moving an email with odd fields is refused plainly, not a crash', async () => {
  const r = await call('POST', '/api/emails/no-such-email/assign', { action: 'new', company: 3 });
  assert.equal(r.status, 404);
});

test('a suggested rewrite goes into the version text, keeping its bullet, and Undo puts it back', async () => {
  const { body: page } = await call('GET', '/api/resume');
  const id = page.preview.versionId;
  const line = page.preview.lines.find(l => l.kind === 'bullet');
  const from = line.text.slice(line.at);
  const done = await call('POST', `/api/resume/${id}/rewrite`, { from, to: 'Rewritten by a test' });
  assert.equal(done.status, 200);
  const text = (await call('GET', `/api/resume/${id}`)).body.text;
  assert.ok(text.includes(`${line.text.slice(0, line.at)}Rewritten by a test`));
  assert.equal((await call('POST', `/api/resume/${id}/rewrite`, { from: 'A line that was never there at all', to: 'x' })).status, 400);
  assert.equal((await call('POST', `/api/resume/${id}/rewrite`, { from, to: 'two\nlines' })).status, 400);
  await call('PATCH', `/api/resume/${id}`, { text: done.body.before });
  assert.equal((await call('GET', `/api/resume/${id}`)).body.text, done.body.before);
});

test('a job description becomes a finished resume, saved, downloaded and linked to its application', async () => {
  const posting = 'Contoso is hiring a Platform Intern to work on AWS, Terraform and Kubernetes with React. US citizenship required.';
  const before = (await call('GET', '/api/resume')).body;
  const master = (await call('GET', `/api/resume/${before.insights.currentId}`)).body.text;
  assert.equal((await call('POST', '/api/tailored', { posting })).status, 403); // asked first
  await call('POST', '/api/insights/consent', { allow: true });
  assert.equal((await call('POST', '/api/tailored', { posting: 'Too short' })).status, 400);
  assert.equal((await call('POST', '/api/tailored', { posting, url: 'javascript:alert(1)' })).status, 400);
  assert.equal((await call('PUT', '/api/facts', { facts: [{ text: 'Presented Campus Market to 40 students', about: 'Campus Market', always: true }], keep: [], rev: before.tailor.rev })).status, 200);

  const made = await call('POST', '/api/tailored', { posting, company: 'Contoso', role: 'Platform Intern' });
  assert.equal(made.status, 202);
  const { id } = made.body;
  let record;
  for (let i = 0; i < 100; i++) {
    record = (await call('GET', `/api/tailored/${id}`)).body;
    if (record.state !== 'working') break;
    await new Promise(r => setTimeout(r, 100));
  }
  assert.equal(record.state, 'ready', record.error);
  assert.equal(record.checks.find(c => c.id === 'always').status, 'pass');
  assert.match(record.eligibility[0].text, /citizenship/);
  assert.equal((await call('GET', `/api/resume/${before.insights.currentId}`)).body.text, master, 'the main resume is never changed');

  for (const [kind, start] of [['pdf', '%PDF'], ['docx', 'PK']]) {
    const res = await fetch(`${BASE}/api/tailored/${id}/${kind}`);
    assert.match(res.headers.get('content-disposition'), new RegExp(`attachment.*Contoso\\.${kind}`));
    assert.ok(Buffer.from(await res.arrayBuffer()).toString('latin1').startsWith(start));
  }
  const line = record.doc.sections.flatMap(s => s.entries.flatMap(e => e.bullets))[0];
  assert.equal((await call('PATCH', `/api/tailored/${id}`, { op: 'edit', id: line.id, text: 'Now [N] times better' })).status, 400);
  assert.equal((await call('PATCH', `/api/tailored/${id}`, { op: 'remove', id: line.id })).status, 200);
  assert.equal((await call('GET', `/api/tailored/${id}`)).body.canUndo, true);

  const both = await Promise.all([1, 2, 3].map(() => call('POST', `/api/tailored/${id}/application`)));
  const applied = both[0].body.id;
  assert.deepEqual(both.map(r => r.body.id), [applied, applied, applied], 'however often it is asked, the same one');
  assert.equal((await call('POST', `/api/tailored/${id}/application`)).body.id, applied, 'only added once');
  const app = async () => (await call('GET', '/api/state')).body.applications.find(a => a.id === applied);
  assert.deepEqual([(await app()).company, (await app()).tailoredId, (await app()).resumeId], ['Contoso', id, before.insights.currentId]);
  await call('DELETE', `/api/tailored/${id}`);
  assert.equal((await app()).tailoredId, undefined);
  assert.equal((await call('GET', `/api/tailored/${id}/pdf`)).status, 404);
  await call('DELETE', `/api/applications/${applied}`);
});

test("a tab that hasn't seen the latest facts can't save its old list over them", async () => {
  const start = (await call('GET', '/api/resume')).body.tailor;
  const mine = { facts: [...start.facts, { text: 'From the first tab', about: '' }], keep: start.keep, rev: start.rev };
  const first = await call('PUT', '/api/facts', mine);
  assert.equal(first.status, 200);
  for (const rev of [start.rev, undefined]) {
    const stale = await call('PUT', '/api/facts', { facts: [...start.facts, { text: 'From the second tab', about: '' }], keep: start.keep, rev });
    assert.equal(stale.status, 409);
    assert.ok(stale.body.current.facts.some(f => f.text === 'From the first tab'));
    assert.equal(stale.body.current.rev, first.body.rev);
  }
  // The page makes its change to the newer list: both are kept.
  const { current } = (await call('PUT', '/api/facts', { ...mine, rev: 'old' })).body;
  const again = await call('PUT', '/api/facts', { ...current, facts: [...current.facts, { text: 'From the second tab', about: '' }] });
  assert.deepEqual(again.body.facts.slice(-2).map(f => f.text), ['From the first tab', 'From the second tab']);
  await call('PUT', '/api/facts', { facts: start.facts, keep: start.keep, rev: again.body.rev });
});

test('a resume is only made from the version that was chosen, never another in its place', async () => {
  const posting = 'Fabrikam is hiring a Data Intern to work on SQL and Python pipelines with a small team.';
  await call('POST', '/api/insights/consent', { allow: true });
  const page = (await call('GET', '/api/resume')).body;
  const gone = page.versions.find(v => v.id !== page.insights.currentId);
  const { removed } = (await call('DELETE', `/api/resume/${gone.id}`)).body;
  const before = (await call('GET', '/api/resume')).body;
  for (const versionId of [gone.id, 'never-there', '', null, 7]) {
    const r = await call('POST', '/api/tailored', { posting, versionId });
    assert.equal(r.status, 409, String(versionId));
    assert.match(r.body.error, /Choose another/);
    assert.equal(r.body.versionGone, true);
  }
  const after = (await call('GET', '/api/resume')).body;
  assert.deepEqual(after.tailor.list, before.tailor.list, 'nothing was saved');
  assert.deepEqual(after.ai, before.ai, "and none of today's runs was used");

  const made = await call('POST', '/api/tailored', { posting });
  assert.equal(made.status, 202);
  let record;
  for (let i = 0; i < 100; i++) {
    record = (await call('GET', `/api/tailored/${made.body.id}`)).body;
    if (record.state !== 'working') break;
    await new Promise(r => setTimeout(r, 100));
  }
  assert.equal(record.versionId, page.insights.currentId, 'with none named, the current one');
  // A refused try leaves the one it was meant to replace, and a finished one can't be stopped.
  assert.equal((await call('POST', '/api/tailored', { posting: 'Too short', replaces: record.id })).status, 400);
  assert.equal((await call('GET', `/api/tailored/${record.id}`)).body.state, 'ready');
  assert.equal((await call('POST', `/api/tailored/${record.id}/cancel`)).status, 409);
  await call('DELETE', `/api/tailored/${made.body.id}`);
  await call('POST', '/api/resume', removed); // Undo
});

test('only a plain yes or no changes what may be sent, and resumes are never cached', async () => {
  for (const path of ['/api/insights/consent', '/api/resume/latex-consent']) {
    for (const body of [{}, { allow: 'false' }, { allow: null }, { allow: 1 }]) assert.equal((await call('POST', path, body)).status, 400);
  }
  await call('POST', '/api/insights/consent', { allow: false });
  assert.equal((await call('GET', '/api/resume')).body.ai.consent, false);
  await call('POST', '/api/insights/consent', { allow: 'yes' });
  assert.equal((await call('GET', '/api/resume')).body.ai.consent, false);
  const { currentId } = (await call('GET', '/api/resume')).body.insights;
  for (const path of ['/api/resume', `/api/resume/${currentId}`, '/api/tailored/no-such-one']) {
    assert.equal((await fetch(BASE + path)).headers.get('cache-control'), 'private, no-store', path);
  }
});

test('deleting a version says where its applications go', async () => {
  const { body: page } = await call('GET', '/api/resume');
  const oldest = page.versions[0];
  const { status, body } = await call('DELETE', `/api/resume/${oldest.id}`);
  assert.equal(status, 200);
  assert.ok(body.moved.count > 0);
  assert.ok(page.versions.some(v => v.name === body.moved.to));
  await call('POST', '/api/resume', body.removed); // Undo
  assert.equal((await call('GET', '/api/resume')).body.versions.length, page.versions.length);
});

test('the AI grades the resume, keeps the review, and marks its bullets done or skipped', async () => {
  await call('POST', '/api/insights/consent', { allow: true });
  const first = await call('POST', '/api/insights/review');
  assert.equal(first.status, 200);
  const { body: page } = await call('GET', '/api/resume');
  const rv = page.review;
  assert.ok(rv.score >= 1 && rv.score <= 100 && /^[A-F][+-]?$/.test(rv.grade));
  assert.equal(rv.rubric.length, 5);
  assert.equal(rv.upToDate, true);
  assert.ok(rv.bullets.length && rv.bullets.every(b => b.at >= 0), 'each graded bullet is found in the resume');
  assert.ok(!('inputHash' in rv));
  assert.equal((await call('POST', '/api/insights/review')).body.cached, true); // nothing changed: no run used
  const id = rv.bullets[0].id;
  assert.equal((await call('PATCH', `/api/insights/review/items/${id}`, { state: 'done' })).status, 200);
  assert.equal((await call('GET', '/api/resume')).body.review.bullets[0].state, 'done');
  assert.equal((await call('PATCH', `/api/insights/review/items/${id}`, { state: 'maybe' })).status, 400);
  assert.equal((await call('PATCH', '/api/insights/review/items/nope', { state: 'done' })).status, 404);
});

test('the live-update stream starts with a fingerprint of the dashboard, the same on every connection', async () => {
  const first = async () => {
    const ctrl = new AbortController();
    const res = await fetch(`${BASE}/api/events`, { signal: ctrl.signal });
    const reader = res.body.getReader();
    const { value } = await reader.read();
    ctrl.abort();
    return new TextDecoder().decode(value);
  };
  const [a, b] = [await first(), await first()];
  assert.match(a, /^event: build\ndata: [0-9a-f]{12}\n\n/);
  assert.equal(a, b);
});

test('the edited PDF needs a changed line and where it sits, and says no plainly otherwise', async () => {
  const { body: page } = await call('GET', '/api/resume');
  const id = page.preview.versionId;
  assert.equal((await call('POST', `/api/resume/${id}/pdf/edited`, { places: [] })).status, 400); // nothing changed yet
  const line = page.preview.lines.find(l => l.kind === 'bullet');
  const done = await call('POST', `/api/resume/${id}/rewrite`, { from: line.text.slice(line.at), to: 'A rewrite for the edited PDF test' });
  const { body: after } = await call('GET', '/api/resume');
  assert.equal(after.versions.find(v => v.id === id).pdf.edited, 1);
  assert.equal(after.preview.pdfEdits.length, 1);
  const missing = await call('POST', `/api/resume/${id}/pdf/edited`, { places: [] });
  assert.equal(missing.status, 400);
  assert.match(missing.body.error, /couldn't find/);
  const bad = await call('POST', `/api/resume/${id}/pdf/edited`, { places: [{ at: after.preview.pdfEdits[0].at, boxes: [{ page: 0, l: 'x', t: 0, w: 0, h: 0 }] }] });
  assert.equal(bad.status, 400);
  await call('PATCH', `/api/resume/${id}`, { text: done.body.before });
});

test('a rewrite of a bullet that wrapped onto a second line replaces both lines', async () => {
  const text = 'Experience\n• Ran 15 end-to-end tests on every pull request by setting up automated\nregression testing across FastAPI and React\n• Cut API calls 40% with Redis';
  const { body: v } = await call('POST', '/api/resume', { name: 'Wrapped', text });
  // A blank is for the person to fill in: it can't go into a resume as it is.
  const blank = await call('POST', `/api/resume/${v.id}/rewrite`, { from: 'Cut API calls 40% with Redis', to: 'Cut API calls by [X%] with Redis' });
  assert.equal(blank.status, 400);
  assert.match(blank.body.error, /real number/);
  const done = await call('POST', `/api/resume/${v.id}/rewrite`, {
    from: 'Ran 15 end-to-end tests on every pull request by setting up automated regression testing across FastAPI and React',
    to: 'Caught 12 bugs before release by running 15 end-to-end tests on every pull request',
  });
  assert.equal(done.status, 200);
  assert.equal((await call('GET', `/api/resume/${v.id}`)).body.text,
    'Experience\n• Caught 12 bugs before release by running 15 end-to-end tests on every pull request\n• Cut API calls 40% with Redis');
  await call('DELETE', `/api/resume/${v.id}`);
});

test("a resume is rebuilt in the Mays format as a new version, edited as LaTeX, and its fixes recompile it", async () => {
  const { body: page } = await call('GET', '/api/resume');
  const sourceId = page.preview.versionId;
  for (const v of page.versions.filter(x => x.id !== sourceId)) await call('DELETE', `/api/resume/${v.id}`); // room for it
  const sent = compiled.length;
  const refused = await call('POST', `/api/resume/${sourceId}/latex`);
  assert.equal(refused.status, 403);
  assert.equal(refused.body.needsLatexConsent, true);
  assert.equal(compiled.length, sent, 'nothing is sent before consent');

  await call('POST', '/api/resume/latex-consent', { allow: true });
  const built = await call('POST', `/api/resume/${sourceId}/latex`);
  assert.equal(built.status, 200, JSON.stringify(built.body));
  assert.equal(built.body.by, 'rules'); // the demo has no AI key
  assert.equal(built.body.version.latex, true);
  assert.match(built.body.version.name, /^(?!.*format.*format).* \(Mays format\)$/);
  assert.ok(built.body.version.pdf.compiled);
  const id = built.body.version.id;
  const full = (await call('GET', `/api/resume/${id}`)).body;
  assert.match(full.latex, /\\resumeItem\{/);
  assert.match(compiled.at(-1), /\\documentclass/);

  // A bad edit changes nothing and says where; plain text can't be saved over LaTeX.
  const bad = await call('PATCH', `/api/resume/${id}`, { latex: full.latex.replace('\\end{document}', '\\oops\n\\end{document}') });
  assert.equal(bad.status, 422);
  assert.match(bad.body.error, /line 9/);
  assert.equal((await call('GET', `/api/resume/${id}`)).body.latex, full.latex);
  assert.equal((await call('PATCH', `/api/resume/${id}`, { text: 'plain text' })).status, 400);

  // One saved in another format says so, for the page to offer a rebuild; back in this one, not.
  const other = await call('PATCH', `/api/resume/${id}`, { latex: full.latex.replace('Mays Business School', 'other') });
  assert.equal(other.body.otherFormat, true, JSON.stringify(other.body));
  assert.equal((await call('PATCH', `/api/resume/${id}`, { latex: full.latex })).body.otherFormat, undefined);

  // "Use this" changes the \resumeItem, recompiles, and hands back the LaTeX for Undo.
  const item = full.latex.slice(full.latex.indexOf('\\begin{document}')).match(/\\resumeItem\{([^}]*)\}/)[1];
  const from = item.replace(/\\([%&$#_])/g, '$1');
  const done = await call('POST', `/api/resume/${id}/rewrite`, { from, to: 'A rewrite with 40% & more' });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.kind, 'latex');
  assert.equal(done.body.before, full.latex);
  const changed = (await call('GET', `/api/resume/${id}`)).body;
  assert.ok(changed.latex.includes('\\resumeItem{A rewrite with 40\\% \\& more}'));
  assert.ok(changed.text.includes('• A rewrite with 40% & more'));
  await call('PATCH', `/api/resume/${id}`, { latex: done.body.before });
  assert.equal((await call('GET', `/api/resume/${id}`)).body.latex, full.latex);
  await call('DELETE', `/api/resume/${id}`);
});

test("someone with no resume can start from the format's example", async () => {
  await call('POST', '/api/resume/latex-consent', { allow: true });
  const { status, body } = await call('POST', '/api/resume/latex-starter');
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(body.version.name, 'Mays format example');
  assert.equal(body.version.otherFormat, undefined);
  assert.match((await call('GET', `/api/resume/${body.version.id}`)).body.text, /^Alex Example/);
  await call('DELETE', `/api/resume/${body.version.id}`);
});

test('merging applications keeps one with all their emails, and one Undo splits them again', async () => {
  const [a, b] = (await call('GET', '/api/state')).body.applications;
  const total = a.events.length + b.events.length;
  assert.equal((await call('POST', '/api/applications/merge', { ids: [a.id, b.id], keep: 'other' })).status, 400);
  assert.equal((await call('POST', '/api/applications/merge', { ids: [a.id], keep: a.id })).status, 400);
  const merge = await call('POST', '/api/applications/merge', { ids: [a.id, b.id], keep: b.id });
  assert.equal(merge.status, 200);
  assert.equal(merge.body.count, 2);
  assert.equal(merge.body.app.id, b.id);
  assert.equal(merge.body.app.events.length, total);
  const after = (await call('GET', '/api/state')).body.applications;
  assert.ok(!after.some(x => x.id === a.id));
  assert.equal((await call('POST', `/api/undo/${merge.body.undo}`)).status, 200);
  const back = (await call('GET', '/api/state')).body.applications;
  assert.equal(back.find(x => x.id === a.id).events.length, a.events.length);
  assert.equal(back.find(x => x.id === b.id).events.length, b.events.length);
});

test('the Excel export uses the time zone your browser gave', async () => {
  const app = await firstApp();
  const here = Intl.DateTimeFormat().resolvedOptions().timeZone;
  try {
    for (const [timeZone, hours] of [['Etc/GMT+8', -8], ['Etc/GMT-9', 9]]) {
      assert.equal((await call('PUT', '/api/time-zone', { timeZone })).status, 200);
      const res = await fetch(`${BASE}/api/export`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: [app.id] }) });
      assert.equal(res.status, 200);
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(await res.arrayBuffer());
      const applied = wb.getWorksheet('Applications').getCell('E2').value.getTime();
      const expected = Date.parse(app.appliedAt) + hours * 3_600_000;
      assert.ok(Math.abs(applied - expected) < 1000, `${timeZone}: ${new Date(applied).toISOString()}`); // whole seconds
    }
  } finally {
    await call('PUT', '/api/time-zone', { timeZone: here }); // the other tests share this server
  }
});
