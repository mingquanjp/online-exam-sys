/** @file Dựng phòng với SQLite và clock điều khiển để kiểm roster, deadline, state và receipt. */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Writable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { LogQueue } from '../dist/bridge/log.js';
import { enableLoadMetrics, disableLoadMetrics } from '../dist/bridge/load-metrics.js';
import { RoomService } from '../dist/domain/room-service.js';
import { DeadlineTimers } from '../dist/domain/deadline-timers.js';
import { openDatabase, withTransaction } from '../dist/storage/database.js';
import { CatalogRepository } from '../dist/storage/catalog-repository.js';
import { AttemptGenerator } from '../dist/storage/attempt-generator.js';
import { AttemptRead } from '../dist/domain/attempt-read.js';
import { AnswerSave } from '../dist/domain/answer-save.js';
import { AttemptSubmit } from '../dist/domain/attempt-submit.js';
import { AttemptFinalizer } from '../dist/domain/attempt-finalizer.js';
import { PublishedResults } from '../dist/domain/published-results.js';

const config = { topic_id: '1', easy_count: 1, medium_count: 1, hard_count: 1, duration_seconds: 900 };
const operation = (n) => n.toString(16).padStart(32, '0');
const startBody = { room_id: '1', expected_config_version: 1 };

/** @brief DB/timer thật, clock điều khiển; mỗi test dùng dataset tạm độc lập. */
function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'exam-room-'));
  const db = openDatabase(join(directory, 'exam.sqlite3'));
  let time = { utc_ms: 1000, mono_ms: 100n };
  let admission = true;
  let index = 0;
  const events = [];
  const finalizationFailures = [];
  const online = new Set(['1']);
  const timers = new DeadlineTimers(db, () => {}, () => time);
  const insert = db.prepare(`INSERT INTO users (id, username_key, display_name, password_hash, created_at)
    VALUES (?, ?, ?, 'private-fixture-hash', 1)`);
  for (let n = 1; n <= 55; n++) {
    insert.run(n, `user_${n}`, `Thí sinh ${n}`);
  }
  db.exec(`INSERT INTO topics (id, name, name_key, active, created_at, updated_at) VALUES
    (1, 'TCP/UDP', 'TCP/UDP', 1, 1, 1), (2, 'Khác', 'Khác', 1, 1, 1), (3, 'Ẩn', 'Ẩn', 0, 1, 1);`);
  const question = db.prepare(`INSERT INTO questions (topic_id, difficulty, prompt, option_a, option_b, option_c, option_d,
    correct_option, active, updated_by, updated_at) VALUES (?, ?, 'fixture prompt', 'a', 'b', 'c', 'd', 'D', ?, 1, 1)`);
  for (const topic of [1, 2, 3]) {
    for (const difficulty of ['EASY', 'MEDIUM', 'HARD']) {
      question.run(topic, difficulty, 1);
      question.run(topic, difficulty, 0);
    }
  }
  const service = new RoomService(db, timers, {
    now: () => time, connected: (userId) => online.has(userId),
    allowsNewWrite: (type, alreadyInRoom) => admission || type === 'room.leave' || type === 'room.cancel' || type === 'room.end' ||
      (type === 'room.join' && alreadyInRoom),
    finalizationFailed: () => finalizationFailures.push('DATABASE_ERROR'),
    changed: (roomId, members, reason) => {
      assert.equal(db.isTransaction, false, 'event chỉ được phát sau commit');
      events.push({ roomId, members, reason });
    },
  });
  t.after(() => {
    timers.stop();
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { db, timers, service, events, online, finalizationFailures, now: () => time,
    setTime(value) { time = value; },
    setAdmission(value) { admission = value; },
    write(type, user, body, op = operation(++index)) { return service.handle(type, user, op, body); },
    create(user = '1', custom = config, op) {
      return this.write('room.create', user, { name: '  Phòng TCP  ', config: custom }, op);
    },
    read(type, user, body) { return service.handle(type, user, null, body); },
    view(room = '1', user = '1') { return this.read('room.get', user, { room_id: room }); },
    count(table) { return db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n; },
  };
}

test('tạo phòng gồm chủ/member/activity/receipt; retry không sinh thêm, DTO không lộ hash/key', (t) => {
  const f = fixture(t);
  const created = f.create('1', config, operation(99));
  assert.deepEqual(created, { ok: true, value: { body: { room_id: '1', config_version: 1 }, replayed: false } });
  assert.equal(f.create('1', config, operation(99)).value.replayed, true);
  assert.deepEqual(['rooms', 'room_members', 'user_activity', 'operations'].map((table) => f.count(table)), [1, 1, 1, 1]);
  const view = f.view().value.body;
  assert.equal(view.room.name, 'Phòng TCP');
  assert.deepEqual(view.room.config, config);
  assert.equal(view.room.capacity, 50);
  assert.equal(view.room.waiting_expires_at, 1801000);
  assert.equal(view.waiting_remaining_ms, 1800000);
  assert.equal(view.accepts_members, true);
  assert.equal(view.my_attempt_id, null);
  assert.deepEqual(view.members.map(({ user, is_owner, connected }) => [user.user_id, is_owner, connected]), [['1', true, true]]);
  assert.doesNotMatch(JSON.stringify(view), /password|hash|correct_option|source_question/);
  assert.equal(f.events.length, 1, 'replay không phát lại membership event');
});

test('schema exact/default/null, tên UTF-8, bound cấu hình và availability đúng active/topic', (t) => {
  const f = fixture(t);
  const catalog = new CatalogRepository(f.db);
  assert.deepEqual(catalog.available(null), { easy: 2, medium: 2, hard: 2 });
  assert.deepEqual(catalog.available('1'), { easy: 1, medium: 1, hard: 1 });
  assert.deepEqual(catalog.available('3'), { easy: 0, medium: 0, hard: 0 });
  for (const custom of [
    { ...config, easy_count: null }, { ...config, easy_count: -1 }, { ...config, easy_count: 1.5 },
    { ...config, easy_count: 100 }, { ...config, easy_count: 0, medium_count: 0, hard_count: 0 },
    { ...config, duration_seconds: 59 }, { ...config, duration_seconds: 7201 },
    { ...config, topic_id: '01' }, { ...config, topic_id: 1 }, { ...config, unknown: true },
  ]) {
    assert.equal(f.create('1', custom).error.code, 'INVALID_ARGUMENT');
  }
  assert.equal(f.write('room.create', '1', { name: '\n', config }).error.code, 'INVALID_ARGUMENT');
  assert.equal(f.write('room.create', '1', { name: 'x'.repeat(101), config }).error.code, 'INVALID_ARGUMENT');
  const missing = { ...config };
  delete missing.topic_id;
  assert.equal(f.create('1', missing).error.code, 'INVALID_ARGUMENT');
  for (const topic of ['3', '999']) {
    assert.equal(f.create('1', { ...config, topic_id: topic }).error.code, 'INSUFFICIENT_QUESTIONS');
  }
  assert.deepEqual(f.create('1', { ...config, hard_count: 2 }).error.details.available, { easy: 1, medium: 1, hard: 1 });
  assert.equal(f.count('rooms'), 0);
  assert.equal(f.create('1', { ...config, topic_id: null, easy_count: 2, duration_seconds: 7200 }).ok, true);
});

test('cấu hình chỉ chủ, kiểm version, thay toàn cấu hình, không gia hạn chờ', (t) => {
  const f = fixture(t);
  f.create();
  const body = { room_id: '1', expected_config_version: 1, name: 'Mới', config: { ...config, topic_id: null } };
  assert.equal(f.write('room.configure', '2', body).error.code, 'FORBIDDEN');
  assert.equal(f.write('room.configure', '1', { ...body, expected_config_version: 0 }).error.code, 'VERSION_CONFLICT');
  assert.equal(f.write('room.configure', '1', { ...body, config: { ...config, hard_count: 2 } }).error.code, 'INSUFFICIENT_QUESTIONS');
  f.setTime({ utc_ms: 999999, mono_ms: 200n });
  assert.deepEqual(f.write('room.configure', '1', body, operation(80)).value.body, { room_id: '1', config_version: 2 });
  assert.equal(f.write('room.configure', '1', body, operation(80)).value.replayed, true);
  assert.equal(f.view().value.body.waiting_remaining_ms, 1799900);
  assert.equal(f.view().value.body.room.waiting_expires_at, 1801000);
  assert.equal(f.events.at(-1).reason, 'CONFIG');
  f.db.exec('UPDATE rooms SET config_version = 2147483647');
  assert.equal(f.write('room.configure', '1', { ...body, expected_config_version: 2147483647 }).error.code, 'RESOURCE_LIMIT');
});

test('join lặp/leave/join lại, chủ không rời và activity không bị ghi đè', (t) => {
  const f = fixture(t);
  f.create();
  f.create('3');
  const room = { room_id: '1' };
  assert.equal(f.write('room.join', '2', room).ok, true);
  assert.equal(f.write('room.join', '2', room).ok, true);
  assert.equal(f.count('room_members'), 3);
  assert.equal(f.write('room.join', '3', room).error.code, 'ACTIVE_ACTIVITY');
  assert.equal(f.create('2').error.code, 'ACTIVE_ACTIVITY');
  assert.equal(f.write('room.leave', '1', room).error.code, 'OWNER_CANNOT_LEAVE');
  assert.equal(f.write('room.leave', '2', room, operation(100)).ok, true);
  assert.equal(f.write('room.leave', '2', room).ok, true);
  assert.equal(f.view('1', '2').error.code, 'FORBIDDEN');
  assert.equal(f.read('operation.get', '2', { operation_id: operation(100) }).value.body.receipt.body.left, true);
  f.create('2');
  assert.equal(f.write('room.leave', '2', room, operation(100)).value.replayed, true);
  assert.equal(f.db.prepare('SELECT CAST(room_id AS TEXT) AS id FROM user_activity WHERE user_id = 2').get().id, '3');
  assert.equal(f.write('room.join', '4', room).ok, true);
  assert.equal(f.write('room.leave', '4', room).ok, true);
  assert.equal(f.write('room.join', '4', room).ok, true);
});

test('global 50 activity gồm cả offline; full/rollback không để lại phòng/member dở', (t) => {
  const f = fixture(t);
  f.create();
  for (let n = 2; n <= 50; n++) {
    assert.equal(f.write('room.join', String(n), { room_id: '1' }).ok, true);
  }
  assert.equal(f.view().value.body.members.length, 50);
  assert.equal(f.view().value.body.accepts_members, false);
  assert.equal(f.write('room.join', '51', { room_id: '1' }).error.code, 'ROOM_FULL');
  assert.equal(f.create('51').error.code, 'RESOURCE_LIMIT');
  assert.equal(f.count('rooms'), 1);
  assert.equal(f.count('user_activity'), 50);
  assert.equal(f.write('room.join', '50', { room_id: '1' }).ok, true);
  f.write('room.leave', '50', { room_id: '1' });
  assert.equal(f.create('51').ok, true);
  assert.equal(f.write('room.join', '52', { room_id: '1' }).error.code, 'RESOURCE_LIMIT');
  assert.equal(f.db.prepare('SELECT 1 FROM room_members WHERE user_id = 52').get(), undefined);
});

test('receipt failure rollback toàn create/configure/join/leave, không phát event sai', (t) => {
  const f = fixture(t);
  const trigger = `CREATE TRIGGER fixture_fail BEFORE INSERT ON operations BEGIN SELECT RAISE(ABORT, 'fixture'); END;`;
  f.db.exec(trigger);
  assert.equal(f.create().error.code, 'DATABASE_ERROR');
  assert.deepEqual(['rooms', 'room_members', 'user_activity', 'operations'].map((table) => f.count(table)), [0, 0, 0, 0]);
  assert.equal(f.events.length, 0);
  assert.equal(f.timers.size, 0);
  f.db.exec('DROP TRIGGER fixture_fail');
  f.create();
  f.write('room.join', '2', { room_id: '1' });
  const eventCount = f.events.length;
  f.db.exec(trigger);
  assert.equal(f.write('room.leave', '2', { room_id: '1' }).error.code, 'DATABASE_ERROR');
  assert.equal(f.write('room.join', '3', { room_id: '1' }).error.code, 'DATABASE_ERROR');
  assert.equal(f.write('room.configure', '1', { room_id: '1', expected_config_version: 1, name: 'Thử', config }).error.code,
    'DATABASE_ERROR');
  assert.equal(f.view().value.body.room.config_version, 1);
  assert.equal(f.count('room_members'), 2);
  assert.equal(f.count('user_activity'), 2);
  assert.equal(f.events.length, eventCount);
});

test('hết hạn chờ khóa W mới, UTC nhảy không đổi hạn; receipt cũ vẫn replay', (t) => {
  const f = fixture(t);
  f.create('1', config, operation(99));
  f.setTime({ utc_ms: 1, mono_ms: 1800100n });
  assert.equal(f.view().value.body.waiting_remaining_ms, 0);
  assert.equal(f.view().value.body.accepts_members, false);
  assert.equal(f.write('room.join', '2', { room_id: '1' }).error.code, 'ROOM_WAIT_EXPIRED');
  assert.equal(f.write('room.configure', '1', { room_id: '1', expected_config_version: 1, name: 'x', config }).error.code,
    'ROOM_WAIT_EXPIRED');
  assert.equal(f.create('1', config, operation(99)).value.replayed, true);
  assert.equal(f.view().value.body.room.state, 'WAITING', 'chưa cho dispatcher chạy callback tới hạn');
  assert.equal(f.count('user_activity'), 1);
});

test('chủ hủy atomically, giữ roster/không bài; quyền, schema và retry đúng receipt', (t) => {
  const f = fixture(t);
  f.create();
  f.write('room.join', '2', { room_id: '1' });
  f.create('3');
  const room = { room_id: '1' };
  for (const user of [null, '2', '4']) {
    let expected = 'FORBIDDEN';
    if (user === null) {
      expected = 'AUTH_REQUIRED';
    }
    assert.equal(f.write('room.cancel', user, room).error.code, expected);
  }
  for (const body of [{}, { room_id: 1 }, { room_id: '1', reason: 'HOST_CANCEL' }]) {
    assert.equal(f.write('room.cancel', '1', body).error.code, 'INVALID_ARGUMENT');
  }
  assert.equal(f.write('room.cancel', '1', { room_id: '99' }).error.code, 'NOT_FOUND');
  f.setAdmission(false); // C08 vẫn cho hủy/giải phóng ca hiện hữu.
  f.setTime({ utc_ms: 2000, mono_ms: 1100n });
  const result = f.write('room.cancel', '1', room, operation(90));
  assert.equal(result.ok, true);
  const terminal = { ...room, state: 'CANCELLED', cancelled_at: 2000, cancel_reason: 'HOST_CANCEL' };
  assert.deepEqual(result.value, { body: terminal, replayed: false });
  const view = f.view().value.body;
  assert.equal(view.room.state, 'CANCELLED');
  assert.equal(view.members.length, 2);
  assert.equal(view.accepts_members, false);
  assert.equal(view.waiting_remaining_ms, null);
  assert.deepEqual([view.room.started_at, view.room.deadline_at, view.room.ended_at], [null, null, null]);
  assert.deepEqual(f.db.prepare('SELECT user_id, room_id FROM user_activity').all().map((row) => ({ ...row })),
    [{ user_id: 3, room_id: 2 }]);
  assert.equal(f.count('attempts'), 0);
  assert.equal(f.count('attempt_items'), 0);
  assert.equal(f.timers.getDeadline({ kind: 'ROOM', id: '1' }), null);
  assert.deepEqual(f.events.at(-1), { roomId: '1', members: ['1', '2'], reason: 'CANCELLED' });
  const eventCount = f.events.length;
  f.setTime({ utc_ms: 3000, mono_ms: 2100n });
  assert.equal(f.write('room.cancel', '1', room, operation(90)).value.replayed, true);
  assert.deepEqual(f.write('room.cancel', '1', room, operation(91)).value.body, terminal);
  assert.equal(f.events.length, eventCount, 'replay/no-op không phát lại event');
  assert.deepEqual(f.read('operation.get', '1', { operation_id: operation(90) }).value.body.receipt,
    { type: 'room.cancel', body: terminal });
  assert.equal(f.write('room.cancel', '1', { room_id: '2' }, operation(90)).error.code, 'FORBIDDEN');
  assert.equal(f.write('room.leave', '1', room, operation(90)).error.code, 'OPERATION_CONFLICT');
  f.setAdmission(true);
  assert.equal(f.create('2').ok, true, 'thành viên được tạo phòng mới sau cancel');
  assert.equal(f.view('1', '2').value.body.members.length, 2, 'roster cũ vẫn đọc theo membership');
  const nextRoom = f.create('1').value.body.room_id;
  assert.deepEqual(f.write('room.cancel', '1', room, operation(91)).value.body, terminal);
  assert.deepEqual(f.write('room.cancel', '1', room, operation(92)).value.body, terminal);
  assert.equal(f.db.prepare('SELECT CAST(room_id AS TEXT) AS id FROM user_activity WHERE user_id=1').get().id,
    nextRoom, 'retry/no-op phòng cũ không nhả activity mới');
});

test('timer hủy đúng biên khi offline, retry cancel giữ WAIT_TIMEOUT và không gia hạn', (t) => {
  const f = fixture(t);
  f.create();
  f.write('room.join', '2', { room_id: '1' });
  f.online.clear();
  f.setTime({ utc_ms: 1800999, mono_ms: 1800099n });
  assert.equal(f.timers.runDue(), 0);
  assert.equal(f.view().value.body.room.state, 'WAITING');
  f.setTime({ utc_ms: 1801000, mono_ms: 1800100n });
  assert.equal(f.timers.runDue(), 1);
  const terminal = { room_id: '1', state: 'CANCELLED', cancelled_at: 1801000, cancel_reason: 'WAIT_TIMEOUT' };
  assert.equal(f.count('user_activity'), 0);
  assert.equal(f.count('room_members'), 2);
  assert.equal(f.count('attempts'), 0);
  assert.equal(f.count('operations'), 2, 'timer không tạo operation của client');
  assert.equal(f.events.at(-1).reason, 'CANCELLED');
  f.setTime({ utc_ms: 1802000, mono_ms: 1801100n });
  assert.deepEqual(f.write('room.cancel', '1', { room_id: '1' }, operation(80)).value.body, terminal);
  assert.equal(f.write('room.cancel', '1', { room_id: '1' }, operation(80)).value.replayed, true);
  assert.equal(f.timers.runDue(), 0);
});

test('cancel qua hạn trong xử lý dùng WAIT_TIMEOUT, không ghi HOST_CANCEL muộn', (t) => {
  const f = fixture(t);
  f.create();
  f.setTime({ utc_ms: 1801000, mono_ms: 1800100n });
  assert.equal(f.write('room.cancel', '1', { room_id: '1' }).value.body.cancel_reason, 'WAIT_TIMEOUT');
  assert.equal(f.timers.size, 0);
});

test('receipt/release lỗi rollback cancel, giữ deadline/activity và không phát event giả', (t) => {
  const f = fixture(t);
  f.create();
  f.write('room.join', '2', { room_id: '1' });
  const eventCount = f.events.length;
  for (const trigger of [
    "CREATE TRIGGER fixture_fail BEFORE INSERT ON operations BEGIN SELECT RAISE(ABORT, 'fixture'); END",
    "CREATE TRIGGER fixture_fail BEFORE DELETE ON user_activity WHEN OLD.user_id = 2 BEGIN SELECT RAISE(ABORT, 'fixture'); END",
  ]) {
    f.db.exec(trigger);
    assert.equal(f.write('room.cancel', '1', { room_id: '1' }, operation(80)).error.code, 'DATABASE_ERROR');
    assert.equal(f.view().value.body.room.state, 'WAITING');
    assert.equal(f.count('user_activity'), 2);
    assert.equal(f.count('operations'), 2);
    assert.equal(f.timers.getDeadline({ kind: 'ROOM', id: '1' }), 1800100n);
    assert.equal(f.events.length, eventCount);
    f.db.exec('DROP TRIGGER fixture_fail');
  }
  assert.equal(f.write('room.cancel', '1', { room_id: '1' }, operation(80)).ok, true);
});

test('expiry DB lỗi giữ hạn cũ; retry một giây không busy-loop, rồi nhả chỗ sau commit', (t) => {
  const f = fixture(t);
  f.create();
  f.write('room.join', '2', { room_id: '1' });
  const eventCount = f.events.length;
  f.db.exec("CREATE TRIGGER fixture_fail BEFORE DELETE ON user_activity BEGIN SELECT RAISE(ABORT, 'fixture'); END");
  f.setTime({ utc_ms: 1801000, mono_ms: 1800100n });
  assert.equal(f.timers.runDue(), 1);
  assert.equal(f.timers.runDue(), 0);
  assert.equal(f.view().value.body.room.state, 'WAITING');
  assert.equal(f.view().value.body.waiting_remaining_ms, 0);
  assert.equal(f.view().value.body.accepts_members, false);
  assert.equal(f.write('room.join', '3', { room_id: '1' }).error.code, 'ROOM_WAIT_EXPIRED');
  assert.equal(f.write('room.configure', '1', { room_id: '1', expected_config_version: 1, name: 'x', config })
    .error.code, 'ROOM_WAIT_EXPIRED');
  assert.equal(f.count('user_activity'), 2);
  assert.equal(f.events.length, eventCount);
  assert.equal(f.timers.getDeadline({ kind: 'ROOM', id: '1' }), 1800100n);
  f.db.exec('DROP TRIGGER fixture_fail');
  f.setTime({ utc_ms: 1801999, mono_ms: 1801099n });
  assert.equal(f.timers.runDue(), 0);
  f.setTime({ utc_ms: 1802000, mono_ms: 1801100n });
  assert.equal(f.timers.runDue(), 1);
  assert.equal(f.view().value.body.room.state, 'CANCELLED');
  assert.equal(f.count('user_activity'), 0);
  assert.equal(f.events.length, eventCount + 1);
});

test('callback WAITING cũ không hủy RUNNING hoặc xóa lịch thi mới; cancel bị từ chối', (t) => {
  const f = fixture(t);
  f.create();
  const oldCallback = f.timers.entries.get('ROOM:1').onDue;
  assert.equal(withTransaction(f.db, () => {
    f.db.exec("UPDATE rooms SET state = 'RUNNING', started_at = 1000, deadline_at = 901000 WHERE id = 1");
    return { ok: true, value: null };
  }).ok, true);
  f.timers.register({ kind: 'ROOM', id: '1' }, 900100n, () => {});
  oldCallback();
  assert.equal(f.view().value.body.room.state, 'RUNNING');
  assert.equal(f.count('user_activity'), 1);
  assert.equal(f.timers.getDeadline({ kind: 'ROOM', id: '1' }), 900100n);
  assert.equal(f.write('room.cancel', '1', { room_id: '1' }).error.code, 'ROOM_NOT_WAITING');
  // Chiều ngược lại: cancel commit trước thì UPDATE start có điều kiện phải thất bại.
  const secondRoom = f.create('2').value.body.room_id;
  assert.equal(f.write('room.cancel', '2', { room_id: secondRoom }).ok, true);
  assert.deepEqual(withTransaction(f.db, () => ({ ok: true,
    value: f.service.rooms.start(secondRoom, 1, 1000, 901000) })), { ok: true, value: false });
  assert.equal(f.service.rooms.findById(secondRoom).state, 'CANCELLED');
});

test('startup còn hạn chỉ khôi phục thời gian còn lại, UTC nhảy trong instance không gia hạn', (t) => {
  const f = fixture(t);
  f.create();
  f.timers.stop();
  let current = { utc_ms: 1800000, mono_ms: 10n }; // Còn 1000ms theo UTC đã lưu.
  const timers = new DeadlineTimers(f.db, () => {}, () => current);
  t.after(() => timers.stop());
  const restored = new RoomService(f.db, timers, { now: () => current,
    connected: () => false, changed: () => {}, allowsNewWrite: () => true });
  assert.equal(timers.getDeadline({ kind: 'ROOM', id: '1' }), 1010n);
  assert.equal(restored.handle('room.get', '1', null, { room_id: '1' }).value.body.waiting_remaining_ms, 1000);
  current = { utc_ms: 1000, mono_ms: 1010n };
  assert.equal(timers.runDue(), 1);
  assert.equal(f.count('user_activity'), 0);
  assert.equal(restored.handle('room.get', '1', null, { room_id: '1' }).value.body.room.state, 'CANCELLED');
});

test('startup không phục vụ khi transaction expiry thất bại', (t) => {
  const f = fixture(t);
  f.create();
  f.timers.stop();
  f.db.exec("CREATE TRIGGER fixture_fail BEFORE DELETE ON user_activity BEGIN SELECT RAISE(ABORT, 'fixture'); END");
  const now = () => ({ utc_ms: 1801000, mono_ms: 99n });
  const timers = new DeadlineTimers(f.db, () => {}, now);
  t.after(() => timers.stop());
  assert.throws(() => new RoomService(f.db, timers, { now, connected: () => false,
    changed: () => assert.fail('không phát event khi startup lỗi'), allowsNewWrite: () => true }), /expiry/);
  assert.equal(f.db.prepare('SELECT state FROM rooms').get().state, 'WAITING');
  assert.equal(f.count('user_activity'), 1);
});

test('RUNNING khóa join/leave, reconnect không sinh đề, view chỉ chứa bài chính mình', (t) => {
  const f = fixture(t);
  f.create();
  f.write('room.join', '2', { room_id: '1' });
  const result = withTransaction(f.db, () => {
    const prepared = new AttemptGenerator(f.db).prepareRoomAttempts('1', ['1', '2'], config);
    f.db.exec("UPDATE rooms SET state = 'RUNNING', started_at = 1000, deadline_at = 901000;");
    return prepared;
  });
  assert.equal(result.ok, true);
  f.timers.register({ kind: 'ROOM', id: '1' }, 900100n, () => {});
  assert.equal(f.write('room.join', '3', { room_id: '1' }).error.code, 'ROOM_NOT_WAITING');
  assert.equal(f.write('room.join', '2', { room_id: '1' }).error.code, 'ROOM_NOT_WAITING');
  assert.equal(f.write('room.join', '2', { room_id: '1' }, operation(2)).value.replayed, true);
  assert.equal(f.write('room.leave', '2', { room_id: '1' }).error.code, 'ROOM_NOT_WAITING');
  assert.equal(f.view('1', '2').value.body.my_attempt_id, '2');
  assert.equal(f.view().value.body.my_attempt_id, '1');
  assert.equal(f.view().value.body.waiting_remaining_ms, null);
  f.online.delete('1');
  f.service.presenceChanged('1');
  assert.equal(f.view().value.body.members[0].connected, false);
  assert.equal(f.count('attempts'), 2);
  assert.equal(f.count('user_activity'), 2);
});

test('list phân trang/filter/default theo số int64, không lộ roster; quyền/schema R được kiểm', (t) => {
  const f = fixture(t);
  for (let n = 1; n <= 21; n++) {
    f.create(String(n));
  }
  const request = { state: null, after_id: null };
  const first = f.read('room.list', '22', request).value.body;
  assert.equal(first.items.length, 20);
  assert.equal(first.items[0].room_id, '21');
  assert.equal(first.next_after, '2');
  const last = f.read('room.list', '22', { ...request, after_id: first.next_after }).value.body;
  assert.deepEqual(last.items.map((row) => row.room_id), ['1']);
  assert.equal(last.has_more, false);
  assert.equal(last.next_after, null);
  assert.equal('members' in first.items[0], false);
  assert.equal(f.read('room.list', null, request).error.code, 'AUTH_REQUIRED');
  assert.equal(f.view('1', '22').error.code, 'FORBIDDEN');
  assert.equal(f.view('999').error.code, 'NOT_FOUND');
  for (const body of [{ state: null }, { ...request, limit: null }, { ...request, state: 'bad' }, { ...request, unexpected: true }]) {
    assert.equal(f.read('room.list', '1', body).error.code, 'INVALID_ARGUMENT');
  }
  f.db.exec(`UPDATE rooms SET state = 'CANCELLED', cancelled_at = 1001, cancel_reason = 'HOST_CANCEL' WHERE id = 1;
    INSERT INTO rooms (id, owner_id, name, topic_id, easy_count, medium_count, hard_count, duration_seconds, created_at, waiting_expires_at)
    VALUES (9007199254740993, 22, 'Int64', 1, 1, 1, 1, 900, 1000, 1801000);`);
  assert.equal(f.read('room.list', '22', request).value.body.items[0].room_id, '9007199254740993');
  assert.equal(f.read('room.list', '22', { state: 'CANCELLED', after_id: null }).value.body.items.length, 1);
});

test('C08 chặn công việc mới, giữ read/replay/leave/join cùng phòng', (t) => {
  const f = fixture(t);
  f.create('1', config, operation(90));
  f.write('room.join', '2', { room_id: '1' });
  f.setAdmission(false);
  assert.equal(f.create('3').error.code, 'RESOURCE_LIMIT');
  assert.equal(f.write('room.join', '3', { room_id: '1' }).error.code, 'RESOURCE_LIMIT');
  assert.equal(f.create('1', config, operation(90)).value.replayed, true);
  assert.equal(f.view().ok, true);
  assert.equal(f.write('room.join', '2', { room_id: '1' }).ok, true);
  assert.equal(f.write('room.leave', '2', { room_id: '1' }).ok, true);
});

test('receipt thi cũ không vượt role ADMIN; dữ liệu và quyền USER sau leave vẫn giữ nguyên', (t) => {
  const f = fixture(t);
  f.create('1', config, operation(90));
  f.write('room.join', '2', { room_id: '1' }, operation(91));
  f.write('room.leave', '2', { room_id: '1' }, operation(92));
  f.write('room.start', '1', startBody, operation(93));
  const attemptId = f.db.prepare('SELECT CAST(id AS TEXT) AS id FROM attempts WHERE user_id = 1').get().id;
  const before = ['rooms', 'room_members', 'attempts', 'operations'].map(table => f.count(table));
  // Dữ liệu tạm mô phỏng tài khoản đã có bài/phòng trước khi áp D08; không đổi DB thật.
  f.db.exec("UPDATE users SET role = 'ADMIN' WHERE id IN (1, 2)");
  for (const [userId, op] of [['1', 90], ['1', 93], ['2', 92]]) {
    assert.equal(f.read('operation.get', userId, { operation_id: operation(op) }).error.code, 'FORBIDDEN');
  }
  for (const type of ['answer.save', 'attempt.submit', 'practice.start']) {
    assert.equal(f.service.canReadReceipt('1', type, attemptId), false, type);
  }
  assert.equal(f.service.canReadReceipt('1', 'admin.question.create', '1'), true);
  assert.deepEqual(['rooms', 'room_members', 'attempts', 'operations'].map(table => f.count(table)), before);
  f.db.exec("UPDATE users SET role = 'USER' WHERE id IN (1, 2)");
  assert.equal(f.read('operation.get', '1', { operation_id: operation(90) }).value.body.found, true);
  assert.equal(f.read('operation.get', '2', { operation_id: operation(92) }).value.body.found, true);
  assert.equal(f.service.canReadReceipt('1', 'answer.save', attemptId), true);
  assert.equal(f.service.canReadReceipt('1', 'admin.question.create', '1'), false);
});

test('trùng op khác body/conflict, quyền receipt sau leave và giữa hai user', (t) => {
  const f = fixture(t);
  f.create('1', config, operation(91));
  assert.equal(f.write('room.create', '1', { name: 'Khác', config }, operation(91)).error.code, 'OPERATION_CONFLICT');
  assert.deepEqual(f.read('operation.get', '2', { operation_id: operation(91) }).value.body, { found: false, receipt: null });
  f.write('room.join', '2', { room_id: '1' }, operation(92));
  f.write('room.leave', '2', { room_id: '1' }, operation(93));
  assert.equal(f.read('operation.get', '2', { operation_id: operation(93) }).value.body.found, true);
  assert.equal(f.read('operation.get', '2', { operation_id: operation(92) }).error.code, 'FORBIDDEN');
  assert.equal(f.read('operation.get', '1', { operation_id: 'invalid' }).error.code, 'INVALID_ARGUMENT');
});

test('startup hủy WAITING quá hạn, giữ roster và không phát event trước ready', (t) => {
  const f = fixture(t);
  f.create();
  f.timers.stop();
  const timers = new DeadlineTimers(f.db, () => {}, () => ({ utc_ms: 1801000, mono_ms: 99n }));
  const restored = new RoomService(f.db, timers, { now: () => ({ utc_ms: 1801000, mono_ms: 99n }),
    connected: () => false, changed: () => assert.fail('startup chưa có binding để phát event'), allowsNewWrite: () => true });
  t.after(() => timers.stop());
  const view = restored.handle('room.get', '1', null, { room_id: '1' }).value.body;
  assert.equal(view.room.state, 'CANCELLED');
  assert.equal(view.room.cancel_reason, 'WAIT_TIMEOUT');
  assert.equal(view.waiting_remaining_ms, null);
  assert.equal(view.members.length, 1);
  assert.equal(f.count('user_activity'), 0);
  assert.equal(timers.size, 0);
  assert.equal(restored.handle('room.join', '2', operation(1), { room_id: '1' }).error.code, 'ROOM_CANCELLED');
});

test('BEGIN/kiểm nguồn qua hạn thì không configure/join/leave; chấp nhận trước hạn được commit sau', (t) => {
  const f = fixture(t);
  f.create();
  f.write('room.join', '2', { room_id: '1' });
  const configure = { room_id: '1', expected_config_version: 1, name: 'Mới', config };
  const clockBefore = { utc_ms: 1800999, mono_ms: 1800099n };
  const clockAfter = { utc_ms: 1801000, mono_ms: 1800100n };
  const available = f.service.catalog.available.bind(f.service.catalog);
  f.service.catalog.available = (topicId) => {
    const counts = available(topicId);
    f.setTime(clockAfter);
    return counts;
  };
  f.setTime(clockBefore);
  assert.equal(f.write('room.configure', '1', configure).error.code, 'ROOM_WAIT_EXPIRED');
  assert.equal(f.view().value.body.room.config_version, 1);
  f.service.catalog.available = available;
  const count = f.service.members.count.bind(f.service.members);
  f.service.members.count = (roomId) => {
    f.setTime(clockAfter);
    return count(roomId);
  };
  f.setTime(clockBefore);
  assert.equal(f.write('room.join', '3', { room_id: '1' }).error.code, 'ROOM_WAIT_EXPIRED');
  assert.equal(f.db.prepare('SELECT 1 FROM room_members WHERE user_id = 3').get(), undefined);
  f.service.members.count = count;
  const findMember = f.service.members.find.bind(f.service.members);
  let reads = 0;
  f.service.members.find = (...args) => {
    const result = findMember(...args);
    if (f.db.isTransaction && ++reads === 1) {
      f.setTime(clockAfter);
    }
    return result;
  };
  f.setTime(clockBefore);
  assert.equal(f.write('room.leave', '2', { room_id: '1' }).error.code, 'ROOM_WAIT_EXPIRED');
  f.service.members.find = findMember;
  const exec = f.db.exec.bind(f.db);
  f.db.exec = (sql) => {
    if (sql === 'BEGIN IMMEDIATE') {
      f.setTime(clockAfter);
    }
    return exec(sql);
  };
  f.setTime(clockBefore);
  assert.equal(f.write('room.join', '3', { room_id: '1' }).error.code, 'ROOM_WAIT_EXPIRED');
  f.db.exec = (sql) => {
    if (sql === 'COMMIT') {
      f.setTime(clockAfter);
    }
    return exec(sql);
  };
  f.setTime(clockBefore);
  assert.equal(f.write('room.join', '3', { room_id: '1' }).ok, true);
  f.db.exec = exec;
});

test('roster 50 và trang room tên dài/escape vẫn vừa NET, không cắt chuỗi JSON', (t) => {
  const f = fixture(t);
  f.db.prepare('UPDATE users SET display_name = ?').run('"'.repeat(100));
  f.write('room.create', '1', { name: '"'.repeat(100), config });
  for (let n = 2; n <= 50; n++) {
    f.write('room.join', String(n), { room_id: '1' });
  }
  const view = f.view().value.body;
  assert.equal(view.members.length, 50);
  assert.ok(Buffer.byteLength(JSON.stringify(view)) < 65000);
  assert.equal(view.members[49].user.display_name.length, 100);
  assert.equal(f.read('room.list', '51', { state: null, after_id: null }).ok, true);
});


test('CANCELLED/ENDED chỉ đọc snapshot, không nhận join/configure/leave mới', (t) => {
  const f = fixture(t);
  f.create();
  f.db.exec("UPDATE rooms SET state = 'CANCELLED', cancelled_at = 1001, cancel_reason = 'HOST_CANCEL'");
  assert.equal(f.write('room.join', '2', { room_id: '1' }).error.code, 'ROOM_CANCELLED');
  assert.equal(f.view().value.body.accepts_members, false);
  assert.equal(f.view().value.body.waiting_remaining_ms, null);
  // Chỉ dựng fixture terminal khác; không mô phỏng cancel/end API là đã triển khai.
  f.db.exec("UPDATE rooms SET state = 'ENDED', cancelled_at = NULL, cancel_reason = NULL, started_at = 1000, deadline_at = 901000, ended_at = 2000");
  assert.equal(f.write('room.join', '2', { room_id: '1' }).error.code, 'ROOM_NOT_WAITING');
  assert.equal(f.write('room.leave', '1', { room_id: '1' }).error.code, 'ROOM_NOT_WAITING');
  assert.equal(f.write('room.configure', '1', { room_id: '1', expected_config_version: 1, name: 'x', config }).error.code,
    'ROOM_NOT_WAITING');
  assert.equal(f.view().value.body.remaining_ms, 0);
});

test('start tạo đề riêng cả roster offline, giờ chung sau sinh đề và event sau commit', (t) => {
  const f = fixture(t);
  f.create();
  f.write('room.join', '2', { room_id: '1' });
  f.write('room.join', '3', { room_id: '1' });
  f.write('room.leave', '3', { room_id: '1' });
  // Trigger chỉ điều khiển clock test, dùng generator và SQLite thật để mô phỏng thời gian chuẩn bị.
  f.db.function('fixture_prepared', () => {
    f.setTime({ utc_ms: 5000, mono_ms: 4100n });
    return 0;
  });
  f.db.exec(`CREATE TRIGGER fixture_prepared AFTER INSERT ON attempt_items
    BEGIN SELECT fixture_prepared(); END`);
  const started = f.write('room.start', '1', startBody, operation(100));
  assert.deepEqual(started, { ok: true, value: { replayed: false, body: {
    room_id: '1', state: 'RUNNING', started_at: 5000, deadline_at: 905000, my_attempt_id: '1',
  } } });
  const rows = f.db.prepare(`SELECT user_id, started_at, deadline_at, state, total_count
    FROM attempts ORDER BY user_id`).all();
  assert.deepEqual(rows.map((row) => ({ ...row })), [1, 2].map((user_id) => ({
    user_id, started_at: 5000, deadline_at: 905000, state: 'OPEN', total_count: 3,
  })));
  assert.equal(f.count('attempt_items'), 6);
  assert.equal(f.count('user_activity'), 2, 'start không nhả activity');
  for (const row of f.db.prepare(`SELECT attempt_id, count(*) AS n, count(DISTINCT source_question_id) AS unique_n,
    count(*) FILTER (WHERE difficulty = 'EASY') AS easy,
    count(*) FILTER (WHERE difficulty = 'MEDIUM') AS medium,
    count(*) FILTER (WHERE difficulty = 'HARD') AS hard
    FROM attempt_items GROUP BY attempt_id`).all()) {
    assert.deepEqual([row.n, row.unique_n, row.easy, row.medium, row.hard], [3, 3, 1, 1, 1]);
  }
  assert.equal(f.timers.getDeadline({ kind: 'ROOM', id: '1' }), 904100n);
  assert.equal(f.timers.size, 1, 'thay entry chờ, không thêm timer mỗi thí sinh');
  const view = f.view('1', '2').value.body;
  assert.equal(view.my_attempt_id, '2');
  assert.equal(view.members[1].connected, false);
  assert.equal(view.remaining_ms, 900000);
  assert.equal(view.waiting_remaining_ms, null);
  assert.equal(view.accepts_members, false);
  assert.deepEqual(f.events.at(-1), { roomId: '1', members: ['1', '2'], reason: 'STARTED' });
  assert.doesNotMatch(JSON.stringify([started, view, f.events]), /correct_option|snapshot|password|hash/);
  const read = new AttemptRead(f.db, f.timers, () => ({ utc_ms: 5000, mono_ms: 4100n }));
  assert.equal(read.get('2', { attempt_id: '2' }).value.attempt.writable, true);
  assert.equal(read.get('1', { attempt_id: '2' }).error.code, 'NOT_FOUND');
  assert.doesNotMatch(JSON.stringify(read.items('2', { attempt_id: '2', after_position: 0 })), /correct_option|snapshot/);
});

test('start kiểm auth/owner/schema/version, C08 và kho hiện tại trước khi tạo bài', (t) => {
  const f = fixture(t);
  f.create();
  f.write('room.join', '2', { room_id: '1' });
  f.db.exec("UPDATE users SET role = 'ADMIN' WHERE id = 2");
  assert.equal(f.write('room.start', null, startBody).error.code, 'AUTH_REQUIRED');
  assert.equal(f.write('room.start', '2', startBody).error.code, 'FORBIDDEN');
  assert.equal(f.write('room.start', '3', startBody).error.code, 'FORBIDDEN');
  for (const body of [
    { room_id: '1' }, { ...startBody, room_id: 1 }, { ...startBody, unknown: true },
    { ...startBody, expected_config_version: null }, { ...startBody, expected_config_version: 1.5 },
    { ...startBody, expected_config_version: 2147483648 },
  ]) {
    assert.equal(f.write('room.start', '1', body).error.code, 'INVALID_ARGUMENT');
  }
  assert.equal(f.write('room.start', '1', { ...startBody, room_id: '999' }).error.code, 'NOT_FOUND');
  assert.equal(f.write('room.start', '1', { ...startBody, expected_config_version: 0 }).error.code, 'VERSION_CONFLICT');
  f.write('room.configure', '1', { ...startBody, name: 'Đổi cấu hình', config });
  assert.deepEqual(f.write('room.start', '1', startBody).error.details, { current_version: 2 });
  const current = { ...startBody, expected_config_version: 2 };
  f.setAdmission(false);
  assert.equal(f.write('room.start', '1', current).error.code, 'RESOURCE_LIMIT');
  f.setAdmission(true);
  f.db.exec("UPDATE questions SET active = 0 WHERE difficulty = 'HARD'");
  const missing = f.write('room.start', '1', current);
  assert.equal(missing.error.code, 'INSUFFICIENT_QUESTIONS');
  assert.deepEqual(missing.error.details.available, { easy: 1, medium: 1, hard: 0 });
  assert.equal(f.count('attempts'), 0);
  assert.equal(f.count('attempt_items'), 0);
  assert.equal(f.events.filter((event) => event.reason === 'STARTED').length, 0);
  assert.equal(f.view().value.body.room.state, 'WAITING');
  f.db.exec('UPDATE topics SET active = 0 WHERE id = 1');
  assert.deepEqual(f.write('room.start', '1', current).error.details.available, { easy: 0, medium: 0, hard: 0 });
});

test('start replay/operation.get sau deadline, op mới không sinh lại bài hoặc reset giờ', (t) => {
  const f = fixture(t);
  f.create();
  const started = f.write('room.start', '1', startBody, operation(100));
  const deadline = f.timers.getDeadline({ kind: 'ROOM', id: '1' });
  const eventCount = f.events.length;
  f.setTime({ utc_ms: 9999999, mono_ms: deadline });
  f.setAdmission(false);
  assert.deepEqual(f.write('room.start', '1', startBody, operation(100)), {
    ok: true, value: { body: started.value.body, replayed: true },
  });
  assert.deepEqual(f.read('operation.get', '1', { operation_id: operation(100) }).value.body.receipt,
    { type: 'room.start', body: started.value.body });
  assert.equal(f.write('room.start', '1', { ...startBody, expected_config_version: 2 }, operation(100)).error.code,
    'OPERATION_CONFLICT');
  f.setAdmission(true);
  assert.equal(f.write('room.start', '1', startBody).error.code, 'ROOM_NOT_WAITING');
  assert.equal(f.count('attempts'), 1);
  assert.equal(f.timers.getDeadline({ kind: 'ROOM', id: '1' }), deadline);
  assert.equal(f.events.length, eventCount);
  const read = new AttemptRead(f.db, f.timers, () => ({ utc_ms: 9999999, mono_ms: deadline }));
  assert.equal(read.get('1', { attempt_id: started.value.body.my_attempt_id }).value.attempt.writable, false);
});

for (const [name, sql] of [
  ['generator giữa roster', `BEFORE INSERT ON attempt_items
    WHEN (SELECT user_id FROM attempts WHERE id = NEW.attempt_id) = 2`],
  ['cập nhật giờ chung', `BEFORE UPDATE OF started_at ON attempts WHEN NEW.user_id = 2`],
  ['chuyển RUNNING', `BEFORE UPDATE OF state ON rooms WHEN NEW.state = 'RUNNING'`],
  ['ghi receipt', `BEFORE INSERT ON operations WHEN NEW.operation_type = 'room.start'`],
]) {
  test(`start rollback toàn bộ khi lỗi ${name}, giữ timer chờ và cho thử lại cùng op`, (t) => {
    const f = fixture(t);
    f.create();
    f.write('room.join', '2', { room_id: '1' });
    const deadline = f.timers.getDeadline({ kind: 'ROOM', id: '1' });
    const eventCount = f.events.length;
    const operationCount = f.count('operations');
    f.db.exec(`CREATE TRIGGER fixture_start ${sql} BEGIN SELECT RAISE(ABORT, 'fixture'); END`);
    assert.equal(f.write('room.start', '1', startBody, operation(100)).error.code, 'DATABASE_ERROR');
    assert.equal(f.count('attempts'), 0);
    assert.equal(f.count('attempt_items'), 0);
    assert.equal(f.count('operations'), operationCount);
    assert.equal(f.count('user_activity'), 2);
    assert.equal(f.view().value.body.room.state, 'WAITING');
    assert.equal(f.timers.getDeadline({ kind: 'ROOM', id: '1' }), deadline);
    assert.equal(f.events.length, eventCount);
    f.db.exec('DROP TRIGGER fixture_start');
    assert.equal(f.write('room.start', '1', startBody, operation(100)).ok, true);
    assert.equal(f.count('attempts'), 2);
  });
}

test('hết hạn chờ trước BEGIN hoặc trong sinh đề không được start/để lại bài dở', (t) => {
  const f = fixture(t);
  f.create();
  const deadline = f.timers.getDeadline({ kind: 'ROOM', id: '1' });
  f.setTime({ utc_ms: 1801000, mono_ms: deadline });
  assert.equal(f.write('room.start', '1', startBody).error.code, 'ROOM_WAIT_EXPIRED');
  f.setTime({ utc_ms: 1800999, mono_ms: deadline - 1n });
  f.db.function('fixture_expired', () => {
    f.setTime({ utc_ms: 1801000, mono_ms: deadline });
    return 0;
  });
  f.db.exec(`CREATE TRIGGER fixture_expired AFTER INSERT ON attempt_items
    BEGIN SELECT fixture_expired(); END`);
  assert.equal(f.write('room.start', '1', startBody).error.code, 'ROOM_WAIT_EXPIRED');
  assert.equal(f.count('attempts'), 0);
  assert.equal(f.count('attempt_items'), 0);
  assert.equal(f.view().value.body.room.state, 'WAITING');
  assert.equal(f.timers.getDeadline({ kind: 'ROOM', id: '1' }), deadline);
  assert.equal(f.timers.runDue(), 1);
  assert.equal(f.view().value.body.room.cancel_reason, 'WAIT_TIMEOUT');
  assert.equal(f.write('room.start', '1', startBody).error.code, 'ROOM_CANCELLED');
});

test('join/leave/start/cancel theo thứ tự commit và timer chờ cũ không hủy RUNNING', (t) => {
  const f = fixture(t);
  f.create();
  f.create('4');
  f.write('room.cancel', '4', { room_id: '2' });
  assert.equal(f.write('room.start', '4', { room_id: '2', expected_config_version: 1 }).error.code, 'ROOM_CANCELLED');
  f.write('room.join', '2', { room_id: '1' });
  f.write('room.join', '3', { room_id: '1' });
  f.write('room.leave', '3', { room_id: '1' });
  f.write('room.start', '1', startBody);
  assert.equal(f.count('attempts'), 2);
  assert.equal(f.write('room.join', '3', { room_id: '1' }).error.code, 'ROOM_NOT_WAITING');
  assert.equal(f.write('room.leave', '2', { room_id: '1' }).error.code, 'ROOM_NOT_WAITING');
  assert.equal(f.write('room.cancel', '1', { room_id: '1' }).error.code, 'ROOM_NOT_WAITING');
  // Callback đã được xếp trước start vẫn phải đọc lại state; không xóa deadline mới.
  const deadline = f.timers.getDeadline({ kind: 'ROOM', id: '1' });
  f.service.expireWaitingRoom('1');
  assert.equal(f.view().value.body.room.state, 'RUNNING');
  assert.equal(f.timers.getDeadline({ kind: 'ROOM', id: '1' }), deadline);
  assert.equal(f.count('user_activity'), 2);
});

test('start roster 50 dùng chung một deadline, lưu/nộp thật và khóa write tại hạn', (t) => {
  const f = fixture(t);
  f.create();
  for (let n = 2; n <= 50; n++) {
    assert.equal(f.write('room.join', String(n), { room_id: '1' }).ok, true);
  }
  const started = f.write('room.start', '1', startBody);
  assert.equal(started.ok, true);
  assert.equal(f.count('attempts'), 50);
  assert.equal(f.count('attempt_items'), 150);
  assert.equal(f.timers.size, 1);
  const attemptId = started.value.body.my_attempt_id;
  const now = () => ({ utc_ms: 1000, mono_ms: 100n });
  const answers = new AnswerSave(f.db, f.timers, () => false, now);
  const submits = new AttemptSubmit(f.db, new AttemptFinalizer(f.db), f.timers, () => false, now);
  assert.equal(answers.save('1', operation(1000), {
    attempt_id: attemptId, position: 1, selected_option: 'A', expected_revision: 0,
  }).ok, true);
  assert.equal(submits.submit('1', operation(1001), { attempt_id: attemptId }).ok, true);
  assert.equal(f.view().value.body.room.state, 'RUNNING', 'nộp sớm không tự kết thúc phòng');
  assert.equal(f.count('user_activity'), 50);
  const deadline = f.timers.getDeadline({ kind: 'ROOM', id: '1' });
  const late = new AnswerSave(f.db, f.timers, () => false, () => ({ utc_ms: 901000, mono_ms: deadline }));
  assert.equal(late.save('2', operation(1002), {
    attempt_id: '2', position: 1, selected_option: 'B', expected_revision: 0,
  }).error.code, 'FINALIZATION_PENDING');
  f.setTime({ utc_ms: 901000, mono_ms: deadline });
  assert.equal(f.timers.runDue(), 1);
  assert.equal(f.view().value.body.room.state, 'ENDED');
  assert.equal(f.count('user_activity'), 0);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM attempts WHERE state = 'FINALIZED'").get().n, 50);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM attempts WHERE finalize_reason = 'EARLY_SUBMIT'").get().n, 1);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM attempts WHERE finalize_reason = 'TIME_EXPIRED'").get().n, 49);
});

