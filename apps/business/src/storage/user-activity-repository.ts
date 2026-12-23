/** @file Đọc và thay đổi chỗ hoạt động đang giữ cho từng người dùng. */

import {
  bindId, prepareWrite, requireTransaction, type ActivityRef, type DbId, type DbReadContext,
} from './storage-types.js';

export class UserActivityRepository {
  private readonly byUser;
  private readonly countAll;
  private readonly insert;
  private readonly removeRoom;
  private readonly removePractice;

  /**
   * @brief Query thô của reservation; helper nghiệp vụ T14 chịu trách nhiệm cap 50/idempotency/state.
   * @param db Kết nối mượn đã migrate, không thuộc quyền đóng của repository.
   */
  constructor(private readonly db: DbReadContext) {
    this.byUser = db.prepare(`SELECT CAST(room_id AS TEXT) AS room_id,
      CAST(practice_attempt_id AS TEXT) AS practice_attempt_id FROM user_activity WHERE user_id = ?`);
    this.countAll = db.prepare('SELECT count(*) AS total FROM user_activity');
    this.insert = prepareWrite(db, 'INSERT INTO user_activity (user_id, room_id, practice_attempt_id) VALUES (?, ?, ?)');
    this.removeRoom = prepareWrite(db, 'DELETE FROM user_activity WHERE user_id = ? AND room_id = ?');
    this.removePractice = prepareWrite(db, 'DELETE FROM user_activity WHERE user_id = ? AND practice_attempt_id = ?');
  }

  /**
   * @brief Đọc resource đang giữ chỗ, không phụ thuộc trạng thái TCP.
   * @param userId Người dùng cần tra reservation.
   * @returns Ref của phòng/lượt luyện tập, hoặc null nếu không giữ chỗ.
   */
  find(userId: DbId): ActivityRef | null {
    const row = this.byUser.get(bindId(userId));
    if (row === undefined) {
      return null;
    }
    if (row.room_id !== null) {
      return { kind: 'ROOM', id: row.room_id as string };
    }
    return { kind: 'PRACTICE', id: row.practice_attempt_id as string };
  }

  /**
   * @brief Đếm toàn bộ reservation; caller dùng cùng transaction với thao tác thêm.
   * @returns Tổng số người đang giữ chỗ, gồm cả người offline/nộp sớm trong phòng chưa kết thúc.
   */
  count(): number {
    return this.countAll.get()!.total as number;
  }

  /**
   * @brief Kiểm liên kết/state trước khi thêm reservation mới; không thay authority hoặc kiểm deadline.
   * @param userId User đã xác thực, cùng transaction tạo membership/bài luyện tập.
   * @param ref Phòng WAITING có membership hoặc bài PRACTICE OPEN chính chủ.
   * @returns true khi resource hợp lệ; caller rollback nếu invariant này bị vi phạm.
   */
  canReserve(userId: DbId, ref: ActivityRef): boolean {
    requireTransaction(this.db);
    let sql: string;
    if (ref.kind === 'ROOM') {
      sql = `SELECT 1 FROM rooms JOIN room_members ON room_members.room_id = rooms.id
         WHERE rooms.id = ? AND room_members.user_id = ? AND rooms.state = 'WAITING'`;
    } else {
      sql = `SELECT 1 FROM attempts WHERE id = ? AND user_id = ? AND kind = 'PRACTICE' AND state = 'OPEN'`;
    }
    return this.db.prepare(sql).get(bindId(ref.id), bindId(userId)) !== undefined;
  }

  /**
   * @brief Chèn reservation mới, PK chặn người dùng có hoạt động thứ hai; không thay thế hàng cũ.
   * @param userId Người dùng đã được helper nghiệp vụ kiểm điều kiện.
   * @param ref Resource đúng user/state; helper kiểm cap hoặc cùng ref trước khi gọi.
   */
  add(userId: DbId, ref: ActivityRef): void {
    requireTransaction(this.db);
    const resourceId = bindId(ref.id);
    let roomId: bigint | null = null;
    let practiceId: bigint | null = null;
    if (ref.kind === 'ROOM') {
      roomId = resourceId;
    }
    if (ref.kind === 'PRACTICE') {
      practiceId = resourceId;
    }
    this.insert.run(bindId(userId), roomId, practiceId);
  }

  /**
   * @brief Xóa đúng user/kind/resource; không xóa nhầm activity mới.
   * @param userId Người dùng cần giải phóng chỗ.
   * @param ref Resource được nghiệp vụ cho phép release.
   * @returns true nếu xóa một hàng, false nếu không có đúng ref.
   */
  release(userId: DbId, ref: ActivityRef): boolean {
    requireTransaction(this.db);
    let statement = this.removePractice;
    if (ref.kind === 'ROOM') {
      statement = this.removeRoom;
    }
    return statement.run(bindId(userId), bindId(ref.id)).changes === 1n;
  }
}
