/** @file Kiểm cả roster được cấp đề riêng, snapshot giữ nội dung cũ và rollback nếu sinh dở. */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Practice } from '../dist/domain/practice.js';
import { AttemptFinalizer } from '../dist/domain/attempt-finalizer.js';
import { DeadlineTimers } from '../dist/domain/deadline-timers.js';
import { PublishedResults } from '../dist/domain/published-results.js';
import { AttemptGenerator } from '../dist/storage/attempt-generator.js';
import { openDatabase, withTransaction } from '../dist/storage/database.js';
import { RoomsRepository } from '../dist/storage/rooms-repository.js';

const config = { topic_id: '1', easy_count: 4, medium_count: 5, hard_count: 3, duration_seconds: 60 };
const roster = ['1', '2'];

function openFixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'exam-generator-'));
  const db = openDatabase(join(directory, 'exam.sqlite3'));
  t.after(() => {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  db.exec(`
    INSERT INTO users (id, username_key, display_name, password_hash, created_at) VALUES
      (1, 'host', 'Host', 'fixture', 1), (2, 'student', 'Student', 'fixture', 1);
    INSERT INTO topics (id, name, name_key, active, created_at, updated_at) VALUES
      (1, 'Mạng', 'Mạng', 1, 1, 1), (2, 'SQL', 'SQL', 1, 1, 1), (3, 'Ẩn', 'Ẩn', 0, 1, 1);
    INSERT INTO rooms (id, owner_id, name, topic_id, easy_count, medium_count, hard_count,
      duration_seconds, created_at, waiting_expires_at)
    VALUES (1, 1, 'Fixture', 1, 4, 5, 3, 60, 1, 1800001);
    INSERT INTO room_members (room_id, user_id, joined_at) VALUES (1, 1, 1), (1, 2, 1);
    WITH source(n) AS (VALUES (1), (2), (3), (4), (5), (6), (7), (8),
      (9), (10), (11), (12), (13), (14), (15))
    INSERT INTO questions (id, topic_id, difficulty, prompt, option_a, option_b, option_c, option_d,
      correct_option, version, active, updated_by, updated_at)
    SELECT 9007199254740992 + n, CASE n WHEN 14 THEN 2 WHEN 15 THEN 3 ELSE 1 END,
      CASE WHEN n <= 4 THEN 'EASY' WHEN n <= 9 THEN 'MEDIUM' ELSE 'HARD' END,
      'Câu ' || n, 'a', 'b', 'c', 'd', 'D', 2, n <> 13, 1, 1 FROM source;
  `);
  return db;
}

test('tạo 12 snapshot cho mỗi thành viên, giữ ID int64 và nội dung gốc', (t) => {
  const db = openFixture(t);
  const generator = new AttemptGenerator(db);
  const rooms = new RoomsRepository(db);
  const result = withTransaction(db, () => {
    const prepared = generator.prepareRoomAttempts('1', roster, config);
    assert.equal(prepared.ok, true);
    // Handler bắt đầu phòng sẽ đặt cùng mốc giờ sau khi cả hai đề đã sẵn sàng.
    db.exec('UPDATE attempts SET started_at = 100, deadline_at = 60100 WHERE room_id = 1');
    assert.equal(rooms.start('1', 1, 100, 60100), true);
    return prepared;
  });
  assert.deepEqual(result, { ok: true, value: [
    { attempt_id: '1', user_id: '1' }, { attempt_id: '2', user_id: '2' },
  ] });

  db.exec(`UPDATE questions SET prompt = 'Đã sửa', option_d = 'Khác',
    version = 3, correct_option = 'A', active = 0;
    UPDATE topics SET name = 'Đã đổi', name_key = 'Đã đổi', active = 0 WHERE id = 1;`);
  const snapshot = db.prepare('SELECT * FROM attempt_items WHERE attempt_id = ? ORDER BY position');
  snapshot.setReadBigInts(true);
  for (const attempt of result.value) {
    const items = snapshot.all(BigInt(attempt.attempt_id));
    assert.deepEqual(items.map((item) => Number(item.position)), Array.from({ length: 12 }, (_, i) => i + 1));
    for (const [difficulty, count] of [['EASY', 4], ['MEDIUM', 5], ['HARD', 3]]) {
      assert.equal(items.filter((item) => item.difficulty === difficulty).length, count);
    }
    assert.deepEqual(new Set(items.map((item) => item.source_question_id)),
      new Set(Array.from({ length: 12 }, (_, i) => 9007199254740993n + BigInt(i))));
    for (const item of items) {
      assert.equal(item.topic_id, 1n);
      assert.equal(item.topic_name_snapshot, 'Mạng');
      assert.equal(item.source_version, 2n);
      assert.equal(item.prompt_snapshot, `Câu ${item.source_question_id - 9007199254740992n}`);
      assert.deepEqual([item.option_a_snapshot, item.option_b_snapshot, item.option_c_snapshot,
        item.option_d_snapshot, item.correct_option_snapshot], ['a', 'b', 'c', 'd', 'D']);
    }
  }
});

test('thiếu câu trả số khả dụng theo chủ đề, NULL lấy mọi chủ đề active', (t) => {
  const db = openFixture(t);
  const generator = new AttemptGenerator(db);
  const moreHard = { ...config, hard_count: 4 };
  assert.deepEqual(withTransaction(db, () => generator.prepareRoomAttempts('1', roster, moreHard)), {
    ok: false, error: { code: 'INSUFFICIENT_QUESTIONS', effect: 'NONE',
      details: { available: { easy: 4, medium: 5, hard: 3 } } },
  });
  assert.equal(db.prepare('SELECT count(*) AS total FROM attempts').get().total, 0);
  db.exec('BEGIN');
  try {
    const result = generator.prepareRoomAttempts('1', roster, { ...moreHard, topic_id: null });
    assert.equal(result.ok, true);
    assert.equal(db.prepare('SELECT count(*) AS total FROM attempt_items WHERE topic_id = 2').get().total, 2);
    assert.equal(db.prepare('SELECT count(*) AS total FROM attempt_items WHERE topic_id = 3').get().total, 0);
  } finally {
    db.exec('ROLLBACK');
  }
});

test('lỗi SQLite khi ghi snapshot người thứ hai rollback cả lượt', (t) => {
  const db = openFixture(t);
  const generator = new AttemptGenerator(db);
  db.exec(`CREATE TRIGGER fixture_fail_second BEFORE INSERT ON attempt_items
    WHEN (SELECT user_id FROM attempts WHERE id = NEW.attempt_id) = 2
      AND (SELECT count(*) FROM attempt_items) = 12
    BEGIN SELECT RAISE(ABORT, 'fixture second attempt'); END;`);
  assert.throws(() => generator.prepareRoomAttempts('1', roster, config), /caller-owned transaction/);
  const result = withTransaction(db, () => generator.prepareRoomAttempts('1', roster, config));
  assert.equal(result.error.code, 'DATABASE_ERROR');
  assert.equal(db.prepare('SELECT count(*) AS total FROM attempts').get().total, 0);
  assert.equal(db.prepare('SELECT count(*) AS total FROM attempt_items').get().total, 0);
  assert.equal(db.prepare('SELECT state FROM rooms WHERE id = 1').get().state, 'WAITING');
});

test('practice dùng cùng snapshot, retry start giữ deadline, rollback không giữ chỗ và timer chốt đúng một lần', (t) => {
  const db = openFixture(t);
  let now = { utc_ms: 100, mono_ms: 0n };
  const timers = new DeadlineTimers(db, () => {}, () => now);
  const changed = [];
  t.after(() => timers.stop());
  const practice = new Practice(db, timers, new AttemptFinalizer(db), () => true,
    (user, type, id) => user === '2' && type === 'practice.start' && typeof id === 'string',
    (user, attempt) => changed.push({ user, attempt }), () => assert.fail('unexpected expiry error'), () => now);
  const operation = 'a'.repeat(32);
  db.exec("CREATE TRIGGER fail_receipt BEFORE INSERT ON operations BEGIN SELECT RAISE(ABORT, 'fixture'); END");
  assert.equal(practice.start('2', operation, { config }).error.code, 'DATABASE_ERROR');
  for (const table of ['attempts', 'attempt_items', 'operations', 'user_activity']) {
    assert.equal(db.prepare('SELECT count(*) AS n FROM ' + table).get().n, 0);
  }
  assert.equal(timers.size, 0);
  db.exec('DROP TRIGGER fail_receipt');
  assert.equal(practice.start('2', operation, { config: { ...config, hard_count: 4 } }).error.code, 'INSUFFICIENT_QUESTIONS');
  const started = practice.start('2', operation, { config }).value;
  const id = started.body.attempt.attempt_id;
  assert.equal(started.body.attempt.room_id, null);
  assert.equal(started.body.attempt.deadline_at, 60100);
  assert.equal(timers.getDeadline({ kind: 'PRACTICE', id }), 60000n);
  assert.equal(db.prepare('SELECT count(*) AS n FROM attempt_items').get().n, 12);
  assert.equal(practice.start('2', 'b'.repeat(32), { config }).error.code, 'ACTIVE_ACTIVITY');
  now = { utc_ms: 60100, mono_ms: 60000n };
  assert.equal(timers.runDue(), 1);
  assert.equal(timers.runDue(), 0);
  assert.deepEqual(changed, [{ user: '2', attempt: id }]);
  assert.equal(db.prepare('SELECT count(*) AS n FROM user_activity').get().n, 0);
  const result = new PublishedResults(db).get('2', { attempt_id: id });
  assert.equal(result.value.result.finalize_reason, 'TIME_EXPIRED');
  assert.equal(result.value.result.score.correct_count, 0);
  assert.deepEqual(practice.start('2', operation, { config }).value, { ...started, replayed: true });
  assert.equal(practice.start('2', operation, { config: { ...config, duration_seconds: 90 } }).error.code, 'OPERATION_CONFLICT');
});
