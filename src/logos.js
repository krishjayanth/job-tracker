// Company logos. Two steps: which web site is the company's, then that site's icon.
//
// The site, most certain first:
//   1. the company wrote from its own web address (not hiring software, a relay or Gmail),
//      and that address plainly carries its name;
//   2. the job posting link you saved is on such an address;
//   3. looked up by the company's name: its official website on Wikidata, where the entry's
//      name is the company's, or else <name>.com when that site's own title names the
//      company. Lookups run in the background, one at a time, and are kept for everyone.
// The icon: the site's own large icon (the one phones use, from its home page), then
// Google's and DuckDuckGo's icon services. Without either, the page shows the company's
// first letter instead, so every company has something.
//
// Only the server asks, so people's browsers never contact a third party, and all that's
// sent is a company's name or web address (say "Stripe" or stripe.com): never who asked or why.
import { lookup as dnsLookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { getFile, setFile, getKv, setKv } from './store.js';
import { canBlockDomain, senderDomain, fromHiringSoftware } from './jobcheck.js';

export const LOGO_SERVICE = 'https://icons.duckduckgo.com/ip3/';
export const GOOGLE_ICONS = 'https://www.google.com/s2/favicons?sz=128&domain=';
export const WIKIDATA = 'https://www.wikidata.org/w/api.php';
const USER_AGENT = 'nuj/1.0 (job application tracker; company logo lookup)';
const MAX_BYTES = 200_000; // an icon
const MAX_PAGE_BYTES = 600_000; // a home page, read only for its <head>
const RETRY_MISS_MS = 30 * 86_400_000; // a site may add an icon, or a company a site, later
const REMEMBER = 500; // icons (or "none") kept in memory
const SITES_KEY = 'logo_sites'; // company name -> { site, at }, shared by everyone

// Names that can't belong to a real company's site.
const RESERVED = /\.(example|test|invalid|localhost|local|internal|onion|arpa)$/;
// careers.stripe.com and stripe.com are the same company; acme.co.uk keeps its "co".
const SECOND_LEVEL = /^(co|com|org|net|ac|gov|edu)$/;
export function siteOf(domain) {
  const parts = domain.split('.');
  const keep = parts.length > 2 && SECOND_LEVEL.test(parts.at(-2)) && parts.at(-1).length === 2 ? 3 : 2;
  return parts.slice(-keep).join('.');
}

const squash = s => String(s || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]/g, '');
// "Acme Corporation" and "Acme" are one company; the suffix says nothing about which.
const LEGAL = /\b(inc|llc|ltd|limited|corp|corporation|co|company|plc|group|holdings|technologies|the)\b\.?/gi;
const nameKey = company => squash(String(company || '').replace(LEGAL, ' ')) || squash(company);
const firstWord = company => squash(String(company || '').replace(LEGAL, ' ').trim().split(/\s+/)[0]);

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

// A sender's domain counts only if it's no shared mail service or hiring software.
const usable = domain => domain && canBlockDomain(domain) && !RESERVED.test(domain);
// A site from a link or Wikidata only needs to be a real public name that isn't hiring
// software's (amazon.com is fine here, though Amazon's mail is too mixed to block).
const publicSite = host => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(host) && !RESERVED.test(host) && !fromHiringSoftware(`x@${host}`);

