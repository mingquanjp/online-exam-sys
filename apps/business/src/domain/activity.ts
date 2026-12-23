/** @file Quản lý chỗ hoạt động của người dùng trong transaction do caller sở hữu. */

import { UserActivityRepository } from '../storage/user-activity-repository.js';
import { requireTransaction, type ActivityRef, type DbId, type Tx } from '../storage/storage-types.js';
import type { TransactionResult } from '../storage/database.js';

// V03 cố định max_active_users = 50, không mở thêm cấu hình cho cap này.
const MAX_ACTIVITIES = 50;

/** Áp giới hạn chỗ hoạt động và xác nhận đúng tài nguyên khi giữ hoặc giải phóng chỗ. */
export class ActivityReservations {
  private readonly repository;

  /**
   * @brief Mượn kết nối dispatcher đã migrate; không mở/đóng DB hoặc sở hữu transaction.
   * @param db Kết nối dùng chung với các repository của caller.
   */
  constructor(private readonly db: Tx) {
    this.repository = new UserActivityRepository(db);
  }

  /**
   * @brief Giữ tối đa một resource/user và 50 user toàn hệ thống trong transaction caller.
   * @param userId User do authority xác định; caller đã kiểm quyền/state/hạn của thao tác.
   * @param ref Phòng đã có membership hoặc bài PRACTICE OPEN đúng user, vừa tạo/tham gia cùng transaction.
   * @returns Thành công/no-op cùng ref, ACTIVE_ACTIVITY khác ref, hoặc RESOURCE_LIMIT khi hết chỗ.
   * @note Ref không hợp lệ là lỗi invariant: ném để withTransaction rollback, không tự ánh xạ lỗi quyền.
   */
  reserve(userId: DbId, ref: ActivityRef): TransactionResult<void> {
    requireTransaction(this.db);
    const current = this.repository.find(userId);
    if (current !== null) {
      if (current.kind === ref.kind && current.id === ref.id) {
        return { ok: true, value: undefined };
      }
      return { ok: false, error: { code: 'ACTIVE_ACTIVITY', effect: 'NONE' } };
    }
    if (!this.repository.canReserve(userId, ref)) {
      throw new Error('Activity requires WAITING membership or an owned OPEN practice attempt');
    }
    if (this.repository.count() >= MAX_ACTIVITIES) {
      return { ok: false, error: { code: 'RESOURCE_LIMIT', effect: 'NONE' } };
    }
    this.repository.add(userId, ref);
    return { ok: true, value: undefined };
  }

  /**
   * @brief Nhả đúng reservation; thiếu/sai ref là no-op, không xóa hoạt động khác.
   * @param userId Người dùng caller đã kiểm điều kiện nhả chỗ.
   * @param ref Resource được leave/cancel/end/finalizer cho phép giải phóng.
   * @returns Thành công sau thao tác SQL; caller vẫn phải commit toàn use case.
   * @note Không gọi khi disconnect/logout hoặc nộp sớm EXAM; PRACTICE release cùng lúc FINALIZED.
   */
  release(userId: DbId, ref: ActivityRef): TransactionResult<void> {
    requireTransaction(this.db);
    this.repository.release(userId, ref);
    return { ok: true, value: undefined };
  }
}
