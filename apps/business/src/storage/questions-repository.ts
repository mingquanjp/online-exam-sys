/** @file Chứa câu SQL đọc và cập nhật câu hỏi, gồm version và trạng thái sử dụng. */

import { bindId, prepareWrite, requireTransaction, type DbId, type DbReadContext } from './storage-types.js';
import { DIFFICULTIES, type adminQuestionListBody } from '../validation/question-reads.js';
import { OPTIONS } from '../validation/admin-bank.js';

export { DIFFICULTIES, OPTIONS };
type Difficulty = (typeof DIFFICULTIES)[number];
type Option = (typeof OPTIONS)[number];

export type QuestionDraft = {
  topic_id: DbId;
  difficulty: Difficulty;
  prompt: string;
  options: Record<Option, string>;
  correct_option: Option;
  active: boolean;
};

export type Question = QuestionDraft & { question_id: DbId; version: number };

export type QuestionFilters = ReturnType<typeof adminQuestionListBody>;

export class QuestionsRepository {
  private readonly selectPage;
  private readonly selectTopic;
  private readonly selectVersion;
  private readonly insertQuestion;
  private readonly updateQuestion;

  /**
   * @brief Chuẩn bị SQL cho danh sách admin và thay toàn bộ bản câu hỏi.
   * @param db Kết nối đã migrate, do dispatcher sở hữu.
   */
  constructor(private readonly db: DbReadContext) {
    this.selectPage = db.prepare(`SELECT CAST(id AS TEXT) AS question_id, CAST(topic_id AS TEXT) AS topic_id,
      difficulty, prompt, option_a, option_b, option_c, option_d, correct_option, active, version
      FROM questions WHERE id > ? AND (? IS NULL OR topic_id = ?)
        AND (? IS NULL OR difficulty = ?) AND (? IS NULL OR active = ?)
      ORDER BY id LIMIT ?`);
    this.selectTopic = db.prepare('SELECT active FROM topics WHERE id = ?');
    this.selectVersion = db.prepare('SELECT version FROM questions WHERE id = ?');
    this.insertQuestion = prepareWrite(db, `INSERT INTO questions
      (topic_id, difficulty, prompt, option_a, option_b, option_c, option_d, correct_option, active, updated_by, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    this.updateQuestion = prepareWrite(db, `UPDATE questions SET topic_id = ?, difficulty = ?, prompt = ?,
      option_a = ?, option_b = ?, option_c = ?, option_d = ?, correct_option = ?, active = ?, updated_by = ?,
      updated_at = ?, version = version + 1 WHERE id = ? AND version = ?`);
  }

  /**
   * @brief Đọc theo ID số tăng dần, tối đa limit + 1 để phát hiện trang kế tiếp.
   * @param filters Bộ lọc đã validate; null bỏ lọc hoặc bắt đầu từ đầu kho.
   * @returns DTO có đáp án đúng; caller phải kiểm quyền ADMIN trước khi đọc.
   */
  list(filters: QuestionFilters): Question[] {
    let cursor = 0n;
    if (filters.after_id !== null) {
      cursor = bindId(filters.after_id);
    }
    let topic: bigint | null = null;
    if (filters.topic_id !== null) {
      topic = bindId(filters.topic_id);
    }
    const { difficulty } = filters;
    let active: number | null = null;
    if (filters.active !== null) {
      active = Number(filters.active);
    }
    return this.selectPage.all(cursor, topic, topic, difficulty, difficulty, active, active, filters.limit + 1)
      .map((row) => ({
        question_id: row.question_id as DbId, topic_id: row.topic_id as DbId,
        difficulty: row.difficulty as Difficulty, prompt: row.prompt as string,
        options: { A: row.option_a as string, B: row.option_b as string,
          C: row.option_c as string, D: row.option_d as string },
        correct_option: row.correct_option as Option, active: row.active === 1, version: row.version as number,
      }));
  }

  /**
   * @brief Tra trạng thái chủ đề để kiểm trước khi ghi câu hỏi.
   * @param topicId ID chủ đề chuẩn thập phân.
   * @returns true nếu active, false nếu đã ngừng, null nếu không tồn tại.
   */
  topicActive(topicId: DbId): boolean | null {
    const row = this.selectTopic.get(bindId(topicId));
    if (row === undefined) {
      return null;
    }
    return row.active === 1;
  }

  /**
   * @brief Đọc version hiện hành để phân loại xung đột trong transaction ghi.
   * @param questionId ID câu hỏi chuẩn thập phân.
   * @returns Version hoặc null nếu câu không tồn tại.
   */
  version(questionId: DbId): number | null {
    return (this.selectVersion.get(bindId(questionId))?.version as number | undefined) ?? null;
  }

  /**
   * @brief Tạo câu version 1 hoặc thay toàn bộ câu khi version vẫn khớp.
   * @param draft Nội dung đã validate và đã kiểm chủ đề.
   * @param adminId Quản trị viên hiện hành, dùng cho updated_by.
   * @param now UTC ms do caller cấp.
   * @param change ID/version cần so khi sửa, null khi tạo.
   * @returns ID câu đã ghi; lỗi SQL hoặc bất nhất version được ném để caller rollback.
   */
  save(draft: QuestionDraft, adminId: DbId, now: number,
    change: { question_id: DbId; expected_version: number } | null): DbId {
    requireTransaction(this.db);
    const { A, B, C, D } = draft.options;
    const values = [bindId(draft.topic_id), draft.difficulty, draft.prompt, A, B, C, D,
      draft.correct_option, Number(draft.active), bindId(adminId), now];
    if (change === null) {
      return String(this.insertQuestion.run(...values).lastInsertRowid);
    }
    const result = this.updateQuestion.run(...values, bindId(change.question_id), change.expected_version);
    if (result.changes !== 1n) {
      throw new Error('Question version changed inside the write transaction');
    }
    return change.question_id;
  }
}
