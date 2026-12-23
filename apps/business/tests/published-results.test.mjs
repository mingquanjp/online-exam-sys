/** @file Kiểm cổng công bố, quyền xem bảng điểm và sức chứa của response. */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AttemptFinalizer } from '../dist/domain/attempt-finalizer.js';
import { PublishedResults } from '../dist/domain/published-results.js';
import { AttemptGenerator } from '../dist/storage/attempt-generator.js';
import { openDatabase, withTransaction } from '../dist/storage/database.js';
import { RoomsRepository } from '../dist/storage/rooms-repository.js';
import { channelLimits } from '../dist/validation/strict-json.js';

const config = { topic_id: '1', easy_count: 16, medium_count: 0, hard_count: 0, duration_seconds: 60 };
const roomId = '9007199254740993';
const host = '2';
const student = '10';
const outsider = '11';
const personal = { attempt_id: '1' };
const board = { room_id: roomId };

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'exam-results-'));
  const db = openDatabase(join(directory, 'exam.sqlite3'));
  t.after(() => {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  db.exec(`INSERT INTO users (id, username_key, display_name, password_hash, role, created_at) VALUES
    (2, 'host', 'Chủ phòng', 'fixture', 'USER', 1), (10, 'student', 'Thí sinh', 'fixture', 'USER', 1),
    (11, 'other', 'Người ngoài', 'fixture', 'ADMIN', 1);
    INSERT INTO topics (id, name, name_key, created_at, updated_at) VALUES (1, 'Mạng', 'Mạng', 1, 1);
    WITH RECURSIVE seq(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM seq WHERE n < 16)
    INSERT INTO questions (id, topic_id, difficulty, prompt, option_a, option_b, option_c, option_d,
      correct_option, updated_by, updated_at) SELECT n, 1, 'EASY', 'Câu hỏi', 'a', 'b', 'c', 'd', 'D', 2, 1 FROM seq;
    INSERT INTO rooms (id, owner_id, name, topic_id, easy_count, medium_count, hard_count,
      duration_seconds, created_at, waiting_expires_at)
    VALUES (9007199254740993, 2, 'Phòng kết quả', 1, 16, 0, 0, 60, 1, 1800001);
    INSERT INTO room_members (room_id, user_id, joined_at) VALUES (9007199254740993, 2, 1), (9007199254740993, 10, 1);`);
  const finalizer = new AttemptFinalizer(db);
  return { db, finalizer, results: new PublishedResults(db) };
}

function startRoom(db, roster = [host, student]) {
  const generator = new AttemptGenerator(db);
  const rooms = new RoomsRepository(db);
  const result = withTransaction(db, () => {
    const prepared = generator.prepareRoomAttempts(roomId, roster, config);
    assert.equal(prepared.ok, true);
    db.exec('UPDATE attempts SET started_at = 1000, deadline_at = 61000');
    assert.equal(rooms.start(roomId, 1, 1000, 61000), true);
    return prepared;
  });
  assert.equal(result.ok, true);
}

test('chỉ xuất điểm thi sau khi phòng ENDED và trả đúng DTO cho chủ bài/chủ phòng', (t) => {
  const { db, finalizer, results } = fixture(t);
  assert.equal(results.roomResults(host, board).error.code, 'RESULTS_NOT_RELEASED');
  assert.equal(results.roomResults(outsider, board).error.code, 'FORBIDDEN');
  startRoom(db);
  db.exec("INSERT INTO answers VALUES (1, 1, 'D', 1, 1010)");
  assert.equal(withTransaction(db, () => finalizer.finalizeAttempt('1', 'SUBMIT', 1020)).ok, true);
  assert.deepEqual(results.get(host, personal), { ok: false, error: { code: 'RESULTS_NOT_RELEASED', effect: 'NONE' } });
  assert.equal(results.roomResults(host, board).error.code, 'RESULTS_NOT_RELEASED');
  assert.equal(results.get(student, personal).error.code, 'NOT_FOUND');
  assert.equal(results.items(host, { ...personal, after_position: 0 }).error.code, 'RESULTS_NOT_RELEASED');
  assert.equal(results.items(student, { ...personal, after_position: 0 }).error.code, 'NOT_FOUND');
  assert.deepEqual(results.history(host, { after_id: null }).value.items, []);

  assert.equal(withTransaction(db, () => finalizer.finalizeRoom(roomId, 'HOST_END', 2000)).ok, true);
  const result = { attempt_id: '1', kind: 'EXAM', room_id: roomId, finalized_at: 1020,
    finalize_reason: 'EARLY_SUBMIT', score: { correct_count: 1, total_count: 16, score_text: '0.63' } };
  assert.deepEqual(results.get(host, personal), { ok: true, value: { result } });
  assert.deepEqual(results.history(host, { after_id: null, limit: 1 }).value,
    { items: [result], has_more: false, next_after: null });
  assert.equal(results.items(host, { attempt_id: '2', after_position: 0 }).error.code, 'NOT_FOUND');
  assert.equal(results.get(host, { attempt_id: '2' }).error.code, 'NOT_FOUND');
  assert.equal(results.get(outsider, personal).error.code, 'NOT_FOUND');
  assert.equal(results.get(host, { attempt_id: '99' }).error.code, 'NOT_FOUND');
  assert.equal(results.roomResults(student, board).error.code, 'FORBIDDEN');
  assert.equal(results.roomResults(outsider, board).error.code, 'FORBIDDEN');
  assert.deepEqual(results.roomResults(host, board), { ok: true, value: { room_id: roomId, items: [
    { user: { user_id: host, username: 'host', display_name: 'Chủ phòng', role: 'USER' }, result },
    { user: { user_id: student, username: 'student', display_name: 'Thí sinh', role: 'USER' },
      result: { attempt_id: '2', kind: 'EXAM', room_id: roomId, finalized_at: 2000,
        finalize_reason: 'HOST_END', score: { correct_count: 0, total_count: 16, score_text: '0.00' } } },
  ] } });
});

test('luyện tập đã chốt có điểm riêng và phòng hủy trả đúng lỗi sau kiểm quyền', (t) => {
  const { db, finalizer, results } = fixture(t);
  db.exec(`INSERT INTO attempts (id, user_id, kind, topic_id, easy_count, medium_count, hard_count,
      duration_seconds, total_count, started_at, deadline_at)
    VALUES (9007199254740994, 10, 'PRACTICE', 1, 1, 0, 0, 60, 1, 1000, 61000);
    INSERT INTO attempt_items VALUES (9007199254740994, 1, 1, 1, 1, 'Mạng', 'EASY', 'Câu hỏi', 'a', 'b', 'c', 'd', 'D');
    UPDATE rooms SET state = 'CANCELLED', cancel_reason = 'HOST_CANCEL', cancelled_at = 1010;`);
  const practice = { attempt_id: '9007199254740994' };
  assert.equal(results.get(student, practice).error.code, 'RESULTS_NOT_RELEASED');
  assert.equal(results.items(student, { ...practice, after_position: 0 }).error.code, 'RESULTS_NOT_RELEASED');
  assert.equal(withTransaction(db, () => finalizer.finalizeAttempt(practice.attempt_id, 'SUBMIT', 1500)).ok, true);
  assert.deepEqual(results.get(student, practice).value.result, { ...practice, kind: 'PRACTICE', room_id: null,
    finalized_at: 1500, finalize_reason: 'EARLY_SUBMIT', score: { correct_count: 0, total_count: 1, score_text: '0.00' } });
  assert.deepEqual(results.items(student, { ...practice, after_position: 0 }).value.items,
    [{ position: 1, selected_option: null, is_correct: false, correct_option: 'D' }]);
  assert.equal(results.items(host, { ...practice, after_position: 0 }).error.code, 'NOT_FOUND');
  assert.equal(results.roomResults(host, board).error.code, 'ROOM_CANCELLED');
  assert.equal(results.roomResults(student, board).error.code, 'FORBIDDEN');
  assert.equal(results.roomResults(host, { room_id: '99' }).error.code, 'NOT_FOUND');
  assert.equal(results.get(null, practice).error.code, 'AUTH_REQUIRED');
  assert.equal(results.roomResults(null, board).error.code, 'AUTH_REQUIRED');
  assert.throws(() => results.get(student, { attempt_id: Number(practice.attempt_id) }), { field: 'attempt_id' });
});

test('bảng điểm không trả một phần nếu phòng ENDED còn bài chưa chốt', (t) => {
  const { db, finalizer, results } = fixture(t);
  startRoom(db);
  assert.equal(withTransaction(db, () => finalizer.finalizeAttempt('1', 'SUBMIT', 1020)).ok, true);
  db.exec("UPDATE rooms SET state = 'ENDED', ended_at = 2000");
  assert.deepEqual(results.roomResults(host, board), { ok: false, error: { code: 'INTERNAL_ERROR', effect: 'NONE' } });
  assert.equal(results.get(student, { attempt_id: '2' }).error.code, 'RESULTS_NOT_RELEASED');
});

test('bảng đủ 50 thành viên vừa một frame và từ chối roster vượt sức chứa', (t) => {
  const { db, finalizer, results } = fixture(t);
  const insertUser = db.prepare(`INSERT INTO users (id, username_key, display_name, password_hash, created_at)
    VALUES (?, ?, ?, 'fixture', 1)`);
  const insertMember = db.prepare('INSERT INTO room_members (room_id, user_id, joined_at) VALUES (?, ?, 1)');
  const roster = [host, student];
  for (let n = 12; n < 60; n++) {
    insertUser.run(n, `student_${n}`, '"'.repeat(100));
    insertMember.run(BigInt(roomId), n);
    roster.push(String(n));
  }
  startRoom(db, roster);
  assert.equal(withTransaction(db, () => finalizer.finalizeRoom(roomId, 'DEADLINE', 61000)).ok, true);
  const response = results.roomResults(host, board);
  assert.equal(response.ok, true);
  assert.deepEqual(response.value.items.map(({ user }) => user.user_id), roster);
  const envelope = { v: 1, kind: 'response', request_id: '0'.repeat(32), type: 'room.results',
    operation_id: null, ok: true, effect: 'NONE', replayed: false, body: response.value, error: null };
  assert.ok(Buffer.byteLength(JSON.stringify(envelope)) <= channelLimits('NET').bytes);
  insertMember.run(BigInt(roomId), Number(outsider));
  assert.equal(results.roomResults(host, board).error.code, 'INTERNAL_ERROR');
});

test('chi tiết hiện phương án đúng của câu sai hoặc bỏ trống, lịch sử giữ cursor int64', (t) => {
  const { db, finalizer, results } = fixture(t);
  startRoom(db);
  db.exec("INSERT INTO answers VALUES (1, 1, 'D', 1, 1010), (1, 2, 'A', 1, 1010)");
  assert.equal(withTransaction(db, () => finalizer.finalizeRoom(roomId, 'HOST_END', 2000)).ok, true);
  const first = results.items(host, { ...personal, after_position: 0, limit: 2 }).value;
  assert.deepEqual(first, { ...personal, has_more: true, next_after_position: 2, items: [
    { position: 1, selected_option: 'D', is_correct: true },
    { position: 2, selected_option: 'A', is_correct: false, correct_option: 'D' },
  ] });
  assert.deepEqual(results.items(host, { ...personal, after_position: 2, limit: 1 }).value.items,
    [{ position: 3, selected_option: null, is_correct: false, correct_option: 'D' }]);
  assert.deepEqual(results.items(host, { ...personal, after_position: 16 }).value,
    { ...personal, items: [], has_more: false, next_after_position: null });

  // Fixture lưu hai lượt luyện của chính chủ và một lượt chưa chốt để kiểm lọc trước phân trang.
  db.exec(`INSERT INTO attempts (id, user_id, kind, state, topic_id, easy_count, medium_count, hard_count,
    duration_seconds, total_count, started_at, deadline_at, finalized_at, finalize_reason, correct_count)
    VALUES (9007199254740993, 2, 'PRACTICE', 'FINALIZED', 1, 16, 0, 0, 60, 16, 2001, 62001, 3000, 'EARLY_SUBMIT', 1),
           (9007199254740994, 2, 'PRACTICE', 'FINALIZED', 1, 16, 0, 0, 60, 16, 3001, 63001, 4000, 'EARLY_SUBMIT', 2),
           (9007199254740995, 2, 'PRACTICE', 'OPEN', 1, 16, 0, 0, 60, 16, 4001, 64001, NULL, NULL, NULL)`);
  const newest = results.history(host, { after_id: null, limit: 1 }).value;
  assert.equal(newest.next_after, '9007199254740994');
  assert.equal(newest.items[0].score.score_text, '1.25');
  const older = results.history(host, { after_id: newest.next_after, limit: 1 }).value;
  assert.equal(older.next_after, '9007199254740993');
  assert.equal(older.items[0].score.score_text, '0.63');
  const last = results.history(host, { after_id: older.next_after, limit: 1 }).value;
  assert.equal(last.items[0].attempt_id, '1');
  assert.equal(last.next_after, null);
  assert.deepEqual(results.history(host, { after_id: '1' }).value,
    { items: [], has_more: false, next_after: null });
  assert.equal(results.history(student, { after_id: null }).value.items.length, 1);
  assert.throws(() => results.history(host, { after_id: 1 }), { field: 'after_id' });
});
