// Tailoring a resume to one job, on the Resume page: the job description form, the finished
// resume beside its checks and changes, the list of earlier ones, and My facts.
// The dashboard's scripts are plain scripts loaded in order (see index.html), sharing one
// global scope: a file may use what an earlier one defines, and anything at all from inside
// functions that run later.

// ---------------------------------------------------------------- tailored resumes
let resumeTab = 'tailor';   // 'tailor', 'facts' or 'versions'
let tailorOpen = null;      // the id of the tailored resume on show, or null for the form
let tailorRecord = null;    // it in full, from /api/tailored/<id> (see loadResume)
let tailorListed = '';      // how the list showed it when it was fetched
let tailorDraft = {};       // what's typed in the form, kept across redraws
let tailorEditing = null;   // { id, text }: the line being reworded by hand
let tailorShowAll = false;  // the lines that didn't change are listed too
let factDraft = { about: '', other: '', text: '', who: 'me', always: false };

const tailorName = t => [t.company || 'Company not named', t.role].filter(Boolean).join(', ');
const TAILOR_STEPS = [
  ['reading', 'Reading your resume'],
  ['writing', 'Matching it to the job and rewriting'],
  ['checking', 'Checking every line for exaggeration'],
  ['fitting', 'Fitting the page and checking the files'],
];

// Making a new one takes the AI and a resume to make it from. Looking at, changing and
// downloading the ones already made takes neither.
const canTailor = () => Boolean(resume.ai?.available && resume.versions.length);

// The tabs at the top of the page.
function resumeTabsHtml() {
  const tabs = [...(resume.ai?.available || resume.tailor.list.length ? [['tailor', 'Tailor to a job']] : []), ['facts', 'My facts'], ['versions', 'Versions and review']];
  if (!tabs.some(([id]) => id === resumeTab)) resumeTab = tabs.at(-1)[0];
  return `<div class="resume-tabs" role="group" aria-label="Resume sections">${tabs.map(([id, label]) =>
    `<button type="button" data-resume-tab="${id}" aria-pressed="${resumeTab === id}">${label}</button>`).join('')}</div>`;
}

const resumeTabBody = () => (resumeTab === 'tailor' ? tailorTabHtml() : resumeTab === 'facts' ? factsTabHtml()
  : resume.versions.length ? versionsHtml() + resumeReviewHtml() : resumeEmptyHtml());

function tailorTabHtml() {
  if (tailorOpen && tailorRecord?.id === tailorOpen) return tailorRecordHtml(tailorRecord);
  if (canTailor()) return tailorFormHtml() + tailorListHtml();
  // With no resume to work from, the ones already made come first.
  return tailorListHtml() + (resume.versions.length ? `<p class="hint">New ones can't be made right now, because the AI isn't set up on this server. The ones you have still work.</p>` : resumeEmptyHtml());
}

