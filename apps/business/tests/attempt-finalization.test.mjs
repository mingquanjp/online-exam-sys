/** @file Kiểm chấm từ snapshot, nộp lại và tính nguyên tử khi chốt bài của cả roster. */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AnswerSave } from '../dist/domain/answer-save.js';
import { AttemptFinalizer } from '../dist/domain/attempt-finalizer.js';
import { AttemptSubmit } from '../dist/domain/attempt-submit.js';
import { DeadlineTimers } from '../dist/domain/deadline-timers.js';
import { AttemptGenerator } from '../dist/storage/attempt-generator.js';
import { openDatabase, withTransaction } from '../dist/storage/database.js';
import { RoomsRepository } from '../dist/storage/rooms-repository.js';

const op = (n) => n.toString(16).padStart(32, '0');
const body = { attempt_id: '1' };

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'exam-finalization-'));
  const db = openDatabase(join(directory, 'exam.sqlite3'));
  let current = { utc_ms: 1000, mono_ms: 100n };
  const now = () => current;
  const timers = new DeadlineTimers(db, () => {}, now);
  t.after(() => {
    timers.stop();
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  db.exec(`INSERT INTO users (id, username_key, display_name, password_hash, created_at) VALUES
    (1, 'host', 'Host', 'fixture', 1), (2, 'student', 'Student', 'fixture', 1), (3, 'practice', 'Practice', 'fixture', 1);
    INSERT INTO topics (id, name, name_key, created_at, updated_at) VALUES (1, 'Mạng', 'Mạng', 1, 1);
    WITH RECURSIVE seq(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM seq WHERE n < 16)
    INSERT INTO questions (id, topic_id, difficulty, prompt, option_a, option_b, option_c, option_d,
      correct_option, updated_by, updated_at) SELECT n, 1, 'EASY', 'Câu ' || n, 'a', 'b', 'c', 'd', 'D', 1, 1 FROM seq;
    INSERT INTO rooms (id, owner_id, name, topic_id, easy_count, medium_count, hard_count,
      duration_seconds, created_at, waiting_expires_at) VALUES (1, 1, 'Phòng', 1, 16, 0, 0, 60, 1, 1800001);
    INSERT INTO room_members (room_id, user_id, joined_at) VALUES (1, 1, 1), (1, 2, 1);
    INSERT INTO user_activity (user_id, room_id) VALUES (1, 1), (2, 1);`);
  const generator = new AttemptGenerator(db);
  const rooms = new RoomsRepository(db);
  assert.equal(withTransaction(db, () => {
    const result = generator.prepareRoomAttempts('1', ['1', '2'],
      { topic_id: '1', easy_count: 16, medium_count: 0, hard_count: 0, duration_seconds: 60 });
    assert.equal(result.ok, true);
    db.exec('UPDATE attempts SET started_at = 1000, deadline_at = 61000 WHERE room_id = 1');
    assert.equal(rooms.start('1', 1, 1000, 61000), true);
    return result;
  }).ok, true);
  timers.register({ kind: 'ROOM', id: '1' }, 60100n, () => {});
  const finalizer = new AttemptFinalizer(db);
  const submit = new AttemptSubmit(db, finalizer, timers, () => false, now);
  const answers = new AnswerSave(db, timers, () => false, now);
  return { db, finalizer, submit, answers, timers, setClock: (value) => { current = value; } };
}

test('chấm từ snapshot, 1/16 làm tròn 0.63 và nộp lại giữ nguyên kết quả', (t) => {
  const { db, finalizer, submit, answers, setClock } = fixture(t);
  assert.equal(submit.submit(null, op(1), body).error.code, 'AUTH_REQUIRED');
  assert.equal(submit.submit('2', op(1), body).error.code, 'NOT_FOUND');
  assert.equal(answers.save('1', op(1), { ...body, position: 1, selected_option: 'D', expected_revision: 0 }).ok, true);
  assert.equal(submit.submit('1', op(1), body).error.code, 'OPERATION_CONFLICT');
  db.exec("UPDATE questions SET correct_option = 'A', active = 0");
  const ack = { attempt_id: '1', state: 'FINALIZED', finalized_at: 1000, finalize_reason: 'EARLY_SUBMIT' };
  assert.deepEqual(submit.submit('1', op(2), body),
    { ok: true, value: { body: ack, replayed: false, finalizedActivity: { kind: 'ROOM', id: '1' } } });
  assert.deepEqual(withTransaction(db, () => finalizer.finalizeAttempt('1', 'DEADLINE', 2000)).value,
    { ...ack, score: { correct_count: 1, total_count: 16, score_text: '0.63' } });
  setClock({ utc_ms: 61000, mono_ms: 60100n });
  assert.deepEqual(submit.submit('1', op(2), body).value, { body: ack, replayed: true, finalizedActivity: null });
  assert.deepEqual(submit.submit('1', op(3), body).value, { body: ack, replayed: false, finalizedActivity: null });
  assert.deepEqual(JSON.parse(db.prepare('SELECT receipt FROM operations WHERE operation_id = ?').get(op(3)).receipt), ack);
  assert.equal(db.prepare('SELECT count(*) AS n FROM user_activity WHERE room_id = 1').get().n, 2);
  assert.equal(submit.submit('2', op(4), { attempt_id: '2' }).error.code, 'FINALIZATION_PENDING');
  assert.equal(withTransaction(db, () => finalizer.finalizeRoom('1', 'DEADLINE', 61000)).ok, true);
  assert.equal(submit.submit('2', op(4), { attempt_id: '2' }).error.code, 'DEADLINE_EXCEEDED');
});

test('chốt phòng trong transaction caller, lỗi giữa roster rollback cả phòng và chỗ giữ', (t) => {
  const { db, finalizer, submit } = fixture(t);
  assert.throws(() => finalizer.finalizeRoom('1', 'HOST_END', 2000), /caller-owned transaction/);
  db.exec(`CREATE TRIGGER fixture_fail_room BEFORE UPDATE OF state ON attempts
    WHEN NEW.id = 2 BEGIN SELECT RAISE(ABORT, 'fixture room error'); END;`);
  assert.equal(withTransaction(db, () => finalizer.finalizeRoom('1', 'HOST_END', 2000)).error.code, 'DATABASE_ERROR');
  assert.equal(db.prepare("SELECT count(*) AS n FROM attempts WHERE state = 'OPEN'").get().n, 2);
  assert.equal(db.prepare('SELECT state FROM rooms WHERE id = 1').get().state, 'RUNNING');
  assert.equal(db.prepare('SELECT count(*) AS n FROM user_activity').get().n, 2);
  db.exec('DROP TRIGGER fixture_fail_room');
  const result = withTransaction(db, () => finalizer.finalizeRoom('1', 'HOST_END', 3000));
  assert.deepEqual(result.value.map((outcome) => [outcome.attempt_id, outcome.finalize_reason]),
    [['1', 'HOST_END'], ['2', 'HOST_END']]);
  assert.equal(db.prepare('SELECT state FROM rooms WHERE id = 1').get().state, 'ENDED');
  assert.equal(db.prepare('SELECT count(*) AS n FROM user_activity').get().n, 0);
  assert.deepEqual(withTransaction(db, () => finalizer.finalizeRoom('1', 'DEADLINE', 4000)), result);
  assert.equal(submit.submit('1', op(2), body).error.code, 'ATTEMPT_FINALIZED');
});

test('receipt lỗi thì rollback kết quả và reservation của bài luyện', (t) => {
  const { db, timers, submit } = fixture(t);
  db.exec(`INSERT INTO attempts (id, user_id, kind, topic_id, easy_count, medium_count, hard_count,
      duration_seconds, total_count, started_at, deadline_at) VALUES (3, 3, 'PRACTICE', 1, 1, 0, 0, 60, 1, 1000, 61000);
    INSERT INTO attempt_items VALUES (3, 1, 1, 1, 1, 'Mạng', 'EASY', 'Câu 1', 'a', 'b', 'c', 'd', 'D');
    INSERT INTO user_activity (user_id, practice_attempt_id) VALUES (3, 3);
    CREATE TRIGGER fixture_fail_receipt BEFORE INSERT ON operations
    BEGIN SELECT RAISE(ABORT, 'fixture receipt error'); END;`);
  timers.register({ kind: 'PRACTICE', id: '3' }, 60100n, () => {});
  assert.equal(submit.submit('3', op(1), { attempt_id: '3' }).error.code, 'DATABASE_ERROR');
  assert.equal(db.prepare('SELECT state FROM attempts WHERE id = 3').get().state, 'OPEN');
  assert.equal(db.prepare('SELECT practice_attempt_id FROM user_activity WHERE user_id = 3').get().practice_attempt_id, 3);
  assert.equal(db.prepare('SELECT count(*) AS n FROM operations').get().n, 0);
  db.exec('DROP TRIGGER fixture_fail_receipt');
  assert.deepEqual(submit.submit('3', op(1), { attempt_id: '3' }).value.finalizedActivity, { kind: 'PRACTICE', id: '3' });
  assert.equal(db.prepare('SELECT 1 FROM user_activity WHERE user_id = 3').get(), undefined);
  assert.equal(db.prepare('SELECT count(*) AS n FROM user_activity WHERE room_id = 1').get().n, 2);
});