// 1. The company's own address in its emails.
function siteFromEmails(app) {
  const counts = new Map();
  for (const e of app.events || []) {
    if (e.manual || !e.from) continue;
    const domain = senderDomain(e.from);
    if (!usable(domain)) continue;
    const site = siteOf(domain);
    if (sameCompany(app.company, site)) counts.set(site, (counts.get(site) || 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] || '';
}

// 2. The job posting link, when it's on the company's own site (careers.statefarm.com),
// not on hiring software's (statefarm.wd5.myworkdayjobs.com).
function siteFromPosting(app) {
  let host;
  try { host = new URL(app.url).hostname.toLowerCase(); } catch { return ''; }
  if (!publicSite(host) || isIP(host)) return '';
  const site = siteOf(host);
  return sameCompany(app.company, site) ? site : '';
}

// 3. Found by name earlier (see findSites).
const named = new Map(); // nameKey -> { site, at }
let namedLoaded = null;
const loadNamed = () => (namedLoaded ??= getKv(SITES_KEY).then(saved => {
  for (const [key, value] of Object.entries(saved || {})) if (!named.has(key)) named.set(key, value);
}).catch(err => { namedLoaded = null; throw err; }));

// The site whose icon stands for this application, or ''.
export function logoDomain(app) {
  return siteFromEmails(app) || siteFromPosting(app) || named.get(nameKey(app.company))?.site || '';
}

// ---- finding a company's site by its name ------------------------------------------

// Look up, in the background, the sites of companies that have none yet. Resolves to true
// when one was found (or the saved ones were just read in), so the caller can tell open
// pages to fetch the tracker again. One lookup at a time, a little apart, since Wikidata
// turns away quick bursts; when a lookup fails the rest wait for another time.
const LOOKUP_GAP_MS = 1500;
let queue = Promise.resolve();
const pending = new Set();
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
export async function findSites(applications, { gapMs = LOOKUP_GAP_MS, ...options } = {}) {
  const before = named.size;
  await loadNamed();
  let found = named.size > before && applications.some(a => !siteFromEmails(a) && !siteFromPosting(a) && named.get(nameKey(a.company))?.site);
  const wanted = new Map();
  for (const a of applications) {
    const key = nameKey(a.company);
    if (key.length < 2 || siteFromEmails(a) || siteFromPosting(a) || pending.has(key) || /^unknown/i.test(a.company)) continue;
    const known = named.get(key);
    if (known && (known.site || Date.now() - Date.parse(known.at) < RETRY_MISS_MS)) continue;
    wanted.set(key, a.company);
  }
  for (const key of wanted.keys()) pending.add(key);
  let stopped = false;
  for (const [key, company] of wanted) {
    const run = queue.then(async () => {
      if (stopped) return;
      try {
        const site = await lookUpSite(company, options);
        await saveNamed(key, { site, at: new Date().toISOString() });
        if (site) found = true;
      } catch {
        // Couldn't reach the services, or asked too often: not kept, so it's tried again
        // the next time the tracker is opened.
        stopped = true;
      } finally {
        if (gapMs) await pause(gapMs);
      }
    });
    queue = run;
    await run;
  }
  for (const key of wanted.keys()) pending.delete(key);
  return found;
}

let saving = Promise.resolve();
function saveNamed(key, value) {
  named.set(key, value);
  saving = saving.then(async () => {
    const saved = (await getKv(SITES_KEY)) || {};
    saved[key] = value;
    await setKv(SITES_KEY, saved);
  }).catch(() => {});
  return saving;
}

// The ways a company's name might be written: "URBN (Urban Outfitters)" is URBN and is
// Urban Outfitters.
// Words a company's name often ends in that its web address leaves out: Veeam Software is
// veeam.com, Fernbrook Labs fernbrook.com.
const GENERIC_END = /\s+(software|systems|solutions|technology|technologies|tech|labs|digital|global|international|services|consulting|partners)$/i;
function nameVariants(company) {
  const inside = String(company || '').match(/\(([^)]+)\)/)?.[1] || '';
  const outside = String(company || '').replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
  const shorter = [outside, inside].map(n => n.replace(LEGAL, ' ').replace(/\s+/g, ' ').trim().replace(GENERIC_END, ''));
  return [...new Set([outside, inside, ...shorter].filter(n => nameKey(n).length >= 2))];
}

// A company's site from its name, or '' when there's none to be sure of. Its own <name>.com
// first, which asks only that site; then Wikidata. Throws when Wikidata couldn't be reached
// (or turned us away) and nothing else settled it, so it's tried again another time.
export async function lookUpSite(company, { fetchImpl = fetch, lookup = dnsLookup } = {}) {
  const names = nameVariants(company);
  for (const name of names) {
    const guessed = await guessSite(name, { fetchImpl, lookup });
    if (guessed) return guessed;
  }
  let failure = null;
  for (const name of names) {
    try {
      const found = await siteOnWikidata(name, fetchImpl);
      if (found) return found;
    } catch (err) {
      failure = err;
    }
  }
  if (failure) throw failure;
  return '';
}

// Its official website on Wikidata, from an entry with the company's name, or that name
// with a word more ("Veeam" is "Veeam Software"); "Amazon" the company has a website, the
// river doesn't. Only a site that carries the name counts: a restaurant chain also called
// Gusto has another one, so it can't lend its logo.
async function siteOnWikidata(company, fetchImpl) {
  const ask = async params => {
    const res = await fetchImpl(`${WIKIDATA}?${new URLSearchParams({ format: 'json', ...params })}`, {
      signal: AbortSignal.timeout(8000), headers: { 'User-Agent': USER_AGENT },
    });
    if (!res.ok) throw new Error(`Wikidata answered ${res.status}`);
    return res.json();
  };
  const search = await ask({ action: 'wbsearchentities', search: company, language: 'en', type: 'item', limit: '7' });
  const ids = (search.search || []).map(r => r.id).filter(id => /^Q\d+$/.test(id));
  if (!ids.length) return '';
  const { entities = {} } = await ask({ action: 'wbgetentities', ids: ids.join('|'), props: 'claims|labels|aliases', languages: 'en' });
  const key = nameKey(company);
  const named = name => name === key || (key.length >= 4 && name.startsWith(key)) || (name.length >= 4 && key.startsWith(name));
  for (const id of ids) {
    const e = entities[id];
    if (!e) continue;
    const names = [e.labels?.en?.value, ...(e.aliases?.en || []).map(a => a.value)].map(nameKey).filter(Boolean);
    if (!names.some(named)) continue;
    for (const claim of e.claims?.P856 || []) {
      try {
        const host = new URL(claim.mainsnak?.datavalue?.value).hostname.toLowerCase();
        if (publicSite(host) && !isIP(host) && sameCompany(company, siteOf(host))) return siteOf(host);
      } catch { /* not a web address */ }
    }
  }
  return '';
}

// <name>.com (the whole name run together: capitalone.com, lockheedmartin.com), when that
// site's own title or name says it's the company. A site that turns automated visitors away
// can't be read; a long whole name's .com that answers at all is taken as the company's.
async function guessSite(company, options) {
  const key = nameKey(company);
  const first = firstWord(company);
  if (key.length < 3) return '';
  const page = await safeFetch(`https://${key}.com/`, { ...options, maxBytes: MAX_PAGE_BYTES, partial: true, keepStatus: true }).catch(() => null);
  if (!page) return '';
  const site = siteOf(new URL(page.url).hostname);
  if (!page.ok) return [401, 403, 429, 503].includes(page.status) && key.length >= 8 && /\s/.test(company.trim()) && site === `${key}.com` ? site : '';
  const head = page.data.toString('utf8');
  const said = squash([textOf(head, /<title[^>]*>([\s\S]*?)<\/title>/i), metaContent(head, 'og:site_name')].join(' '));
  return (first.length >= 3 && said.includes(first)) || said.includes(key) ? site : '';
}

// ---- fetching from a company's own site, safely --------------------------------------

// A company's site could be made to point anywhere, so only public addresses are fetched,
// redirects included: never this server, its network or a cloud's metadata address.
const PRIVATE = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]]) PRIVATE.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [['::', 127], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]) PRIVATE.addSubnet(net, bits, 'ipv6');
const HOST = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

