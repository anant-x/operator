import { DatabaseSync, backup } from 'node:sqlite';
import { open, chmod, unlink } from 'node:fs/promises';
import { resolve } from 'node:path';

const [source,destination] = process.argv.slice(2);
if (!source || !destination || resolve(source) === resolve(destination)) throw new Error('Pass the source SQLite file and a new backup filename.');
const db = new DatabaseSync(source,{readOnly:true});
let created = false;
try {
  const handle = await open(destination,'wx',0o600);
  created = true; await handle.close();
  await backup(db,destination);
  const copy = new DatabaseSync(destination,{readOnly:true});
  try {
    if (copy.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') throw new Error('Backup integrity check failed.');
  } finally { copy.close(); }
  await chmod(destination,0o600);
  console.log('Verified SQLite backup at ' + resolve(destination));
} catch (error) {
  if (created) await unlink(destination).catch(()=>{});
  throw error;
} finally { db.close(); }