// ---- the job description ----
function tailorFormHtml() {
  const { ai, versions, insights, tailor } = resume;
  const d = tailorDraft;
  const noneLeft = !ai.unlimited && !ai.left;
  const working = tailor.list.some(t => t.state === 'working');
  const left = aiLeftText(ai);
  // The version chosen may have been deleted since, perhaps in another tab: ask again rather
  // than quietly showing a different one.
  const versionId = d.versionId ?? insights.currentId;
  const versionGone = !versions.some(v => v.id === versionId);
  // Started from an application: say so, since the resume will be saved to it.
  const forApp = d.applicationId && state.applications.find(a => a.id === d.applicationId);
  return `
    <section class="panel tailor-new" aria-labelledby="tailor-title">
      <div class="panel-head"><div class="head-text"><h2 id="tailor-title">Tailor your resume to a job</h2>
        <span class="hint">Paste the job description. nuj rewrites and reorders your resume around it, fits it to the page, and gives you a PDF and a Word file. Your own resume stays as it is.</span></div></div>
      <form class="tailor-form" data-tailor-form>
        ${forApp ? `<p class="tailor-nudge">${icon('link')}<span>For your application to ${esc(forApp.company)}. <button class="meta-link" type="button" data-tailor-unlink>It's for another job</button></span></p>` : ''}
        <div class="field wide"><label for="tl-posting">Job description</label>
          <textarea id="tl-posting" name="posting" rows="9" maxlength="20000" data-tailor-field="posting" placeholder="Paste the whole posting, requirements included">${esc(d.posting)}</textarea></div>
        <div class="tailor-fields">
          <div class="field"><label for="tl-company">Company</label><input id="tl-company" name="company" maxlength="200" autocomplete="off" data-tailor-field="company" value="${esc(d.company)}" placeholder="Read from the posting"></div>
          <div class="field"><label for="tl-role">Role</label><input id="tl-role" name="role" maxlength="300" autocomplete="off" data-tailor-field="role" value="${esc(d.role)}" placeholder="Read from the posting"></div>
          <div class="field"><label for="tl-version">Made from</label><select id="tl-version" name="versionId" required data-tailor-field="versionId" ${versionGone ? 'aria-describedby="tl-version-gone"' : ''}>
            ${versionGone ? '<option value="" selected>Choose a version</option>' : ''}${[...versions].reverse().map(v => `<option value="${esc(v.id)}" ${v.id === versionId ? 'selected' : ''}>${esc(v.name)}</option>`).join('')}</select>
            ${versionGone ? '<span class="hint" id="tl-version-gone">The one you chose was deleted</span>' : ''}</div>
          <div class="field"><label for="tl-pages">Length</label><select id="tl-pages" name="pages" data-tailor-field="pages">
            <option value="1">One page</option><option value="2" ${d.pages === '2' ? 'selected' : ''}>Up to two pages</option></select></div>
        </div>
        <div class="job-actions">
          <button class="btn btn-primary" type="submit" data-tailor-go ${noneLeft || working ? 'disabled' : ''}>${icon('sparkles')}<span>${working ? 'Still making your last one' : 'Tailor my resume'}</span></button>
          <span class="hint">Takes a minute or two.${left ? ` ${left}.` : ''}</span>
        </div>
      </form>
      ${tailor.facts.length ? '' : `<p class="tailor-nudge">${icon('list')}<span>Your resume leaves things out. <button class="meta-link" type="button" data-resume-tab="facts">Add a few facts</button> and nuj can use them when a job calls for them.</span></p>`}
    </section>`;
}

function tailorListHtml() {
  const { list } = resume.tailor;
  if (!list.length) return '';
  const status = t => (t.state === 'working' ? 'Being made' : t.state === 'failed' ? 'Not finished'
    : [t.asked ? `Shows ${t.shown} of ${t.asked} requirements` : '', t.toFix ? `${t.toFix} to fix` : 'Ready to send'].filter(Boolean).join(' · '));
  return `
    <section class="panel" aria-labelledby="tailored-title">
      <div class="panel-head"><h2 id="tailored-title">Your tailored resumes</h2></div>
      <ul class="tailored">${list.map(t => `
        <li class="${t.state}">
          <button class="tailored-open" type="button" data-tailor-open="${esc(t.id)}">
            <strong>${esc(tailorName(t))}</strong>
            <span class="hint">${status(t)} · ${timeAgo(t.createdAt)}${t.applicationId ? ' · Applied' : ''}</span>
          </button>
          <button class="icon-btn" type="button" data-tailor-delete="${esc(t.id)}" title="Delete" aria-label="Delete the resume for ${esc(tailorName(t))}" ${t.state === 'working' ? 'disabled' : ''}>${icon('trash')}</button>
        </li>`).join('')}</ul>
    </section>`;
}

// ---- one tailored resume ----
function tailorRecordHtml(t) {
  const head = (actions = '') => `
      <button class="meta-link tailor-back" type="button" data-tailor-back>${icon('back')}All tailored resumes</button>
      <div class="panel-head tailor-head">
        <div class="head-text"><h2>${esc(tailorName(t))}</h2><span class="hint">Made from ${esc(t.versionName)}, ${timeAgo(t.createdAt)}</span></div>
        ${actions}
      </div>`;
  if (t.state === 'working') {
    const at = TAILOR_STEPS.findIndex(([id]) => id === t.step);
    return `<section class="panel">${head()}
      <ol class="tailor-steps" role="status" aria-label="Making your resume">${TAILOR_STEPS.map(([, label], i) =>
        `<li class="${i < at ? 'done' : i === at ? 'now' : ''}" ${i === at ? 'aria-current="step"' : ''}><i aria-hidden="true">${i < at ? icon('check') : ''}</i><span class="${i === at ? 'shimmer' : ''}">${label}</span></li>`).join('')}</ol>
      <p class="hint">This usually takes a minute or two. You can leave this page and come back.</p>
      <div class="job-actions"><button class="btn btn-sm btn-quiet" type="button" data-tailor-cancel>Stop</button></div></section>`;
  }
  if (t.state === 'failed') {
    return `<section class="panel">${head()}
      <p class="resume-error">${icon('alert')}${esc(t.error)}</p>
      <div class="job-actions">${canTailor() ? '<button class="btn btn-primary" type="button" data-tailor-retry>Try again</button>' : ''}
        <button class="btn btn-quiet" type="button" data-tailor-delete="${esc(t.id)}">Delete</button><span class="hint">${t.usedRun ? "It used one of today's runs, since the AI had already started." : "It didn't use one of today's runs."}${canTailor() ? '' : ' To try again, add your resume first.'}</span></div></section>`;
  }
  const applied = state.applications.some(a => a.id === t.applicationId);
  return `
    <section class="panel tailor-done">${head(`<div class="tailor-actions">
        ${t.canUndo ? '<button class="btn btn-sm btn-quiet" type="button" data-tailor-op="undo">Undo</button>' : ''}
        ${applied ? `<button class="btn btn-sm btn-quiet" type="button" data-tailor-app-open="${esc(t.applicationId)}">Open application</button>`
          : '<button class="btn btn-sm" type="button" data-tailor-applied title="Add this job to your applications, with this resume and job description">I applied with this</button>'}
        <a class="btn btn-sm" href="/api/tailored/${esc(t.id)}/docx" download>${icon('download')}<span>Word</span></a>
        <a class="btn btn-sm btn-primary" href="/api/tailored/${esc(t.id)}/pdf" download>${icon('download')}<span>PDF</span></a>
      </div>`)}
      ${t.company ? '' : `<form class="tailor-name" data-tailor-name><label for="tl-name">Which company is this for? It names the files.</label><input id="tl-name" name="company" maxlength="200" autocomplete="off" required data-tailor-field="name"><button class="btn btn-sm" type="submit">Save</button></form>`}
      ${dateChoiceHtml(t)}
      <div class="tailor-grid">
        <div class="tailor-side tailor-first">
          ${t.summary ? `<p class="tailor-summary">${esc(t.summary)}</p>` : ''}
          ${eligibilityHtml(t)}
          ${checksHtml(t)}
        </div>
        <div class="tailor-preview">
          <details class="tl-passed tailor-text" data-keep-open="text" ${resumeShowAll.text ? 'open' : ''}><summary>Read it as text${icon('chevron')}</summary>${tailorTextHtml(t.doc)}</details>
          <div class="tailor-page" data-tailor-pages="${esc(t.id)}" data-at="${esc(t.updatedAt)}" role="img" aria-label="Your tailored resume, as the PDF shows it. The same words are under Read it as text."></div>
        </div>
        <div class="tailor-side">
          ${requirementsHtml(t)}
          ${changesHtml(t)}
        </div>
      </div>
    </section>`;
}

// The page's words in the order they're printed, for a screen reader or a small screen.
function tailorTextHtml(doc) {
  const line = parts => esc(parts.filter(Boolean).join(', '));
  return `<div class="tailor-words"><p><strong>${esc(doc.name)}</strong></p>${doc.contact.length ? `<p>${esc(doc.contact.map(c => c.text).join(' | '))}</p>` : ''}
    ${doc.sections.filter(s => s.entries.length || s.skills.length).map(s => `<h3>${esc(s.title)}</h3>
      ${s.skills.map(k => `<p>${k.label ? `<strong>${esc(k.label)}:</strong> ` : ''}${esc(k.items.join(', '))}</p>`).join('')}
      ${s.entries.map(e => `${e.title ? `<h4>${line([e.title, e.tech, e.right])}</h4>` : ''}${e.subtitle || e.subright ? `<p>${line([e.subtitle, e.subright])}</p>` : ''}
        ${e.bullets.length ? `<ul>${e.bullets.map(b => `<li>${esc(b.text)}</li>`).join('')}</ul>` : ''}`).join('')}`).join('')}</div>`;
}

const tailorBlock = (id, title, count, body) => `
  <section class="tl-block" aria-labelledby="tl-${id}"><h3 id="tl-${id}">${title}${count ? ` <span class="num">${count}</span>` : ''}</h3>${body}</section>`;

// Your facts and your resume disagree on a date: only you know which is right.
function dateChoiceHtml(t) {
  const c = t.conflicts[0];
  if (!c) return '';
  return `<div class="tailor-ask" role="group" aria-label="Which date is right?">${icon('calendar')}
    <p>Your resume says <strong>${esc(c.resume)}</strong> and My facts says <strong>${esc(c.fact)}</strong>. Which is right?</p>
    <span><button class="btn btn-sm" type="button" data-tailor-date="${esc(c.resume)}">${esc(c.resume)}</button>
      <button class="btn btn-sm" type="button" data-tailor-date="${esc(c.fact)}">${esc(c.fact)}</button></span></div>`;
}

const ELIGIBLE = { conflict: ['alert', "Doesn't match"], unknown: ['eye', 'Check this yourself'], meets: ['check', 'You meet this'] };
function eligibilityHtml(t) {
  if (!t.eligibility.length) return '';
  const order = ['conflict', 'unknown', 'meets'];
  return tailorBlock('rules', 'Who can apply', 0, `<ul class="tl-rules">${[...t.eligibility].sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status)).map(r => {
    const [mark, label] = ELIGIBLE[r.status];
    return `<li class="${r.status}">${icon(mark)}<div><span class="tl-rule-label">${label}</span><p>${esc(r.text)}</p>${r.note ? `<p class="hint">${esc(r.note)}</p>` : ''}</div></li>`;
  }).join('')}</ul>`);
}

const CHECK_MARK = { pass: ['check', 'Passed'], fail: ['alert', 'Needs a look'], unknown: ['eye', "Couldn't check"] };
function checksHtml(t) {
  const item = c => {
    const [mark, label] = CHECK_MARK[c.status];
    return `<li class="${c.status}">${icon(mark)}<div><span><span class="sr-only">${label}: </span>${esc(c.label)}</span>${c.note ? `<p class="hint">${esc(c.note)}</p>` : ''}</div></li>`;
  };
  const passed = t.checks.filter(c => c.status === 'pass'), rest = t.checks.filter(c => c.status !== 'pass');
  return tailorBlock('checks', 'Checks', `${passed.length} of ${t.checks.length}`, `
    ${rest.length ? `<ul class="tl-checks">${[...rest].sort(a => (a.status === 'fail' ? -1 : 1)).map(item).join('')}</ul>` : ''}
    <details class="tl-passed" data-keep-open="checks" ${resumeShowAll.checks ? 'open' : ''}><summary>${passed.length} passed on the finished files${icon('chevron')}</summary><ul class="tl-checks">${passed.map(item).join('')}</ul></details>`);
}

function requirementsHtml(t) {
  if (!t.requirements.length) return '';
  const missing = t.requirements.filter(r => r.status === 'missing'), unsure = t.requirements.filter(r => r.status === 'unverified');
  // `onPage` false: it's on the resume this was made from, but nothing on this page shows it.
  const shown = t.requirements.filter(r => r.status === 'shown' && r.onPage !== false), off = t.requirements.filter(r => r.status === 'shown' && r.onPage === false);
  const chip = (r, cls) => `<span class="fit-chip ${cls}" ${r.evidence[0] ? `title="${esc(r.evidence[0])}"` : ''}>${esc(r.text)}${r.kind === 'nice' ? ' <i>bonus</i>' : ''}</span>`;
  const group = (label, list, cls, hint = '') => (list.length ? `<div class="fit-group"><span class="fit-label">${label}</span><div class="fit-chips">${list.map(r => chip(r, cls)).join('')}</div>${hint ? `<p class="hint">${hint}</p>` : ''}</div>` : '');
  return tailorBlock('match', 'What the job asks for', `${shown.length} of ${t.requirements.length}`,
    group('Not in your resume or facts', missing, 'gap', `If you've done one of these, <button class="meta-link" type="button" data-resume-tab="facts">add it to My facts</button> and tailor again. nuj won't add it for you.`)
    + (unsure.length ? `<div class="fit-group"><span class="fit-label">Check these yourself</span><ul class="tl-unsure">${unsure.map(r => `<li><strong>${esc(r.text)}</strong> <span class="hint">The AI pointed to “${esc(r.evidence[0])}”, which may not show it.</span></li>`).join('')}</ul></div>` : '')
    + group('Yours, but not on this page', off, 'gap', 'Put its line back from Left out if this job needs it.')
    + group('This page shows', shown, 'have'));
}

// What a line rests on, beyond the wording it replaced: every line of the resume and every fact.
function sourcesHtml(b) {
  const more = (b.sources ?? []).filter(s => s.text !== b.text && s.text !== b.was);
  if (!more.length) return '';
  return `<div class="tl-sources"><span>${b.was && b.was !== b.text ? 'Also based on' : 'Based on'}</span><ul>${more.map(s =>
    `<li>${esc(s.text)} <span class="v-tag">${s.fact ? 'My facts' : 'Your resume'}</span>${s.who === 'team' ? ' <span class="v-tag">Team</span>' : ''}</li>`).join('')}</ul></div>`;
}

const LINE_STATE = { rewritten: 'Reworded', new: 'From My facts', heldback: 'Kept your words', edited: 'Edited by you', same: 'Your words' };
function changeHtml(b) {
  if (tailorEditing?.id === b.id) {
    return `<li class="tl-line editing"><form data-tailor-edit="${esc(b.id)}">
      <textarea rows="3" maxlength="400" aria-label="Reword this line" data-tailor-field="line">${esc(tailorEditing.text)}</textarea>
      <div class="sg-actions"><button class="btn btn-sm btn-primary" type="submit">Save line</button><button class="btn btn-sm btn-quiet" type="button" data-tailor-edit-cancel>Cancel</button></div></form></li>`;
  }
  const changed = b.was && b.was !== b.text;
  const name = esc(b.text.slice(0, 60));
  return `<li class="tl-line ${b.state}">
    <span class="tl-state">${LINE_STATE[b.state]}</span>
    ${changed ? `<p class="fix-from"><span class="sr-only">Before: </span>${esc(b.was)}</p>` : ''}
    <p class="tl-text">${esc(b.text)}</p>
    ${sourcesHtml(b)}
    ${b.unread ? '<p class="hint">Not read twice: the AI gave no second opinion on this one. Make sure it\'s true.</p>' : ''}
    ${b.state === 'heldback' ? `<p class="hint">The AI wrote “${esc(b.tried)}” but ${esc(b.why)}.</p>` : ''}
    <div class="sg-actions">
      <button class="btn btn-sm btn-quiet" type="button" data-tailor-line-edit="${esc(b.id)}" aria-label="Edit: ${name}">Edit</button>
      ${changed ? `<button class="btn btn-sm btn-quiet" type="button" data-tailor-op="original" data-id="${esc(b.id)}" aria-label="Use my words: ${name}">Use my words</button>` : ''}
      ${b.state === 'same' && b.tried ? `<button class="btn btn-sm btn-quiet" type="button" data-tailor-op="rewrite" data-id="${esc(b.id)}" aria-label="Use the new wording: ${name}">Use the new wording</button>` : ''}
      <button class="btn btn-sm btn-quiet" type="button" data-tailor-op="remove" data-id="${esc(b.id)}" aria-label="Take out: ${name}">Take out</button>
    </div></li>`;
}

const LEFT_WHY = { space: 'No room', ai: 'Less relevant', you: 'Taken out by you' };
function changesHtml(t) {
  const groups = t.doc.sections.filter(s => s.kind !== 'skills').flatMap(s => s.entries.map(e => ({ name: e.title || s.title, bullets: e.bullets })));
  const all = groups.flatMap(g => g.bullets);
  const interesting = b => b.state !== 'same' || b.tried || tailorEditing?.id === b.id;
  const changed = all.filter(interesting).length;
  const shown = groups.map(g => ({ ...g, bullets: tailorShowAll ? g.bullets : g.bullets.filter(interesting) })).filter(g => g.bullets.length);
  return tailorBlock('changes', 'What changed', changed, `
      ${shown.length ? shown.map(g => `<div class="tl-entry"><h4>${esc(g.name)}</h4><ul class="tl-lines">${g.bullets.map(changeHtml).join('')}</ul></div>`).join('') : '<p class="hint">The wording is all yours. nuj only chose what to show and in what order.</p>'}
      ${all.length > changed ? `<button class="meta-link" type="button" data-tailor-all aria-pressed="${tailorShowAll}">${tailorShowAll ? 'Show only what changed' : `Show the other ${all.length - changed} lines too`}</button>` : ''}`)
    + (t.cut.length || t.skillsLeft.length ? tailorBlock('left', 'Left out', t.cut.length, `
      <ul class="tl-lines">${t.cut.map(c => `<li class="tl-line">
        <span class="tl-state">${LEFT_WHY[c.why]}${c.entry.title ? ` · ${esc(c.entry.title)}` : ''}</span>
        ${c.bullets.length ? c.bullets.map(b => `<p class="tl-text">${esc(b.text)}</p>`).join('') : `<p class="tl-text">${esc(c.entry.title)}</p>`}
        <div class="sg-actions"><button class="btn btn-sm btn-quiet" type="button" data-tailor-op="restore" data-id="${esc(c.id)}" aria-label="Put back: ${esc((c.bullets[0]?.text ?? c.entry.title).slice(0, 60))}">Put back</button></div></li>`).join('')}</ul>
      ${t.skillsLeft.length ? `<p class="hint">Skills left out: ${esc(t.skillsLeft.join(', '))}</p>` : ''}`) : '');
}

// ---- its pages, drawn from the real PDF ----
let tailorDrawn = null; // { key, pages: [canvas image] } for the one on show, kept while the next loads
let tailorDrawing = null; // { key } for the one being fetched, so a redraw meanwhile doesn't fetch it again
async function drawTailorPages() {
  const box = $('#resume-body [data-tailor-pages]');
  if (!box) return;
  const { tailorPages: id, at } = box.dataset;
  const key = `${id}:${at}`;
  const show = pages => { box.replaceChildren(...pages.map(src => Object.assign(new Image(), { src, alt: '' }))); };
  if (tailorDrawn?.id === id) show(tailorDrawn.pages);
  if (tailorDrawn?.key === key) return;
  box.setAttribute('aria-busy', 'true');
  if (tailorDrawing?.key === key) return; // it fills in whichever box is on the page when it's done
  const run = tailorDrawing = { key };
  // Whether what's on the page is still this resume as it was when this started.
  const wanted = () => { const el = $('#resume-body [data-tailor-pages]'); return tailorDrawing === run && el?.dataset.tailorPages === id && el.dataset.at === at ? el : null; };
  let pages;
  try {
    const lib = await pdfLib();
    const task = lib.getDocument({ url: `/api/tailored/${id}/pdf?view=${encodeURIComponent(at)}`, isEvalSupported: false });
    const doc = await task.promise;
    pages = [];
    for (let n = 1; n <= Math.min(doc.numPages, 3); n++) {
      if (tailorDrawing !== run) break; // a newer one has taken over
      const page = await doc.getPage(n);
      const viewport = page.getViewport({ scale: 1400 / page.getViewport({ scale: 1 }).width });
      const canvas = Object.assign(document.createElement('canvas'), { width: viewport.width, height: viewport.height });
      await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
      pages.push(canvas.toDataURL('image/png'));
    }
    await task.destroy();
  } catch {
    const now = wanted();
    if (tailorDrawing === run) tailorDrawing = null;
    if (!now) return;
    now.removeAttribute('aria-busy');
    if (!now.childElementCount) now.innerHTML = '<p class="hint">nuj couldn\'t show the pages here. The downloads still work.</p>';
    return;
  }
  const now = wanted();
  if (tailorDrawing !== run) return;
  tailorDrawing = null;
  // Something newer may be on the page by now.
  if (tailorOpen !== id || tailorRecord?.updatedAt !== at) return;
  tailorDrawn = { key, id, pages };
  if (now) { now.replaceChildren(...pages.map(src => Object.assign(new Image(), { src, alt: '' }))); now.removeAttribute('aria-busy'); }
}

// ---- My facts: what's true but isn't on the resume ----
function factsTabHtml() {
  const { facts, entries } = resume.tailor;
  const d = factDraft;
  const groups = new Map();
  for (const f of facts) groups.set(f.about, [...(groups.get(f.about) ?? []), f]);
  const option = (value, label) => `<option value="${esc(value)}" ${d.about === value ? 'selected' : ''}>${esc(label)}</option>`;
  return `
    <section class="panel" aria-labelledby="facts-title">
      <div class="panel-head"><div class="head-text"><h2 id="facts-title">My facts</h2>
        <span class="hint">Numbers, projects and details that are true but aren't on your resume, plus corrections to it. nuj only uses them when tailoring, and never adds anything that isn't here or on your resume.</span></div></div>
      <form class="fact-form" data-fact-form>
        <div class="tailor-fields two">
          <div class="field"><label for="ft-about">About</label><select id="ft-about" data-fact-field="about">
            ${option('', 'Me, or anything')}${entries.map(e => option(e.name, e.name)).join('')}${option('+', 'Something not on my resume')}</select>
            ${d.about ? '' : '<span class="hint">Used in a short Additional section at the end. If it belongs to a job or project, choose that instead.</span>'}</div>
          ${d.about === '+' ? `<div class="field"><label for="ft-other">What is it called?</label><input id="ft-other" maxlength="120" autocomplete="off" data-fact-field="other" value="${esc(d.other)}" placeholder="e.g. Trail Finder app"></div>` : ''}
        </div>
        <div class="field wide"><label for="ft-text">Facts, one on each line</label>
          <textarea id="ft-text" rows="4" data-fact-field="text" placeholder="Reviewed 90+ pull requests&#10;Cut the nightly job from 40 minutes to 6">${esc(d.text)}</textarea></div>
        <div class="fact-options">
          <label><input type="checkbox" data-fact-field="team" ${d.who === 'team' ? 'checked' : ''}> A team result, not mine alone</label>
          <label><input type="checkbox" data-fact-field="always" ${d.always ? 'checked' : ''}> Always use</label>
          <button class="btn btn-primary" type="submit">${icon('plus')}<span>Add</span></button>
        </div>
      </form>
      ${facts.length ? [...groups].map(([about, list]) => `
        <div class="fact-group"><h3>${esc(about || 'Me, or anything')}</h3><ul class="facts">${list.map(f => `
          <li><p>${esc(f.text)}${f.who === 'team' ? ' <span class="v-tag">Team</span>' : ''}</p>
            <label class="fact-always"><input type="checkbox" data-fact-always="${esc(f.id)}" ${f.always ? 'checked' : ''} aria-label="Always use: ${esc(f.text.slice(0, 60))}"> Always use</label>
            <button class="icon-btn" type="button" data-fact-delete="${esc(f.id)}" title="Delete" aria-label="Delete: ${esc(f.text.slice(0, 60))}">${icon('trash')}</button></li>`).join('')}</ul></div>`).join('') : ''}
    </section>
    ${entries.length ? `<section class="panel" aria-labelledby="keep-title">
      <div class="panel-head"><div class="head-text"><h2 id="keep-title">Always keep</h2>
        <span class="hint">These stay on every tailored resume with all their bullets, even when space is short. Or choose exactly how many bullets one gets.</span></div></div>
      <ul class="keep-list">${entries.map(e => `<li><label><input type="checkbox" data-keep="${esc(e.kept ?? e.key)}" ${e.kept ? 'checked' : ''}><span>${esc(e.name)}</span></label>${e.kept ? keepCountHtml(e) : ''}</li>`).join('')}</ul>
    </section>` : ''}`;
}

const keepCountHtml = e => {
  const n = resume.tailor.counts?.[e.kept];
  return `<select data-keep-count="${esc(e.kept)}" aria-label="Bullets for ${esc(e.name)}"><option value="">All its bullets</option>${Array.from({ length: 8 }, (_, i) =>
    `<option value="${i + 1}" ${n === i + 1 ? 'selected' : ''}>Exactly ${i + 1}</option>`).join('')}</select>`;
};

// Saves one change to My facts or the always-keep list. If they were changed in another tab
// since this page last looked, the same change is made to the newer list instead, so neither
// tab's is lost. `change` may run more than once, so it only touches what it's given.
async function saveFacts(change) {
  for (let tries = 1; ; tries++) {
    const { facts, keep, counts, rev } = resume.tailor;
    const next = { facts: structuredClone(facts), keep: [...keep], counts: { ...counts }, rev };
    try {
      change(next);
      Object.assign(resume.tailor, await api('PUT', '/api/facts', next));
      break;
    } catch (err) {
      if (err.data?.current) Object.assign(resume.tailor, err.data.current);
      if (err.data?.current && tries < 4) continue;
      if (tries > 1) renderResume(); // shows what the other tab changed
      throw err;
    }
  }
  resumeJson = '';
  await loadResume();
}

// ---- doing things ----
function openTailorTab(draft) {
  resumeTab = 'tailor';
  tailorOpen = null;
  tailorDraft = draft;
  resumeJson = '';
  if ($('#drawer').classList.contains('open')) closeDrawer(); // it would cover the form
  go('#/resume');
}

async function tailorChange(body, note) {
  try {
    await api('PATCH', `/api/tailored/${tailorOpen}`, body);
    tailorEditing = null;
    if (note) toast(note);
  } catch (err) {
    toast(err.message);
    return false;
  }
  resumeJson = '';
  await loadResume();
  return true;
}

const TAILOR_FIELDS = new Set(['posting', 'company', 'role', 'versionId', 'pages']);
$('#view-resume').addEventListener('input', e => {
  const field = e.target.dataset.tailorField;
  if (TAILOR_FIELDS.has(field)) tailorDraft[field] = e.target.value;
  if (field === 'line' && tailorEditing) tailorEditing.text = e.target.value;
  const fact = e.target.dataset.factField;
  if (fact === 'team') factDraft.who = e.target.checked ? 'team' : 'me';
  else if (fact === 'always') factDraft.always = e.target.checked;
  else if (fact) {
    factDraft[fact] = e.target.value;
    if (fact === 'about') renderResume(); // asks for a name when it's something new
  }
});

$('#view-resume').addEventListener('submit', async e => {
  const form = e.target;
  if (form.matches('[data-tailor-form]')) {
    e.preventDefault();
    const body = Object.fromEntries(new FormData(form));
    const draft = tailorDraft;
    if (!body.posting.trim()) { toast('Paste the job description first'); return $('#tl-posting').focus(); }
    return withConsent(async () => {
      const btn = $('[data-tailor-go]');
      btn.disabled = true;
      btn.classList.add('busy');
      try {
        const { id, ai } = await api('POST', '/api/tailored', { ...body, pages: Number(body.pages), url: tailorDraft.url, applicationId: tailorDraft.applicationId, replaces: tailorDraft.replaces });
        state.ai = ai;
        tailorOpen = id;
        tailorDraft = {};
        tailorShowAll = false;
      } catch (err) {
        btn.disabled = false;
        btn.classList.remove('busy');
        toast(err.message);
        // The version asked for is gone: remember it, so the form asks for another instead of
        // moving on to one. Not if the form has been started afresh for another job meanwhile.
        if (!err.data?.versionGone || tailorDraft !== draft) return undefined;
        tailorDraft.versionId = body.versionId;
        resumeJson = '';
        return loadResume();
      }
      resumeJson = '';
      await loadResume();
      window.scrollTo({ top: 0 });
    });
  }
  if (form.matches('[data-tailor-name]')) {
    e.preventDefault();
    return tailorChange({ company: form.elements.company.value });
  }
  if (form.matches('[data-tailor-edit]')) {
    e.preventDefault();
    return tailorChange({ op: 'edit', id: form.dataset.tailorEdit, text: tailorEditing.text }, 'Saved your wording');
  }
  if (form.matches('[data-fact-form]')) {
    e.preventDefault();
    const about = factDraft.about === '+' ? factDraft.other.trim() : factDraft.about;
    if (factDraft.about === '+' && !about) { toast('Say what it is called first'); return $('#ft-other').focus(); }
    const lines = factDraft.text.split('\n').map(l => l.replace(/^\s*[•*–-]\s+/, '').trim()).filter(Boolean);
    if (!lines.length) { toast('Write a fact first'); return $('#ft-text').focus(); }
    try {
      const { who, always } = factDraft;
      const draft = factDraft;
      factDraft = { about: draft.about, other: draft.other, text: '', who: 'me', always: false };
      await saveFacts(x => {
        for (const text of lines) {
          // Already there when an earlier try was saved but its answer never arrived.
          const same = x.facts.find(f => f.about === about && f.text === text.replace(/\s+/g, ' '));
          if (same) Object.assign(same, { who, always });
          else x.facts.push({ about, text, who, always });
        }
      }).catch(err => { factDraft = draft; throw err; });
      toast(lines.length === 1 ? 'Added the fact' : `Added ${lines.length} facts`);
      $('#ft-text')?.focus();
    } catch (err) { toast(err.message); }
  }
});

$('#view-resume').addEventListener('change', async e => {
  const { keep, factAlways } = e.target.dataset;
  const { keepCount } = e.target.dataset;
  if (keepCount !== undefined) {
    try { await saveFacts(x => { if (e.target.value) x.counts[keepCount] = Number(e.target.value); else delete x.counts[keepCount]; }); }
    catch (err) { toast(err.message); renderResume(); }
    return;
  }
  if (keep === undefined && factAlways === undefined) return;
  const on = e.target.checked;
  try {
    await saveFacts(x => {
      if (keep !== undefined) x.keep = on ? [...x.keep, keep] : x.keep.filter(k => k !== keep);
      else {
        const fact = x.facts.find(f => f.id === factAlways);
        if (!fact) throw new Error('That fact was deleted in another tab');
        fact.always = on;
      }
    });
  } catch (err) {
    e.target.checked = !on;
    toast(err.message);
  }
});

$('#view-resume').addEventListener('click', async e => {
  const at = sel => e.target.closest(sel);
  const tab = at('[data-resume-tab]');
  if (tab) {
    resumeTab = tab.dataset.resumeTab;
    renderResume();
    if (resumeStale) loadResume();
    return $(`#resume-body [data-resume-tab="${resumeTab}"]`)?.focus();
  }
  const open = at('[data-tailor-open]');
  if (open || at('[data-tailor-back]')) {
    tailorOpen = open?.dataset.tailorOpen ?? null;
    tailorEditing = null;
    tailorShowAll = false;
    resumeJson = '';
    await loadResume();
    return window.scrollTo({ top: 0 });
  }
  const del = at('[data-tailor-delete]');
  if (del) {
    const t = resume.tailor.list.find(x => x.id === del.dataset.tailorDelete);
    if (!await confirmAction({ title: `Delete the resume for ${tailorName(t)}?`, text: "It can't be brought back. Files you've downloaded stay with you.", action: 'Delete', danger: true })) return;
    try { await api('DELETE', `/api/tailored/${t.id}`); } catch (err) { toast(err.message); }
    if (tailorOpen === t.id) tailorOpen = null;
    resumeJson = '';
    return loadResume();
  }
  if (at('[data-tailor-unlink]')) {
    tailorDraft = { pages: tailorDraft.pages, versionId: tailorDraft.versionId };
    renderResume();
    return $('#tl-posting').focus();
  }
  if (at('[data-tailor-retry]')) {
    const { posting, company, role, url, versionId, applicationId, pagesWanted } = tailorRecord;
    const { id } = tailorRecord;
    // `replaces`: the failed one goes when the new one has started, not before.
    tailorDraft = { posting, company, role, url, versionId, applicationId, pages: String(pagesWanted), replaces: id };
    tailorOpen = null;
    resumeJson = '';
    return loadResume();
  }
  const cancel = at('[data-tailor-cancel]');
  if (cancel) {
    cancel.disabled = true;
    try { state.ai = (await api('POST', `/api/tailored/${tailorOpen}/cancel`)).ai; } catch (err) { toast(err.message); }
    resumeJson = '';
    return loadResume();
  }
  const op = at('[data-tailor-op]');
  if (op) { op.disabled = true; if (!await tailorChange({ op: op.dataset.tailorOp, id: op.dataset.id })) op.disabled = false; return undefined; }
  const date = at('[data-tailor-date]');
  if (date) return tailorChange({ op: 'date', value: date.dataset.tailorDate }, `Using ${date.dataset.tailorDate}`);
  const edit = at('[data-tailor-line-edit]');
  if (edit) {
    const b = tailorRecord.doc.sections.flatMap(s => s.entries.flatMap(x => x.bullets)).find(x => x.id === edit.dataset.tailorLineEdit);
    tailorEditing = { id: b.id, text: b.text };
    renderResume();
    return $('#resume-body [data-tailor-field="line"]')?.focus();
  }
  if (at('[data-tailor-edit-cancel]')) { tailorEditing = null; return renderResume(); }
  if (at('[data-tailor-all]')) { tailorShowAll = !tailorShowAll; return renderResume(); }
  const applied = at('[data-tailor-applied]');
  if (applied) {
    applied.disabled = true;
    try {
      const { id } = await api('POST', `/api/tailored/${tailorOpen}/application`);
      await load();
      resumeJson = '';
      await loadResume();
      openDrawer(state.applications.find(a => a.id === id));
      toast('Added to your applications');
    } catch (err) { applied.disabled = false; toast(err.message); }
    return undefined;
  }
  const app = at('[data-tailor-app-open]');
  if (app) return openDrawer(state.applications.find(a => a.id === app.dataset.tailorAppOpen));
  const gone = at('[data-fact-delete]');
  if (gone) {
    try {
      const id = gone.dataset.factDelete;
      const at = resume.tailor.facts.findIndex(f => f.id === id);
      const fact = resume.tailor.facts[at];
      if (!fact) return undefined; // clicked twice: it's already gone
      await saveFacts(x => { x.facts = x.facts.filter(f => f.id !== id); });
      // Undo puts back this one fact, not the whole list as it was.
      toast('Deleted the fact', () => saveFacts(x => { if (!x.facts.some(f => f.id === id)) x.facts.splice(at, 0, fact); }));
    } catch (err) { toast(err.message); }
  }
  return undefined;
});
$('#view-resume').addEventListener('toggle', e => {
  if (e.target.dataset.keepOpen) resumeShowAll[e.target.dataset.keepOpen] = e.target.open;
}, true);

