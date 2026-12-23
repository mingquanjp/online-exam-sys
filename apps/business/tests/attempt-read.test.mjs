/** @file Kiểm quyền chính chủ và cursor theo số byte của trang đề snapshot. */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AttemptRead } from '../dist/domain/attempt-read.js';
import { DeadlineTimers } from '../dist/domain/deadline-timers.js';
import { AttemptGenerator } from '../dist/storage/attempt-generator.js';
import { openDatabase, withTransaction } from '../dist/storage/database.js';
import { RoomsRepository } from '../dist/storage/rooms-repository.js';
import { channelLimits } from '../dist/validation/strict-json.js';

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'exam-attempt-read-'));
  const db = openDatabase(join(directory, 'exam.sqlite3'));
  let reading = { utc_ms: 1000, mono_ms: 100n };
  const now = () => reading;
  const timers = new DeadlineTimers(db, () => {}, now);
  t.after(() => {
    timers.stop();
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  db.exec(`INSERT INTO users (id, username_key, display_name, password_hash, created_at)
    VALUES (1, 'host', 'Host', 'fixture', 1), (2, 'student', 'Student', 'fixture', 1);
    INSERT INTO topics (id, name, name_key, created_at, updated_at) VALUES (1, 'Mạng', 'Mạng', 1, 1);
    INSERT INTO rooms (id, owner_id, name, topic_id, easy_count, medium_count, hard_count,
      duration_seconds, created_at, waiting_expires_at) VALUES (1, 1, 'Phòng', 1, 6, 0, 0, 60, 1, 1800001);
    INSERT INTO room_members (room_id, user_id, joined_at) VALUES (1, 1, 1), (1, 2, 1);`);
  const insert = db.prepare(`INSERT INTO questions (topic_id, difficulty, prompt, option_a, option_b,
    option_c, option_d, correct_option, updated_by, updated_at) VALUES (1, 'EASY', ?, ?, ?, ?, ?, 'D', 1, 1)`);
  for (let index = 0; index < 6; index++) {
    insert.run('"'.repeat(4095) + index, ...Array(4).fill('\\'.repeat(1024)));
  }
  const generator = new AttemptGenerator(db);
  const rooms = new RoomsRepository(db);
  const prepared = withTransaction(db, () => {
    const result = generator.prepareRoomAttempts('1', ['1', '2'],
      { topic_id: '1', easy_count: 6, medium_count: 0, hard_count: 0, duration_seconds: 60 });
    assert.equal(result.ok, true);
    db.exec('UPDATE attempts SET started_at = 1000, deadline_at = 61000 WHERE room_id = 1');
    assert.equal(rooms.start('1', 1, 1000, 61000), true);
    return result;
  });
  assert.equal(prepared.ok, true);
  timers.register({ kind: 'ROOM', id: '1' }, 60100n, () => {});
  return { db, reader: new AttemptRead(db, timers, now), timers, setClock: (value) => { reading = value; } };
}

test('chỉ chính chủ đọc được metadata hoặc đề, validate ID và cursor theo schema', (t) => {
  const { reader } = fixture(t);
  assert.equal(reader.get(null, { attempt_id: '1' }).error.code, 'AUTH_REQUIRED');
  for (const attempt_id of ['2', '999']) {
    assert.equal(reader.get('1', { attempt_id }).error.code, 'NOT_FOUND');
    assert.equal(reader.items('1', { attempt_id, after_position: 100 }).error.code, 'NOT_FOUND');
  }
  assert.throws(() => reader.get('1', { attempt_id: 1 }), { field: 'attempt_id' });
  assert.throws(() => reader.items('1', { attempt_id: '1', after_position: 0, limit: 6 }), { field: 'limit' });
});

test('metadata lấy deadline monotonic, answers đúng bài và cờ kết quả theo trạng thái phòng', (t) => {
  const { reader, db, setClock, timers } = fixture(t);
  db.exec(`INSERT INTO answers (attempt_id, position, selected_option, revision, saved_at)
    VALUES (1, 3, 'B', 2, 15), (1, 1, 'A', 1, 12), (2, 1, 'D', 5, 19);`);
  setClock({ utc_ms: 90000, mono_ms: 60099n });
  assert.deepEqual(reader.get('1', { attempt_id: '1' }).value, {
    attempt: { attempt_id: '1', room_id: '1', kind: 'EXAM', state: 'OPEN',
      config: { topic_id: '1', easy_count: 6, medium_count: 0, hard_count: 0, duration_seconds: 60 },
      total_count: 6, started_at: 1000, deadline_at: 61000, finalized_at: null, finalize_reason: null,
      writable: true, result_available: false, server_time_ms: 90000, remaining_ms: 1 },
    answers: [{ position: 1, selected_option: 'A', revision: 1, saved_at: 12 },
      { position: 3, selected_option: 'B', revision: 2, saved_at: 15 }],
  });
  setClock({ utc_ms: 800, mono_ms: 60100n });
  const expired = reader.get('1', { attempt_id: '1' }).value.attempt;
  assert.deepEqual([expired.state, expired.writable, expired.remaining_ms], ['OPEN', false, 0]);
  timers.cancel({ kind: 'ROOM', id: '1' });
  assert.equal(reader.get('1', { attempt_id: '1' }).error.code, 'INTERNAL_ERROR');
  db.exec(`UPDATE attempts SET state = 'FINALIZED', finalized_at = 2000, finalize_reason = 'EARLY_SUBMIT',
    correct_count = 1 WHERE id = 1;`);
  const submitted = reader.get('1', { attempt_id: '1' }).value.attempt;
  assert.deepEqual([submitted.writable, submitted.remaining_ms, submitted.result_available], [false, 0, false]);
  db.exec("UPDATE rooms SET state = 'ENDED', ended_at = 3000 WHERE id = 1");
  const published = reader.get('1', { attempt_id: '1' }).value.attempt;
  assert.equal(published.result_available, true);
  assert.equal(Object.hasOwn(published, 'correct_count'), false);
  db.exec(`INSERT INTO attempts (id, user_id, kind, state, easy_count, medium_count, hard_count, duration_seconds,
    total_count, started_at, deadline_at, finalized_at, finalize_reason, correct_count)
    VALUES (9007199254740993, 1, 'PRACTICE', 'FINALIZED', 1, 0, 0, 60, 1, 1, 60001, 10, 'EARLY_SUBMIT', 1);`);
  const practice = reader.get('1', { attempt_id: '9007199254740993' }).value.attempt;
  assert.deepEqual([practice.attempt_id, practice.room_id, practice.result_available], ['9007199254740993', null, true]);
  db.exec(`UPDATE attempts SET state = 'OPEN', finalized_at = NULL, finalize_reason = NULL, correct_count = NULL
    WHERE id = 9007199254740993;`);
  timers.register({ kind: 'PRACTICE', id: practice.attempt_id }, 60200n, () => {});
  const activePractice = reader.get('1', { attempt_id: practice.attempt_id }).value.attempt;
  assert.deepEqual([activePractice.writable, activePractice.remaining_ms, activePractice.result_available], [true, 100, false]);
});

test('phân trang snapshot thật theo byte đã escape, giữ cursor và nội dung sau khi sửa kho', (t) => {
  const { reader, db } = fixture(t);
  const first = reader.items('1', { attempt_id: '1', after_position: 0 }).value;
  assert.ok(first.items.length > 0 && first.items.length < 5);
  assert.equal(first.next_after_position, first.items.at(-1).position);
  db.exec(`UPDATE questions SET prompt = 'Đã sửa', correct_option = 'A', active = 0;
    UPDATE topics SET name = 'Đã đổi', name_key = 'Đã đổi' WHERE id = 1;`);
  const retry = reader.items('1', { attempt_id: '1', after_position: 0 }).value;
  assert.deepEqual(retry, first);
  const positions = [];
  let after_position = 0;
  do {
    const page = reader.items('1', { attempt_id: '1', after_position }).value;
    const envelope = { v: 1, kind: 'response', request_id: '0'.repeat(32), type: 'attempt.items',
      operation_id: null, ok: true, effect: 'NONE', replayed: false, body: page, error: null };
    assert.ok(Buffer.byteLength(JSON.stringify(envelope)) <= channelLimits('NET').bytes);
    for (const item of page.items) {
      assert.deepEqual(Object.keys(item).sort(), ['difficulty', 'options', 'position', 'prompt', 'topic_name']);
      assert.equal(item.topic_name, 'Mạng');
      assert.equal(item.prompt.length, 4096);
      positions.push(item.position);
    }
    assert.equal(page.next_after_position, page.has_more ? positions.at(-1) : null);
    after_position = page.next_after_position;
  } while (after_position !== null);
  assert.deepEqual(positions, [1, 2, 3, 4, 5, 6]);
  const last = reader.items('1', { attempt_id: '1', after_position: 5, limit: 1 }).value;
  assert.deepEqual([last.items.map((item) => item.position), last.next_after_position, last.has_more], [[6], null, false]);
  assert.deepEqual(reader.items('1', { attempt_id: '1', after_position: 6 }).value,
    { attempt_id: '1', items: [], next_after_position: null, has_more: false });
});
