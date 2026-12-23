/** @file Nộp sớm một bài, phối hợp finalizer với deadline và receipt để xử lý nộp lặp. */

import { withTransaction, type TransactionResult } from '../storage/database.js';
import { OperationsRepository, type OperationReceipt } from '../storage/operations-repository.js';
import type { ActivityRef, DbId, DbReadContext } from '../storage/storage-types.js';
import { exactKeys, id, ValidationError } from '../validation/schema.js';
import type { AttemptFinalizer, FinalizedAttempt } from './attempt-finalizer.js';
import { admitBeforeDeadline, clockNow, type ClockNow } from './clock.js';
import type { DeadlineTimers } from './deadline-timers.js';
import { canonicalOperation } from './operation-fingerprint.js';

const TYPE = 'attempt.submit';
type SubmitReceipt = { body: FinalizedAttempt; replayed: boolean; finalizedActivity: ActivityRef | null };

export class AttemptSubmit {
  private readonly operations: OperationsRepository;

  /**
   * @brief Tạo handler nghiệp vụ nộp bài trên cùng kết nối với finalizer và ledger.
   * @param db Kết nối đã migrate do dispatcher quản lý.
   * @param finalizer Bộ chốt bài trên chính kết nối db, dùng transaction của handler khi nộp.
   * @param timers Lịch deadline monotonic của dispatcher, handler chỉ đọc.
   * @param canReadOtherReceipt Kiểm quyền tài nguyên gốc khi op trùng với lệnh khác.
   * @param now Clock server để xét hạn sau BEGIN và ghi thời điểm chốt/receipt.
   */
  constructor(private readonly db: DbReadContext, private readonly finalizer: AttemptFinalizer,
    private readonly timers: Pick<DeadlineTimers, 'getDeadline'>,
    private readonly canReadOtherReceipt: (userId: DbId, type: OperationReceipt['type'], resourceId: DbId) => boolean,
    private readonly now: ClockNow = clockNow) {
    this.operations = new OperationsRepository(db);
  }

  /**
   * @brief Nộp bài chính chủ và trả ACK sau commit hoặc trả receipt của lần đã commit.
   * @param userId ID từ authority đã xác thực, null nếu chưa có phiên.
   * @param operationId ID thao tác đã validate ở envelope.
   * @param body Body attempt.submit cần validate.
   * @returns Trạng thái nộp và cờ replay, hoặc lỗi với effect từ transaction.
   * @note finalizedActivity chỉ có khi vừa chốt bài, để caller xử lý timer/sự kiện sau commit. ACK không chứa điểm.
   */
  submit(userId: DbId | null, operationId: string, body: unknown): TransactionResult<SubmitReceipt> {
    // Bước 1: Xác định chính chủ trước khi đọc receipt hay thay đổi bài.
    if (userId === null) {
      return { ok: false, error: { code: 'AUTH_REQUIRED', effect: 'NONE' } };
    }
    let attemptId: DbId;
    try {
      attemptId = id(exactKeys(body, ['attempt_id']).attempt_id, 'attempt_id');
    } catch (error) {
      if (error instanceof ValidationError) {
        return { ok: false, error: { code: 'INVALID_ARGUMENT', effect: 'NONE', details: { field: error.field } } };
      }
      throw error;
    }
    if (this.finalizer.findAttempt(attemptId)?.user_id !== userId) {
      return { ok: false, error: { code: 'NOT_FOUND', effect: 'NONE' } };
    }

    // Bước 2: Phát lại đúng ACK đã lưu khi client gửi cùng operation_id và nội dung.
    const { sha256_hex: fingerprint } = canonicalOperation(TYPE, { attempt_id: attemptId });
    const replay = this.operations.lookup(userId, operationId, (type, resourceId) => {
      if (type === TYPE || type === 'answer.save') {
        return this.finalizer.findAttempt(resourceId)?.user_id === userId;
      }
      return this.canReadOtherReceipt(userId, type, resourceId);
    }, fingerprint);
    if (!replay.ok) {
      return { ok: false, error: { code: replay.error.code, effect: replay.error.effect } };
    }
    if (replay.value !== null) {
      return { ok: true, value: { body: replay.value.body as FinalizedAttempt, replayed: true, finalizedActivity: null } };
    }

    // Bước 3: Xét hạn cho bài còn mở hoặc lấy trạng thái nộp sớm đã chốt.
    return withTransaction(this.db, (tx) => {
      const attempt = this.finalizer.findAttempt(attemptId);
      if (attempt?.user_id !== userId) {
        return { ok: false, error: { code: 'NOT_FOUND', effect: 'NONE' } };
      }
      let ack: FinalizedAttempt;
      let committedAt: number;
      let finalizedActivity: ActivityRef | null = null;
      if (attempt.state === 'FINALIZED') {
        if (attempt.finalize_reason === 'TIME_EXPIRED') {
          return { ok: false, error: { code: 'DEADLINE_EXCEEDED', effect: 'NONE' } };
        }
        if (attempt.finalize_reason !== 'EARLY_SUBMIT') {
          return { ok: false, error: { code: 'ATTEMPT_FINALIZED', effect: 'NONE' } };
        }
        // Operation mới sau lần nộp sớm chỉ ghi receipt cho trạng thái cũ.
        ack = { attempt_id: attemptId, state: 'FINALIZED', finalized_at: attempt.finalized_at, finalize_reason: 'EARLY_SUBMIT' };
        committedAt = this.now().utc_ms;
      } else {
        let ref: ActivityRef = { kind: 'PRACTICE', id: attemptId };
        if (attempt.room_id !== null) {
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
        committedAt = admitted.utc_ms;
        const result = this.finalizer.finalizeAttempt(attemptId, 'SUBMIT', committedAt);
        if (!result.ok) {
          return result;
        }
        const { attempt_id, state, finalized_at, finalize_reason } = result.value;
        ack = { attempt_id, state, finalized_at, finalize_reason };
        finalizedActivity = ref;
      }
      // Bước 4: Ghi receipt cùng transaction. ACK xác nhận chốt bài,
      // còn điểm được đọc qua API kết quả theo điều kiện công bố.
      this.operations.record(userId, operationId, attemptId, fingerprint, { type: TYPE, body: ack }, committedAt);
      return { ok: true, value: { body: ack, replayed: false, finalizedActivity } };
    });
  }
}