// ---- in an application's panel ----
function tailorFieldHtml(a) {
  return `<div class="tailor-app">
    ${a.tailoredId ? `<span class="hint">Your resume for this job</span>
      <a class="btn btn-sm" href="/api/tailored/${esc(a.tailoredId)}/pdf" download>${icon('download')}<span>PDF</span></a>
      <a class="btn btn-sm" href="/api/tailored/${esc(a.tailoredId)}/docx" download>${icon('download')}<span>Word</span></a>
      <button class="btn btn-sm btn-quiet" type="button" data-tailored-show="${esc(a.tailoredId)}">Open</button>`
    : `<button class="btn btn-sm" type="button" data-tailor-app="${esc(a.id)}">${icon('file')}<span>Tailor my resume to this job</span></button>`}</div>`;
}
document.addEventListener('click', e => {
  const show = e.target.closest('[data-tailored-show]');
  if (show) {
    openTailorTab({});
    tailorOpen = show.dataset.tailoredShow;
    return loadResume();
  }
  const btn = e.target.closest('[data-tailor-app]');
  if (!btn) return undefined;
  const a = state.applications.find(x => x.id === btn.dataset.tailorApp);
  const form = btn.closest('form');
  return openTailorTab({ posting: form?.elements.posting?.value ?? a.posting ?? '', company: a.company, role: a.role, url: a.url, applicationId: a.id });
});

