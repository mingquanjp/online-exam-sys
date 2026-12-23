/** @file Sao lưu và phục hồi SQLite khi server dừng, dùng khóa DB từ launcher để thao tác offline. */

import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, createReadStream, linkSync, lstatSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { checkDatabaseSchema, checkNoOpenAttempts } from '../storage/database.js';
import { ARCHIVE_LOCK_FD, lockedOfflinePath, offlineDatabasePath } from './offline-database.js';

const SIDECARS = ['-wal', '-shm', '-journal'];

/** @brief Phát hiện file phụ để không tách nhầm các trang chưa checkpoint khỏi DB. */
function hasSidecars(path: string): boolean {
  return SIDECARS.some((suffix) => lstatSync(path + suffix, { throwIfNoEntry: false }) !== undefined);
}

/**
 * @brief Sao lưu hoặc phục hồi DB test từ một file SQLite độc lập.
 * @param configPath Config do launcher mở; DB là nguồn backup hoặc đích restore.
 * @param archive Đường bản sao; là đích backup hoặc nguồn restore.
 * @param restore true cho restore; chỉ backup mới yêu cầu không còn ca mở.
 * @note Launcher giữ khóa hai đường dẫn. Đích chỉ xuất hiện sau khi bản tạm đã được kiểm tra.
 */
export async function runColdBackup(configPath: string, archive: string, restore: boolean): Promise<void> {
  let step = 'launcher lock';
  let temporary: string | undefined;
  try {
    const database = offlineDatabasePath(configPath);
    const archivePath = lockedOfflinePath(resolve(archive), ARCHIVE_LOCK_FD);
    const source = restore ? archivePath : database;
    const destination = restore ? database : archivePath;

    step = 'source must be a closed database with no WAL, SHM or journal sidecar';
    if (!lstatSync(source, { throwIfNoEntry: false })?.isFile() || hasSidecars(source)) {
      throw new Error(step);
    }
    step = 'destination and its sidecars must not exist';
    if (SIDECARS.some((suffix) => destination === source + suffix) ||
        lstatSync(destination, { throwIfNoEntry: false }) !== undefined || hasSidecars(destination)) {
      throw new Error(step);
    }

    step = 'create temporary copy';
    temporary = mkdtempSync(join(dirname(destination), '.exam-copy-'));
    const staged = join(temporary, 'exam.sqlite3');
    if (restore) {
      // Nguồn đã được khóa và kiểm sidecar; copy nguyên byte để giữ SHA-256 của archive.
      copyFileSync(source, staged);
    } else {
      step = 'backup requires a complete schema and no RUNNING room or OPEN attempt (K07)';
      const uri = pathToFileURL(source);
      uri.searchParams.set('immutable', '1');
      using sourceDb = new DatabaseSync(uri.href, { readOnly: true });
      checkDatabaseSchema(sourceDb);
      checkNoOpenAttempts(sourceDb);
      step = 'SQLite backup';
      await backup(sourceDb, staged);
    }

    step = 'verify schema, integrity_check and foreign_key_check';
    if (hasSidecars(staged)) {
      throw new Error(step);
    }
    {
      const uri = pathToFileURL(staged);
      uri.searchParams.set('immutable', '1');
      using db = new DatabaseSync(uri.href, { readOnly: true });
      checkDatabaseSchema(db);
      const integrity = db.prepare('PRAGMA integrity_check').all();
      if (integrity.length !== 1 || integrity[0].integrity_check !== 'ok' ||
          db.prepare('PRAGMA foreign_key_check').get() !== undefined) {
        throw new Error(step);
      }
    }
    step = 'publish new verified file';
    chmodSync(staged, 0o600);
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(staged)) {
      hash.update(chunk);
    }
    // Link cùng thư mục cha: công bố nguyên file hoặc thất bại nếu tên đã bị chiếm.
    linkSync(staged, destination);
    process.stdout.write(`SHA-256: ${hash.digest('hex')}\n`);
  } catch {
    process.stderr.write(`Offline error: ${step}\n`);
    process.exitCode = 1;
  } finally {
    if (temporary !== undefined) {
      rmSync(temporary, { recursive: true, force: true });
    }
  }
}
