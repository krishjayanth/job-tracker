// After a merge: waits for the live site to run that commit, then checks it's well. Render
// takes a few minutes to put a new version up. Exits with an error if anything is wrong.
//   npm run check-live -- <commit> [site address]
const [commit, site = 'https://nuj.onrender.com'] = process.argv.slice(2);
if (!/^[0-9a-f]{40}$/.test(commit || '')) {
  console.error('Give the full commit that should be live: npm run check-live -- $(git rev-parse origin/main)');
  process.exit(1);
}
const get = address => fetch(site + address, { signal: AbortSignal.timeout(60_000) }); // a sleeping site takes a while to wake
const until = Date.now() + 15 * 60_000;
let running = 'no answer';
while (running !== commit && Date.now() < until) {
  running = await get('/healthz').then(r => r.json()).then(b => b.version ?? 'an unknown version', () => 'no answer');
  if (running !== commit) await new Promise(r => setTimeout(r, 15_000));
}
if (running !== commit) {
  console.error(`After 15 minutes the site isn't running ${commit} (it's running: ${running}).`);
  process.exit(1);
}
let bad = 0;
for (const address of ['/healthz/ready', '/welcome', '/privacy', '/login']) {
  const status = await get(address).then(r => r.status, err => err.message);
  console.log(`${status === 200 ? 'ok ' : 'BAD'} ${address} ${status}`);
  if (status !== 200) bad++;
}
process.exitCode = bad ? 1 : 0;
