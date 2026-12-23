/** @file Tạo bộ người dùng và ngân hàng câu hỏi thử theo hồ sơ F/S/E, trên DB mới. */

import { closeSync, existsSync, openSync } from 'node:fs';
import { hashPassword, passwordBuffer } from '../auth/password.js';
import { openDatabase, withTransaction } from '../storage/database.js';
import { DIFFICULTIES, OPTIONS, QuestionsRepository } from '../storage/questions-repository.js';
import { prepareWrite } from '../storage/storage-types.js';
import { UsersRepository, type NewUser } from '../storage/users-repository.js';
import { enumeration } from '../validation/schema.js';
import { offlineDatabasePath, OFFLINE_LOCK_FD } from './offline-database.js';

const PROFILES = ['F', 'S', 'M', 'E'] as const;
type Profile = (typeof PROFILES)[number];
const SEED_VERSION = 1;
const COUNTS: Record<Profile, readonly number[]> = { F: [4, 5, 3], S: [40, 40, 40], M: [100, 100, 100], E: [1, 0, 0] };
const LOAD_TOPICS = ['TCP và framing', 'Cầu nối tiến trình', 'Lưu trữ SQLite'];
const TOPICS: Record<Profile, readonly string[]> = {
  F: ['TCP và framing'], S: LOAD_TOPICS, M: LOAD_TOPICS,
  E: ['Kho thiếu câu', 'Chủ đề đã ngừng'],
};
const LOAD_CONTEXT = `

Tình huống mô phỏng trên mạng LAN. Một phòng thi nhận dữ liệu qua các kết nối riêng. Bộ thu đọc từng khối theo thứ tự rồi ghép chúng vào bộ đệm của đúng kết nối. Một lần đọc có thể ngắn hơn độ dài yêu cầu. Khi số byte chưa đạt độ dài đã biết, bộ thu giữ phần hiện tại và chờ dữ liệu đến tiếp.

Đơn vị trong tình huống là byte, không phải số ký tự hiển thị. Dữ liệu của một kết nối khác không được cộng vào. Giả sử hai khối thuộc cùng một thông điệp, không chồng lấn, không thất lạc và không gồm phần header. Bỏ qua mọi thông điệp tiếp theo. Chỉ tính số byte nội dung nhận được sau khi hai khối đã đến đủ.`;

/**
 * @brief Đọc hai mật khẩu test từ stdin chuyển hướng, giới hạn theo schema password.
 * @returns Buffer mật khẩu admin và user; caller xóa sau khi hash.
 */
async function readPasswords(): Promise<[Buffer, Buffer]> {
  if (process.stdin.isTTY) {
    throw new Error('Seed passwords require redirected stdin');
  }
  const input = Buffer.alloc(2 * (128 + 1));
  let length = 0;
  try {
    for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
      try {
        if (length + chunk.length > input.length) {
          throw new Error('Seed passwords exceed input size');
        }
        length += chunk.copy(input, length);
      } finally {
        chunk.fill(0);
      }
    }
    const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(input.subarray(0, length));
    const lines = raw.replace(/\n$/, '').split('\n');
    if (lines.length !== 2 || lines[0] === lines[1]) {
      throw new Error('Expected distinct admin and user passwords');
    }
    const admin = passwordBuffer(lines[0]);
    try {
      return [admin, passwordBuffer(lines[1])];
    } catch (error) {
      admin.fill(0);
      throw error;
    }
  } finally {
    input.fill(0);
  }
}

/**
 * @brief Hash tuần tự để không nhân bộ nhớ scrypt theo số tài khoản tải.
 * @param profile Bộ seed đã validate.
 * @param passwords Hai buffer mượn cho ADMIN và USER; mỗi tài khoản dùng salt riêng.
 * @returns Tài khoản fixture theo thứ tự tạo ID ổn định.
 */
async function buildUsers(profile: Profile, passwords: [Buffer, Buffer]): Promise<NewUser[]> {
  const users: NewUser[] = [{ username_key: 'seed_admin', display_name: 'Seed Admin', role: 'ADMIN',
    password_hash: await hashPassword(passwords[0]), created_at: 0 }];
  let count = 2;
  if (profile === 'S' || profile === 'M') {
    count = 50;
  }
  for (let index = 1; index <= count; index++) {
    const number = String(index).padStart(2, '0');
    users.push({ username_key: `seed_user_${number}`, display_name: `Seed User ${number}`, role: 'USER',
      password_hash: await hashPassword(passwords[1]), created_at: 0 });
  }
  return users;
}

