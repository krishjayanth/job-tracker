// Put a backup into a database. Without --force it only fills an empty one, so try it on a
// spare database first.
//   RESTORE_DATABASE_URL=<database> npm run restore -- <backup file> [--force]
// It takes its own address, not DATABASE_URL, so the live database is never the default.
import fs from 'node:fs';
import pg from 'pg';
import { poolOptions, uncheckedSupabase } from '../src/store.js';
import { summarize } from '../src/dbcopy.js';
import { unpack, putBack } from '../src/backup.js';

const file = process.argv.slice(2).find(a => !a.startsWith('--'));
const { RESTORE_DATABASE_URL, RESTORE_DATABASE_CA, BACKUP_KEY } = process.env;
try {
  if (!file || !RESTORE_DATABASE_URL) throw new Error('Set RESTORE_DATABASE_URL, and give the backup file: npm run restore -- <file>');
  if (uncheckedSupabase(RESTORE_DATABASE_URL, RESTORE_DATABASE_CA)) throw new Error("Set RESTORE_DATABASE_CA to Supabase's certificate, so the connection is safe.");
  const everything = unpack(fs.readFileSync(file), BACKUP_KEY);
  const db = new pg.Client({ ...poolOptions(RESTORE_DATABASE_URL, RESTORE_DATABASE_CA || ''), connectionTimeoutMillis: 20_000 });
  await db.connect();
  try { await putBack(db, everything, { force: process.argv.includes('--force') }); } finally { await db.end(); }
  console.log(`Put back and checked: ${summarize(everything.rows.map(r => r.key))}, ${everything.files.length} files.`);
} catch (err) {
  console.error(`Nothing was restored: ${err.message}`);
  process.exitCode = 1;
}
