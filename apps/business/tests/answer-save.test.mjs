/** @file Dùng DB và clock thử để kiểm revision, replay sau chốt và rollback khi ghi receipt lỗi. */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AnswerSave } from '../dist/domain/answer-save.js';
import { DeadlineTimers } from '../dist/domain/deadline-timers.js';
import { AttemptGenerator } from '../dist/storage/attempt-generator.js';
import { openDatabase, withTransaction } from '../dist/storage/database.js';
import { OperationsRepository } from '../dist/storage/operations-repository.js';
import { RoomsRepository } from '../dist/storage/rooms-repository.js';

const body = { attempt_id: '1', position: 1, selected_option: 'B', expected_revision: 0 };
const op = (number) => number.toString(16).padStart(32, '0');

function fixture(t, canReadOtherReceipt = () => false) {
  const directory = mkdtempSync(join(tmpdir(), 'exam-answer-save-'));
  const db = openDatabase(join(directory, 'exam.sqlite3'));
  let time = { utc_ms: 1000, mono_ms: 100n };
  const timers = new DeadlineTimers(db, () => {}, () => time);
  t.after(() => {
    timers.stop();
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  db.exec(`INSERT INTO users (id, username_key, display_name, password_hash, created_at)
    VALUES (1, 'host', 'Host', 'fixture', 1), (2, 'student', 'Student', 'fixture', 1);
    INSERT INTO topics (id, name, name_key, created_at, updated_at) VALUES (1, 'Mạng', 'Mạng', 1, 1);
    INSERT INTO questions (topic_id, difficulty, prompt, option_a, option_b, option_c, option_d,
      correct_option, updated_by, updated_at) VALUES (1, 'EASY', 'Câu hỏi', 'a', 'b', 'c', 'd', 'D', 1, 1);
    INSERT INTO rooms (id, owner_id, name, topic_id, easy_count, medium_count, hard_count,
      duration_seconds, created_at, waiting_expires_at) VALUES (1, 1, 'Phòng', 1, 1, 0, 0, 60, 1, 1800001);
    INSERT INTO room_members (room_id, user_id, joined_at) VALUES (1, 1, 1), (1, 2, 1);`);
  const generator = new AttemptGenerator(db);
  const rooms = new RoomsRepository(db);
  assert.equal(withTransaction(db, () => {
    const result = generator.prepareRoomAttempts('1', ['1', '2'],
      { topic_id: '1', easy_count: 1, medium_count: 0, hard_count: 0, duration_seconds: 60 });
    assert.equal(result.ok, true);
    db.exec('UPDATE attempts SET started_at = 1000, deadline_at = 61000 WHERE room_id = 1');
    assert.equal(rooms.start('1', 1, 1000, 61000), true);
    return result;
  }).ok, true);
  timers.register({ kind: 'ROOM', id: '1' }, 60100n, () => {});
  const saver = new AnswerSave(db, timers, canReadOtherReceipt, () => {
    assert.equal(db.isTransaction, true);
    return time;
  });
  return { db, saver, timers, setClock: (value) => { time = value; } };
}

test('ghi theo revision và replay kết quả cũ sau chốt bài', (t) => {
  const { db, saver } = fixture(t);
  const saved = { attempt_id: '1', position: 1, selected_option: 'B', revision: 1, saved_at: 1000 };
  assert.deepEqual(saver.save('1', op(1), body), { ok: true, value: { body: saved, replayed: false } });
  const next = { ...body, selected_option: 'C', expected_revision: 1 };
  assert.equal(saver.save('1', op(2), next).value.body.revision, 2);
  const stale = saver.save('1', op(3), body);
  assert.deepEqual(stale.error, { code: 'REVISION_CONFLICT', effect: 'NONE', details: { current_revision: 2 } });
  db.exec(`UPDATE attempts SET state = 'FINALIZED', finalized_at = 1001, finalize_reason = 'EARLY_SUBMIT',
    correct_count = 0 WHERE id = 1;`);
  assert.deepEqual(saver.save('1', op(1), body), { ok: true, value: { body: saved, replayed: true } });
  assert.equal(saver.save('1', op(1), next).error.code, 'OPERATION_CONFLICT');
  assert.equal(saver.save('1', op(4), body).error.code, 'ATTEMPT_FINALIZED');
  assert.deepEqual({ ...db.prepare('SELECT selected_option, revision FROM answers').get() }, { selected_option: 'C', revision: 2 });
  const persisted = new OperationsRepository(db).lookup('1', op(1), () => true);
  assert.deepEqual(persisted.value.body, saved);
  assert.equal(db.prepare('SELECT count(*) AS n FROM operations').get().n, 2);
});

test('quyền, vị trí câu, hết hạn và trần revision đều từ chối ghi', (t) => {
  const { db, saver, setClock, timers } = fixture(t);
  assert.equal(saver.save(null, op(1), body).error.code, 'AUTH_REQUIRED');
  assert.equal(saver.save('2', op(1), body).error.code, 'NOT_FOUND');
  assert.equal(saver.save('1', op(1), { ...body, position: 2 }).error.code, 'NOT_FOUND');
  assert.equal(saver.save('1', op(1), { ...body, selected_option: 'X' }).error.details.field, 'selected_option');
  assert.equal(saver.save('1', op(1), { ...body, correct_option: 'D' }).error.code, 'INVALID_ARGUMENT');
  setClock({ utc_ms: 90000, mono_ms: 60099n });
  assert.equal(saver.save('1', op(1), body).ok, true);
  db.exec('UPDATE answers SET revision = 2147483647');
  assert.equal(saver.save('1', op(2), { ...body, expected_revision: 2147483647 }).error.code, 'RESOURCE_LIMIT');
  setClock({ utc_ms: 10, mono_ms: 60100n });
  assert.equal(saver.save('1', op(2), body).error.code, 'FINALIZATION_PENDING');
  db.exec(`UPDATE attempts SET state = 'FINALIZED', finalized_at = 61000, finalize_reason = 'TIME_EXPIRED',
    correct_count = 0 WHERE id = 1;`);
  timers.cancel({ kind: 'ROOM', id: '1' });
  assert.equal(saver.save('2', op(2), { ...body, attempt_id: '2' }).error.code, 'INTERNAL_ERROR');
  assert.equal(saver.save('1', op(2), body).error.code, 'DEADLINE_EXCEEDED');
  assert.equal(db.prepare('SELECT count(*) AS n FROM operations').get().n, 1);
});

test('receipt lỗi thì rollback answer, retry cùng op sau phục hồi lưu đúng một lần', (t) => {
  const { db, saver } = fixture(t);
  db.exec(`CREATE TRIGGER fixture_abort_receipt BEFORE INSERT ON operations
    BEGIN SELECT RAISE(ABORT, 'fixture receipt failure'); END;`);
  assert.equal(saver.save('1', op(1), body).error.code, 'DATABASE_ERROR');
  assert.equal(db.prepare('SELECT count(*) AS n FROM answers').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM operations').get().n, 0);
  db.exec('DROP TRIGGER fixture_abort_receipt');
  assert.equal(saver.save('1', op(1), body).value.body.revision, 1);
  assert.equal(saver.save('1', op(1), body).value.replayed, true);
});

test('bài luyện dùng deadline riêng, trùng op lệnh khác kiểm quyền tài nguyên gốc', (t) => {
  let allowed = false;
  const { db, saver, timers } = fixture(t, (userId, type, resourceId) => {
    assert.deepEqual([userId, type, resourceId], ['1', 'room.create', '1']);
    return allowed;
  });
  const operations = new OperationsRepository(db);
  assert.equal(withTransaction(db, () => {
    operations.record('1', op(1), '1', 'f'.repeat(64), { type: 'room.create', body: { room_id: '1' } }, 1);
    return { ok: true, value: null };
  }).ok, true);
  assert.equal(saver.save('1', op(1), body).error.code, 'FORBIDDEN');
  allowed = true;
  assert.equal(saver.save('1', op(1), body).error.code, 'OPERATION_CONFLICT');

  db.exec(`INSERT INTO attempts (id, user_id, kind, topic_id, easy_count, medium_count, hard_count,
      duration_seconds, total_count, started_at, deadline_at) VALUES (3, 1, 'PRACTICE', 1, 1, 0, 0, 60, 1, 1, 60001);
    INSERT INTO attempt_items VALUES (3, 1, 1, 1, 1, 'Mạng', 'EASY', 'Câu hỏi', 'a', 'b', 'c', 'd', 'D');`);
  timers.register({ kind: 'PRACTICE', id: '3' }, 100n, () => {});
  const practice = { ...body, attempt_id: '3' };
  assert.equal(saver.save('1', op(2), practice).error.code, 'FINALIZATION_PENDING');
  timers.register({ kind: 'PRACTICE', id: '3' }, 101n, () => {});
  assert.equal(saver.save('1', op(2), practice).value.body.revision, 1);
});
