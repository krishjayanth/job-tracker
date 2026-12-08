// Company logos. An application gets one only when the company wrote from its own web
// address (not hiring software, a relay or Gmail) and that address plainly carries its
// name, so a wrong logo is never shown; otherwise it gets none.
//
// The server asks DuckDuckGo's icon service for the site's icon and keeps the answer for
// everyone, so people's browsers never contact a third party: DuckDuckGo only ever sees a
// web address (say stripe.com) coming from this server, never who asked or why.
import { getFile, setFile } from './store.js';
import { canBlockDomain, senderDomain } from './jobcheck.js';

export const LOGO_SERVICE = 'https://icons.duckduckgo.com/ip3/';
const MAX_BYTES = 100_000;
const RETRY_MISS_MS = 30 * 86_400_000; // a site may add an icon later
const REMEMBER = 500; // icons (or "none") kept in memory

// Names that can't belong to a real company's site.
const RESERVED = /\.(example|test|invalid|localhost|local|internal)$/;
// careers.stripe.com and stripe.com are the same company; acme.co.uk keeps its "co".
const SECOND_LEVEL = /^(co|com|org|net|ac|gov|edu)$/;
export function siteOf(domain) {
  const parts = domain.split('.');
  const keep = parts.length > 2 && SECOND_LEVEL.test(parts.at(-2)) && parts.at(-1).length === 2 ? 3 : 2;
  return parts.slice(-keep).join('.');
}

const squash = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

// Does the site's name say it's this company's? "Datum Corporation" and datum.com, "The Home
// Depot" and homedepot.com. A payroll or HR system writing for the company (bamboohr.com)
// doesn't, so it never lends the company its logo.
function sameCompany(company, site) {
  const label = squash(site.split('.')[0]);
  const name = squash(company);
  const first = squash(String(company || '').trim().split(/\s+/)[0]);
  if (label.length < 3 || !name) return false;
  return name.includes(label) || (first.length >= 3 && label.includes(first));
}

// The site whose icon stands for this application, or ''.
export function logoDomain(app) {
  const counts = new Map();
  for (const e of app.events || []) {
    if (e.manual || !e.from) continue;
    const domain = senderDomain(e.from);
    if (!canBlockDomain(domain) || RESERVED.test(domain)) continue;
    const site = siteOf(domain);
    if (sameCompany(app.company, site)) counts.set(site, (counts.get(site) || 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] || '';
}

// Only plain raster images are kept and served: an SVG could carry script.
function imageType(buf) {
  if (buf[0] === 0x89 && buf.toString('latin1', 1, 4) === 'PNG') return 'image/png';
  if (buf[0] === 0 && buf[1] === 0 && buf[2] === 1 && buf[3] === 0) return 'image/x-icon';
  if (buf.toString('latin1', 0, 3) === 'GIF') return 'image/gif';
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return '';
}

const memory = new Map(); // site -> { data, type } or null for "no icon"
const asking = new Map(); // site -> promise, so a page of logos asks once per site
function remember(site, value) {
  memory.delete(site);
  memory.set(site, value);
  if (memory.size > REMEMBER) memory.delete(memory.keys().next().value);
  return value;
}

// Known to have no icon, without waiting: /api/state leaves these out.
export const knownMissing = site => memory.get(site) === null;

// A site's icon as { data, type }, or null when it has none. Throws when the service
// couldn't be reached, which isn't kept, so it's asked again next time.
export function logoFor(site, { fetchImpl = fetch } = {}) {
  if (memory.has(site)) return Promise.resolve(memory.get(site));
  if (!asking.has(site)) {
    asking.set(site, fetchLogo(site, fetchImpl).finally(() => asking.delete(site)));
  }
  return asking.get(site);
}

async function fetchLogo(site, fetchImpl) {
  const key = `logo_${site}`;
  const saved = await getFile(key);
  if (saved?.length) {
    const type = imageType(saved);
    if (type) return remember(site, { data: saved, type });
    // "none <date>": no icon when last asked.
    const at = Date.parse(saved.toString('latin1').slice(5));
    if (Date.now() - at < RETRY_MISS_MS) return remember(site, null);
  }
  const res = await fetchImpl(`${LOGO_SERVICE}${encodeURIComponent(site)}.ico`, {
    signal: AbortSignal.timeout(6000), headers: { 'User-Agent': 'nuj' },
  });
  let logo = null;
  if (res.ok) {
    const data = Buffer.from(await res.arrayBuffer());
    const type = data.length <= MAX_BYTES ? imageType(data) : '';
    if (type) logo = { data, type };
  } else if (res.status !== 404) {
    throw new Error(`The logo service answered ${res.status}`);
  }
  await setFile(key, logo ? logo.data : Buffer.from(`none ${new Date().toISOString()}`, 'latin1'));
  return remember(site, logo);
}

// For tests.
export function forgetLogos() { memory.clear(); asking.clear(); }
