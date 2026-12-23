/** @file Đọc cursor và giới hạn trang theo contract chung của API. */

import { exactKeys, id, integer, nullableId, optionalInteger } from './schema.js';

/**
 * @brief Kiểm bộ phân trang keyset theo ID, mặc định tối đa 20 hàng.
 * @param body Body từ renderer hoặc request TCP.
 * @returns Cursor nullable và limit đã áp mặc định.
 */
export function idPageBody(body: unknown) {
  const row = exactKeys(body, ['after_id'], ['limit']);
  return { after_id: nullableId(row.after_id, 'after_id'), limit: optionalInteger(row, 'limit', 20, 1, 20) };
}

/**
 * @brief Kiểm cursor và limit dùng chung cho đề và kết quả từng câu.
 * @param body Body chứa ID bài, vị trí cuối và limit tùy chọn.
 * @returns ID và vị trí hợp lệ, giữ limit vắng khi caller chưa gửi.
 */
export function attemptPageBody(body: unknown): { attempt_id: string; after_position: number; limit?: number } {
  const row = exactKeys(body, ['attempt_id', 'after_position'], ['limit']);
  const cursor = { attempt_id: id(row.attempt_id, 'attempt_id'),
    after_position: integer(row.after_position, 0, 100, 'after_position') };
  if (Object.hasOwn(row, 'limit')) {
    return { ...cursor, limit: integer(row.limit, 1, 5, 'limit') };
  }
  return cursor;
}
