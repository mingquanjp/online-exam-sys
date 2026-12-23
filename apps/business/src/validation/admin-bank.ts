/** @file Chuẩn hóa body đọc/ghi chủ đề, câu hỏi trước khi gọi nghiệp vụ admin. */

import { DIFFICULTIES } from './question-reads.js';
import { boolean, enumeration, exactKeys, id, integer, nullableId, optionalInteger, text } from './schema.js';

export const OPTIONS = ['A', 'B', 'C', 'D'] as const;
export const MAX_VERSION = 2147483647;
export const BANK_WRITES = ['admin.topic.create', 'admin.topic.update', 'admin.question.create', 'admin.question.update'] as const;
export type BankWrite = (typeof BANK_WRITES)[number];

/** @brief Kiểm bộ lọc chủ đề dùng chung ở main và server. */
export function adminTopicListBody(body: unknown) {
  const row = exactKeys(body, ['active', 'after_id'], ['limit']);
  let active: boolean | null = null;
  if (row.active !== null) {
    active = boolean(row.active, 'active');
  }
  return { active, after_id: nullableId(row.after_id, 'after_id'), limit: optionalInteger(row, 'limit', 20, 1, 20) };
}

/** @brief Chuẩn hóa tên và kiểm ID/version/trạng thái chỉ khi sửa chủ đề. */
export function parseTopicWrite(body: unknown, update: boolean) {
  if (!update) {
    const row = exactKeys(body, ['name']);
    return { name: text(row.name, 'name', 1, 100, { trim: true }), change: null };
  }
  const row = exactKeys(body, ['topic_id', 'expected_version', 'name', 'active']);
  return { name: text(row.name, 'name', 1, 100, { trim: true }),
    change: { topic_id: id(row.topic_id, 'topic_id'), active: boolean(row.active, 'active'),
      expected_version: integer(row.expected_version, 0, MAX_VERSION, 'expected_version') } };
}

/** @brief Kiểm nội dung câu và bốn phương án theo giới hạn byte của NET. */
export function questionDraft(row: Record<string, unknown>) {
  const options = exactKeys(row.options, OPTIONS, [], 'options');
  const rules = { allowLineTab: true };
  return { topic_id: id(row.topic_id, 'topic_id'), difficulty: enumeration(row.difficulty, DIFFICULTIES, 'difficulty'),
    prompt: text(row.prompt, 'prompt', 1, 4096, rules),
    options: { A: text(options.A, 'options.A', 1, 1024, rules), B: text(options.B, 'options.B', 1, 1024, rules),
      C: text(options.C, 'options.C', 1, 1024, rules), D: text(options.D, 'options.D', 1, 1024, rules) },
    correct_option: enumeration(row.correct_option, OPTIONS, 'correct_option'), active: boolean(row.active, 'active') };
}

/** @brief Kiểm body tạo hoặc thay toàn bộ câu hỏi với version mà Admin đã đọc. */
export function parseQuestionWrite(body: unknown, update: boolean) {
  const fields = ['topic_id', 'difficulty', 'prompt', 'options', 'correct_option', 'active'];
  if (update) {
    fields.push('question_id', 'expected_version');
  }
  const row = exactKeys(body, fields);
  const draft = questionDraft(row);
  if (update) {
    return { draft, change: { question_id: id(row.question_id, 'question_id'),
      expected_version: integer(row.expected_version, 0, MAX_VERSION, 'expected_version') } };
  }
  return { draft, change: null };
}