// ---- a rewrite with a blank in it: the real number first ----
// The review's rewrites can hold "[X%]" where only the person knows the figure. It goes into
// the resume once every blank is filled in or worded away.
const fillDialog = $('#fill-dialog');
let fillDone = null;
const BLANK = /\[[^\]\n]{0,24}\]/;
function fillBlanks(text) {
  return new Promise(resolve => {
    fillDone = resolve;
    $('#fill-text').value = text;
    checkBlanks();
    fillDialog.showModal();
    const at = text.search(BLANK);
    $('#fill-text').focus();
    $('#fill-text').setSelectionRange(at, at + (text.match(BLANK)?.[0].length ?? 0)); // type right over it
  });
}
function checkBlanks() {
  const left = ($('#fill-text').value.match(new RegExp(BLANK, 'g')) ?? []).length;
  $('#fill-save').disabled = left > 0 || !$('#fill-text').value.trim();
  $('#fill-note').textContent = left ? `${left} ${left === 1 ? 'blank' : 'blanks'} left. No number? Word it without one.` : 'Ready. Only use figures you could explain in an interview.';
}
$('#fill-text').addEventListener('input', checkBlanks);
$('#fill-form').addEventListener('submit', e => {
  e.preventDefault();
  const done = fillDone;
  fillDone = null;
  fillDialog.close();
  done?.($('#fill-text').value.replace(/\s+/g, ' ').trim());
});
fillDialog.addEventListener('click', e => { if (e.target === fillDialog || e.target.closest('[data-close-dialog]')) fillDialog.close(); });
fillDialog.addEventListener('close', () => { fillDone?.(null); fillDone = null; });
