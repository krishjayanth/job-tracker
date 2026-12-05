// Ticking applications in the table and acting on several at once; filters and export.
// The dashboard's scripts are plain scripts loaded in order (see index.html), sharing one
// global scope: a file may use what an earlier one defines, and anything at all from inside
// functions that run later.

// ---------------------------------------------------------------- selection
// Tick rows to act on them together (after 21st.dev's Data Table Toolbar): set one status,
// export just those, or delete them, each with a single Undo.
function pickRows(id, on, range) {
  const ids = visibleRows.map(a => a.id);
  const from = ids.indexOf(lastPicked), to = ids.indexOf(id);
  const span = range && from !== -1 && to !== -1 ? ids.slice(Math.min(from, to), Math.max(from, to) + 1) : [id];
  for (const x of span) on ? selected.add(x) : selected.delete(x);
  lastPicked = id;
  renderSelection();
}
function clearSelection() {
  selected.clear();
  lastPicked = null;
  renderSelection();
}
function renderSelection() {
  const n = selected.size;
  renderQuietNudge();
  const all = $('#pick-all');
  all.checked = n > 0 && n === visibleRows.length;
  all.indeterminate = n > 0 && n < visibleRows.length;
  all.disabled = !visibleRows.length;
  document.querySelectorAll('#rows tr[data-id]').forEach(tr => {
    const on = selected.has(tr.dataset.id);
    tr.classList.toggle('picked', on);
    tr.querySelector('[data-pick]').checked = on;
  });
  const bar = $('#bulk-bar');
  const opening = bar.hidden && n > 0;
  bar.hidden = n === 0;
  $('#bulk-count').textContent = `${n} selected`;
  const merge = $('#bulk-merge');
  merge.disabled = n < 2;
  merge.title = n < 2 ? 'Tick two or more applications that are the same job' : 'Merge them into one application';
  // The bar drops in when a selection starts; it leaves at once, so nothing lingers to misclick.
  if (opening && !reduceMotion.matches) {
    bar.animate([{ opacity: 0, transform: 'translateY(-4px)' }, { opacity: 1, transform: 'none' }], { duration: 220, easing: 'cubic-bezier(.23, 1, .32, 1)' });
  }
}
$('#pick-all').addEventListener('change', e => {
  if (e.target.checked) visibleRows.forEach(a => selected.add(a.id));
  else selected.clear();
  lastPicked = null;
  renderSelection();
});
// Esc lets go of the selection, unless it's closing something else first (it runs before them).
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || !selected.size) return;
  if ($('#drawer').classList.contains('open') || document.querySelector('dialog[open]') || $('#sidebar').classList.contains('open')) return;
  if (e.target.closest?.('textarea, select, input:not([type="checkbox"])')) return;
  clearSelection();
}, { capture: true });

$('#bulk-status').innerHTML = `<option value="">Set status…</option>${STATUS_ORDER.map(s => `<option value="${s}">${STAGE_LABEL[s]}</option>`).join('')}`;
async function runBulk(action, extra, message) {
  const ids = [...selected];
  try {
    const { count, undo } = await api('POST', '/api/applications/bulk', { ids, action, ...extra });
    clearSelection();
    await load();
    undoToast(message(count), undo);
  } catch (err) {
    toast(err.message);
  }
}
$('#bulk-status').addEventListener('change', e => {
  const status = e.target.value;
  e.target.value = '';
  if (status) runBulk('status', { status }, n => `${appCount(n)} set to ${STAGE_LABEL[status]}`);
});
$('#bulk-delete').onclick = () => runBulk('delete', {}, n => `Deleted ${appCount(n)}`);
$('#bulk-merge').onclick = () => openMerge([...selected]);

// ---------------------------------------------------------------- merge
// Two emails that each started an application for the same job: merge them into one.
// From the selection bar the ticked applications are merged; from an application's panel
// (`anchor`) you first pick which one it merges with, likely duplicates (same company) first.
// You choose which one to keep, since its name, role and link win; the result is worked
// out again on the server, and Undo splits them back apart.
const mergeDialog = $('#merge-dialog');
let mergeIds = [];
let mergeAnchor = null;
const sameCompanyKey = name => (name || '').toLowerCase()
  .replace(/\b(inc|llc|ltd|corp|corporation|co|company|technologies|labs|group|careers|jobs|recruiting)\b\.?/g, '').replace(/[^a-z0-9]/g, '');
const appLabel = a => `${a.company}${a.role ? ` · ${a.role}` : ''}`;
const emailCount = a => a.events.filter(e => !e.manual).length;