async function isPublicHost(host, lookup) {
  if (!HOST.test(host) || RESERVED.test(host)) return false;
  const addresses = await lookup(host, { all: true });
  return addresses.length > 0 && addresses.every(({ address, family }) => !PRIVATE.check(address, family === 6 ? 'ipv6' : 'ipv4'));
}

// The body, up to max bytes. Past that it's null, or with partial (a page, read only for
// its <head>) the first max bytes.
async function readCapped(res, max, partial = false) {
  if (!partial && Number(res.headers.get('content-length')) > max) return null;
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body || []) {
    size += chunk.length;
    chunks.push(chunk);
    if (size > max) {
      await res.body.cancel?.().catch(() => {});
      return partial ? Buffer.concat(chunks).subarray(0, max) : null;
    }
  }
  return Buffer.concat(chunks);
}

// GET a page or image on a public address, following up to three redirects, each checked.
// Resolves to { data, url, ok, status }, or null when it isn't public or is too big. Only
// with keepStatus is a refusal (403...) returned rather than null.
async function safeFetch(url, { fetchImpl = fetch, lookup = dnsLookup, maxBytes = MAX_BYTES, partial = false, keepStatus = false } = {}) {
  for (let hop = 0; hop < 4; hop++) {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol) || !(await isPublicHost(u.hostname.toLowerCase(), lookup))) return null;
    const res = await fetchImpl(u.href, {
      redirect: 'manual', signal: AbortSignal.timeout(6000),
      headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,image/*;q=0.9,*/*;q=0.5' },
    });
    const to = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && to) { url = new URL(to, u).href; continue; }
    if (!res.ok) return keepStatus ? { data: Buffer.alloc(0), url: u.href, ok: false, status: res.status } : null;
    const data = await readCapped(res, maxBytes, partial);
    return data && { data, url: u.href, ok: true, status: res.status };
  }
  return null;
}

