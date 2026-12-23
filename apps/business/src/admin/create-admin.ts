/** @file Tạo tài khoản ADMIN offline từ terminal, giữ mật khẩu ngoài đối số dòng lệnh. */

import { spawnSync } from 'node:child_process';
import { closeSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { hashPassword, passwordBuffer } from '../auth/password.js';
import { openDatabase, withTransaction } from '../storage/database.js';
import { UsersRepository } from '../storage/users-repository.js';
import { text } from '../validation/schema.js';
import { offlineDatabasePath, OFFLINE_LOCK_FD } from './offline-database.js';

const INTERRUPTS = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT', 'SIGTSTP'] as const;

/**
 * @brief Đọc hoặc đổi thuộc tính terminal bằng stty trên stdin đang mở.
 * @param args Tùy chọn stty cố định hoặc chuỗi trạng thái do stty -g trả về.
 * @returns Trạng thái terminal nếu gọi với -g; ném lỗi nếu stty thất bại.
 */
function terminalSettings(...args: string[]): string {
  const result = spawnSync('stty', args, { stdio: ['inherit', 'pipe', 'ignore'], encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error('Terminal settings unavailable');
  }
  return result.stdout.trim();
}

/**
 * @brief Tạo ADMIN qua terminal khi launcher giữ khóa DB, chỉ báo thành công sau commit.
 * @param configPath File cấu hình tuyệt đối do launcher truyền.
 * @note Không nhận mật khẩu qua argv/env; khôi phục tty cả khi bỏ nhập hoặc bị ngắt.
 */
export async function runCreateAdmin(configPath: string): Promise<void> {
  let ownsLock = false;
  let password: Buffer | undefined;
  const stop = new AbortController();
  const interrupt = () => stop.abort();
  for (const signal of INTERRUPTS) {
    process.on(signal, interrupt);
  }
  try {
    const path = offlineDatabasePath(configPath);
    ownsLock = true;
    if (!process.stdin.isTTY) {
      process.stderr.write('Admin creation failed: interactive terminal required\n');
      process.exitCode = 1;
      return;
    }
    using db = openDatabase(path);
    const users = new UsersRepository(db);
    const input = createInterface({ input: process.stdin, terminal: false, crlfDelay: Infinity });
    const lines = input[Symbol.asyncIterator]();
    const closeInput = () => input.close();
    stop.signal.addEventListener('abort', closeInput, { once: true });
    let username: string;
    let usernameKey: string;
    try {
      stop.signal.throwIfAborted();
      process.stderr.write('Username: ');
      username = text((await lines.next()).value, 'username', 3, 32);
      if (!/^[A-Za-z0-9_]+$/.test(username)) {
        throw new Error('Invalid username');
      }
      usernameKey = username.toLowerCase();
      if (users.findByUsername(usernameKey) !== null) {
        process.stderr.write('Username already exists\n');
        process.exitCode = 1;
        return;
      }

      const settings = terminalSettings('-g');
      try {
        terminalSettings('-echo');
        process.stderr.write('Password: ');
        password = passwordBuffer((await lines.next()).value);
      } finally {
        terminalSettings(settings);
        process.stderr.write('\n');
      }
    } finally {
      stop.signal.removeEventListener('abort', closeInput);
      input.close();
    }

    let passwordHash: string;
    try {
      stop.signal.throwIfAborted();
      passwordHash = await hashPassword(password);
    } finally {
      password.fill(0);
      password = undefined;
    }
    stop.signal.throwIfAborted();
    const result = withTransaction(db, () => {
      if (users.findByUsername(usernameKey) !== null) {
        return { ok: false, error: { code: 'USERNAME_TAKEN', effect: 'NONE' } };
      }
      users.create({ username_key: usernameKey, display_name: username, role: 'ADMIN',
        password_hash: passwordHash, created_at: Date.now() });
      return { ok: true, value: null };
    });
    if (!result.ok) {
      if (result.error.code === 'USERNAME_TAKEN') {
        process.stderr.write('Username already exists\n');
        process.exitCode = 1;
        return;
      }
      throw new Error('Admin transaction failed');
    }
    process.stdout.write(`Created admin: ${usernameKey}\n`);
  } catch {
    if (stop.signal.aborted) {
      process.stderr.write('Admin creation interrupted\n');
    } else {
      process.stderr.write('Admin creation failed: check launcher, input or database\n');
    }
    process.exitCode = 1;
  } finally {
    password?.fill(0);
    for (const signal of INTERRUPTS) {
      process.off(signal, interrupt);
    }
    if (ownsLock) {
      closeSync(OFFLINE_LOCK_FD);
    }
  }
}
