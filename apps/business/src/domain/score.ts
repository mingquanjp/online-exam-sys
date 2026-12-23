/** @file Đổi số câu đúng thành mô hình điểm dùng chung khi trả kết quả. */

export interface Score {
  correct_count: number;
  total_count: number;
  score_text: string;
}

/**
 * @brief Dựng điểm thang 10 từ số câu đúng đã chấm, làm tròn half-up hai chữ số.
 * @param correct Số câu đúng trong miền 0..total.
 * @param total Tổng số câu dương theo schema.
 * @returns DTO điểm dùng chung khi chốt bài và đọc kết quả đã công bố.
 */
export function makeScore(correct: number, total: number): Score {
  const hundredths = Math.round(correct * 1000 / total);
  return { correct_count: correct, total_count: total, score_text: (hundredths / 100).toFixed(2) };
}
