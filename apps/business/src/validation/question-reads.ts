import { boolean, enumeration, exactKeys, nullableId, optionalInteger } from './schema.js';

export const DIFFICULTIES = ['EASY', 'MEDIUM', 'HARD'] as const;

/**
 * @brief Kiểm phân trang catalog ở cả Electron main và dispatcher.
 * @param body Body catalog.list từ renderer hoặc TCP.
 * @return Cursor nullable và limit đã áp mặc định.
 */
export function catalogListBody(body: unknown) {
  const row = exactKeys(body, ['after_id'], ['limit']);
  return { after_id: nullableId(row.after_id, 'after_id'), limit: optionalInteger(row, 'limit', 20, 1, 20) };
}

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
