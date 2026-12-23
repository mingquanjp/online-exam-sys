/** @file Chốt bài và tính điểm từ snapshot; caller điều phối transaction và thời điểm công bố. */

import type { TransactionResult } from '../storage/database.js';
import { RoomMembersRepository } from '../storage/room-members-repository.js';
import { RoomsRepository } from '../storage/rooms-repository.js';
import { bindId, prepareWrite, requireTransaction, type DbId, type Tx } from '../storage/storage-types.js';
import { UserActivityRepository } from '../storage/user-activity-repository.js';
import { makeScore, type Score } from './score.js';

const REASONS = { SUBMIT: 'EARLY_SUBMIT', DEADLINE: 'TIME_EXPIRED', HOST_END: 'HOST_END' } as const;
type Cause = keyof typeof REASONS;
type Reason = (typeof REASONS)[Cause];

type AttemptRow = {
  user_id: DbId;
  room_id: DbId | null;
  total_count: number;
} & (
  | { state: 'OPEN'; finalized_at: null; finalize_reason: null; correct_count: null }
  | { state: 'FINALIZED'; finalized_at: number; finalize_reason: Reason; correct_count: number }
);

export type FinalizedAttempt = {
  attempt_id: DbId;
  state: 'FINALIZED';
  finalized_at: number;
  finalize_reason: Reason;
};

interface Outcome extends FinalizedAttempt {
  score: Score;
}

/**
 * @brief Dựng kết quả nội bộ từ số câu đúng, làm tròn half-up theo thang 10.
 * @param attemptId ID bài đã chốt.
 * @param at UTC ms lúc chốt.
 * @param reason Lý do đã ghi trong DB.
 * @param correct Số câu đúng.
 * @param total Tổng số câu, luôn dương theo schema.
 * @returns Outcome nội bộ có điểm, caller tự kiểm quyền công bố.
 */
function outcome(attemptId: DbId, at: number, reason: Reason, correct: number, total: number): Outcome {
  return { attempt_id: attemptId, state: 'FINALIZED', finalized_at: at, finalize_reason: reason,
    score: makeScore(correct, total) };
}

/** Ghi điểm và trạng thái chốt vào DB; room hoặc submit quyết định scope transaction. */
export class AttemptFinalizer {
  private readonly byId;
  private readonly roomAttempts;
  private readonly scoreSnapshot;
  private readonly markFinalized;
  private readonly rooms;
  private readonly members;
  private readonly activity;

  /**
   * @brief Chuẩn bị SQL chấm snapshot và dùng lại các repository quản lý phòng, roster, reservation.
   * @param db Kết nối đã migrate do dispatcher quản lý.
   */
  constructor(private readonly db: Tx) {
    this.rooms = new RoomsRepository(db);
    this.members = new RoomMembersRepository(db);
    this.activity = new UserActivityRepository(db);
    this.byId = db.prepare(`SELECT CAST(user_id AS TEXT) AS user_id, CAST(room_id AS TEXT) AS room_id,
      state, total_count, finalized_at, finalize_reason, correct_count FROM attempts WHERE id = ?`);
    this.roomAttempts = db.prepare('SELECT CAST(id AS TEXT) AS attempt_id, state FROM attempts WHERE room_id = ? ORDER BY id');
    this.scoreSnapshot = db.prepare(`SELECT count(*) AS total,
      count(*) FILTER (WHERE a.selected_option = i.correct_option_snapshot) AS correct
      FROM attempt_items AS i LEFT JOIN answers AS a ON a.attempt_id = i.attempt_id AND a.position = i.position
      WHERE i.attempt_id = ?`);
    this.markFinalized = prepareWrite(db, `UPDATE attempts SET state = 'FINALIZED', finalized_at = ?,
      finalize_reason = ?, correct_count = ? WHERE id = ? AND state = 'OPEN'`);
  }

  /**
   * @brief Đọc trạng thái nội bộ cho submit hoặc handler timer; không dùng trực tiếp làm DTO.
   * @param attemptId ID bài chuẩn thập phân.
   * @returns Hàng nội bộ hoặc null nếu không có bài.
   */
  findAttempt(attemptId: DbId): AttemptRow | null {
    return (this.byId.get(bindId(attemptId)) as unknown as AttemptRow | undefined) ?? null;
  }