/** @brief Tạo phòng hai người qua use case thật; clock và DB chỉ thuộc fixture của test. */
function startPair(f) {
  assert.equal(f.create().ok, true);
  assert.equal(f.write('room.join', '2', { room_id: '1' }).ok, true);
  assert.equal(f.write('room.start', '1', startBody).ok, true);
  return { room_id: '1' };
}

test('end kiểm auth/owner/schema/state; ADMIN không được kết thúc phòng người khác', (t) => {
  const f = fixture(t);
  const room = { room_id: '1' };
  f.create();
  f.db.exec("UPDATE users SET role = 'ADMIN' WHERE id = 2");
  assert.equal(f.write('room.end', null, room).error.code, 'AUTH_REQUIRED');
  assert.equal(f.write('room.end', '2', room).error.code, 'FORBIDDEN');
  assert.equal(f.write('room.end', '3', room).error.code, 'FORBIDDEN');
  for (const body of [{}, { room_id: 1 }, { room_id: null }, { ...room, reason: 'HOST_END' }]) {
    assert.equal(f.write('room.end', '1', body).error.code, 'INVALID_ARGUMENT');
  }
  assert.equal(f.write('room.end', '1', { room_id: '999' }).error.code, 'NOT_FOUND');
  assert.equal(f.write('room.end', '1', room).error.code, 'ROOM_NOT_RUNNING');
  f.write('room.cancel', '1', room);
  assert.equal(f.write('room.end', '1', room).error.code, 'ROOM_NOT_RUNNING');
  assert.equal(f.count('attempts'), 0);
  assert.equal(f.events.filter((event) => event.reason === 'ENDED').length, 0);
});

