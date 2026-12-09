import type { TransactionResult } from '../storage/database.js';
import { RoomsRepository } from '../storage/rooms-repository.js';
import { bindId, type DbId, type DbReadContext, type RoomState } from '../storage/storage-types.js';
import { exactKeys, id } from '../validation/schema.js';
import type { FinalizedAttempt } from './attempt-finalizer.js';
import { makeScore, type Score } from './score.js';

type PublishedResult = Omit<FinalizedAttempt, 'state'> & {
  kind: 'EXAM' | 'PRACTICE';
  room_id: DbId | null;
  score: Score;
};

interface ResultUser {
  user_id: DbId;
  username: string;
  display_name: string;
  role: 'USER' | 'ADMIN';
}

type FinalizedRow = Omit<PublishedResult, 'score'> & {
  state: 'FINALIZED';
  correct_count: number;
  total_count: number;
};
type ResultRow = FinalizedRow | { state: 'OPEN' | null };
type RoomResults = { room_id: DbId; items: { user: ResultUser; result: PublishedResult }[] };

const RESULT_COLUMNS = `CAST(a.id AS TEXT) AS attempt_id, a.kind, CAST(a.room_id AS TEXT) AS room_id,
  a.state, a.finalized_at, a.finalize_reason, a.correct_count, a.total_count`;

/**
 * @brief Chọn đúng trường công khai từ bài đã chốt sau khi caller kiểm quyền công bố.
 * @param row Hàng kết quả FINALIZED chỉ chứa số câu đúng/tổng đã lưu.
 * @returns PublishedResult không kèm lựa chọn, đáp án mẫu hoặc hàng DB thô.
 */
function toPublishedResult(row: FinalizedRow): PublishedResult {
  return { attempt_id: row.attempt_id, kind: row.kind, room_id: row.room_id,
    finalized_at: row.finalized_at, finalize_reason: row.finalize_reason,
    score: makeScore(row.correct_count, row.total_count) };
}

export class PublishedResults {
  private readonly rooms: RoomsRepository;
  private readonly ownResult;
  private readonly roomResultsRows;

  /**
   * @brief Chuẩn bị câu đọc không truy vấn key snapshot hoặc lựa chọn của thí sinh.
   * @param db Kết nối đã migrate của dispatcher, các câu đọc chạy trong cùng lượt đồng bộ.
   */
  constructor(db: DbReadContext) {
    this.rooms = new RoomsRepository(db);
    this.ownResult = db.prepare(`SELECT ${RESULT_COLUMNS}, r.state AS room_state
      FROM attempts AS a LEFT JOIN rooms AS r ON r.id = a.room_id
      WHERE a.id = ? AND a.user_id = ?`);
    this.roomResultsRows = db.prepare(`SELECT ${RESULT_COLUMNS},
      CAST(m.user_id AS TEXT) AS user_id, u.username_key AS username, u.display_name, u.role
      FROM room_members AS m JOIN users AS u ON u.id = m.user_id
      LEFT JOIN attempts AS a ON a.room_id = m.room_id AND a.user_id = m.user_id
      WHERE m.room_id = ? ORDER BY m.user_id LIMIT ?`);
  }

  /**
   * @brief Đọc điểm của chính chủ khi bài luyện đã chốt hoặc bài thi thuộc phòng đã kết thúc.
   * @param userId ID từ authority nội bộ, null khi chưa đăng nhập.
   * @param body Body result.get, lỗi schema được gửi lên dispatcher.
   * @returns Kết quả đã công bố hoặc lỗi quyền/trạng thái theo hợp đồng NET.
   */
  get(userId: DbId | null, body: unknown): TransactionResult<{ result: PublishedResult }> {
    if (userId === null) {
      return { ok: false, error: { code: 'AUTH_REQUIRED', effect: 'NONE' } };
    }
    const attemptId = id(exactKeys(body, ['attempt_id']).attempt_id, 'attempt_id');
    const row = this.ownResult.get(bindId(attemptId), bindId(userId)) as unknown as
      (ResultRow & { room_state: RoomState | null }) | undefined;
    if (row === undefined) {
      return { ok: false, error: { code: 'NOT_FOUND', effect: 'NONE' } };
    }
    if (row.state !== 'FINALIZED' || (row.kind === 'EXAM' && row.room_state !== 'ENDED')) {
      return { ok: false, error: { code: 'RESULTS_NOT_RELEASED', effect: 'NONE' } };
    }
    return { ok: true, value: { result: toPublishedResult(row) } };
  }

  /**
   * @brief Đọc bảng điểm đã công bố cho chủ phòng, theo ID thành viên tăng dần.
   * @param userId ID từ authority nội bộ, null khi chưa đăng nhập.
   * @param body Body room.results, lỗi schema được gửi lên dispatcher.
   * @returns Bảng điểm đủ roster hoặc lỗi; không trả một phần nếu dữ liệu phòng bị lệch.
   */
  roomResults(userId: DbId | null, body: unknown): TransactionResult<RoomResults> {
    if (userId === null) {
      return { ok: false, error: { code: 'AUTH_REQUIRED', effect: 'NONE' } };
    }
    const roomId = id(exactKeys(body, ['room_id']).room_id, 'room_id');
    const room = this.rooms.findById(roomId);
    if (room === null) {
      return { ok: false, error: { code: 'NOT_FOUND', effect: 'NONE' } };
    }
    if (room.owner_id !== userId) {
      return { ok: false, error: { code: 'FORBIDDEN', effect: 'NONE' } };
    }
    if (room.state === 'CANCELLED') {
      return { ok: false, error: { code: 'ROOM_CANCELLED', effect: 'NONE' } };
    }
    if (room.state !== 'ENDED') {
      return { ok: false, error: { code: 'RESULTS_NOT_RELEASED', effect: 'NONE' } };
    }

    // LEFT JOIN giữ thành viên thiếu bài để phát hiện sai lệch, thay vì trả bảng thiếu người.
    const rows = this.roomResultsRows.all(bindId(roomId), room.capacity + 1) as unknown as (ResultRow & ResultUser)[];
    if (rows.length === 0 || rows.length > room.capacity) {
      return { ok: false, error: { code: 'INTERNAL_ERROR', effect: 'NONE' } };
    }
    const items: RoomResults['items'] = [];
    for (const row of rows) {
      if (row.state !== 'FINALIZED') {
        return { ok: false, error: { code: 'INTERNAL_ERROR', effect: 'NONE' } };
      }
      const { user_id, username, display_name, role } = row;
      items.push({ user: { user_id, username, display_name, role }, result: toPublishedResult(row) });
    }
    return { ok: true, value: { room_id: roomId, items } };
  }
}