/**
 * @brief Ghi toàn bộ tài khoản, chủ đề và câu hỏi v1 vào DB fixture mới.
 * @param databasePath Đường DB test mới đã được launcher khóa.
 * @param profile Bộ dữ liệu xác định số lượng và trạng thái câu hỏi.
 * @param users Tài khoản đã hash xong ngoài transaction.
 */
function writeFixture(databasePath: string, profile: Profile, users: NewUser[]): void {
  // wx không theo symlink và từ chối mọi file đã có, kể cả DB trống.
  closeSync(openSync(databasePath, 'wx', 0o600));
  using db = openDatabase(databasePath);
  const userRepo = new UsersRepository(db);
  const questions = new QuestionsRepository(db);
  const insertTopic = prepareWrite(db, `INSERT INTO topics (name, name_key, active, created_at, updated_at)
    VALUES (?, ?, ?, 0, 0)`);
  const result = withTransaction(db, () => {
    const adminId = userRepo.create(users[0]);
    for (const user of users.slice(1)) {
      userRepo.create(user);
    }
    let questionNumber = 0;
    for (const [index, topic] of TOPICS[profile].entries()) {
      const topicActive = profile !== 'E' || index === 0;
      const topicId = String(insertTopic.run(topic, topic, Number(topicActive)).lastInsertRowid);
      for (const [difficultyIndex, difficulty] of DIFFICULTIES.entries()) {
        let count = COUNTS[profile][difficultyIndex];
        if (profile === 'E' && index === 0 && difficultyIndex === 0) {
          count = 2;
        }
        for (let item = 0; item < count; item++) {
          questionNumber++;
          const left = 32 + questionNumber;
          const right = 16 * (difficultyIndex + 1);
          const correct = OPTIONS[(questionNumber - 1) % OPTIONS.length];
          const total = left + right;
          const choices = [total + 1, total + 2, total + 3, total + 4].map(String);
          choices[(questionNumber - 1) % OPTIONS.length] = String(total);
          let prompt = `${topic} ${questionNumber}. Nhận hai khối ${left} và ${right} byte. Tổng cộng bao nhiêu byte?`;
          if (profile === 'S') {
            prompt += LOAD_CONTEXT;
          } else if (profile === 'M') {
            // Lấp bằng ASCII để chạm đúng giới hạn byte dù tiêu đề có dấu tiếng Việt.
            prompt += ' ' + 'x'.repeat(4095 - Buffer.byteLength(prompt));
            for (const [choiceIndex, choice] of choices.entries()) {
              choices[choiceIndex] = choice.padEnd(1024, '.');
            }
          }
          questions.save({ topic_id: topicId, difficulty, prompt, correct_option: correct,
            options: { A: choices[0], B: choices[1], C: choices[2], D: choices[3] },
            active: profile !== 'E' || index !== 0 || item === 0 }, adminId, 0, null);
        }
      }
    }
    return { ok: true, value: questionNumber };
  });
  if (!result.ok) {
    throw new Error('Seed transaction failed');
  }
  process.stdout.write(`Seed ${profile} v${SEED_VERSION}: ${users.length} accounts, ${result.value} questions\n`);
}

/**
 * @brief Chạy seed offline trên DB mới, giữ khóa kế thừa cho đến khi ghi xong.
 * @param configPath Config tuyệt đối do launcher truyền.
 * @param requestedProfile Bộ F, S hoặc E do operator chọn.
 * @note Chỉ in trạng thái cố định khi lỗi, không in password, hash, config hay SQL gốc.
 */
export async function runSeed(configPath: string, requestedProfile: string): Promise<void> {
  let ownsLock = false;
  try {
    const profile = enumeration(requestedProfile, PROFILES, 'profile');
    const databasePath = offlineDatabasePath(configPath);
    ownsLock = true;
    if (existsSync(databasePath)) {
      process.stderr.write('Seed error: choose a new test database path\n');
      process.exitCode = 1;
      return;
    }
    const passwords = await readPasswords();
    let users: NewUser[];
    try {
      users = await buildUsers(profile, passwords);
    } finally {
      passwords[0].fill(0);
      passwords[1].fill(0);
    }
    writeFixture(databasePath, profile, users);
  } catch {
    process.stderr.write('Seed error: check launcher, test database path and two distinct passwords on stdin\n');
    process.exitCode = 1;
  } finally {
    if (ownsLock) {
      closeSync(OFFLINE_LOCK_FD);
    }
  }
}