test('end chốt OPEN, giữ bài nộp sớm, release đúng phòng và chỉ công bố sau commit', (t) => {
  const f = fixture(t);
  const room = startPair(f);
  f.create('3'); // Phòng khác phải giữ reservation và timer của nó.
  const answers = new AnswerSave(f.db, f.timers, () => false, f.now);
  const submits = new AttemptSubmit(f.db, new AttemptFinalizer(f.db), f.timers, () => false, f.now);
  const published = new PublishedResults(f.db);
  const choice = { attempt_id: '1', position: 1, selected_option: 'D', expected_revision: 0 };
  assert.equal(answers.save('1', operation(100), choice).ok, true);
  assert.equal(submits.submit('1', operation(101), { attempt_id: '1' }).ok, true);
  const early = { ...f.db.prepare('SELECT * FROM attempts WHERE id = 1').get() };
  assert.equal(published.get('1', { attempt_id: '1' }).error.code, 'RESULTS_NOT_RELEASED');
  assert.equal(f.count('user_activity'), 3);
  f.online.clear();
  f.setTime({ utc_ms: 2000, mono_ms: 1100n });
  f.setAdmission(false); // C08 cho phép end ca đang chạy kể cả khi không nhận hoạt động mới.
  const ended = f.write('room.end', '1', room, operation(102));
  assert.deepEqual(ended, { ok: true, value: { replayed: false,
    body: { room_id: '1', state: 'ENDED', ended_at: 2000 } } });
  assert.deepEqual({ ...f.db.prepare('SELECT * FROM attempts WHERE id = 1').get() }, early);
  assert.deepEqual({ ...f.db.prepare('SELECT state, finalized_at, finalize_reason, correct_count FROM attempts WHERE id = 2').get() },
    { state: 'FINALIZED', finalized_at: 2000, finalize_reason: 'HOST_END', correct_count: 0 });
  assert.deepEqual(f.db.prepare('SELECT user_id, room_id FROM user_activity').all().map((row) => ({ ...row })),
    [{ user_id: 3, room_id: 2 }]);
  assert.equal(f.count('room_members'), 3, 'giữ roster lịch sử');
  assert.equal(f.timers.getDeadline({ kind: 'ROOM', id: '1' }), null);
  assert.equal(f.timers.getDeadline({ kind: 'ROOM', id: '2' }), 1800100n);
  assert.deepEqual(f.events.at(-1), { roomId: '1', members: ['1', '2'], reason: 'ENDED' });
  assert.equal(published.get('1', { attempt_id: '1' }).value.result.score.correct_count, 1);
  assert.equal(published.get('2', { attempt_id: '2' }).value.result.score.correct_count, 0);
  assert.equal(published.get('1', { attempt_id: '2' }).error.code, 'NOT_FOUND');
  assert.equal(published.roomResults('2', room).error.code, 'FORBIDDEN');
  assert.equal(published.roomResults('1', room).value.items.length, 2);
  assert.doesNotMatch(JSON.stringify([ended, f.events, published.roomResults('1', room)]), /correct_option|snapshot|password|hash/);
  assert.equal(answers.save('2', operation(103), { ...choice, attempt_id: '2' }).error.code, 'ATTEMPT_FINALIZED');
  assert.equal(submits.submit('2', operation(104), { attempt_id: '2' }).error.code, 'ATTEMPT_FINALIZED');
  assert.equal(answers.save('1', operation(100), choice).value.replayed, true);
  assert.equal(submits.submit('1', operation(101), { attempt_id: '1' }).value.replayed, true);
});

