import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { RoomService } from '../dist/domain/room-service.js';
import { DeadlineTimers } from '../dist/domain/deadline-timers.js';
import { openDatabase, withTransaction } from '../dist/storage/database.js';
import { CatalogRepository } from '../dist/storage/catalog-repository.js';
import { AttemptGenerator } from '../dist/storage/attempt-generator.js';

const config = { topic_id: '1', easy_count: 1, medium_count: 1, hard_count: 1, duration_seconds: 900 };
const operation = (n) => n.toString(16).padStart(32, '0');

/** @brief DB/timer thật, clock điều khiển; mỗi test dùng dataset tạm độc lập. */
function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'exam-room-'));
  const db = openDatabase(join(directory, 'exam.sqlite3'));
  let time = { utc_ms: 1000, mono_ms: 100n };
  let admission = true;
  let index = 0;
  const events = [];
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
    allowsNewWrite: (type, alreadyInRoom) => admission || type === 'room.leave' || (type === 'room.join' && alreadyInRoom),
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
  return { db, timers, service, events, online,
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
  assert.equal(f.view().value.body.room.state, 'WAITING', 'cancel tự động thuộc T53');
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

test('phục hồi WAITING chỉ giữ thời gian còn lại, phòng quá hạn không nhận join', (t) => {
  const f = fixture(t);
  f.create();
  f.timers.stop();
  const timers = new DeadlineTimers(f.db, () => {}, () => ({ utc_ms: 1801000, mono_ms: 99n }));
  const restored = new RoomService(f.db, timers, { now: () => ({ utc_ms: 1801000, mono_ms: 99n }),
    connected: () => false, changed: () => {}, allowsNewWrite: () => true });
  t.after(() => timers.stop());
  assert.equal(restored.handle('room.get', '1', null, { room_id: '1' }).value.body.waiting_remaining_ms, 0);
  assert.equal(restored.handle('room.join', '2', operation(1), { room_id: '1' }).error.code, 'ROOM_WAIT_EXPIRED');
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
