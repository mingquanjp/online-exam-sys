import type { TransactionResult } from '../storage/database.js';
import { bindId, type ActivityRef, type DbId, type DbReadContext, type RoomConfig, type RoomState } from '../storage/storage-types.js';
import { exactKeys, id, integer, optionalInteger } from '../validation/schema.js';
import { clockNow, type ClockNow } from './clock.js';
import type { DeadlineTimers } from './deadline-timers.js';

interface AttemptRow extends RoomConfig {
  room_id: DbId | null;
  room_state: RoomState | null;
  kind: 'EXAM' | 'PRACTICE';
  state: 'OPEN' | 'FINALIZED';
  total_count: number;
  started_at: number;
  deadline_at: number;
  finalized_at: number | null;
  finalize_reason: 'EARLY_SUBMIT' | 'TIME_EXPIRED' | 'HOST_END' | null;
}

export type AttemptMeta = Omit<AttemptRow, keyof RoomConfig | 'room_state'> & {
  attempt_id: DbId;
  config: RoomConfig;
  writable: boolean;
  result_available: boolean;
  server_time_ms: number;
  remaining_ms: number;
};

interface SavedAnswer {
  position: number;
  selected_option: 'A' | 'B' | 'C' | 'D';
  revision: number;
  saved_at: number;
}

interface AttemptItem {
  position: number;
  topic_name: string;
  difficulty: 'EASY' | 'MEDIUM' | 'HARD';
  prompt: string;
  options: Record<'A' | 'B' | 'C' | 'D', string>;
}

interface ItemPage {
  attempt_id: DbId;
  items: AttemptItem[];
  next_after_position: number | null;
  has_more: boolean;
}

// Mục tiêu trang 60 KiB ở 03 §12.2, chừa chỗ cho envelope NET có trần 64 KiB.
const PAGE_BODY_BYTES = 60 * 1024;

export class AttemptRead {
  private readonly ownAttempt;
  private readonly savedAnswers;
  private readonly snapshotItems;

  /**
   * @brief Chuẩn bị câu đọc chỉ lấy metadata, lựa chọn đã lưu và nội dung công khai của snapshot.
   * @param db Kết nối đã migrate, dùng đồng bộ trong một lượt dispatcher.
   * @param timers Lịch deadline do dispatcher quản lý, module chỉ đọc.
   * @param now Đồng hồ server lấy UTC hiển thị và monotonic xét hạn trong cùng lời gọi.
   */
  constructor(db: DbReadContext, private readonly timers: Pick<DeadlineTimers, 'getDeadline'>,
    private readonly now: ClockNow = clockNow) {
    this.ownAttempt = db.prepare(`SELECT CAST(a.room_id AS TEXT) AS room_id, r.state AS room_state,
      a.kind, a.state, CAST(a.topic_id AS TEXT) AS topic_id, a.easy_count, a.medium_count, a.hard_count,
      a.duration_seconds, a.total_count, a.started_at, a.deadline_at, a.finalized_at, a.finalize_reason
      FROM attempts AS a LEFT JOIN rooms AS r ON r.id = a.room_id
      WHERE a.id = ? AND a.user_id = ?`);
    this.savedAnswers = db.prepare(`SELECT position, selected_option, revision, saved_at
      FROM answers WHERE attempt_id = ? ORDER BY position`);
    this.snapshotItems = db.prepare(`SELECT position, topic_name_snapshot AS topic_name, difficulty,
      prompt_snapshot AS prompt, option_a_snapshot, option_b_snapshot, option_c_snapshot, option_d_snapshot
      FROM attempt_items WHERE attempt_id = ? AND position > ? ORDER BY position LIMIT ?`);
  }

