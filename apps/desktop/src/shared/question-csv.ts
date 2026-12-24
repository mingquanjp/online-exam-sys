/** @file DTO và giới hạn của bản xem trước CSV; không phải lệnh NET mới. */
import type { QuestionDraft } from './desktop-api';

export const CSV_MAX_BYTES = 1024 * 1024;
export const CSV_MAX_QUESTIONS = 100;
export const CSV_HEADERS = ['Nội dung', 'A', 'B', 'C', 'D', 'Đáp án đúng', 'Độ khó'];
export interface CsvRow {
  number: number;
  draft: QuestionDraft | null;
  cells: string[];
  error: string;
}
export interface CsvPreview {
  rows: CsvRow[];
  error: string;
}
