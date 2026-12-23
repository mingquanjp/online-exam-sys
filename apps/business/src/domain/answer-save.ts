/** @file Lưu lựa chọn theo revision và ghi receipt trong cùng transaction SQLite. */

import { withTransaction, type TransactionResult } from '../storage/database.js';
import { OperationsRepository, type OperationReceipt } from '../storage/operations-repository.js';
import { bindId, prepareWrite, type ActivityRef, type DbId, type DbReadContext } from '../storage/storage-types.js';
import { enumeration, exactKeys, id, integer, ValidationError } from '../validation/schema.js';
import { admitBeforeDeadline, clockNow, type ClockNow } from './clock.js';
import type { DeadlineTimers } from './deadline-timers.js';
import { canonicalOperation } from './operation-fingerprint.js';

const TYPE = 'answer.save';
const MAX_REVISION = 2147483647;

type SavedAnswer = {
  attempt_id: DbId;
  position: number;
  selected_option: 'A' | 'B' | 'C' | 'D';
  revision: number;
  saved_at: number;
};

type AnswerReceipt = { body: SavedAnswer; replayed: boolean };

/**
 * @brief Kiểm body và giữ đúng các trường dùng để tạo fingerprint.
 * @param body Body answer.save đã giải mã từ request.
 * @returns Lựa chọn đã validate cùng vị trí câu, ID bài và revision kỳ vọng.
 */
function parseBody(body: unknown) {
  const row = exactKeys(body, ['attempt_id', 'position', 'selected_option', 'expected_revision']);
  return { attempt_id: id(row.attempt_id, 'attempt_id'), position: integer(row.position, 1, 100, 'position'),
    selected_option: enumeration(row.selected_option, ['A', 'B', 'C', 'D'] as const, 'selected_option'),
    expected_revision: integer(row.expected_revision, 0, MAX_REVISION, 'expected_revision') };
}

export class AnswerSave {
  private readonly operations: OperationsRepository;
  private readonly ownAttempt;
  private readonly attemptItem;
  private readonly answerRevision;
  private readonly upsertAnswer;

  /**
   * @brief Chuẩn bị SQL lưu lựa chọn theo revision trên kết nối dispatcher.
   * @param db Kết nối đã migrate do dispatcher sở hữu.
   * @param timers Lịch deadline monotonic đã đăng ký sau commit; module chỉ đọc.
   * @param canReadOtherReceipt Kiểm quyền tài nguyên gốc khi op trùng với lệnh khác.
   * @param now Clock của server; lấy trong transaction ngay trước bước kiểm revision.
   */
  constructor(private readonly db: DbReadContext, private readonly timers: Pick<DeadlineTimers, 'getDeadline'>,
    private readonly canReadOtherReceipt: (userId: DbId, type: OperationReceipt['type'], resourceId: DbId) => boolean,
    private readonly now: ClockNow = clockNow) {
    this.operations = new OperationsRepository(db);
    this.ownAttempt = db.prepare(`SELECT CAST(room_id AS TEXT) AS room_id, state, finalize_reason
      FROM attempts WHERE id = ? AND user_id = ?`);
    this.attemptItem = db.prepare('SELECT 1 FROM attempt_items WHERE attempt_id = ? AND position = ?');
    this.answerRevision = db.prepare('SELECT revision FROM answers WHERE attempt_id = ? AND position = ?');
    this.upsertAnswer = prepareWrite(db, `INSERT INTO answers (attempt_id, position, selected_option, revision, saved_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (attempt_id, position) DO UPDATE SET
        selected_option = excluded.selected_option, revision = excluded.revision, saved_at = excluded.saved_at
      WHERE answers.revision = ?`);
  }