test('end replay và no-op sau ENDED không đổi kết quả/ended_at, không phát lại sự kiện', (t) => {
  const f = fixture(t);
  const room = startPair(f);
  f.create('3');
  const ended = f.write('room.end', '1', room, operation(100));
  const snapshot = f.db.prepare('SELECT * FROM attempts ORDER BY id').all();
  const events = f.events.length;
  f.setTime({ utc_ms: 10000000, mono_ms: 9999999n });
  f.setAdmission(false);
  assert.deepEqual(f.write('room.end', '1', room, operation(100)),
    { ok: true, value: { body: ended.value.body, replayed: true } });
  assert.deepEqual(f.write('room.end', '1', room, operation(101)).value.body, ended.value.body);
  assert.deepEqual(f.read('operation.get', '1', { operation_id: operation(100) }).value.body.receipt,
    { type: 'room.end', body: ended.value.body });
  assert.equal(f.write('room.end', '1', { room_id: '2' }, operation(100)).error.code, 'FORBIDDEN');
  assert.equal(f.write('room.end', '1', room, operation(1)).error.code, 'OPERATION_CONFLICT');
  assert.deepEqual(f.db.prepare('SELECT * FROM attempts ORDER BY id').all(), snapshot);
  f.service.expireRunningRoom('1'); // Callback cũ sau host end không được làm lại hoặc ảnh hưởng phòng 2.
  assert.equal(f.events.length, events);
  assert.notEqual(f.timers.getDeadline({ kind: 'ROOM', id: '2' }), null);
});

