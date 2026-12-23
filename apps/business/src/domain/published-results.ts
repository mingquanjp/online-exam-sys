/** @file Đọc kết quả đã công bố, lịch sử, chi tiết và bảng điểm theo quyền của người yêu cầu. */

import type { TransactionResult } from '../storage/database.js';
import { RoomsRepository } from '../storage/rooms-repository.js';
import { bindId, type DbId, type DbReadContext } from '../storage/storage-types.js';
import { exactKeys, id } from '../validation/schema.js';
import { attemptPageBody, idPageBody } from '../validation/paging.js';
import type { OPTIONS } from '../validation/admin-bank.js';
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
type Choice = typeof OPTIONS[number];
type ResultDetails = { position: number; selected_option: Choice | null; is_correct: boolean; correct_option?: Choice };
const PUBLICATION = "a.state = 'FINALIZED' AND (a.kind = 'PRACTICE' OR r.state = 'ENDED')";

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

/** Chỉ chiếu dữ liệu đã qua điều kiện công bố và quyền của chính chủ hoặc người chủ trì phòng. */
export class PublishedResults {
  private readonly rooms: RoomsRepository;
  private readonly ownResult;
  private readonly roomResultsRows;
  private readonly ownHistory;
  private readonly ownDetails;

  /**
   * @brief Chuẩn bị câu đọc điểm và chi tiết từ snapshot của bài.
   * @param db Kết nối đã migrate của dispatcher, các câu đọc chạy trong cùng lượt đồng bộ.
   */
  constructor(db: DbReadContext) {
    this.rooms = new RoomsRepository(db);
    this.ownResult = db.prepare(`SELECT ${RESULT_COLUMNS}, (${PUBLICATION}) AS published
      FROM attempts AS a LEFT JOIN rooms AS r ON r.id = a.room_id
      WHERE a.id = ? AND a.user_id = ?`);
    this.ownHistory = db.prepare(`SELECT ${RESULT_COLUMNS}
      FROM attempts AS a LEFT JOIN rooms AS r ON r.id = a.room_id
      WHERE a.user_id = ? AND (? IS NULL OR a.id < ?) AND ${PUBLICATION}
      ORDER BY a.id DESC LIMIT ?`);
    this.ownDetails = db.prepare(`SELECT i.position, ans.selected_option, i.correct_option_snapshot,
      COALESCE(ans.selected_option = i.correct_option_snapshot, 0) AS is_correct
      FROM attempt_items AS i LEFT JOIN answers AS ans
        ON ans.attempt_id = i.attempt_id AND ans.position = i.position
      WHERE i.attempt_id = ? AND i.position > ? ORDER BY i.position LIMIT ?`);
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
    const result = this.published(userId, attemptId);
    if (!result.ok) {
      return result;
    }
    return { ok: true, value: { result: toPublishedResult(result.value) } };
  }

  /**
   * @brief Đọc lịch sử của chính user theo ID bài giảm dần, chỉ lấy bài đã công bố.
   * @param userId User đã xác thực, hoặc null.
   * @param body Cursor và limit từ history.list.
   * @returns Trang kết quả, cursor là ID cuối thực trả nếu còn trang.
   */
  history(userId: DbId | null, body: unknown): TransactionResult<{
    items: PublishedResult[]; next_after: DbId | null; has_more: boolean;
  }> {
    if (userId === null) {
      return { ok: false, error: { code: 'AUTH_REQUIRED', effect: 'NONE' } };
    }
    const { after_id, limit } = idPageBody(body);
    let cursor: bigint | null = null;
    if (after_id !== null) {
      cursor = bindId(after_id);
    }
    // Mỗi hàng chỉ có ID, trạng thái, số và nhãn enum; 20 hàng luôn vừa một frame.
    const rows = this.ownHistory.all(bindId(userId), cursor, cursor, limit + 1) as unknown as FinalizedRow[];
    const items = rows.slice(0, limit).map(toPublishedResult);
    const has_more = rows.length > limit;
    let next_after: DbId | null = null;
    if (has_more) {
      next_after = items[items.length - 1].attempt_id;
    }
    return { ok: true, value: { items, next_after, has_more } };
  }

  /**
   * @brief Đọc lựa chọn, đúng/sai và phương án đúng của câu sai hoặc bỏ trống sau công bố.
   * @param userId User đã xác thực, hoặc null.
   * @param body ID bài, cursor và limit từ result.items.
   * @returns Trang chi tiết của chính chủ. Phương án đúng lấy từ snapshot lúc phát đề.
   */
  items(userId: DbId | null, body: unknown): TransactionResult<{
    attempt_id: DbId; items: ResultDetails[]; next_after_position: number | null; has_more: boolean;
  }> {
    if (userId === null) {
      return { ok: false, error: { code: 'AUTH_REQUIRED', effect: 'NONE' } };
    }
    const { attempt_id, after_position, limit = 5 } = attemptPageBody(body);
    const result = this.published(userId, attempt_id);
    if (!result.ok) {
      return result;
    }
    const rows = this.ownDetails.all(bindId(attempt_id), after_position, limit + 1);
    const items = rows.slice(0, limit).map(({ position, selected_option, is_correct, correct_option_snapshot }) => {
      const item: ResultDetails = {
        position: position as number, selected_option: selected_option as Choice | null, is_correct: is_correct === 1,
      };
      if (!item.is_correct) {
        item.correct_option = correct_option_snapshot as Choice;
      }
      return item;
    });
    const has_more = rows.length > limit;
    let next_after_position: number | null = null;
    if (has_more) {
      next_after_position = items[items.length - 1].position;
    }
    return { ok: true, value: { attempt_id, items, has_more, next_after_position } };
  }

  /**
   * @brief Phân biệt bài ngoài quyền với bài chưa công bố trước khi đọc điểm/chi tiết.
   * @param userId Chính chủ cần đối chiếu từ phiên đã xác thực.
   * @param attemptId ID bài cần kiểm.
   * @returns Hàng kết quả đã công bố hoặc lỗi theo hợp đồng NET.
   */
  private published(userId: DbId, attemptId: DbId): TransactionResult<FinalizedRow> {
    const row = this.ownResult.get(bindId(attemptId), bindId(userId)) as unknown as
      (ResultRow & { published: number | null }) | undefined;
    if (row === undefined) {
      return { ok: false, error: { code: 'NOT_FOUND', effect: 'NONE' } };
    }
    if (row.state !== 'FINALIZED' || row.published !== 1) {
      return { ok: false, error: { code: 'RESULTS_NOT_RELEASED', effect: 'NONE' } };
    }
    return { ok: true, value: row };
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