  /**
   * @brief Lưu lựa chọn của chính chủ và ghi receipt trong cùng transaction.
   * @param userId ID từ authority hiện hành của dispatcher, null khi chưa có phiên.
   * @param operationId ID thao tác đã validate trong envelope.
   * @param body Body nghiệp vụ cần validate.
   * @returns ACK an toàn sau commit, receipt phát lại hoặc lỗi nghiệp vụ/transaction.
   */
  save(userId: DbId | null, operationId: string, body: unknown): TransactionResult<AnswerReceipt> {
    // Bước 1: Kiểm danh tính, body và quyền trên bài trước khi tra biên nhận.
    if (userId === null) {
      return { ok: false, error: { code: 'AUTH_REQUIRED', effect: 'NONE' } };
    }
    let request: ReturnType<typeof parseBody>;
    try {
      request = parseBody(body);
    } catch (error) {
      if (error instanceof ValidationError) {
        return { ok: false, error: { code: 'INVALID_ARGUMENT', effect: 'NONE', details: { field: error.field } } };
      }
      throw error;
    }
    const { attempt_id, position, selected_option, expected_revision } = request;
    const attemptKey = bindId(attempt_id);
    const userKey = bindId(userId);
    if (this.ownAttempt.get(attemptKey, userKey) === undefined) {
      return { ok: false, error: { code: 'NOT_FOUND', effect: 'NONE' } };
    }

    // Bước 2: Tra receipt trước khi xét lượt ghi mới. ACK cũ vẫn dùng để đối soát
    // khi bài đã chốt hoặc deadline đã được gỡ khỏi lịch.
    const { sha256_hex: fingerprint } = canonicalOperation(TYPE, request);
    const replay = this.operations.lookup(userId, operationId, (type, resourceId) => {
      if (type === TYPE) {
        return this.ownAttempt.get(bindId(resourceId), userKey) !== undefined;
      }
      return this.canReadOtherReceipt(userId, type, resourceId);
    }, fingerprint);
    if (!replay.ok) {
      return { ok: false, error: { code: replay.error.code, effect: replay.error.effect } };
    }
    if (replay.value !== null) {
      return { ok: true, value: { body: replay.value.body as SavedAnswer, replayed: true } };
    }

    // Bước 3: Với lượt ghi mới, đọc lại trạng thái và xét deadline trong transaction.
    return withTransaction(this.db, (tx) => {
      const attempt = this.ownAttempt.get(attemptKey, userKey);
      if (attempt === undefined || this.attemptItem.get(attemptKey, position) === undefined) {
        return { ok: false, error: { code: 'NOT_FOUND', effect: 'NONE' } };
      }
      if (attempt.state === 'FINALIZED') {
        if (attempt.finalize_reason === 'TIME_EXPIRED') {
          return { ok: false, error: { code: 'DEADLINE_EXCEEDED', effect: 'NONE' } };
        }
        return { ok: false, error: { code: 'ATTEMPT_FINALIZED', effect: 'NONE' } };
      }
      let ref: ActivityRef = { kind: 'PRACTICE', id: attempt_id };
      if (typeof attempt.room_id === 'string') {
        ref = { kind: 'ROOM', id: attempt.room_id };
      }
      const deadline = this.timers.getDeadline(ref);
      if (deadline === null) {
        return { ok: false, error: { code: 'INTERNAL_ERROR', effect: 'NONE' } };
      }
      const admitted = admitBeforeDeadline(tx, deadline, this.now);
      if (admitted === null) {
        return { ok: false, error: { code: 'FINALIZATION_PENDING', effect: 'NONE' } };
      }
      // Bước 4: Chỉ ghi trên revision mà client đã đọc. Câu chưa từng lưu có revision 0.
      const current = this.answerRevision.get(attemptKey, position);
      const currentRevision = Number(current?.revision ?? 0);
      if (currentRevision !== expected_revision) {
        return { ok: false, error: { code: 'REVISION_CONFLICT', effect: 'NONE', details: { current_revision: currentRevision } } };
      }
      if (currentRevision === MAX_REVISION) {
        return { ok: false, error: { code: 'RESOURCE_LIMIT', effect: 'NONE' } };
      }

      const saved: SavedAnswer = { attempt_id, position, selected_option, revision: currentRevision + 1, saved_at: admitted.utc_ms };
      const write = this.upsertAnswer.run(attemptKey, position, selected_option, saved.revision, saved.saved_at, expected_revision);
      if (write.changes !== 1n) {
        throw new Error('Answer revision changed inside the write transaction');
      }
      // Receipt và lựa chọn cùng commit để có thể tra lại nếu ACK thất lạc.
      this.operations.record(userId, operationId, attempt_id, fingerprint, { type: TYPE, body: saved }, admitted.utc_ms);
      return { ok: true, value: { body: saved, replayed: false } };
    });
  }
}