for (const [name, setup, trigger] of [
  ['bài thứ hai', '', "BEFORE UPDATE OF state ON attempts WHEN NEW.id = 2"],
  ['room ENDED', '', "BEFORE UPDATE OF state ON rooms WHEN NEW.state = 'ENDED'"],
  ['release activity', '', 'BEFORE DELETE ON user_activity WHEN OLD.user_id = 2'],
  ['receipt', '', "BEFORE INSERT ON operations WHEN NEW.operation_type = 'room.end'"],
  ['COMMIT', 'CREATE TABLE fixture_deferred (room_id INTEGER REFERENCES rooms(id) DEFERRABLE INITIALLY DEFERRED)',
    "AFTER UPDATE OF state ON rooms WHEN NEW.state = 'ENDED'"],
]) {
  test(`end rollback khi lỗi ${name}: không điểm một phần, giữ activity/timer và cho host retry`, (t) => {
    const f = fixture(t);
    const room = startPair(f);
    const events = f.events.length;
    const operations = f.count('operations');
    const deadline = f.timers.getDeadline({ kind: 'ROOM', id: '1' });
    if (setup) {
      f.db.exec(setup);
    }
    let action = "SELECT RAISE(ABORT, 'fixture')";
    if (name === 'COMMIT') {
      action = 'INSERT INTO fixture_deferred VALUES (999)';
    }
    f.db.exec(`CREATE TRIGGER fixture_end ${trigger} BEGIN ${action}; END`);
    const failed = f.write('room.end', '1', room, operation(100));
    assert.equal(failed.error.code, 'DATABASE_ERROR');
    assert.equal(failed.error.effect, 'NONE');
    assert.equal(f.db.isTransaction, false);
    assert.equal(f.view().value.body.room.state, 'RUNNING');
    assert.equal(f.db.prepare("SELECT count(*) AS n FROM attempts WHERE state = 'OPEN' AND correct_count IS NULL").get().n, 2);
    assert.equal(f.count('user_activity'), 2);
    assert.equal(f.count('operations'), operations);
    assert.equal(f.events.length, events);
    assert.equal(f.timers.getDeadline({ kind: 'ROOM', id: '1' }), deadline);
    assert.equal(new PublishedResults(f.db).get('1', { attempt_id: '1' }).error.code, 'RESULTS_NOT_RELEASED');
    assert.equal(new AnswerSave(f.db, f.timers, () => false, f.now).save('1', operation(101), {
      attempt_id: '1', position: 1, selected_option: 'D', expected_revision: 0,
    }).ok, true, 'host end rollback trước hạn không khóa bài đang làm');
    f.db.exec('DROP TRIGGER fixture_end');
    assert.equal(f.write('room.end', '1', room, operation(100)).ok, true);
    assert.equal(f.count('user_activity'), 0);
    assert.equal(f.db.prepare('SELECT correct_count FROM attempts WHERE id = 1').get().correct_count, 1);
  });
}

