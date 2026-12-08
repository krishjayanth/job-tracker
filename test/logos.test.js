import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initStorage } from '../src/store.js';
import { logoDomain, logoFor, siteOf, knownMissing, forgetLogos, LOGO_SERVICE } from '../src/logos.js';

await initStorage({ inMemory: true });

const app = (company, ...froms) => ({ company, events: froms.map(from => ({ from })) });
const PNG = Buffer.concat([Buffer.from([0x89]), Buffer.from('PNG\r\n\x1a\n'), Buffer.alloc(20)]);

test('siteOf drops mail subdomains but keeps a country second level', () => {
  assert.equal(siteOf('careers.stripe.com'), 'stripe.com');
  assert.equal(siteOf('stripe.com'), 'stripe.com');
  assert.equal(siteOf('jobs.acme.co.uk'), 'acme.co.uk');
});

test('a logo comes only from the company writing from its own site', () => {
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

test('the icon is fetched once, kept, and served only if it is a plain image', async () => {
  forgetLogos();
  const asked = [];
  const fetchImpl = async url => { asked.push(url); return new Response(PNG, { status: 200 }); };
  const [one, two] = await Promise.all([logoFor('stripe.com', { fetchImpl }), logoFor('stripe.com', { fetchImpl })]);
  assert.equal(one.type, 'image/png');
  assert.equal(two, one);
  assert.deepEqual(asked, [`${LOGO_SERVICE}stripe.com.ico`]);
  // After a restart it comes from storage, not the service.
  forgetLogos();
  assert.equal((await logoFor('stripe.com', { fetchImpl: () => assert.fail('asked again') })).type, 'image/png');

  const svg = async () => new Response('<svg onload="alert(1)"/>', { status: 200 });
  assert.equal(await logoFor('svgco.com', { fetchImpl: svg }), null);
});

test('no icon is remembered; an outage is not', async () => {
  forgetLogos();
  assert.equal(await logoFor('noicon.com', { fetchImpl: async () => new Response('', { status: 404 }) }), null);
  assert.equal(knownMissing('noicon.com'), true);
  forgetLogos();
  assert.equal(await logoFor('noicon.com', { fetchImpl: () => assert.fail('asked again') }), null);

  await assert.rejects(logoFor('down.com', { fetchImpl: async () => new Response('', { status: 503 }) }));
  assert.equal((await logoFor('down.com', { fetchImpl: async () => new Response(PNG) })).type, 'image/png');
});
