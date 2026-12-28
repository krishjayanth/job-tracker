import { test } from 'node:test';
import assert from 'node:assert/strict';
import { filesFor, forgetFiles, MAX_KEPT } from '../src/tailoredfiles.js';

const record = (id, extra = {}) => ({ id, doc: { name: 'Sam', sections: [] }, spacing: 1, conflicts: [], ...extra });
// Counts how often the files are made.
const counter = () => {
  const build = async r => { build.made++; return { pdf: r.doc.name, checks: [] }; };
  build.made = 0;
  return build;
};

test('files are made once for a preview, a download and the checks, and again after an edit', async () => {
  const build = counter();
  const r = record('one');
  const all = await Promise.all([filesFor('sam', r, { build }), filesFor('sam', r, { build })]);
  assert.equal(all[0], all[1]);
  // What the files don't show doesn't matter, nor does the order fields come back from storage in.
  await filesFor('sam', { conflicts: [], spacing: 1, state: 'ready', company: 'New name', doc: r.doc, id: 'one', updatedAt: 'later' }, { build });
  assert.equal(build.made, 1);
  await filesFor('sam', { ...r, doc: { name: 'Samantha', sections: [] } }, { build });
  await filesFor('sam', { ...r, conflicts: [{}] }, { build });
  await filesFor('sam', { ...r, somethingNew: 1 }, { build });
  assert.equal(build.made, 4, 'any other change makes new ones');
});

test("one person never gets another's files, and deleting lets go of them", async () => {
  const build = counter();
  await filesFor('ann', record('same'), { build });
  const theirs = await filesFor('bob', record('same', { doc: { name: 'Bob', sections: [] } }), { build });
  assert.equal(theirs.pdf, 'Bob');
  assert.equal((await filesFor('ann', record('same'), { build })).pdf, 'Sam');
  assert.equal(build.made, 2);
  forgetFiles('ann', 'same');
  await filesFor('bob', record('same', { doc: { name: 'Bob', sections: [] } }), { build });
  assert.equal(build.made, 2);
  await filesFor('ann', record('same'), { build });
  assert.equal(build.made, 3);
  forgetFiles('ann');
  await filesFor('ann', record('same'), { build });
  assert.equal(build.made, 4);
});

test('only so many are kept, and one that failed is tried again', async () => {
  const build = counter();
  for (let i = 0; i <= MAX_KEPT; i++) await filesFor('many', record(`r${i}`), { build });
  build.made = 0;
  await filesFor('many', record(`r${MAX_KEPT}`), { build });
  assert.equal(build.made, 0);
  await filesFor('many', record('r0'), { build });
  assert.equal(build.made, 1, 'the oldest was let go');
  await assert.rejects(filesFor('many', record('bad'), { build: async () => { throw new Error('no'); } }));
  assert.equal((await filesFor('many', record('bad'), { build })).pdf, 'Sam');
});
