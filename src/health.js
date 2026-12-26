// Whether the app can reach its storage, for /healthz/ready. The address is public, so an
// answer is reused for a few seconds, and while one check is still waiting on the database
// no other is started: asking often can't use up its few connections.
const KEEP_MS = 10_000;
const WAIT_MS = 5_000;

export function readiness(ping, { keepMs = KEEP_MS, waitMs = WAIT_MS } = {}) {
  let running = null; // the check still waiting for the database
  let last = null; // { ok, at }
  return async () => {
    if (last && Date.now() - last.at < keepMs) return last.ok;
    running ??= Promise.resolve().then(ping).then(() => true, () => false)
      .then(ok => { last = { ok, at: Date.now() }; running = null; return ok; });
    let timer;
    const tooSlow = new Promise(r => { timer = setTimeout(r, waitMs, false); });
    try { return await Promise.race([running, tooSlow]); } finally { clearTimeout(timer); }
  };
}
