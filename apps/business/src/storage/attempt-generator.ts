/** @file Chọn ngẫu nhiên theo độ khó và chép snapshot đề trong transaction của phòng hoặc bài luyện tập. */

import { randomInt } from 'node:crypto';
import type { TransactionResult } from './database.js';
import { bindId, prepareWrite, requireTransaction, type DbId, type RoomConfig, type Tx } from './storage-types.js';

type Difficulty = 'EASY' | 'MEDIUM' | 'HARD';

export interface PreparedAttempt {
  attempt_id: DbId;
  user_id: DbId;
}

export class AttemptGenerator {
  private readonly selectCandidates;
  private readonly insertAttempt;
  private readonly insertItem;

  /**
   * @brief Chuẩn bị các câu SQL sinh đề trên kết nối của dispatcher.
   * @param db Kết nối đã migrate, sống lâu hơn generator và do caller quản lý.
   */
  constructor(private readonly db: Tx) {
    this.selectCandidates = db.prepare(`SELECT q.id, q.difficulty
      FROM questions AS q JOIN topics AS t ON t.id = q.topic_id
      WHERE q.active = 1 AND t.active = 1 AND (? IS NULL OR q.topic_id = ?)`);
    this.selectCandidates.setReadBigInts(true);
    // Schema buộc có mốc giờ ngay khi INSERT. Caller thay mốc tạm trước COMMIT.
    this.insertAttempt = prepareWrite(db, `INSERT INTO attempts
      (room_id, user_id, kind, topic_id, easy_count, medium_count, hard_count, duration_seconds,
        total_count, started_at, deadline_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ? * 1000)`);
    // SQLite chép thẳng nội dung và key sang snapshot, không đưa chúng qua JS.
    this.insertItem = prepareWrite(db, `INSERT INTO attempt_items
      (attempt_id, position, source_question_id, source_version, topic_id, topic_name_snapshot,
        difficulty, prompt_snapshot, option_a_snapshot, option_b_snapshot, option_c_snapshot,
        option_d_snapshot, correct_option_snapshot)
      SELECT ?, ?, q.id, q.version, q.topic_id, t.name, q.difficulty, q.prompt,
        q.option_a, q.option_b, q.option_c, q.option_d, q.correct_option
      FROM questions AS q JOIN topics AS t ON t.id = q.topic_id WHERE q.id = ?`);
  }

  /**
   * @brief Sinh và lưu đề riêng cho cả roster trong transaction đang mở.
   * @param roomId ID phòng đã được caller kiểm tra quyền và trạng thái.
   * @param roster ID các thành viên đã chốt, gồm cả chủ phòng và người offline.
   * @param config Cấu hình đã validate; topic_id null chọn từ mọi chủ đề active.
   * @returns Cặp ID nội bộ của từng bài hoặc INSUFFICIENT_QUESTIONS kèm số câu khả dụng.
   * @note Dùng trong withTransaction. Lỗi SQL đi lên wrapper để rollback cả lượt.
   * Caller phải cập nhật started_at/deadline_at chung cho phòng và các bài trước commit.
   */
  prepareRoomAttempts(roomId: DbId, roster: readonly DbId[], config: RoomConfig): TransactionResult<PreparedAttempt[]> {
    return this.prepare(bindId(roomId), roster, config);
  }

  /**
   * @brief Sinh một snapshot PRACTICE trong transaction của caller, không tạo phòng.
   * @param userId Chính chủ bài luyện tập.
   * @param config Cấu hình đã validate.
   * @returns ID bài đã lưu hoặc lỗi thiếu câu hỏi.
   */
  preparePractice(userId: DbId, config: RoomConfig): TransactionResult<PreparedAttempt> {
    const result = this.prepare(null, [userId], config);
    if (!result.ok) {
      return result;
    }
    return { ok: true, value: result.value[0] };
  }

  /** @brief Dùng chung chọn và chép snapshot cho phòng thi và luyện tập. */
  private prepare(room: bigint | null, roster: readonly DbId[], config: RoomConfig): TransactionResult<PreparedAttempt[]> {
    requireTransaction(this.db);
    let kind = 'EXAM';
    if (room === null) {
      kind = 'PRACTICE';
    }
    let topic: bigint | null = null;
    if (config.topic_id !== null) {
      topic = bindId(config.topic_id);
    }
    // Bước 1: Gom ID theo độ khó và báo thiếu trước khi chèn bài đầu tiên.
    const candidates: Record<Difficulty, bigint[]> = { EASY: [], MEDIUM: [], HARD: [] };
    for (const row of this.selectCandidates.iterate(topic, topic)) {
      candidates[row.difficulty as Difficulty].push(row.id as bigint);
    }
    const available = { easy: candidates.EASY.length, medium: candidates.MEDIUM.length, hard: candidates.HARD.length };
    const { easy_count, medium_count, hard_count, duration_seconds } = config;
    if (available.easy < easy_count || available.medium < medium_count || available.hard < hard_count) {
      return { ok: false, error: { code: 'INSUFFICIENT_QUESTIONS', effect: 'NONE', details: { available } } };
    }

    const groups = [
      { ids: candidates.EASY, count: easy_count },
      { ids: candidates.MEDIUM, count: medium_count },
      { ids: candidates.HARD, count: hard_count },
    ];
    const total = easy_count + medium_count + hard_count;
    const prepared: PreparedAttempt[] = [];
    // Bước 2: Mỗi người có một attempt và thứ tự câu riêng. Câu được chép vào
    // snapshot để việc sửa kho về sau không đổi đề hoặc đáp án dùng để chấm.
    for (const userId of roster) {
      const { lastInsertRowid: attemptId } = this.insertAttempt.run(
        room, bindId(userId), kind, topic, easy_count, medium_count, hard_count, duration_seconds, total, duration_seconds,
      );
      let position = 1;
      for (const { ids, count } of groups) {
        // Fisher–Yates một phần: mỗi lượt chọn một ID trong đoạn chưa dùng.
        // Sau mỗi đề, mảng vẫn đủ ID; đề tiếp theo lấy mẫu lại từ toàn bộ mảng.
        for (let index = 0; index < count; index++) {
          const selected = randomInt(index, ids.length);
          const id = ids[selected];
          ids[selected] = ids[index];
          ids[index] = id;
          this.insertItem.run(attemptId, position, id);
          position++;
        }
      }
      prepared.push({ attempt_id: String(attemptId), user_id: userId });
    }
    return { ok: true, value: prepared };
  }
}
