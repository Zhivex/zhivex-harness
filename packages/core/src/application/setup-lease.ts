import { acquireSqliteAccess } from "../persistence/sqlite-access.js";
import { assertNoApplicationMigration } from "../persistence/migration-guard.js";
import { DatabaseSync } from "node:sqlite";
import { mkdir, lstat, realpath, open } from "node:fs/promises";
import path from "node:path";

export async function acquireSetupLease(directory: string) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await lstat(directory);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    stat.uid !== process.getuid?.() ||
    stat.mode & 0o077
  )
    throw new Error('ASSISTANT_DIRECTORY_UNSAFE');
  directory = await realpath(directory);
  // SQLite serializes ownership transfer and releases its recovery lock on process death.
  await assertNoApplicationMigration(directory);
  const lockPath = path.join(directory, 'setup.sqlite');
  try {
    const file = await open(lockPath, 'wx', 0o600);
    await file.close();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const lockStat = await lstat(lockPath);
  if (
    !lockStat.isFile() ||
    lockStat.isSymbolicLink() ||
    lockStat.uid !== process.getuid?.() ||
    lockStat.mode & 0o077
  )
    throw new Error('SETUP_LOCK_UNSAFE');
  await assertNoApplicationMigration(directory);
  const migrationAccess = acquireSqliteAccess(path.join(directory, "migration"));
  let lease: DatabaseSync;
  try {
    await assertNoApplicationMigration(directory);
    lease = new DatabaseSync(lockPath);
  } catch (error) { migrationAccess?.close(); throw error; }
  try {
    lease.exec(
      'PRAGMA busy_timeout=3000; CREATE TABLE IF NOT EXISTS owner(id INTEGER PRIMARY KEY CHECK(id=1), pid INTEGER NOT NULL); BEGIN IMMEDIATE',
    );
    const prior = lease.prepare('SELECT pid FROM owner WHERE id=1').get() as
      | {
          pid: number;
        }
      | undefined;
    if (prior) {
      if (!Number.isSafeInteger(prior.pid) || prior.pid <= 0) throw new Error('SETUP_LOCK_UNSAFE');
      try {
        process.kill(prior.pid, 0);
        throw new Error('SETUP_ALREADY_RUNNING');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    }
    lease.prepare('INSERT OR REPLACE INTO owner VALUES(1,?)').run(process.pid);
    lease.exec('COMMIT');
  } catch (error) {
    try {
      lease.exec('ROLLBACK');
    } catch {}
    lease.close();
    migrationAccess?.close();
    throw error;
  }
  const release = () => {
    try { lease.prepare('DELETE FROM owner WHERE id=1 AND pid=?').run(process.pid); }
    finally { try { lease.close(); } finally { migrationAccess?.close(); } }
  };
  return { lease, release };
}