test('deadline chốt cả roster offline theo monotonic; UTC thay đổi không làm kết thúc sớm', (t) => {
  const f = fixture(t);
  const room = startPair(f);
  const deadline = f.timers.getDeadline({ kind: 'ROOM', id: '1' });
  f.online.clear();
  f.setTime({ utc_ms: 10000000, mono_ms: deadline - 1n });
  assert.equal(f.timers.runDue(), 0);
  assert.equal(f.view().value.body.room.state, 'RUNNING');
  f.setTime({ utc_ms: 901000, mono_ms: deadline });
  assert.equal(f.timers.runDue(), 1);
  assert.equal(f.view().value.body.room.state, 'ENDED');
  assert.equal(f.count('user_activity'), 0);
  assert.equal(f.timers.size, 0);
  assert.deepEqual(f.db.prepare('SELECT finalize_reason, finalized_at FROM attempts').all().map((row) => ({ ...row })),
    Array.from({ length: 2 }, () => ({ finalize_reason: 'TIME_EXPIRED', finalized_at: 901000 })));
  const answers = new AnswerSave(f.db, f.timers, () => false, f.now);
  const submits = new AttemptSubmit(f.db, new AttemptFinalizer(f.db), f.timers, () => false, f.now);
  assert.equal(answers.save('2', operation(100), {
    attempt_id: '2', position: 1, selected_option: 'D', expected_revision: 0,
  }).error.code, 'DEADLINE_EXCEEDED');
  assert.equal(submits.submit('2', operation(101), { attempt_id: '2' }).error.code, 'DEADLINE_EXCEEDED');
  const events = f.events.length;
  assert.equal(f.timers.runDue(), 0);
  assert.deepEqual(f.write('room.end', '1', room).value.body, { ...room, state: 'ENDED', ended_at: 901000 });
  assert.equal(f.events.length, events);
});

