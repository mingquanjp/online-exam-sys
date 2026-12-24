/** @file Kiểm CSV bằng validator dùng chung với form/server; dữ liệu hoàn toàn tổng hợp. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { previewQuestionCsv } from '../.test-output/apps/desktop/src/main/question-csv.js';
import { CSV_HEADERS, CSV_MAX_BYTES } from '../.test-output/apps/desktop/src/shared/question-csv.js';
const header = CSV_HEADERS.join(',') + '\r\n';
const row = 'Câu hỏi?,A,B,C,D,A,Dễ';
/** @brief Kiểm một nội dung CSV bằng chủ đề giả hợp lệ, không ghi DB. */
function preview(text) {
  return previewQuestionCsv({ text, topic_id: '1', active: false });
}

test('UTF-8 BOM, escaped quotes, commas and multiline CRLF preserve question content', () => {
  const result = preview('\uFEFF' + header + '"Câu ","""A"", B\r\nDòng hai",B,C,D,b,Trung bình\r\n');
  assert.equal(result.error, '');
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0].draft.options.A, '"A", B\nDòng hai');
  assert.equal(result.rows[0].draft.correct_option, 'B');
  assert.equal(result.rows[0].draft.difficulty, 'MEDIUM');
  assert.equal(result.rows[0].draft.active, false);
});

test('1, 30 and 100 records; final newline optional and LF accepted', () => {
  for (const count of [1, 30, 100]) {
    const result = preview(header + Array(count).fill(row).join('\n'));
    assert.equal(result.error, '');
    assert.equal(result.rows.length, count);
    assert.equal(result.rows.filter((item) => item.draft !== null).length, count);
  }
  assert.equal(preview(header + row + '\r\n').rows.length, 1);
});

test('empty, wrong header, semicolon separator, oversized and 101 questions rejected', () => {
  for (const source of ['', header, header.replaceAll(',', ';') + row, header + Array(101).fill(row).join('\n'), 'a'.repeat(CSV_MAX_BYTES + 1)]) {
    const result = preview(source);
    assert.ok(result.error);
    assert.equal(result.rows.length, 0);
  }
});

test('malformed quoting is file error, never silently split or drop records', () => {
  for (const source of ['"missing,A,B,C,D,A,Dễ', 'bad"quote,A,B,C,D,A,Dễ', '"closed"x,A,B,C,D,A,Dễ']) {
    assert.ok(preview(header + source).error);
  }
});

test('missing option, invalid answer, difficulty, columns, UTF-8 byte caps and control characters report row', () => {
  const sources = ['Câu hỏi?,,B,C,D,A,Dễ', 'Câu hỏi?,A,B,C,D,E,Dễ', 'Câu hỏi?,A,B,C,D,A,Khác',
    'Câu hỏi?,A,B,C,D,A,Dễ,extra', 'â'.repeat(2049) + ',A,B,C,D,A,Dễ', 'Câu hỏi?,A,B,C,D,A,Dễ\n', 'bad\0,A,B,C,D,A,Dễ'];
  for (const source of sources.filter((item) => !item.endsWith('\n'))) {
    const result = preview(header + row + '\n' + source);
    assert.equal(result.error, '');
    assert.equal(result.rows[0].error, '');
    assert.equal(result.rows[1].draft, null);
    assert.equal(result.rows[1].number, 2);
    assert.ok(result.rows[1].error);
  }
  const blank = preview(header + row + '\n\n' + row);
  assert.equal(blank.rows[1].draft, null, 'blank record cannot disappear silently');
});

test('preflight reuses exact server schema for context and fields', () => {
  assert.throws(() => previewQuestionCsv({ text: header + row, topic_id: '0', active: true }));
  assert.throws(() => previewQuestionCsv({ text: header + row, topic_id: '1', active: 'true' }));
  assert.throws(() => previewQuestionCsv({ text: header + row, topic_id: '1', active: true, path: '/tmp/test' }));
  assert.ok(preview('\ud800').error);
});

test('CSV preview is restricted to ADMIN and the exact renderer source, without forwarding NET', async () => {
  const { bindDesktopIpc } = await import('../.test-output/apps/desktop/src/main/desktop-ipc.js');
  const { CHANNELS } = await import('../.test-output/apps/desktop/src/shared/desktop-api.js');
  const handlers = new Map();
  const frame = { url: 'file:///test/index.html' };
  const contents = { mainFrame: frame };
  const event = { sender: contents, senderFrame: frame };
  const bridge = { status: { auth: 'UNAUTHENTICATED', user: null } };
  const dispose = bindDesktopIpc({ handle: (key, fn) => handlers.set(key, fn), removeHandler: (key) => handlers.delete(key) }, bridge,
    () => ({ contents, url: frame.url }));
  const handle = handlers.get(CHANNELS.previewQuestionCsv);
  const input = { text: header + row, topic_id: '1', active: true };
  assert.throws(() => handle(event, input));
  bridge.status = { auth: 'AUTHENTICATED', user: { role: 'USER' } };
  assert.throws(() => handle(event, input));
  bridge.status.user.role = 'ADMIN';
  assert.throws(() => handle({ ...event, sender: {} }, input));
  assert.equal(handle(event, input).rows[0].draft.active, true);
  assert.equal(bridge.request, undefined, 'preview never needs a NET request');
  dispose();
});
