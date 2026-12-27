// Decides whether a pull request can be merged without the owner looking at it. Run by
// .github/workflows/approval.yml; docs/AUTONOMY.md explains the rules to people.
//
// It's a guard against mistakes, not a lock: anyone who can merge here can also add the
// label. When in doubt it asks.
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

export const LABEL = 'approved-by-owner';
export const MAX_LINES = 600;

// Files where any change needs a yes.
const FILES = [
  [/^\.github\/|^\.claude\/|^(CLAUDE|AGENTS)\.md$|^docs\/AUTONOMY\.md$|^scripts\/(needs-approval|check-live)\.js$|^test\/(needs-approval\.test\.js|browser\/)/, 'the rules and checks themselves'],
  [/^src\/(auth|users|access|secrets)\.js$|^public-login\//, 'sign-in and accounts'],
  [/^src\/(store|dbcopy|backup)\.js$|^scripts\/(copy-db|migrate-to-db|backup|restore)\.js$|^test\/db\//, 'how data is stored'],
  [/^src\/(ai|groq|compile|tailor|insights)\.js$/, 'what is sent to other services'],
  [/^public-site\/(privacy|terms)\.html$/, 'the privacy policy or terms'],
  [/^src\/rescan-all\.js$/, 're-scanning everyone\'s email'],
  [/^render\.yaml$|^\.npmrc$|^\.gitignore$|^\.env/, 'how the site is set up'],
];

// Changed lines, in the app's own code, that need a yes wherever they are.
const LINES = [
  [/requireLogin|ownerOnly|signedIn|startSession|req\.account\s*=|isAllowed|timingSafeEqual|express\.static/, 'who can see what'],
  // A route above the sign-in gate is public, and a changed line doesn't show which side it's on.
  [/^\s*app\.(get|post|put|patch|delete|all|use|route)\(/, 'an address the site answers'],
  [/\bdelete(User|Kv|KvPrefix|File|FilePrefix)\b|\b(drop|truncate|alter)\s+table\b|\bdelete\s+from\b/i, 'deleting stored data'],
  [/CONSENT_VERSION|[cC]onsent\b/, 'what people agreed to'],
  [/RESCAN_ID/, 're-scanning everyone\'s email'],
  [/_SCOPE|\bscope:/, 'what Gmail access is asked for'],
  [/\bfetch\(\s*(?!['"`]\/)|https?\.(request|get)\(|new (OpenAI|Groq)\b/, 'a request to another service'],
  [/process\.env/, 'a setting or secret'],
  [/child_process|\beval\(|new Function\(/, 'running other programs'],
];
const APP_CODE = /^(server\.js$|src\/|scripts\/|public\/|public-site\/)/;

const changedLines = patch => patch.split('\n').filter(l => /^[+-]/.test(l)).map(l => ({ added: l[0] === '+', text: l.slice(1) }));

// The only package.json change that passes: a package already used moving to a newer
// version that should behave the same (the first number stays; for 0.x, the second too).
export function onlySmallUpdates(patch) {
  const was = new Map(), now = new Map();
  for (const { added, text } of changedLines(patch)) {
    const m = text.match(/^\s*"([^"]+)":\s*"([~^]?)(\d+)\.(\d+)\.(\d+)",?\s*$/);
    if (!m || m[1] === 'version') return false;
    (added ? now : was).set(m[1], { sign: m[2], v: m.slice(3).map(Number) });
  }
  return now.size > 0 && now.size === was.size && [...now].every(([name, a]) => {
    const b = was.get(name);
    if (!b || a.sign !== b.sign || a.v[0] !== b.v[0]) return false;
    if (a.v[0] === 0 && a.v[1] !== b.v[1]) return false;
    return a.v[1] > b.v[1] || (a.v[1] === b.v[1] && a.v[2] > b.v[2]);
  });
}

// Why this change needs a yes: an empty list means it doesn't. `files` are GitHub's:
// { filename, previous_filename, status, additions, deletions, patch }.
export function reasons(files) {
  const found = new Set();
  let size = 0;
  for (const f of files) {
    const names = [f.filename, f.previous_filename].filter(Boolean);
    for (const [re, why] of FILES) if (names.some(n => re.test(n))) found.add(`${why} (${f.filename})`);
    if (names.some(n => n.startsWith('test/')) && ['removed', 'renamed'].includes(f.status)) found.add(`a test file taken away (${names.at(-1)})`);
    if (f.filename === 'package.json' && !onlySmallUpdates(f.patch || '')) found.add('packages or commands (package.json)');
    // A package from anywhere but npm's own site.
    if (f.filename === 'package-lock.json' && changedLines(f.patch || '').some(l => l.added && /"resolved":/.test(l.text) && !l.text.includes('"https://registry.npmjs.org/'))) {
      found.add('a package from an unusual place (package-lock.json)');
    }
    if (!/^test\/|^package-lock\.json$/.test(f.filename)) size += f.additions + f.deletions;
    if (!names.some(n => APP_CODE.test(n))) continue;
    // GitHub leaves the lines out for very large changes (and for pictures, which have none).
    if (f.patch === undefined) {
      if (f.additions + f.deletions > 0) found.add(`too big a change to check (${f.filename})`);
      continue;
    }
    for (const { text } of changedLines(f.patch)) {
      for (const [re, why] of LINES) if (re.test(text)) found.add(`${why} (${f.filename})`);
    }
  }
  if (size > MAX_LINES) found.add(`a large change (${size} lines, over ${MAX_LINES})`);
  return [...found];
}

// Whether what's in the pull request may have changed since the owner said yes. GitHub doesn't
// announce commits pushed while it's closed, so reopening counts, and so does a new base branch.
export const isNew = event => ['synchronize', 'reopened'].includes(event.action) || Boolean(event.changes?.base);

async function main() {
  const event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const api = `${process.env.GITHUB_API_URL}/repos/${process.env.GITHUB_REPOSITORY}`;
  const github = async (address, options = {}) => {
    const res = await fetch(api + address, { ...options, headers: {
      Authorization: `Bearer ${process.env.GITHUB_TOKEN}`, Accept: 'application/vnd.github+json' } });
    if (!res.ok && !(options.method === 'DELETE' && res.status === 404)) throw new Error(`GitHub answered ${res.status} for ${address}`);
    return res.json();
  };
  const number = event.pull_request.number;
  const files = [];
  for (let page = 1; ; page++) {
    const some = await github(`/pulls/${number}/files?per_page=100&page=${page}`);
    files.push(...some);
    if (some.length < 100) break;
  }
  const why = reasons(files);
  if (files.length !== event.pull_request.changed_files) why.push('the list of changed files is incomplete');

  // A yes was for what was there at the time: new commits need a new one.
  let approved = event.pull_request.labels.some(l => l.name === LABEL);
  if (approved && isNew(event)) {
    await github(`/issues/${number}/labels/${LABEL}`, { method: 'DELETE' });
    approved = false;
  }
  if (!why.length) return console.log('Nothing here needs the owner\'s yes.');
  console.log(`This change touches:\n${why.map(w => `- ${w}`).join('\n')}`);
  if (approved) return console.log(`The owner has said yes (the "${LABEL}" label).`);
  console.log(`It waits for the owner, who says yes by adding the "${LABEL}" label.`);
  process.exitCode = 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
