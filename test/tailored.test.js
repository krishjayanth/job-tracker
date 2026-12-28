import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { factsRev, linkApplication, saveFacts, tailoredFor, updateTailored } from '../src/tailored.js';
import { initStorage, Store } from '../src/store.js';

before(() => initStorage({ inMemory: true }));

const ready = (id, extra = {}) => ({ id, state: 'ready', company: 'Contoso', role: 'Intern', url: '', posting: 'A posting', versionId: 'v1', applicationId: null, ...extra });

test('an application is added once, even when saving the link to it fails', async () => {
  const store = new Store('db_link');
  await updateTailored('link', d => { d.list.push(ready('t1')); });
  const broken = async () => { throw new Error('the database went away'); };
  await assert.rejects(linkApplication(store, 'link', 't1', { write: broken }), /went away/);
  assert.equal(store.applications.length, 1);
  assert.equal((await tailoredFor('link')).list[0].applicationId, null, 'only half was saved');

  const again = await linkApplication(store, 'link', 't1', { versions: [{ id: 'v1' }] });
  assert.deepEqual(again, { id: store.applications[0].id, added: false });
  assert.equal(store.applications.length, 1);
  assert.equal((await tailoredFor('link')).list[0].applicationId, again.id, 'and the link is put right');
});

test('asking several times at once gives one application', async () => {
  const store = new Store('db_link2');
  await updateTailored('link2', d => { d.list.push(ready('t1')); });
  const all = await Promise.all([1, 2, 3].map(() => linkApplication(store, 'link2', 't1', { versions: [{ id: 'v1' }] })));
  assert.equal(new Set(all.map(r => r.id)).size, 1);
  assert.deepEqual(all.map(r => r.added), [true, false, false]);
  const [a] = store.applications;
  assert.deepEqual([store.applications.length, a.tailoredId, a.resumeId, a.status], [1, 't1', 'v1', 'applied']);
});

test('the other way round: a link to an application that was never saved gets a new one', async () => {
  const store = new Store('db_link3');
  await updateTailored('link3', d => { d.list.push(ready('t1', { applicationId: 'lost' }), ready('t2', { company: ' ' }), ready('t3', { state: 'working' })); });
  const { id } = await linkApplication(store, 'link3', 't1');
  assert.equal((await tailoredFor('link3')).list[0].applicationId, id);
  assert.equal((await linkApplication(store, 'link3', 't2')).status, 400);
  assert.equal((await linkApplication(store, 'link3', 't3')).status, 404);
  assert.equal(store.applications.length, 1);
});

test('two saves made from the same list: the second is told, not lost', async () => {
  const rev = factsRev(await tailoredFor('tabs'));
  const fact = text => ({ id: `id-${text}`, about: '', text, who: 'me', always: false });
  const [one, two] = await Promise.all(['one', 'two'].map(t => saveFacts('tabs', { facts: [fact(t)], keep: [], rev })));
  assert.equal(one.error, undefined);
  assert.match(two.error, /another tab/);
  assert.deepEqual(two.current.facts.map(f => f.text), ['one']);
  // The same facts give the same revision whatever order their fields come back in.
  assert.equal(factsRev({ facts: [{ always: false, who: 'me', text: 'one', about: '', id: 'id-one' }], keep: [] }), one.rev);
});
