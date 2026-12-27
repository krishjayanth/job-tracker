import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { prepareTable } from '../../src/store.js';

// Backup and restore with their real commands, against a real Postgres (CI starts one).
// It makes two databases of its own and drops them, so it only runs on this machine's.
const URL_ = new URL(process.env.TEST_DATABASE_URL || 'postgres://postgres:postgres@127.0.0.1:5432/postgres');
assert.ok(['127.0.0.1', 'localhost'].includes(URL_.hostname), 'these tests only run against a local database');
const at = name => { const u = new URL(URL_); u.pathname = `/${name}`; return u.toString(); };
const LIVE = 'nuj_test_live', SPARE = 'nuj_test_spare';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nuj-backup-'));
const admin = new pg.Client({ connectionString: URL_.toString() });
let live, spare;

const all = async db => [
  (await db.query('select key, value::text, updated_at::text from app_state order by key')).rows,
  (await db.query('select key, data, updated_at::text from app_files order by key')).rows,
];
const run = (script, args = []) => spawnSync(process.execPath, [`scripts/${script}.js`, ...args], { encoding: 'utf8', env: {
  ...process.env, DATABASE_URL: at(LIVE), DATABASE_CA: '', RESTORE_DATABASE_URL: at(SPARE), RESTORE_DATABASE_CA: '',
  BACKUP_KEY: 'a password only for tests', BACKUP_DIR: dir } });

before(async () => {
  await admin.connect();
  for (const name of [LIVE, SPARE]) {
    await admin.query(`drop database if exists ${name}`);
    await admin.query(`create database ${name}`);
  }
  live = new pg.Client({ connectionString: at(LIVE) });
  spare = new pg.Client({ connectionString: at(SPARE) });
  await Promise.all([live.connect(), spare.connect()]);
  await prepareTable(live);
  await live.query('insert into app_state (key, value) values ($1, $2::jsonb), ($3, $4::jsonb), ($5, $6::jsonb)', [
    'users', '{"sub-1":{"email":"a@example.com"}}',
    'db_sub-1', '{"applications":[{"company":"Contoso é 日本 \\"quoted\\"","pay":12345678901234567890.10}],"b":null}',
    'errors', '[]']);
  await live.query('insert into app_files (key, data) values ($1, $2)', ['resume_pdf_sub-1_v1', Buffer.from([0, 255, 37, 80, 68, 70, 10])]);
});
after(async () => {
  await Promise.all([live?.end(), spare?.end()]);
  for (const name of [LIVE, SPARE]) await admin.query(`drop database if exists ${name}`);
  await admin.end();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('what is restored is exactly what was backed up, and a database in use is not replaced by accident', async () => {
  const before = await all(live);
  const made = run('backup');
  assert.equal(made.status, 0, made.stderr);
  assert.deepEqual(await all(live), before, 'backing up changes nothing');
  const files = fs.readdirSync(dir);
  assert.equal(files.length, 1);
  const file = path.join(dir, files[0]);

  const back = run('restore', [file]);
  assert.equal(back.status, 0, back.stderr);
  assert.deepEqual(await all(spare), before);

  await spare.query(`update app_state set value = '{"changed":true}' where key = 'db_sub-1'`);
  const changed = await all(spare);
  const refused = run('restore', [file]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /already has 4 rows/);
  assert.deepEqual(await all(spare), changed, 'refusing changes nothing');

  assert.equal(run('restore', [file, '--force']).status, 0);
  assert.deepEqual(await all(spare), before);
});