test('deadline metric chỉ ghi sau commit; rollback và callback cũ không ghi thành công giả', async (t) => {
  const f = fixture(t);
  startPair(f);
  const deadline = f.timers.getDeadline({ kind: 'ROOM', id: '1' });
  const records = [];
  const log = new LogQueue(new Writable({ write(chunk, _encoding, done) {
    assert.equal(f.db.isTransaction, false, 'metric chỉ bàn giao sau COMMIT/ROLLBACK');
    records.push(JSON.parse(chunk));
    done();
  } }));
  enableLoadMetrics(f.db, log, 'a'.repeat(32));
  t.after(() => {
    disableLoadMetrics(f.db);
    log.stop();
  });
  f.db.exec(`CREATE TRIGGER fail_timer BEFORE UPDATE OF state ON rooms
    WHEN NEW.state = 'ENDED' BEGIN SELECT RAISE(ABORT, 'fixture'); END`);
  f.setTime({ utc_ms: 901000, mono_ms: deadline });
  assert.equal(f.timers.runDue(), 1);
  assert.equal(records.filter((row) => row.stage === 'deadline_commit').length, 0);
  assert.equal(f.db.prepare('SELECT state FROM rooms WHERE id = 1').get().state, 'RUNNING');
  f.db.exec('DROP TRIGGER fail_timer');
  f.setTime({ utc_ms: 902000, mono_ms: deadline + 1000n });
  assert.equal(f.timers.runDue(), 1);
  await setImmediate();
  const measured = records.filter((row) => row.stage === 'deadline_commit');
  assert.equal(measured.length, 1);
  assert.equal(measured[0].value, Number(deadline) * 1000);
  assert.equal(measured[0].mono_us - measured[0].value, 1000000);
  f.service.expireRunningRoom('1');
  assert.equal(records.filter((row) => row.stage === 'deadline_commit').length, 1);
});

