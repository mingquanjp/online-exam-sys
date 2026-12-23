/** @file Cung cấp hai mốc thời gian: monotonic để xét hạn trong tiến trình, UTC để lưu và hiển thị. */

import { requireTransaction, type Tx } from '../storage/storage-types.js';

export interface ClockReading {
  utc_ms: number;
  mono_ms: bigint;
}

export type ClockNow = () => ClockReading;

/**
 * @brief Lấy cặp mốc server; UTC dùng lưu/hiển thị, monotonic dùng xét hạn trong instance.
 * @returns UTC Unix milliseconds và monotonic milliseconds; không serialize mono_ms.
 */
export function clockNow(): ClockReading {
  return { utc_ms: Date.now(), mono_ms: process.hrtime.bigint() / 1_000_000n };
}

/**
 * @brief Lấy t_admit mới trong transaction, sau kiểm state và ngay trước revision/mutation.
 * @param tx Transaction caller đang sở hữu; không dùng mốc từ lúc recv/click/BEGIN.
 * @param deadlineMono Deadline nội bộ của phòng/lượt luyện tập.
 * @param now Đồng hồ server, có thể thay bằng clock điều khiển trong test.
 * @returns Mốc admission nếu còn hạn, null khi bằng/quá hạn; caller phân loại lỗi theo state/reason.
 * @note Caller tra receipt sau quyền và trước helper; không await/I/O giữa helper và mutation.
 */
export function admitBeforeDeadline(tx: Tx, deadlineMono: bigint, now: ClockNow = clockNow): ClockReading | null {
  requireTransaction(tx);
  const admitted = now();
  if (admitted.mono_ms < deadlineMono) {
    return admitted;
  }
  return null;
}

/**
 * @brief Khôi phục hạn WAITING đã lưu khi startup, không cấp lại 30 phút.
 * @param waitingExpiresAt Hạn UTC đọc từ rooms.waiting_expires_at đã migrate.
 * @param now Cặp mốc server lúc khôi phục; không gọi lại hàm này để gia hạn phòng đang chạy.
 * @returns Hạn monotonic; phòng đã quá hạn được coi là tới hạn ngay.
 * @note Startup phải xử lý expiry quá hạn trước ready/listen; không phục hồi RUNNING/OPEN trái K07.
 */
export function restoreWaitingDeadline(waitingExpiresAt: number, now: ClockNow = clockNow): bigint {
  const current = now();
  return current.mono_ms + BigInt(Math.max(0, waitingExpiresAt - current.utc_ms));
}
