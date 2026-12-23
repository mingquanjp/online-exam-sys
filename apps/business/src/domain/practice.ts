/** @file Tạo và chốt bài luyện tập qua chung bộ sinh đề và finalizer, với deadline riêng cho từng bài. */

import { withTransaction, type TransactionResult } from '../storage/database.js';
import { AttemptGenerator } from '../storage/attempt-generator.js';
import { OperationsRepository, type OperationReceipt } from '../storage/operations-repository.js';
import { UserActivityRepository } from '../storage/user-activity-repository.js';
import { bindId, prepareWrite, type DbId, type DbReadContext } from '../storage/storage-types.js';
import { parseRoomConfig } from '../validation/room-config.js';
import { exactKeys } from '../validation/schema.js';
import { ActivityReservations } from './activity.js';
import { AttemptFinalizer } from './attempt-finalizer.js';
import type { AttemptMeta } from './attempt-read.js';
import { clockNow, type ClockNow } from './clock.js';
import type { DeadlineTimers } from './deadline-timers.js';
import { canonicalOperation } from './operation-fingerprint.js';

const TYPE = 'practice.start';
type PracticeAck = { attempt: AttemptMeta };

export class Practice {
  private readonly generator;
  private readonly activities;
  private readonly reservations;
  private readonly operations;
  private readonly setDeadline;

  /** @brief Mượn DB, finalizer và timer của dispatcher; dùng chung admission và quyền receipt. */
  constructor(private readonly db: DbReadContext, private readonly timers: DeadlineTimers,
    private readonly finalizer: AttemptFinalizer, private readonly allowsNewWrite: (type: string) => boolean,
    private readonly canReadReceipt: (userId: DbId, type: OperationReceipt['type'], resourceId: DbId) => boolean,
    private readonly changed: (userId: DbId, attemptId: DbId) => void,
    private readonly finalizationFailed: () => void, private readonly now: ClockNow = clockNow) {
    this.generator = new AttemptGenerator(db);
    this.activities = new UserActivityRepository(db);
    this.reservations = new ActivityReservations(db);
    this.operations = new OperationsRepository(db);
    this.setDeadline = prepareWrite(db, 'UPDATE attempts SET started_at = ?, deadline_at = ? WHERE id = ?');
  }

  /**
   * @brief Tạo snapshot, giữ activity và ghi receipt trong một transaction; bật timer sau commit.
   * @param userId User đã được dispatcher xác thực.
   * @param operationId ID thao tác từ envelope.
   * @param body Cấu hình cần validate.
   * @returns AttemptMeta lúc bắt đầu hoặc receipt của thao tác đã commit.
   */
  start(userId: DbId, operationId: string, body: unknown): TransactionResult<{ body: PracticeAck; replayed: boolean }> {
    const config = parseRoomConfig(exactKeys(body, ['config']).config);
    const { sha256_hex: fingerprint } = canonicalOperation(TYPE, { config: { ...config } });
    const replay = this.operations.lookup(userId, operationId,
      (kind, id) => this.canReadReceipt(userId, kind, id), fingerprint);
    if (!replay.ok) {
      return { ok: false, error: { code: replay.error.code, effect: replay.error.effect } };
    }
    if (replay.value !== null) {
      return { ok: true, value: { body: replay.value.body as PracticeAck, replayed: true } };
    }
    if (!this.allowsNewWrite(TYPE)) {
      return { ok: false, error: { code: 'RESOURCE_LIMIT', effect: 'NONE' } };
    }
    const durationMs = config.duration_seconds * 1000;
    const result = withTransaction(this.db, () => {
      if (this.activities.find(userId) !== null) {
        return { ok: false, error: { code: 'ACTIVE_ACTIVITY', effect: 'NONE' } };
      }
      const prepared = this.generator.preparePractice(userId, config);
      if (!prepared.ok) {
        return prepared;
      }
      const attemptId = prepared.value.attempt_id;
      const reserved = this.reservations.reserve(userId, { kind: 'PRACTICE', id: attemptId });
      if (!reserved.ok) {
        return reserved;
      }
      // Giờ làm bài bắt đầu sau khi đã chọn xong snapshot và giữ chỗ.
      const started = this.now();
      const deadlineAt = started.utc_ms + durationMs;
      this.setDeadline.run(started.utc_ms, deadlineAt, bindId(attemptId));
      const ack = { attempt: { attempt_id: attemptId, room_id: null, kind: 'PRACTICE', state: 'OPEN', config,
        total_count: config.easy_count + config.medium_count + config.hard_count, started_at: started.utc_ms,
        deadline_at: deadlineAt, finalized_at: null, finalize_reason: null, writable: true,
        result_available: false, server_time_ms: started.utc_ms, remaining_ms: durationMs } } satisfies PracticeAck;
      this.operations.record(userId, operationId, attemptId, fingerprint, { type: TYPE, body: ack }, started.utc_ms);
      return { ok: true, value: { ack, deadline: started.mono_ms + BigInt(durationMs) } };
    });
    if (!result.ok) {
      return result;
    }
    const { ack, deadline } = result.value;
    const attemptId = ack.attempt.attempt_id;
    this.timers.register({ kind: 'PRACTICE', id: attemptId }, deadline, () => this.expire(userId, attemptId));
    return { ok: true, value: { body: ack, replayed: false } };
  }

  /**
   * @brief Chốt đúng bài luyện tập đã tới hạn. Giữ nguyên deadline nếu cần thử lại sau rollback.
   * @param userId Chính chủ bài, dùng để gửi sự kiện sau commit.
   * @param attemptId Bài đang giữ timer.
   * @param retries Số lần thử lại đã dùng.
   */
  private expire(userId: DbId, attemptId: DbId, retries = 0): void {
    const ref = { kind: 'PRACTICE' as const, id: attemptId };
    const result = withTransaction(this.db, () => this.finalizer.finalizeAttempt(attemptId, 'DEADLINE', this.now().utc_ms));
    if (!result.ok) {
      if (result.error.effect === 'UNKNOWN') {
        throw new Error('Could not determine practice finalization outcome');
      }
      if (retries < 3) {
        this.timers.retry(ref, this.now().mono_ms + 1000n, () => this.expire(userId, attemptId, retries + 1));
      } else {
        this.finalizationFailed();
      }
      return;
    }
    this.timers.cancel(ref);
    this.changed(userId, attemptId);
  }
}
