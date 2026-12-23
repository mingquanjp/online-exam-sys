/** @file Khai báo mức độ khó và kiểm bộ lọc khi đọc danh sách câu hỏi. */

import { boolean, enumeration, exactKeys, nullableId, optionalInteger } from './schema.js';

export const DIFFICULTIES = ['EASY', 'MEDIUM', 'HARD'] as const;

export { idPageBody as catalogListBody } from './paging.js';

/**
 * @brief Kiểm các bộ lọc nullable và cursor của danh sách câu hỏi quản trị.
 * @param body Body admin.question.list từ renderer hoặc TCP.
 * @return Bộ lọc và limit đã áp mặc định 20.
 */
export function adminQuestionListBody(body: unknown) {
  const row = exactKeys(body, ['topic_id', 'difficulty', 'active', 'after_id'], ['limit']);
  let difficulty: (typeof DIFFICULTIES)[number] | null = null;
  if (row.difficulty !== null) {
    difficulty = enumeration(row.difficulty, DIFFICULTIES, 'difficulty');
  }
  let active: boolean | null = null;
  if (row.active !== null) {
    active = boolean(row.active, 'active');
  }
  return { topic_id: nullableId(row.topic_id, 'topic_id'), difficulty, active,
    after_id: nullableId(row.after_id, 'after_id'), limit: optionalInteger(row, 'limit', 20, 1, 20) };
}
