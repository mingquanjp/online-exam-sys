/** @file Xác nhận đường dẫn và file khóa kế thừa từ launcher trước khi công cụ offline mở DB. */

import { fstatSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { loadServerConfig } from '../config/config.js';

export const OFFLINE_LOCK_FD = 3;
export const ARCHIVE_LOCK_FD = 4;

/**
 * @brief Kiểm fd khóa của launcher khớp đúng bộ dữ liệu trước khi cho lệnh offline mở DB.
 * @param configPath Đường config tuyệt đối do launcher truyền.
 * @returns Đường DB canonical từ config; caller giữ fd đến sau khi đóng DB.
 * @note Kiểm tra danh tính file; flock do C giữ xuyên exec.
 */
export function offlineDatabasePath(configPath: string): string {
  if (!isAbsolute(configPath)) {
    throw new Error('Launcher required');
  }
  const { database_path: path } = loadServerConfig(configPath);
  return lockedOfflinePath(path, OFFLINE_LOCK_FD);
}

/**
 * @brief Đối chiếu danh tính file khóa thừa kế từ launcher.
 * @param path Đường dẫn DB hoặc archive đã resolve.
 * @param fd Descriptor do launcher truyền cho đúng bộ dữ liệu.
 * @returns Đường dẫn canonical mà launcher đã dùng để đặt tên khóa.
 */
export function lockedOfflinePath(path: string, fd: number): string {
  let canonical: string;
  if (lstatSync(path, { throwIfNoEntry: false }) === undefined) {
    canonical = join(realpathSync(dirname(path)), basename(path));
  } else {
    canonical = realpathSync(path);
  }
  const inherited = fstatSync(fd, { bigint: true });
  const lock = statSync(`${canonical}.lock`, { bigint: true });
  if (!inherited.isFile() || inherited.dev !== lock.dev || inherited.ino !== lock.ino) {
    throw new Error('Launcher lock required');
  }
  return canonical;
}
