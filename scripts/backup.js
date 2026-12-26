// Save an encrypted copy of the live database on this computer, and drop copies older than
// BACKUP_DAYS (14). docs/DEPLOY.md has the setup. The database is only read.
//   npm run backup     (settings in .env.backup: DATABASE_URL, DATABASE_CA, BACKUP_KEY)
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { poolOptions } from '../src/store.js';
import { summarize } from '../src/dbcopy.js';
import { readAll, pack, unpack, backupName, outOfDate } from '../src/backup.js';

const { DATABASE_URL, BACKUP_KEY, BACKUP_DIR = 'data/backups', BACKUP_DAYS = '14' } = process.env;
const days = Number(BACKUP_DAYS);
try {
  if (!DATABASE_URL || !BACKUP_KEY) throw new Error('Set DATABASE_URL and BACKUP_KEY in .env.backup (see docs/DEPLOY.md).');
  if (!(days >= 1)) throw new Error('BACKUP_DAYS must be a number of days, 1 or more.');
  const db = new pg.Client({ ...poolOptions(), connectionTimeoutMillis: 20_000 });
  await db.connect();
  let everything;
  try { everything = await readAll(db); } finally { await db.end(); }
  if (!everything.rows.length) throw new Error('The database is empty, so no backup was made. Check DATABASE_URL.');

  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const file = path.join(BACKUP_DIR, backupName());
  fs.writeFileSync(`${file}.part`, pack(everything, BACKUP_KEY));
  // Read back from disk before it counts as a backup, or any older one goes.
  if (JSON.stringify(unpack(fs.readFileSync(`${file}.part`), BACKUP_KEY)) !== JSON.stringify(everything)) {
    throw new Error("The backup didn't read back the same as it was written.");
  }
  fs.renameSync(`${file}.part`, file);
  for (const old of outOfDate(fs.readdirSync(BACKUP_DIR), days)) fs.rmSync(path.join(BACKUP_DIR, old));
  console.log(`Backed up to ${file}: ${summarize(everything.rows.map(r => r.key))}, ${everything.files.length} files.`);
} catch (err) {
  console.error(`No backup was made: ${err.message}`);
  process.exitCode = 1;
}
