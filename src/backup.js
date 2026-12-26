// A copy of everything nuj keeps, in one encrypted file, and putting it back. Every row is
// read at the same moment, so the copy is never half of one change and half of the next.
// Values and times are kept as Postgres writes them, so what's put back is exactly what was
// there. `db` is one connection: anything with query(text, params) that returns { rows }.
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { prepareTable } from './store.js';

const MARK = Buffer.from('NUJBAK1\n');
const FILE_NAME = /^nuj-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})\.bak$/;
const DAY = 86_400_000;
const md5 = data => crypto.createHash('md5').update(data).digest('hex');

export async function readAll(db) {
  await db.query('begin isolation level repeatable read read only');
  try {
    const { rows } = await db.query('select key, value::text as value, updated_at::text as updated_at from app_state order by key');
    const { rows: files } = await db.query('select key, data, updated_at::text as updated_at from app_files order by key');
    return { rows, files: files.map(f => ({ ...f, data: f.data.toString('base64') })) };
  } finally {
    await db.query('rollback').catch(() => {}); // it only read
  }
}

function keyFrom(password, salt) {
  if (!password || password.length < 20) throw new Error('BACKUP_KEY must be at least 20 characters.');
  return crypto.scryptSync(password, salt, 32);
}

// The backup holds people's applications and Gmail sign-ins, so it's never written unencrypted.
export function pack(everything, password) {
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyFrom(password, salt), iv);
  const body = Buffer.concat([cipher.update(zlib.gzipSync(JSON.stringify(everything))), cipher.final()]);
  return Buffer.concat([MARK, salt, iv, cipher.getAuthTag(), body]);
}

export function unpack(buffer, password) {
  if (!buffer.subarray(0, 8).equals(MARK)) throw new Error("This isn't a nuj backup.");
  const decipher = crypto.createDecipheriv('aes-256-gcm', keyFrom(password, buffer.subarray(8, 24)), buffer.subarray(24, 36));
  decipher.setAuthTag(buffer.subarray(36, 52));
  let zipped;
  try {
    zipped = Buffer.concat([decipher.update(buffer.subarray(52)), decipher.final()]);
  } catch {
    throw new Error("The backup can't be opened: BACKUP_KEY is different, or the file is damaged.");
  }
  return JSON.parse(zlib.gunzipSync(zipped).toString('utf8'));
}

// Puts a backup into a database, all of it or none of it, checking every row before it counts.
export async function putBack(db, { rows, files }, { force = false } = {}) {
  await prepareTable(db);
  await db.query('begin');
  try {
    const { rows: [has] } = await db.query('select (select count(*) from app_state)::int + (select count(*) from app_files)::int as n');
    if (has.n && !force) throw new Error(`That database already has ${has.n} rows. Use --force to replace them all with the backup's.`);
    await db.query('delete from app_state');
    await db.query('delete from app_files');
    for (const r of rows) {
      await db.query('insert into app_state (key, value, updated_at) values ($1, $2::jsonb, $3::timestamptz)', [r.key, r.value, r.updated_at]);
    }
    for (const f of files) {
      await db.query('insert into app_files (key, data, updated_at) values ($1, $2, $3::timestamptz)', [f.key, Buffer.from(f.data, 'base64'), f.updated_at]);
    }
    const matches = async (sql, wanted) => {
      const now = new Map((await db.query(sql)).rows.map(r => [r.key, r.sum]));
      return now.size === wanted.length && wanted.every(([key, sum]) => now.get(key) === sum);
    };
    if (!await matches('select key, md5(value::text) as sum from app_state', rows.map(r => [r.key, md5(r.value)]))
      || !await matches('select key, md5(data) as sum from app_files', files.map(f => [f.key, md5(Buffer.from(f.data, 'base64'))]))) {
      throw new Error("What was put back doesn't match the backup, so nothing was changed.");
    }
    await db.query('commit');
  } catch (err) {
    await db.query('rollback').catch(() => {});
    throw err;
  }
}

export const backupName = (at = new Date()) => `nuj-${at.toISOString().slice(0, 19).replaceAll(':', '-')}.bak`;

// The backups in a folder's list of names that are too old to keep. People who delete their
// account are still in older copies, so those mustn't stay around. Other files are left alone.
export function outOfDate(names, days, now = Date.now()) {
  return names.filter(name => {
    const m = name.match(FILE_NAME);
    if (!m) return false;
    const [date, time] = m[1].split('T');
    return now - Date.parse(`${date}T${time.replaceAll('-', ':')}Z`) > days * DAY;
  });
}