function openMerge(ids, { anchor = null } = {}) {
  mergeAnchor = anchor;
  mergeIds = ids.filter(id => state.applications.some(a => a.id === id));
  const pickRow = $('#merge-pick-row');
  pickRow.hidden = !anchor;
  if (anchor) {
    const a = state.applications.find(x => x.id === anchor);
    const key = sameCompanyKey(a.company);
    const others = state.applications.filter(x => x.id !== anchor)
      .sort((x, y) => x.company.localeCompare(y.company) || (x.role || '').localeCompare(y.role || ''));
    const likely = others.filter(x => key && [x.company, ...(x.aliases || [])].some(n => sameCompanyKey(n) === key));
    const rest = others.filter(x => !likely.includes(x));
    const option = x => `<option value="${x.id}">${esc(appLabel(x))} · ${STAGE_LABEL[x.status]}, applied ${shortDate(x.appliedAt)}</option>`;
    $('#merge-pick').innerHTML = `<option value="">Choose an application…</option>
      ${likely.length ? `<optgroup label="Same company">${likely.map(option).join('')}</optgroup>` : ''}
      <optgroup label="${likely.length ? 'Everything else' : 'All applications'}">${rest.map(option).join('')}</optgroup>`;
    // One likely duplicate: that's almost certainly it, so start there.
    if (likely.length === 1) $('#merge-pick').value = likely[0].id;
    mergeIds = [anchor, $('#merge-pick').value].filter(Boolean);
  }
  renderMergeOptions();
  mergeDialog.showModal();
  (anchor ? $('#merge-pick') : $('#merge-options input:checked') || $('#merge-go')).focus();
}

function renderMergeOptions() {
  const apps = mergeIds.map(id => state.applications.find(a => a.id === id)).filter(Boolean);
  const box = $('#merge-options');
  const prev = box.querySelector('input:checked')?.value;
  // Keep the one picked before; else the panel's own application; else the first one
  // applied to, the original that the later emails split off from.
  const keep = apps.find(a => a.id === prev) || apps.find(a => a.id === mergeAnchor) ||
    [...apps].sort((x, y) => x.appliedAt.localeCompare(y.appliedAt))[0];
  $('#merge-title').textContent = apps.length > 2 ? `Merge ${apps.length} applications` : 'Merge applications';
  box.hidden = apps.length < 2;
  box.innerHTML = `<legend class="sr-only">Application to keep</legend>` + apps.map(a => `
    <label class="merge-option">
      <input type="radio" name="keep" value="${a.id}"${a === keep ? ' checked' : ''}>
      <span class="merge-option-main">
        <strong>${esc(a.company)}</strong>${a.role ? `<span class="merge-role">${esc(a.role)}</span>` : ''}
        <small>${pill(a.status)}<span>${emailCount(a)} ${emailCount(a) === 1 ? 'email' : 'emails'} · applied ${shortDate(a.appliedAt)}${a.jobId ? ` · ${esc(a.jobId)}` : ''}</span></small>
      </span>
      <span class="merge-keep" aria-hidden="true">Keep</span>
    </label>`).join('');
  updateMergeResult();
}

function updateMergeResult() {
  const apps = mergeIds.map(id => state.applications.find(a => a.id === id)).filter(Boolean);
  const keep = apps.find(a => a.id === $('#merge-options input:checked')?.value);
  const go = $('#merge-go');
  go.disabled = apps.length < 2 || !keep;
  go.textContent = apps.length > 2 ? `Merge ${apps.length}` : 'Merge';
  const result = $('#merge-result');
  if (apps.length < 2 || !keep) {
    result.textContent = mergeAnchor ? 'Pick the application that is really the same job.' : '';
    return;
  }
  const emails = apps.reduce((n, a) => n + emailCount(a), 0);
  const others = apps.filter(a => a !== keep);
  // The name stays the kept one's; a different name it had elsewhere still finds it.
  const names = [...new Set(others.map(a => a.company).filter(n => n !== keep.company))];
  result.innerHTML = `You'll have one application, <strong>${esc(appLabel(keep) + (!keep.role && others.find(a => a.role) ? ` · ${others.find(a => a.role).role}` : ''))}</strong>,
    with all ${emails} ${emails === 1 ? 'email' : 'emails'}. Its status is worked out again from all of them.${names.length ? ` Emails that say ${names.map(n => esc(n)).join(' or ')} will keep going to it.` : ''}`;
}

$('#merge-pick').addEventListener('change', e => {
  mergeIds = [mergeAnchor, e.target.value].filter(Boolean);
  renderMergeOptions();
});
$('#merge-options').addEventListener('change', updateMergeResult);
mergeDialog.addEventListener('click', e => {
  if (e.target === e.currentTarget || e.target.closest('[data-close-dialog]')) mergeDialog.close();
});
$('#merge-form').addEventListener('submit', async e => {
  e.preventDefault();
  const keep = $('#merge-options input:checked')?.value;
  const go = $('#merge-go');
  if (!keep || mergeIds.length < 2) return;
  go.disabled = true;
  go.textContent = 'Merging…';
  try {
    const { app, count, undo } = await api('POST', '/api/applications/merge', { ids: mergeIds, keep });
    mergeDialog.close();
    const fromPanel = Boolean(mergeAnchor);
    if (!fromPanel) clearSelection();
    await load();
    undoToast(`Merged ${appCount(count)} into ${app.company}`, undo, fromPanel ? mergeAnchor : null);
    const merged = state.applications.find(a => a.id === app.id);
    if (fromPanel && merged) openDrawer(merged);
  } catch (err) {
    updateMergeResult();
    $('#merge-result').innerHTML = `<span class="err">Couldn't merge: ${esc(err.message)}</span>`;
  }
});
$('#bulk-export').onclick = () => exportRows(visibleRows.filter(a => selected.has(a.id)), $('#bulk-export'), ['selected']);
$('#bulk-clear').onclick = () => { clearSelection(); $('#pick-all').focus(); };
rowsEl.addEventListener('change', e => {
  const sel = e.target.closest('select[data-status-for]');
  if (sel) setStatus(sel.dataset.statusFor, sel.value).then(ok => ok && toast(`Status set to ${STAGE_LABEL[sel.value]}`));
});

