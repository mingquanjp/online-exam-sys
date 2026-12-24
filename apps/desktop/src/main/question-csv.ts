/** @file Đọc CSV có dấu ngoặc kép và dùng validator câu hỏi hiện có để xem trước. */
import { parseQuestionWrite } from '../../../business/src/validation/admin-bank.js';
import { exactKeys, boolean, id, ValidationError } from '../../../business/src/validation/schema.js';
import { CSV_HEADERS, CSV_MAX_BYTES, CSV_MAX_QUESTIONS, type CsvPreview } from '../shared/question-csv.js';

const fieldNames: Record<string, string> = {
  prompt: 'Nội dung câu hỏi', 'options.A': 'Phương án A', 'options.B': 'Phương án B',
  'options.C': 'Phương án C', 'options.D': 'Phương án D', correct_option: 'Đáp án đúng', difficulty: 'Độ khó',
};
const difficulties: Record<string, string> = { 'Dễ': 'EASY', 'Trung bình': 'MEDIUM', 'Khó': 'HARD' };

/**
 * @brief Tách bản ghi CSV, giữ dấu phẩy/xuống dòng trong ô được bao ngoặc kép.
 * @param text Nội dung UTF-8 đã giải mã, được giới hạn dung lượng trước khi gọi.
 * @return Các bản ghi; throw khi sai cú pháp hoặc vượt số câu cho phép.
 * @note Stack chưa có thư viện CSV; state này cần để phân biệt dấu phân cách với nội dung ô.
 */
function records(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  let closed = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quoted) {
      if (char === '"') {
        if (text[index + 1] === '"') {
          cell += '"';
          index++;
        } else {
          quoted = false;
          closed = true;
        }
      } else {
        cell += char;
      }
      continue;
    }
    if (char === '"' && cell === '' && !closed) {
      quoted = true;
    } else if (char === ',' || char === '\n' || char === '\r') {
      row.push(cell);
      cell = '';
      closed = false;
      if (char !== ',') {
        if (char === '\r' && text[index + 1] === '\n') {
          index++;
        }
        rows.push(row);
        row = [];
        if (rows.length > CSV_MAX_QUESTIONS + 1) {
          throw new Error('Chỉ nhận tối đa 100 câu hỏi trong một file.');
        }
      }
    } else {
      if (closed || char === '"') {
        throw new Error('Sai dấu ngoặc kép trong CSV. Hãy lưu lại theo file mẫu.');
      }
      cell += char;
    }
  }
  if (quoted) {
    throw new Error('Có ô chưa đóng dấu ngoặc kép. Kiểm tra lại file CSV.');
  }
  if (cell !== '' || row.length > 0 || closed) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

/**
 * @brief Kiểm CSV cục bộ, không đọc đường dẫn file và không ghi DB/gửi NET.
 * @param input Text cùng chủ đề/trạng thái do admin chọn; không nhận trường ngoài DTO.
 * @return Từng câu với lỗi cụ thể hoặc lỗi toàn file, dùng lại giới hạn byte của form/server.
 */
export function previewQuestionCsv(input: unknown): CsvPreview {
  const body = exactKeys(input, ['text', 'topic_id', 'active']);
  const topicId = id(body.topic_id, 'topic_id');
  const active = boolean(body.active, 'active');
  if (typeof body.text !== 'string' || !body.text.isWellFormed() || Buffer.byteLength(body.text, 'utf8') > CSV_MAX_BYTES) {
    return { rows: [], error: 'File phải là CSV UTF-8, dung lượng tối đa 1 MiB.' };
  }
  let source: string[][];
  try {
    source = records(body.text.replace(/^\uFEFF/, ''));
  } catch (error) {
    if (!(error instanceof Error)) {
      throw error;
    }
    return { rows: [], error: error.message };
  }
  const header = source.shift();
  if (header?.length !== CSV_HEADERS.length || header.some((value, index) => value !== CSV_HEADERS[index])) {
    return { rows: [], error: 'Tiêu đề cột chưa đúng. Dùng file mẫu: Nội dung, A, B, C, D, Đáp án đúng, Độ khó.' };
  }
  if (source.length === 0 || source.length > CSV_MAX_QUESTIONS) {
    return { rows: [], error: 'File cần có từ 1 đến 100 câu hỏi.' };
  }
  return { error: '', rows: source.map((cells, index) => {
    cells = cells.map((cell) => cell.replace(/\r\n?/g, '\n'));
    const result = { number: index + 1, cells, draft: null, error: '' };
    if (cells.length !== CSV_HEADERS.length) {
      return { ...result, error: 'Mỗi câu cần đủ 7 cột theo file mẫu.' };
    }
    try {
      const draft = parseQuestionWrite({ topic_id: topicId, active, prompt: cells[0],
        options: { A: cells[1], B: cells[2], C: cells[3], D: cells[4] },
        correct_option: cells[5].trim().toUpperCase(), difficulty: difficulties[cells[6].trim()] ?? cells[6].trim() }, false).draft;
      return { ...result, draft };
    } catch (error) {
      if (!(error instanceof ValidationError)) {
        throw error;
      }
      const name = fieldNames[error.field ?? ''] ?? 'Nội dung';
      let hint = 'Nhập đủ nội dung và kiểm tra ký tự không hợp lệ.';
      if (error.field === 'prompt') {
        hint = 'Bắt buộc có nội dung, tối đa 4096 byte UTF-8.';
      } else if (error.field?.startsWith('options.')) {
        hint = 'Bắt buộc có nội dung, tối đa 1024 byte UTF-8.';
      } else if (error.field === 'correct_option') {
        hint = 'Chỉ nhận một đáp án A, B, C hoặc D.';
      } else if (error.field === 'difficulty') {
        hint = 'Chỉ nhận Dễ, Trung bình hoặc Khó.';
      }
      return { ...result, error: name + ' không hợp lệ. ' + hint };
    }
  }) };
}