test('host end xử lý đúng bằng hạn dùng TIME_EXPIRED; receipt save/submit cũ vẫn replay sau chốt', (t) => {
  const f = fixture(t);
  const room = startPair(f);
  const answers = new AnswerSave(f.db, f.timers, () => false, f.now);
  const submits = new AttemptSubmit(f.db, new AttemptFinalizer(f.db), f.timers, () => false, f.now);
  const body = { attempt_id: '2', position: 1, selected_option: 'D', expected_revision: 0 };
  assert.equal(answers.save('2', operation(100), body).ok, true);
  assert.equal(submits.submit('1', operation(101), { attempt_id: '1' }).ok, true);
  const deadline = f.timers.getDeadline({ kind: 'ROOM', id: '1' });
  f.setTime({ utc_ms: 901000, mono_ms: deadline });
  assert.equal(f.write('room.end', '1', room).ok, true);
  assert.equal(f.db.prepare('SELECT finalize_reason FROM attempts WHERE id = 2').get().finalize_reason, 'TIME_EXPIRED');
  assert.equal(f.db.prepare('SELECT finalize_reason FROM attempts WHERE id = 1').get().finalize_reason, 'EARLY_SUBMIT');
  assert.equal(answers.save('2', operation(100), body).value.replayed, true);
  assert.equal(submits.submit('1', operation(101), { attempt_id: '1' }).value.replayed, true);
});

for (const finish of ['host', 'deadline']) {
  test(`mọi người nộp sớm vẫn giữ RUNNING/reservation cho tới ${finish}`, (t) => {
    const f = fixture(t);
    const room = startPair(f);
    const submits = new AttemptSubmit(f.db, new AttemptFinalizer(f.db), f.timers, () => false, f.now);
    for (const user of ['1', '2']) {
      assert.equal(submits.submit(user, operation(100), { attempt_id: user }).ok, true);
    }
    const early = f.db.prepare('SELECT * FROM attempts ORDER BY id').all();
    assert.equal(f.view().value.body.room.state, 'RUNNING');
    assert.equal(f.count('user_activity'), 2);
    assert.equal(f.timers.runDue(), 0);
    if (finish === 'host') {
      assert.equal(f.write('room.end', '1', room).ok, true);
    } else {
      f.setTime({ utc_ms: 901000, mono_ms: f.timers.getDeadline({ kind: 'ROOM', id: '1' }) });
      assert.equal(f.timers.runDue(), 1);
    }
    assert.equal(f.view().value.body.room.state, 'ENDED');
    assert.equal(f.count('user_activity'), 0);
    assert.deepEqual(f.db.prepare('SELECT * FROM attempts ORDER BY id').all(), early);
  });
}

test('deadline rollback giữ khóa write và lịch cũ; retry sau 1 giây công bố đúng một lần', (t) => {
  const f = fixture(t);
  startPair(f);
  const deadline = f.timers.getDeadline({ kind: 'ROOM', id: '1' });
  const events = f.events.length;
  f.db.exec(`CREATE TRIGGER fixture_timer BEFORE UPDATE OF state ON attempts WHEN NEW.id = 2
    BEGIN SELECT RAISE(ABORT, 'fixture'); END`);
  f.setTime({ utc_ms: 901000, mono_ms: deadline });
  assert.equal(f.timers.runDue(), 1);
  assert.equal(f.view().value.body.room.state, 'RUNNING');
  assert.equal(f.view().value.body.remaining_ms, 0);
  assert.equal(f.count('user_activity'), 2);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM attempts WHERE state = 'OPEN'").get().n, 2);
  assert.equal(f.timers.getDeadline({ kind: 'ROOM', id: '1' }), deadline);
  assert.equal(f.events.length, events);
  assert.equal(new PublishedResults(f.db).get('1', { attempt_id: '1' }).error.code, 'RESULTS_NOT_RELEASED');
  const body = { attempt_id: '1', position: 1, selected_option: 'D', expected_revision: 0 };
  assert.equal(new AnswerSave(f.db, f.timers, () => false, f.now).save('1', operation(100), body)
    .error.code, 'FINALIZATION_PENDING');
  assert.equal(new AttemptSubmit(f.db, new AttemptFinalizer(f.db), f.timers, () => false, f.now)
    .submit('1', operation(101), { attempt_id: '1' }).error.code, 'FINALIZATION_PENDING');
  f.db.exec('DROP TRIGGER fixture_timer');
  f.setTime({ utc_ms: 901999, mono_ms: deadline + 999n });
  assert.equal(f.timers.runDue(), 0);
  f.setTime({ utc_ms: 902000, mono_ms: deadline + 1000n });
  assert.equal(f.timers.runDue(), 1);
  assert.equal(f.view().value.body.room.state, 'ENDED');
  assert.equal(f.count('user_activity'), 0);
  assert.equal(f.events.filter((event) => event.reason === 'ENDED').length, 1);
  assert.equal(f.finalizationFailures.length, 0);
});

test('deadline retry hữu hạn, giữ khóa khi DB vẫn lỗi; host có thể thử lại sau khi DB phục hồi', (t) => {
  const f = fixture(t);
  const room = startPair(f);
  const deadline = f.timers.getDeadline({ kind: 'ROOM', id: '1' });
  f.db.exec(`CREATE TRIGGER fixture_timer BEFORE UPDATE OF state ON rooms WHEN NEW.state = 'ENDED'
    BEGIN SELECT RAISE(ABORT, 'fixture'); END`);
  for (let n = 0; n <= 3; n++) {
    f.setTime({ utc_ms: 901000 + n * 1000, mono_ms: deadline + BigInt(n * 1000) });
    assert.equal(f.timers.runDue(), 1);
  }
  f.setTime({ utc_ms: 910000, mono_ms: deadline + 9000n });
  assert.equal(f.timers.runDue(), 0, 'không retry vô hạn');
  assert.equal(f.finalizationFailures.length, 1);
  assert.equal(f.view().value.body.remaining_ms, 0);
  assert.equal(f.view().value.body.room.state, 'RUNNING');
  assert.equal(f.count('user_activity'), 2);
  f.db.exec('DROP TRIGGER fixture_timer');
  assert.equal(f.write('room.end', '1', room).ok, true);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM attempts WHERE finalize_reason = 'TIME_EXPIRED'").get().n, 2);
  assert.equal(f.timers.size, 0);
});

for (const kind of ['answer.save', 'attempt.submit']) {
  test(`${kind} nhận trước hạn nhưng commit qua hạn vẫn được giữ khi timer chốt phòng`, (t) => {
    const f = fixture(t);
    startPair(f);
    const deadline = f.timers.getDeadline({ kind: 'ROOM', id: '1' });
    f.setTime({ utc_ms: 900999, mono_ms: deadline - 1n });
    // Dời clock sau mutation đã được admission, trong khi transaction vẫn chưa commit.
    f.db.function('fixture_after_admission', () => {
      f.setTime({ utc_ms: 901001, mono_ms: deadline + 1n });
      return 0;
    });
    let trigger = 'AFTER INSERT ON answers';
    if (kind === 'attempt.submit') {
      trigger = 'AFTER UPDATE OF state ON attempts WHEN NEW.id = 1';
    }
    f.db.exec(`CREATE TRIGGER fixture_cross_deadline ${trigger} BEGIN SELECT fixture_after_admission(); END`);
    let result;
    if (kind === 'answer.save') {
      result = new AnswerSave(f.db, f.timers, () => false, f.now).save('1', operation(100), {
        attempt_id: '1', position: 1, selected_option: 'D', expected_revision: 0,
      });
    } else {
      result = new AttemptSubmit(f.db, new AttemptFinalizer(f.db), f.timers, () => false, f.now)
        .submit('1', operation(100), { attempt_id: '1' });
    }
    assert.equal(result.ok, true);
    assert.equal(f.db.isTransaction, false);
    assert.equal(f.timers.runDue(), 1);
    assert.equal(f.view().value.body.room.state, 'ENDED');
    const stored = f.db.prepare('SELECT correct_count, finalize_reason FROM attempts WHERE id = 1').get();
    if (kind === 'answer.save') {
      assert.equal(stored.correct_count, 1, 'timer phải tính lựa chọn đã ACK, dù commit qua hạn');
      assert.equal(stored.finalize_reason, 'TIME_EXPIRED');
    } else {
      assert.equal(stored.finalize_reason, 'EARLY_SUBMIT', 'không đổi lý do nộp hợp lệ trước hạn');
    }
  });
}

test('room.list directory lọc toàn bộ trước phân trang và trả thời gian theo thứ tự', t => {
  const f = fixture(t);
  for (let i = 1; i <= 8; i++) {
    assert.equal(f.create(String(i)).ok, true);
  }
  assert.equal(f.write('room.cancel', '1', { room_id: '1' }).ok, true);
  const read = (query = '', after_id = null, open_only = false, state = null) =>
    f.read('room.list', '22', { state, after_id, limit: 6, directory: { query, open_only } }).value.body;
  const first = read('phong tcp');
  assert.deepEqual(first.directory.counts, { ALL: 8, OPEN: 7, WAITING: 7, CANCELLED: 1, RUNNING: 0, ENDED: 0 });
  assert.equal(first.items.length, 6);
  const last = read('tcp/udp', first.next_after);
  assert.deepEqual(last.items.map(r => r.room_id), ['2', '1']);
  assert.deepEqual(last.directory.remaining_ms, [1800000, null]);
  assert.equal(read('thi sinh 1').items[0].room_id, '1');
  assert.equal(read('#1').items[0].room_id, '1');
  assert.equal(read('', first.next_after, true).items.length, 1);
  assert.equal(read("'% OR 1=1").items.length, 0);
  assert.equal(read('', null, false, 'CANCELLED').directory.counts.OPEN, 7);
});
