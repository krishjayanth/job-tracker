import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initStorage } from '../src/store.js';
import { logoDomain, logoFor, siteOf, knownMissing, forgetLogos, findSites, lookUpSite, iconLinks, LOGO_SERVICE, GOOGLE_ICONS, WIKIDATA } from '../src/logos.js';

await initStorage({ inMemory: true });

const app = (company, ...froms) => ({ company, events: froms.map(from => ({ from })) });
const PNG = Buffer.concat([Buffer.from([0x89]), Buffer.from('PNG\r\n\x1a\n'), Buffer.alloc(20)]);
const BIG_PNG = Buffer.concat([PNG, Buffer.from('big')]);
// Every name is a public address, unless a test says otherwise.
const publicDns = async () => [{ address: '93.184.216.34', family: 4 }];

// A stand-in for the web: url (or a function of it) -> Response. Anything else is a 404.
function web(routes) {
  const asked = [];
  const fetchImpl = async url => {
    asked.push(String(url));
    for (const [match, answer] of routes) {
      if (typeof match === 'string' ? String(url) === match : match.test(String(url))) {
        return typeof answer === 'function' ? answer(String(url)) : answer.clone();
      }
    }
    return new Response('', { status: 404 });
  };
  return { fetchImpl, asked, lookup: publicDns };
}

test('siteOf drops mail subdomains but keeps a country second level', () => {
  assert.equal(siteOf('careers.stripe.com'), 'stripe.com');
  assert.equal(siteOf('stripe.com'), 'stripe.com');
  assert.equal(siteOf('jobs.acme.co.uk'), 'acme.co.uk');
});

test('a site comes from the company writing from its own address', () => {
  forgetLogos();
  assert.equal(logoDomain(app('Stripe', 'Stripe <recruiting@careers.stripe.com>')), 'stripe.com');
  assert.equal(logoDomain(app('The Home Depot', 'Talent <jobs@homedepot.com>')), 'homedepot.com');
  assert.equal(logoDomain(app('Datum Corporation', 'Datum <hr@datum.com>')), 'datum.com');
  // Hiring software, Gmail, a payroll system writing for the company, a made-up address: none.
  assert.equal(logoDomain(app('Stripe', 'Stripe <no-reply@us.greenhouse-mail.io>')), '');
  assert.equal(logoDomain(app('Stripe', 'Jane <jane.recruiter@gmail.com>')), '');
  assert.equal(logoDomain(app('Acme', 'Acme via BambooHR <notify@bamboohr.com>')), '');
  assert.equal(logoDomain(app('Contoso', 'Contoso <careers@contoso.example>')), '');
  // Something you added yourself has no sender.
  assert.equal(logoDomain({ company: 'Stripe', events: [{ manual: true, from: 'x@stripe.com' }] }), '');
});

test('or from the job posting link, when it is on the company’s own site', () => {
  forgetLogos();
  assert.equal(logoDomain({ company: 'State Farm', url: 'https://jobs.statefarm.com/main/jobs/45589', events: [] }), 'statefarm.com');
  assert.equal(logoDomain({ company: 'State Farm', url: 'https://statefarm.wd5.myworkdayjobs.com/x', events: [] }), '');
  assert.equal(logoDomain({ company: 'State Farm', url: 'not a link', events: [] }), '');
});

const wikidata = (entities, ids = Object.keys(entities)) => [
  [/action=wbsearchentities/, new Response(JSON.stringify({ search: ids.map(id => ({ id })) }))],
  [/action=wbgetentities/, new Response(JSON.stringify({ entities }))],
];
const entity = (label, site, aliases = []) => ({
  labels: { en: { value: label } }, aliases: { en: aliases.map(value => ({ value })) },
  claims: site ? { P856: [{ mainsnak: { datavalue: { value: site } } }] } : {},
});

test('by name: the official website of the Wikidata entry that has the company’s name', async () => {
  const w = web(wikidata({ Q1: entity('Amazon', null), Q2: entity('Amazon', 'https://www.amazon.com/'), Q3: entity('Amazon Books', 'https://books.example') }));
  assert.equal(await lookUpSite('Amazon', w), 'amazon.com');
  // Its own amazon.com was asked first (here it doesn't answer), then Wikidata.
  assert.ok(w.asked[0].startsWith('https://amazon.com/') && w.asked.some(u => u.startsWith(WIKIDATA)));
  // "State Farm Insurance" is also known as "State Farm"; "Inc." doesn't matter.
  const sf = web(wikidata({ Q9: entity('State Farm Insurance', 'https://www.statefarm.com', ['State Farm']) }));
  assert.equal(await lookUpSite('State Farm, Inc.', sf), 'statefarm.com');
});

test('by name, otherwise <name>.com when that site’s title names the company', async () => {
  const w = web([
    ...wikidata({}),
    ['https://fernbrooklabs.com/', new Response('<html><head><title>Fernbrook Labs | Platform engineering</title></head></html>')],
    ['https://otherco.com/', new Response('<title>Domain for sale</title>')],
  ]);
  assert.equal(await lookUpSite('Fernbrook Labs', w), 'fernbrooklabs.com');
  assert.equal(await lookUpSite('Otherco', w), '');
  // Wikidata down: an error, so nothing is kept as "no site".
  await assert.rejects(lookUpSite('Fernbrook Labs', web([[/wikidata/, new Response('', { status: 503 })]])));
});

