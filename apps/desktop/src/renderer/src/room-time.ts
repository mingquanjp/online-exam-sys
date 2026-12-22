/**
 * @brief Đổi thời lượng của phòng sang phút:giây để hiển thị.
 * @param ms Thời gian tính bằng mili giây.
 * @return Chuỗi thời lượng, hoặc dấu gạch khi chưa có giá trị hợp lệ.
 */
export function roomDuration(ms: number): string {
  if (!Number.isFinite(ms)) {
    return '—';
  }
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}
