/** @file Giữ deadline theo phòng hoặc bài luyện tập, đánh thức dispatcher tại mốc gần nhất. */

import type { DbReadContext, ActivityRef } from '../storage/storage-types.js';
import { clockNow, type ClockNow } from './clock.js';

interface DeadlineEntry {
  deadline: bigint;
  wakeAt: bigint;
  onDue: (() => void) | null;
}

/** Lịch RAM của instance server. Callback đánh thức chỉ yêu cầu dispatcher chạy. */
export class DeadlineTimers {
  private readonly entries = new Map<string, DeadlineEntry>();
  private wakeup: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;

  /**
   * @brief Lập lịch RAM theo resource; một timer đánh thức gần nhất, không có thread/client.
   * @param db Kết nối mượn chỉ để chặn thay lịch/chạy callback khi transaction chưa kết thúc.
   * @param onWake Yêu cầu dispatcher xử lý runDue khi rảnh; không sửa DB từ callback đánh thức.
   * @param now Clock monotonic server, thay được trong test.
   */
  constructor(private readonly db: DbReadContext, private readonly onWake: () => void,
    private readonly now: ClockNow = clockNow) {}

  /** @brief Số resource còn giữ deadline, gồm cả callback đã chạy nhưng chưa commit terminal state. */
  get size(): number {
    return this.entries.size;
  }

  /**
   * @brief Đọc hạn đã đăng ký để xét admission trong transaction, không tính lại theo UTC.
   * @param ref Resource đã start/restore thành công trong instance.
   * @returns Deadline còn giữ kể cả sau callback due, null nếu chưa đăng ký/đã cancel.
   * @note Thiếu deadline của resource đang hoạt động là lỗi invariant, không có nghĩa còn thời gian vô hạn.
   */
  getDeadline(ref: ActivityRef): bigint | null {
    return this.entries.get(`${ref.kind}:${ref.id}`)?.deadline ?? null;
  }

  /**
   * @brief Đăng ký/thay lịch sau COMMIT, trước command tiếp theo; không tự tính hoặc gia hạn deadline.
   * @param ref ROOM cho hạn chờ/thi, PRACTICE cho bài luyện tập; ID nội bộ đã validate.
   * @param deadline Hạn monotonic đã xác định bởi use case.
   * @param onDue Callback đồng bộ qua dispatcher; null chỉ giữ hạn để xét write, chưa gắn xử lý khi hết giờ.
   * Callback phải đọc lại state và tự sở hữu transaction; RoomService đã nối xử lý hạn thi.
   * @note Không gọi trong transaction; rollback giữ lịch trước đó. onDue không là bằng chứng commit.
   */
  register(ref: ActivityRef, deadline: bigint, onDue: (() => void) | null): void {
    this.requireIdleTransaction();
    if (this.stopped) {
      throw new Error('Deadline timers stopped');
    }
    this.entries.set(`${ref.kind}:${ref.id}`, { deadline, wakeAt: deadline, onDue });
    this.armWakeup();
  }

  /**
   * @brief Hẹn thử chốt lại sau lỗi DB, giữ nguyên deadline để tiếp tục khóa write quá hạn.
   * @param ref Resource đã có lịch; caller chỉ dùng khi transaction đã rollback an toàn.
   * @param wakeAt Mốc monotonic thử lại, không phải hạn nghiệp vụ mới.
   * @param onDue Callback đồng bộ qua dispatcher như register.
   */
  retry(ref: ActivityRef, wakeAt: bigint, onDue: () => void): void {
    this.requireIdleTransaction();
    const key = `${ref.kind}:${ref.id}`;
    const entry = this.entries.get(key);
    if (this.stopped || entry === undefined) {
      throw new Error('Retry requires an active deadline');
    }
    this.entries.set(key, { deadline: entry.deadline, wakeAt, onDue });
    this.armWakeup();
  }

  /**
   * @brief Hủy lịch sau commit terminal state; thiếu lịch là no-op.
   * @param ref Resource đúng kind/id, không hủy lịch phòng khác.
   */
  cancel(ref: ActivityRef): void {
    this.requireIdleTransaction();
    this.entries.delete(`${ref.kind}:${ref.id}`);
    this.armWakeup();
  }

  /**
   * @brief Dispatcher gọi trước mỗi command và trước yield; idle wake cũng đi qua đường này.
   * @returns Số callback thực chạy; chỉ xử lý tập tới hạn tại đầu lượt, không lặp vô hạn khi re-register.
   * @note Callback kiểm lại state. Khi chốt DB lỗi, consumer quyết định retry hữu hạn; deadline vẫn khóa write.
   */
  runDue(): number {
    this.requireIdleTransaction();
    const now = this.now().mono_ms;
    const due = [...this.entries].filter(([, entry]) => entry.onDue !== null && entry.wakeAt <= now)
      .sort(([, left], [, right]) => {
        if (left.deadline < right.deadline) {
          return -1;
        }
        if (left.deadline > right.deadline) {
          return 1;
        }
        return 0;
      });
    let count = 0;
    try {
      for (const [key, entry] of due) {
        // Callback trước có thể hủy/thay lịch của resource sau; không chạy bản cũ đã bị thay thế.
        const onDue = entry.onDue;
        if (this.entries.get(key) !== entry || onDue === null) {
          continue;
        }
        // Giữ deadline để khóa write nếu chốt DB lỗi, nhưng không tự gọi lại callback mỗi lượt.
        entry.onDue = null;
        count++;
        onDue();
      }
      return count;
    } finally {
      this.armWakeup();
    }
  }

  /** @brief Dọn lịch khi dispatcher shutdown; caller vẫn sở hữu DB, không có callback muộn sửa dữ liệu. */
  stop(): void {
    this.stopped = true;
    this.entries.clear();
    clearTimeout(this.wakeup);
    this.wakeup = undefined;
  }

  /** @brief Bảo vệ ranh giới commit; không thêm transaction hook hoặc commit lồng. */
  private requireIdleTransaction(): void {
    if (this.db.isTransaction) {
      throw new Error('Deadline scheduling requires a completed transaction');
    }
  }

  /** @brief Dùng timer chuẩn để đánh thức, rồi xét lại monotonic vì callback có thể sớm/muộn. */
  private armWakeup(): void {
    clearTimeout(this.wakeup);
    this.wakeup = undefined;
    if (this.stopped) {
      return;
    }
    let nearest: bigint | undefined;
    for (const entry of this.entries.values()) {
      if (entry.onDue !== null && (nearest === undefined || entry.wakeAt < nearest)) {
        nearest = entry.wakeAt;
      }
    }
    if (nearest === undefined) {
      return;
    }
    const deadline = nearest;
    const remaining = deadline - this.now().mono_ms;
    let delay = 1;
    if (remaining > 0n) {
      delay = Number(remaining);
    }
    this.wakeup = setTimeout(() => {
      this.wakeup = undefined;
      if (this.now().mono_ms < deadline) {
        this.armWakeup();
      } else {
        this.onWake();
      }
    }, delay);
  }
}
