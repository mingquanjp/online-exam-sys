/** @file Lưu receipt theo người dùng và operation_id để đối soát ghi khi mất phản hồi. */

import type { WRITE_TYPES } from '../validation/envelope.js';
import type { JsonObject } from '../validation/schema.js';
import { bindId, prepareWrite, requireTransaction, type DbId, type DbReadContext } from './storage-types.js';

export interface OperationReceipt {
  type: (typeof WRITE_TYPES)[number];
  body: JsonObject;
}

type OperationLookup =
  | { ok: true; value: OperationReceipt | null }
  | { ok: false; error: { code: 'FORBIDDEN' | 'OPERATION_CONFLICT'; effect: 'NONE'; retry_after_ms: null } };

/** Đọc biên nhận theo scope người dùng và kiểm quyền trên tài nguyên trước khi trả nội dung. */
export class OperationsRepository {
  private readonly byOperation;
  private readonly countAll;
  private readonly insert;

  /** @brief Chuẩn bị lệnh trên kết nối đã migrate do dispatcher sở hữu. */
  constructor(private readonly db: DbReadContext) {
    this.byOperation = db.prepare(`SELECT CAST(resource_id AS TEXT) AS resource_id,
      operation_type, payload_fingerprint, receipt FROM operations WHERE user_id = ? AND operation_id = ?`);
    this.countAll = db.prepare('SELECT count(*) AS total FROM operations');
    this.insert = prepareWrite(db, `INSERT INTO operations
      (user_id, operation_id, operation_type, resource_id, payload_fingerprint, receipt, committed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`);
  }

  /**
   * @brief Tra receipt theo user/thao tác, kiểm quyền hiện hành trên tài nguyên gốc trước khi replay.
   * @param userId ID người dùng đã xác thực.
   * @param operationId ID thao tác đã validate.
   * @param canReadReceipt Hàm kiểm quyền tài nguyên gốc, không xét state/deadline/revision của thao tác mới.
   * @param fingerprint SHA-256 của W đã chuẩn hóa; bỏ trống khi tra receipt bằng operation.get.
   * @returns Receipt, null nếu vắng hàng, FORBIDDEN nếu mất quyền hoặc OPERATION_CONFLICT nếu W khác nội dung.
   */
  lookup(
    userId: DbId,
    operationId: string,
    canReadReceipt: (type: OperationReceipt['type'], resourceId: DbId) => boolean,
    fingerprint?: string,
  ): OperationLookup {
    const row = this.byOperation.get(bindId(userId), operationId);
    if (!row) {
      return { ok: true, value: null };
    }
    const type = row.operation_type as OperationReceipt['type'];
    if (!canReadReceipt(type, row.resource_id as DbId)) {
      return { ok: false, error: { code: 'FORBIDDEN', effect: 'NONE', retry_after_ms: null } };
    }
    if (fingerprint !== undefined && row.payload_fingerprint !== fingerprint) {
      return { ok: false, error: { code: 'OPERATION_CONFLICT', effect: 'NONE', retry_after_ms: null } };
    }
    return { ok: true, value: { type, body: JSON.parse(row.receipt as string) as JsonObject } };
  }

  /**
   * @brief Chèn receipt mới trên cùng transaction với mutation hoặc thao tác no-op thành công.
   * @param userId ID người thực hiện thao tác.
   * @param operationId ID thao tác đã validate.
   * @param resourceId ID tài nguyên gốc, giữ int64 dưới dạng chuỗi ở TypeScript.
   * @param fingerprint SHA-256 của type/body đã chuẩn hóa.
   * @param receipt DTO phản hồi an toàn do handler chọn field, không chứa secret, key hay điểm chưa công bố.
   * @param committedAt Thời điểm UTC (ms) do server cấp để ghi cùng transaction.
   * @note Caller sở hữu transaction và chỉ trả thành công sau COMMIT. SQLite từ chối ghi trùng.
   */
  record(userId: DbId, operationId: string, resourceId: DbId, fingerprint: string, receipt: OperationReceipt, committedAt: number): void {
    requireTransaction(this.db);
    this.insert.run(bindId(userId), operationId, receipt.type, bindId(resourceId), fingerprint,
      JSON.stringify(receipt.body), committedAt);
  }

  /**
   * @brief Đọc số receipt đã lưu để khởi tạo bộ đếm admission lúc startup.
   * @returns Số hàng hiện có. Dispatcher cập nhật bộ đếm RAM sau khi COMMIT thành công.
   */
  count(): number {
    return this.countAll.get()!.total as number;
  }
}