  /**
   * @brief Chốt bài đúng một lần, tính số đúng từ snapshot và các lựa chọn đã lưu.
   * @param attemptId ID bài đã được caller kiểm quyền và điều kiện chốt.
   * @param cause Nguồn yêu cầu từ submit, timer hoặc chủ phòng.
   * @param now UTC ms do caller cấp cho mốc chốt.
   * @returns Kết quả nội bộ đã có hoặc vừa chốt; NOT_FOUND nếu không có bài.
   * @note Caller sở hữu transaction và hủy timer/phát sự kiện sau commit khi phù hợp.
   */
  finalizeAttempt(attemptId: DbId, cause: Cause, now: number): TransactionResult<Outcome> {
    requireTransaction(this.db);
    const attempt = this.findAttempt(attemptId);
    if (attempt === null) {
      return { ok: false, error: { code: 'NOT_FOUND', effect: 'NONE' } };
    }
    if (attempt.state === 'FINALIZED') {
      return { ok: true, value: outcome(attemptId, attempt.finalized_at, attempt.finalize_reason,
        attempt.correct_count, attempt.total_count) };
    }
    const attemptKey = bindId(attemptId);
    const scored = this.scoreSnapshot.get(attemptKey)!;
    if (scored.total !== attempt.total_count) {
      throw new Error('Attempt snapshot does not match its question count');
    }

    // LEFT JOIN giữ câu bỏ trống trong tổng, nhưng không tính vào số câu đúng.
    const correct = scored.correct as number;
    const reason = REASONS[cause];
    if (this.markFinalized.run(now, reason, correct, attemptKey).changes !== 1n) {
      throw new Error('Attempt state changed inside the write transaction');
    }
    if (attempt.room_id === null) {
      this.activity.release(attempt.user_id, { kind: 'PRACTICE', id: attemptId });
    }
    return { ok: true, value: outcome(attemptId, now, reason, correct, attempt.total_count) };
  }

  /**
   * @brief Chốt cả roster rồi chuyển phòng sang ENDED và giải phóng các chỗ giữ của phòng.
   * @param roomId ID phòng đã được caller kiểm quyền hoặc điều kiện timer.
   * @param cause Deadline hoặc lệnh kết thúc từ chủ phòng.
   * @param now UTC ms chung cho các bài còn mở và mốc kết thúc phòng.
   * @returns Kết quả nội bộ của roster, giữ nguyên bài đã chốt trước đó.
   * @note Caller commit toàn bộ trước khi hủy lịch hoặc công bố kết quả.
   */
  finalizeRoom(roomId: DbId, cause: Exclude<Cause, 'SUBMIT'>, now: number): TransactionResult<Outcome[]> {
    requireTransaction(this.db);
    const room = this.rooms.findById(roomId);
    if (room === null) {
      return { ok: false, error: { code: 'NOT_FOUND', effect: 'NONE' } };
    }
    if (room.state !== 'RUNNING' && room.state !== 'ENDED') {
      return { ok: false, error: { code: 'ROOM_NOT_RUNNING', effect: 'NONE' } };
    }
    const roster = this.members.list(roomId);
    const attempts = this.roomAttempts.all(bindId(roomId));
    if (roster.length === 0 || attempts.length !== roster.length) {
      throw new Error('Room attempts do not match its roster');
    }

    const results: Outcome[] = [];
    for (const row of attempts) {
      if (room.state === 'ENDED' && row.state !== 'FINALIZED') {
        throw new Error('An ended room contains an open attempt');
      }
      const result = this.finalizeAttempt(row.attempt_id as DbId, cause, now);
      if (!result.ok) {
        return result;
      }
      results.push(result.value);
    }
    if (room.state === 'RUNNING') {
      if (!this.rooms.end(roomId, now)) {
        throw new Error('Room state changed inside the write transaction');
      }
      for (const { user_id } of roster) {
        this.activity.release(user_id, { kind: 'ROOM', id: roomId });
      }
    }
    return { ok: true, value: results };
  }
}