const attr = (tag, name) => tag.match(new RegExp(String.raw`\b${name}\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))`, 'i'))?.slice(1).find(v => v != null) ?? '';
const textOf = (html, re) => html.match(re)?.[1]?.replace(/\s+/g, ' ').trim() ?? '';
const metaContent = (html, property) => {
  const tag = (html.match(/<meta\b[^>]*>/gi) || []).find(t => attr(t, 'property').toLowerCase() === property || attr(t, 'name').toLowerCase() === property);
  return tag ? attr(tag, 'content') : '';
};

// The big icons a home page names (the ones phones put on a home screen), best first.
// Small favicons are left to the icon services, which have them at a better size.
export function iconLinks(html, pageUrl) {
  const found = [];
  for (const tag of html.match(/<link\b[^>]*>/gi) || []) {
    const rel = attr(tag, 'rel').toLowerCase();
    const href = attr(tag, 'href');
    if (!href || /\.svg(\?|$)/i.test(href)) continue;
    const size = Math.max(0, ...attr(tag, 'sizes').split(/\s+/).map(s => Number(s.split('x')[0]) || 0));
    let rank = 0;
    if (/apple-touch-icon/.test(rel)) rank = 1000 + size;
    else if (/\bicon\b/.test(rel) && size >= 96) rank = size;
    if (!rank) continue;
    try { found.push({ url: new URL(href.replace(/&amp;/g, '&'), pageUrl).href, rank }); } catch { /* bad link */ }
  }
  return found.sort((a, b) => b.rank - a.rank).map(f => f.url);
}

// ---- the icon --------------------------------------------------------------------------

// Only plain raster images are kept and served: an SVG could carry script.
function imageType(buf) {
  if (buf[0] === 0x89 && buf.toString('latin1', 1, 4) === 'PNG') return 'image/png';
  if (buf[0] === 0 && buf[1] === 0 && buf[2] === 1 && buf[3] === 0) return 'image/x-icon';
  if (buf.toString('latin1', 0, 3) === 'GIF') return 'image/gif';
  if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return '';
}
const asImage = data => {
  const type = data && data.length <= MAX_BYTES ? imageType(data) : '';
  return type ? { data, type } : null;
};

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

// A site's icon as { data, type }, or null when it has none. Throws when neither icon
// service could be reached, which isn't kept, so it's asked again next time.
export function logoFor(site, options = {}) {
  if (memory.has(site)) return Promise.resolve(memory.get(site));
  if (!asking.has(site)) {
    asking.set(site, fetchLogo(site, options).finally(() => asking.delete(site)));
  }
  return asking.get(site);
}

async function fromService(url, fetchImpl) {
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(6000), headers: { 'User-Agent': USER_AGENT } });
  if (res.ok) return asImage(Buffer.from(await res.arrayBuffer()));
  if (res.status === 404) return null;
  throw new Error(`The logo service answered ${res.status}`);
}

// The site's own big icon, read from its home page (or the usual address for one).
async function fromHomePage(site, options) {
  const page = await safeFetch(`https://${site}/`, { ...options, maxBytes: MAX_PAGE_BYTES, partial: true });
  const links = page ? iconLinks(page.data.toString('utf8'), page.url) : [];
  for (const url of [...links.slice(0, 3), `https://${site}/apple-touch-icon.png`]) {
    const icon = asImage((await safeFetch(url, options))?.data);
    if (icon) return icon;
  }
  return null;
}

async function fetchLogo(site, { fetchImpl = fetch, lookup = dnsLookup } = {}) {
  const key = `logo_${site}`;
  const saved = await getFile(key);
  if (saved?.length) {
    const type = imageType(saved);
    if (type) return remember(site, { data: saved, type });
    // "none <date>": no icon when last asked.
    const at = Date.parse(saved.toString('latin1').slice(5));
    if (Date.now() - at < RETRY_MISS_MS) return remember(site, null);
  }
  let logo = await fromHomePage(site, { fetchImpl, lookup }).catch(() => null); // a site that's down or blocks us is no outage
  let failed = 0;
  for (const url of logo ? [] : [`${GOOGLE_ICONS}${encodeURIComponent(site)}`, `${LOGO_SERVICE}${encodeURIComponent(site)}.ico`]) {
    try {
      logo = await fromService(url, fetchImpl);
      if (logo) break;
    } catch (err) {
      if (++failed === 2) throw err;
    }
  }
  // Nothing anywhere is kept as "none"; nothing because a service was down isn't.
  if (!logo && failed) throw new Error('The logo services could not be reached');
  await setFile(key, logo ? logo.data : Buffer.from(`none ${new Date().toISOString()}`, 'latin1'));
  return remember(site, logo);
}

// For tests.
export function forgetLogos() { memory.clear(); asking.clear(); named.clear(); namedLoaded = null; pending.clear(); }
