// The finished files of tailored resumes people are looking at right now, kept in memory for a
// short while. Making them means laying out both files and reading both back, so the preview,
// the download and the checks share one go at it. Never written to storage, and always kept
// under the person's own ID: nobody can be handed another person's file.
import { buildFiles } from './tailor.js';
import { hashOf } from './ai.js';

const KEEP_MS = 15 * 60_000;
export const MAX_KEPT = 40; // resumes, everyone's together; around 100 KB each

const kept = new Map(); // "<user id>:<resume id>" -> { rev, files (a promise), timer }, oldest first

// What the files and their checks don't depend on. Anything not listed counts as a change, so a
// field added later makes new files rather than handing out old ones.
const APART = new Set(['state', 'step', 'error', 'checks', 'previous', 'createdAt', 'updatedAt', 'company', 'role', 'url', 'posting', 'applicationId', 'versionId', 'versionName']);
const revOf = record => hashOf(Object.keys(record).filter(k => !APART.has(k)).sort().map(k => [k, record[k]]));

function drop(key) {
  clearTimeout(kept.get(key)?.timer);
  kept.delete(key);
}

// { pdf, docx, checks } for a finished resume, made now or, if nothing in it has changed since,
// the ones made last time. Asked for twice at once, they're made once.
export function filesFor(userId, record, { build = buildFiles } = {}) {
  const key = `${userId}:${record.id}`;
  const rev = revOf(record);
  let entry = kept.get(key);
  if (entry?.rev === rev) clearTimeout(entry.timer);
  else {
    entry = { rev, files: build(record) };
    entry.files.catch(() => { if (kept.get(key) === entry) drop(key); }); // a failure is tried again
  }
  drop(key); // an older one of the same resume, or this one moving to the newest
  entry.timer = setTimeout(() => { if (kept.get(key) === entry) drop(key); }, KEEP_MS).unref();
  kept.set(key, entry);
  if (kept.size > MAX_KEPT) drop(kept.keys().next().value);
  return entry.files;
}

// When a resume is deleted, or with no ID, everything of one person's.
export function forgetFiles(userId, id) {
  for (const key of [...kept.keys()]) if (id ? key === `${userId}:${id}` : key.startsWith(`${userId}:`)) drop(key);
}