$('#stage-tabs').addEventListener('click', e => {
  const tab = e.target.closest('[data-filter]');
  if (!tab) return;
  withTransition(() => {
    filter = tab.dataset.filter;
    renderTabs();
    renderTable();
  });
});
document.querySelector('thead').addEventListener('click', e => {
  const b = e.target.closest('.sort');
  if (!b) return;
  const key = b.dataset.sort;
  // Re-sorting is where rows moving to their new places helps most.
  withTransition(() => {
    sort = sort.key === key
      ? { key, dir: sort.dir === 'asc' ? 'desc' : 'asc' }
      : { key, dir: key === 'company' || key === 'status' ? 'asc' : 'desc' };
    renderTable();
  });
});
$('#empty').addEventListener('click', e => {
  if (e.target.closest('[data-add]')) openDrawer(null);
  if (e.target.closest('[data-clear]')) clearFilters('all');
});
function clearFilters(which) {
  if (which === 'filter' || which === 'all') filter = 'all';
  if ((which === 'flow' || which === 'all') && flow) { flow = null; renderSankey(); }
  if (which === 'month' || which === 'all') month = 'all';
  if (which === 'only' || which === 'all') only = null;
  if (which === 'query' || which === 'all') { query = ''; $('#search').value = ''; $('#search-clear').hidden = true; }
  renderMonths(); renderTabs(); renderTable();
}
$('#filter-chips').addEventListener('click', e => {
  const b = e.target.closest('[data-unfilter]');
  if (b) withTransition(() => clearFilters(b.dataset.unfilter));
});
$('#month').addEventListener('change', e => withTransition(() => {
  month = e.target.value;
  renderMonths();
  renderTabs();
  renderTable();
}));

// Excel export of exactly what the table shows (or just the ticked rows, from the bulk bar).
$('#export-btn').onclick = () => exportRows(visibleRows, $('#export-btn'));
async function exportRows(rows, btn, extraName = []) {
  const label = btn.querySelector('span');
  btn.disabled = true;
  label.textContent = 'Exporting…';
  const parts = ['job-applications', month !== 'all' && month, filter !== 'all' && TAB_LABEL[filter].toLowerCase(), ...extraName].filter(Boolean);
  try {
    const res = await fetch('/api/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: rows.map(a => a.id), filename: parts.join('-') }),
    });
    if (!res.ok) throw new Error(`Export failed (${res.status})`);
    const url = URL.createObjectURL(await res.blob());
    const link = Object.assign(document.createElement('a'), { href: url, download: `${parts.join('-')}.xlsx` });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  } catch (err) {
    alert(err.message);
  } finally {
    btn.disabled = btn === $('#export-btn') && visibleRows.length === 0;
    label.textContent = 'Export';
  }
}

// Large chart dialog
$('#expand-flow').addEventListener('click', openFlowDialog);
$('#flow-dialog').addEventListener('click', e => {
  // Clicks on the backdrop land on the <dialog> element itself.
  if (e.target === e.currentTarget || e.target.closest('[data-close-dialog]')) e.currentTarget.close();
});
$('#search').addEventListener('input', e => setQuery(e.target.value));
// Esc empties the search first, then leaves it.
$('#search').addEventListener('keydown', e => {
  if (e.key === 'Escape' && query) { e.preventDefault(); e.stopPropagation(); setQuery(''); }
  else if (e.key === 'Escape') e.target.blur();
});
$('#search-clear').addEventListener('click', () => { setQuery(''); $('#search').focus(); });

document.addEventListener('keydown', e => {
  // A dialog opened from the panel (Merge with…, Report a problem) closes first, on its own.
  if (e.key === 'Escape' && $('#drawer').classList.contains('open') && !document.querySelector('dialog[open]')) closeDrawer();
  if (e.key === 'Escape' && $('#sidebar').classList.contains('open')) closeNav();
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName);
  if (e.key === '/' && !typing && !$('#drawer').classList.contains('open') && !$('#flow-dialog').open && !groqDialog.open) {
    e.preventDefault();
    focusSearch();
  }
});
function focusSearch() {
  if (view !== 'dashboard') location.hash = '#/applications';
  $('#search').focus();
}