  /**
   * @brief Đọc trạng thái bài và các lựa chọn đã lưu trong cùng lượt dispatcher đồng bộ.
   * @param userId ID lấy từ authority của phiên hiện hành, null nếu chưa đăng nhập.
   * @param body Body attempt.get từ request; lỗi schema ném ValidationError cho dispatcher.
   * @returns Metadata và answers của chính chủ, hoặc lỗi quyền/trạng thái nội bộ.
   */
  get(userId: DbId | null, body: unknown): TransactionResult<{ attempt: AttemptMeta; answers: SavedAnswer[] }> {
    if (userId === null) {
      return { ok: false, error: { code: 'AUTH_REQUIRED', effect: 'NONE' } };
    }
    const request = exactKeys(body, ['attempt_id']);
    const attemptId = id(request.attempt_id, 'attempt_id');
    const attemptKey = bindId(attemptId);
    const row = this.ownAttempt.get(attemptKey, bindId(userId)) as unknown as AttemptRow | undefined;
    if (row === undefined) {
      return { ok: false, error: { code: 'NOT_FOUND', effect: 'NONE' } };
    }

    const now = this.now();
    let remaining = 0;
    if (row.state === 'OPEN') {
      let activity: ActivityRef = { kind: 'PRACTICE', id: attemptId };
      if (row.room_id !== null) {
        activity = { kind: 'ROOM', id: row.room_id };
      }
      const deadline = this.timers.getDeadline(activity);
      if (deadline === null) {
        return { ok: false, error: { code: 'INTERNAL_ERROR', effect: 'NONE' } };
      }
      // UTC có thể đổi trong khi làm bài. Deadline monotonic vẫn khóa sửa khi đã tới hạn.
      remaining = Math.max(0, Number(deadline - now.mono_ms));
    }
    const { room_state, topic_id, easy_count, medium_count, hard_count, duration_seconds, ...metadata } = row;
    const attempt = {
      ...metadata, attempt_id: attemptId, config: { topic_id, easy_count, medium_count, hard_count, duration_seconds },
      writable: remaining > 0, result_available: row.state === 'FINALIZED' && (row.kind === 'PRACTICE' || room_state === 'ENDED'),
      server_time_ms: now.utc_ms, remaining_ms: remaining,
    };
    const answers = this.savedAnswers.all(attemptKey).map((row) => ({
      position: row.position as number, selected_option: row.selected_option as SavedAnswer['selected_option'],
      revision: row.revision as number, saved_at: row.saved_at as number,
    }));
    return { ok: true, value: { attempt, answers } };
  }

  /**
   * @brief Đọc một trang đề đã gán cho chính chủ theo position tăng dần.
   * @param userId ID lấy từ authority của phiên hiện hành, null nếu chưa đăng nhập.
   * @param body Body attempt.items từ request; lỗi schema ném ValidationError cho dispatcher.
   * @returns Trang snapshot vừa ngân sách UTF-8, cursor là vị trí cuối thực trả nếu còn câu.
   */
  items(userId: DbId | null, body: unknown): TransactionResult<ItemPage> {
    if (userId === null) {
      return { ok: false, error: { code: 'AUTH_REQUIRED', effect: 'NONE' } };
    }
    const request = exactKeys(body, ['attempt_id', 'after_position'], ['limit']);
    const attemptId = id(request.attempt_id, 'attempt_id');
    const after = integer(request.after_position, 0, 100, 'after_position');
    const limit = optionalInteger(request, 'limit', 5, 1, 5);
    const attemptKey = bindId(attemptId);
    if (this.ownAttempt.get(attemptKey, bindId(userId)) === undefined) {
      return { ok: false, error: { code: 'NOT_FOUND', effect: 'NONE' } };
    }

    const rows = this.snapshotItems.all(attemptKey, after, limit + 1);
    let page: ItemPage = { attempt_id: attemptId, items: [], next_after_position: null, has_more: false };
    for (const row of rows.slice(0, limit)) {
      const item = {
        position: row.position as number, topic_name: row.topic_name as string,
        difficulty: row.difficulty as AttemptItem['difficulty'], prompt: row.prompt as string,
        options: { A: row.option_a_snapshot as string, B: row.option_b_snapshot as string,
          C: row.option_c_snapshot as string, D: row.option_d_snapshot as string },
      };
      const items = [...page.items, item];
      const hasMore = items.length < rows.length;
      let cursor: number | null = null;
      if (hasMore) {
        cursor = item.position;
      }
      const candidate = { attempt_id: attemptId, items, next_after_position: cursor, has_more: hasMore };
      // Đo sau escape và tính cả cursor. Một câu hợp lệ luôn vừa ngân sách trang.
      if (Buffer.byteLength(JSON.stringify(candidate)) > PAGE_BODY_BYTES) {
        break;
      }
      page = candidate;
    }
    return { ok: true, value: page };
  }
}
