/** @file Gọi API chuẩn của Node để tạo và xác minh dữ liệu mật khẩu lưu trong SQLite. */

import { randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import { promisify } from 'node:util';
import { decodeJsonObject } from '../validation/strict-json.js';
import { exactKeys, text } from '../validation/schema.js';

export const SCRYPT_PROFILE = Object.freeze({
  algorithm: 'scrypt', version: 1, N: 65536, r: 8, p: 1,
  salt_bytes: 16, key_bytes: 32, maxmem: 96 * 1024 * 1024,
});
// Chọn overload nhận options để TypeScript giữ chữ ký bốn tham số của scrypt.
const deriveKey = promisify<Buffer, Buffer, number, ScryptOptions, Buffer>(scrypt);
const MAX_ENCODED_HASH_BYTES = 1024;

/** @brief Kiểm password theo 03 §3 rồi tạo buffer riêng; caller xóa sau lần dùng cuối. */
export function passwordBuffer(value: unknown): Buffer {
  return Buffer.from(text(value, 'password', 8, 128), 'utf8');
}

/**
 * @brief Tạo hash v1 bằng API scrypt async; không ghi DB hoặc tạo phiên.
 * @param password Buffer đã validate, mượn tới khi Promise kết thúc; caller sở hữu và xóa.
 * @returns Chuỗi JSON chứa profile cố định, salt và key hex để lưu trong password_hash.
 */
export async function hashPassword(password: Buffer): Promise<string> {
  const salt = randomBytes(SCRYPT_PROFILE.salt_bytes);
  let key: Buffer | undefined;
  try {
    key = await deriveKey(password, salt, SCRYPT_PROFILE.key_bytes, SCRYPT_PROFILE);
    return JSON.stringify({ ...SCRYPT_PROFILE, salt: salt.toString('hex'), key: key.toString('hex') });
  } finally {
    salt.fill(0);
    key?.fill(0);
  }
}

/** @brief Đọc hash nội bộ; chỉ nhận profile v1 để dữ liệu lưu không tự tăng chi phí scrypt. */
function readPasswordHash(encoded: string): { salt: Buffer; key: Buffer } {
  try {
    if (Buffer.byteLength(encoded, 'utf8') > MAX_ENCODED_HASH_BYTES) {
      throw new Error('length');
    }
    const row = exactKeys(decodeJsonObject(Buffer.from(encoded, 'utf8'), { bytes: MAX_ENCODED_HASH_BYTES, depth: 1 }),
      [...Object.keys(SCRYPT_PROFILE), 'salt', 'key']);
    for (const [name, expected] of Object.entries(SCRYPT_PROFILE)) {
      if (row[name] !== expected) {
        throw new Error('profile');
      }
    }
    const saltLength = SCRYPT_PROFILE.salt_bytes * 2;
    const keyLength = SCRYPT_PROFILE.key_bytes * 2;
    const salt = text(row.salt, 'salt', saltLength, saltLength);
    const key = text(row.key, 'key', keyLength, keyLength);
    if (!/^[0-9a-f]+$/.test(salt) || !/^[0-9a-f]+$/.test(key)) {
      throw new Error('hex');
    }
    return { salt: Buffer.from(salt, 'hex'), key: Buffer.from(key, 'hex') };
  } catch {
    // Không đưa nội dung hash hoặc lỗi parser vào diagnostic/log của caller.
    throw new Error('Unsupported or invalid password hash');
  }
}

/**
 * @brief Verify bằng profile đã kiểm và timingSafeEqual với hai key cùng 32 byte.
 * @param password Buffer đã validate, mượn tới khi Promise kết thúc; caller xóa sau đó.
 * @param encoded Hash nội bộ từ DB, không là DTO được gửi xuống client.
 * @returns true khi khớp; hash lưu sai hoặc scrypt lỗi làm Promise reject.
 */
export async function verifyPassword(password: Buffer, encoded: string): Promise<boolean> {
  const stored = readPasswordHash(encoded);
  let actual: Buffer | undefined;
  try {
    actual = await deriveKey(password, stored.salt, SCRYPT_PROFILE.key_bytes, SCRYPT_PROFILE);
    return timingSafeEqual(actual, stored.key);
  } finally {
    stored.salt.fill(0);
    stored.key.fill(0);
    actual?.fill(0);
  }
}