test('looked up once in the background, then used for the logo', async () => {
  forgetLogos();
  const w = web(wikidata({ Q2: entity('Tailspin Toys', 'https://www.tailspintoys.com') }));
  const apps = [app('Tailspin Toys', 'Tailspin <no-reply@myworkday.com>'), app('Tailspin Toys')];
  assert.equal(await findSites(apps, { ...w, gapMs: 0 }), true);
  assert.equal(logoDomain(apps[0]), 'tailspintoys.com');
  const searches = w.asked.filter(u => u.includes('wbsearchentities')).length;
  assert.equal(searches, 1);
  assert.equal(await findSites(apps, { ...w, gapMs: 0 }), false);
  assert.equal(w.asked.filter(u => u.includes('wbsearchentities')).length, 1);
});

test('the home page’s big icon wins, small favicons are left to the services', () => {
  const html = `<link rel="icon" href="/favicon.ico"><link rel="icon" sizes="192x192" href="/i192.png">
    <link rel="apple-touch-icon" sizes="180x180" href="/apple.png"><link rel="icon" href="/logo.svg" sizes="512x512">`;
  assert.deepEqual(iconLinks(html, 'https://acme.com/'), ['https://acme.com/apple.png', 'https://acme.com/i192.png']);
});

test('the icon: the site’s own first, then Google’s, then DuckDuckGo’s', async () => {
  forgetLogos();
  const own = web([
    ['https://acme.com/', new Response('<link rel="apple-touch-icon" href="/touch.png">')],
    ['https://acme.com/touch.png', new Response(BIG_PNG)],
  ]);
  assert.deepEqual((await logoFor('acme.com', own)).data, BIG_PNG);

  const google = web([[`${GOOGLE_ICONS}globex.com`, new Response(PNG)]]);
  assert.equal((await logoFor('globex.com', google)).type, 'image/png');
  assert.ok(!google.asked.some(u => u.startsWith(LOGO_SERVICE)));

  const ddg = web([[`${LOGO_SERVICE}initech.com.ico`, new Response(PNG)]]);
  assert.equal((await logoFor('initech.com', ddg)).type, 'image/png');
});

test('the icon is fetched once, kept, and served only if it is a plain image', async () => {
  forgetLogos();
  const w = web([[/google/, new Response(PNG)]]);
  const [one, two] = await Promise.all([logoFor('stripe.com', w), logoFor('stripe.com', w)]);
  assert.equal(one.type, 'image/png');
  assert.equal(two, one);
  assert.equal(w.asked.filter(u => u.includes('google')).length, 1);
  // After a restart it comes from storage, not the services.
  forgetLogos();
  assert.equal((await logoFor('stripe.com', { fetchImpl: () => assert.fail('asked again'), lookup: publicDns })).type, 'image/png');

  const svg = web([[/./, new Response('<svg onload="alert(1)"/>')]]);
  assert.equal(await logoFor('svgco.com', svg), null);
});

test('a site pointing at a private address is never fetched', async () => {
  forgetLogos();
  const asked = [];
  const fetchImpl = async url => { asked.push(String(url)); return new Response('', { status: 404 }); };
  await logoFor('sneaky.com', { fetchImpl, lookup: async () => [{ address: '169.254.169.254', family: 4 }] });
  assert.ok(!asked.some(u => u.startsWith('https://sneaky.com')));
  // Nor a redirect to one.
  forgetLogos();
  const redirect = web([['https://hop.com/', new Response('', { status: 302, headers: { location: 'http://127.0.0.1/' } })]]);
  await logoFor('hop.com', redirect);
  assert.ok(!redirect.asked.some(u => u.includes('127.0.0.1')));
});

test('no icon is remembered; an outage is not', async () => {
  forgetLogos();
  assert.equal(await logoFor('noicon.com', web([])), null);
  assert.equal(knownMissing('noicon.com'), true);
  forgetLogos();
  assert.equal(await logoFor('noicon.com', { fetchImpl: () => assert.fail('asked again'), lookup: publicDns }), null);

  await assert.rejects(logoFor('down.com', web([[/google|duckduckgo/, new Response('', { status: 503 })]])));
  assert.equal((await logoFor('down.com', web([[/google/, new Response(PNG)]]))).type, 'image/png');
});

test('by name: a Wikidata entry with the same name but a site that doesn’t carry it lends nothing', async () => {
  const w = web(wikidata({ Q1: entity('Gusto', 'https://www.skylark.co.jp/gusto/'), Q2: entity('Gusto', 'https://gusto.com') }));
  assert.equal(await lookUpSite('Gusto', w), 'gusto.com');
  const only = web(wikidata({ Q1: entity('Gusto', 'https://www.skylark.co.jp/gusto/') }));
  assert.equal(await lookUpSite('Gusto', only), '');
});

test('by name: a generic last word is left out of the address, and a name in brackets is tried too', async () => {
  const w = web([
    ...wikidata({}),
    ['https://veeam.com/', new Response('<title>Veeam: data resilience</title>')],
    ['https://urbn.com/', new Response('<title>URBN</title>')],
  ]);
  assert.equal(await lookUpSite('Veeam Software', w), 'veeam.com');
  assert.equal(await lookUpSite('URBN (Urban Outfitters)', w), 'urbn.com');
});
