import { fstatSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { loadServerConfig } from '../config/config.js';

export const OFFLINE_LOCK_FD = 3;

/**
 * @brief Kiểm fd khóa của launcher khớp đúng bộ dữ liệu trước khi cho lệnh offline mở DB.
 * @param configPath Đường config tuyệt đối do launcher truyền.
 * @returns Đường DB từ config; caller giữ fd đến sau khi đóng DB.
 * @note Kiểm tra danh tính file; flock do C giữ xuyên exec.
 */
export function offlineDatabasePath(configPath: string): string {
  if (!isAbsolute(configPath)) {
    throw new Error('Launcher required');
  }
  const { database_path: path } = loadServerConfig(configPath);
  let canonical: string;
  if (lstatSync(path, { throwIfNoEntry: false }) === undefined) {
    canonical = join(realpathSync(dirname(path)), basename(path));
  } else {
    canonical = realpathSync(path);
  }
  const inherited = fstatSync(OFFLINE_LOCK_FD, { bigint: true });
  const lock = statSync(`${canonical}.lock`, { bigint: true });
  if (!inherited.isFile() || inherited.dev !== lock.dev || inherited.ino !== lock.ino) {
    throw new Error('Launcher lock required');
  }
  return path;
}
