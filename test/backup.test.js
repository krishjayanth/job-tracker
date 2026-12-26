import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pack, unpack, backupName, outOfDate } from '../src/backup.js';

const KEY = 'a long enough password';
const everything = { rows: [{ key: 'db_a', value: '{"company": "Contoso"}', updated_at: '2026-10-01 00:00:00.123456+00' }], files: [] };

test('a backup opens with its key, and shows nothing without it', () => {
  const file = pack(everything, KEY);
  assert.deepEqual(unpack(file, KEY), everything);
  assert.ok(!file.includes('Contoso'));
  assert.throws(() => unpack(file, 'some other long password'), /BACKUP_KEY is different/);
});

test('a damaged file, another kind of file, and a short key are refused', () => {
  const file = pack(everything, KEY);
  file[file.length - 1] ^= 1;
  assert.throws(() => unpack(file, KEY), /damaged/);
  assert.throws(() => unpack(Buffer.from('hello there'), KEY), /isn't a nuj backup/);
  assert.throws(() => pack(everything, 'short'), /at least 20/);
  assert.throws(() => pack(everything, undefined), /at least 20/);
});

test('only old backups are dropped, never other files', () => {
  const now = Date.parse('2026-12-26T12:00:00Z');
  const old = backupName(new Date('2026-12-01T12:00:00Z')), recent = backupName(new Date('2026-12-20T12:00:00Z'));
  assert.deepEqual(outOfDate([old, recent, 'resume.pdf', 'nuj-notes.bak'], 14, now), [old]);
});
