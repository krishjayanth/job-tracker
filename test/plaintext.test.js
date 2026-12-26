import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plainText, decodeEntities, htmlToText } from '../src/plaintext.js';
import { classify } from '../src/classify.js';

test('plainText: curly quotes, unusual spaces and invisible characters become plain', () => {
  assert.equal(plainText('We\u2019ve \u201Cgot\u201D it'), 'We\'ve "got" it');
  assert.equal(plainText('Thank\u00a0you\u202ffor\u2009applying'), 'Thank you for applying');
  assert.equal(plainText('Un\u200bfortu\u00adnately\uFEFF'), 'Unfortunately');
  assert.equal(plainText(''), '');
  assert.equal(plainText(undefined), '');
});

test('decodeEntities: named and numeric entities, each decoded once', () => {
  assert.equal(decodeEntities('We&#8217;ve &amp; you&rsquo;re &#x27;in&#x27; &lt;3 &mdash; ok&hellip;'), 'We\u2019ve & you\u2019re \'in\' <3 \u2014 ok\u2026');
  // "&amp;lt;" is the text "&lt;", not "<".
  assert.equal(decodeEntities('&amp;lt;'), '&lt;');
  // Unknown names and impossible numbers are left as written.
  assert.equal(decodeEntities('&bogus; &#99999999;'), '&bogus; &#99999999;');
});

test('htmlToText: tags and styles go, entities are decoded after the tags are gone', () => {
  const html = '<style>p{color:red}</style><p>Thank&nbsp;you for applying</p><div>We&#8217;ll be in touch &lt;soon&gt;</div>';
  assert.equal(htmlToText(html), 'Thank\u00a0you for applying\nWe\u2019ll be in touch <soon>');
});

test('classify reads an email written with curly quotes and non-breaking spaces like a plain one', async () => {
  const from = 'Northwind Careers <careers@northwindtraders.com>';
  const curly = await classify({ from, subject: 'Update', body: 'Hi Sam, you\u2019ve withdrawn\u00a0your application for the Analyst role.', date: '2026-10-01T12:00:00.000Z' });
  assert.equal(curly?.stage, 'withdrawn');
});
