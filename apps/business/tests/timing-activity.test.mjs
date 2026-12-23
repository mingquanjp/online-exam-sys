/** @file Điều khiển clock và transaction để kiểm deadline và thời điểm giữ/giải phóng activity. */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { clockNow, admitBeforeDeadline, restoreWaitingDeadline } from '../dist/domain/clock.js';
import { DeadlineTimers } from '../dist/domain/deadline-timers.js';
import { ActivityReservations } from '../dist/domain/activity.js';
import { openDatabase, withTransaction } from '../dist/storage/database.js';
import { UsersRepository } from '../dist/storage/users-repository.js';
import { RoomsRepository } from '../dist/storage/rooms-repository.js';
import { RoomMembersRepository } from '../dist/storage/room-members-repository.js';
import { UserActivityRepository } from '../dist/storage/user-activity-repository.js';

const CONFIG = { topic_id: null, easy_count: 1, medium_count: 0, hard_count: 0, duration_seconds: 60 };
const ROOM = { kind: 'ROOM', id: '1' };
const PRACTICE = { kind: 'PRACTICE', id: '1' };

/** @brief Dùng runner/DDL/repository thật trên SQLite tạm; không mở DB ứng dụng. */
function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'exam-timing-'));
  const db = openDatabase(join(directory, 'fixture.sqlite3'));
  t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
  return { db, users: new UsersRepository(db), rooms: new RoomsRepository(db),
    members: new RoomMembersRepository(db), repository: new UserActivityRepository(db),
    activity: new ActivityReservations(db) };
}

/** @brief Tạo user thử bằng repository, caller phải đang giữ transaction. */
function createUser(f, username = 'host') {
  return f.users.create({ username_key: username, display_name: 'Thí sinh',
    password_hash: 'fixture-not-real-hash', role: 'USER', created_at: 0 });
}

/** @brief Tạo phòng có chủ là member theo use case; activity được test đặt riêng. */
function createRoom(f, ownerId) {
  const id = f.rooms.create({ ...CONFIG, owner_id: ownerId, name: 'Thi TCP', created_at: 0 });
  f.members.add(id, ownerId, 0);
  return { kind: 'ROOM', id };
}

/** @brief Tạo bài dùng schema thật; repository generator/finalizer thuộc các ticket consumer. */
function createPractice(f, userId) {
  const result = f.db.prepare(`INSERT INTO attempts
    (user_id,kind,easy_count,medium_count,hard_count,duration_seconds,total_count,started_at,deadline_at)
    VALUES (?,'PRACTICE',1,0,0,60,1,0,60000)`).run(BigInt(userId));
  return { kind: 'PRACTICE', id: result.lastInsertRowid.toString() };
}

/** @brief Clock điều khiển riêng cho mỗi test, không đổi đồng hồ máy. */
function fakeClock(mono = 0n, utc = 0) {
  return { mono, utc, now() { return { utc_ms: this.utc, mono_ms: this.mono }; } };
}

/** @brief Kiểm transaction thật đã commit rồi mới lấy giá trị dùng ở bước tiếp. */
function commit(f, work) {
  const result = withTransaction(f.db, work);
  assert.equal(result.ok, true);
  return result.value;
}

test('clock chuẩn trả UTC milliseconds và monotonic bigint không giảm', () => {
  const before = Date.now();
  const first = clockNow();
  const second = clockNow();
  assert.ok(Number.isSafeInteger(first.utc_ms));
  assert.ok(first.utc_ms >= before && first.utc_ms <= Date.now());
  assert.equal(typeof first.mono_ms, 'bigint');
  assert.ok(second.mono_ms >= first.mono_ms);
});

test('startup WAITING giữ thời gian còn lại; quá hạn tới hạn ngay, không cấp lại 30 phút', () => {
  const clock = fakeClock(100n, 1_790_000);
  assert.equal(restoreWaitingDeadline(1_800_000, () => clock.now()), 10_100n);
  clock.utc = 1_800_000;
  assert.equal(restoreWaitingDeadline(1_800_000, () => clock.now()), 100n);
  clock.utc++;
  assert.equal(restoreWaitingDeadline(1_800_000, () => clock.now()), 100n);
});

test('admission chỉ trong transaction và strict trước/bằng/sau hạn, bỏ qua UTC/client clock', (t) => {
  const f = fixture(t);
  const clock = fakeClock(9_999n, 999999999);
  assert.throws(() => admitBeforeDeadline(f.db, 10_000n, () => clock.now()), /caller-owned transaction/);
  for (const [mono, accepted] of [[9_999n, true], [10_000n, false], [10_001n, false]]) {
    clock.mono = mono;
    const reading = commit(f, tx => ({ ok: true, value: admitBeforeDeadline(tx, 10_000n, () => clock.now()) }));
    assert.equal(reading !== null, accepted);
    if (accepted) {
      assert.deepEqual(reading, { utc_ms: clock.utc, mono_ms: mono });
    }
  }
});

test('BEGIN/validation qua hạn không được dùng mốc nhận lệnh cũ', (t) => {
  const f = fixture(t);
  const clock = fakeClock(9_999n);
  const exec = f.db.exec.bind(f.db);
  const delayed = t.mock.method(f.db, 'exec', sql => {
    exec(sql);
    // Giả lập thời gian đi qua trong BEGIN, phần transaction/mutation vẫn là SQLite thật.
    if (sql === 'BEGIN IMMEDIATE') {
      clock.mono = 10_000n;
    }
  });
  const result = withTransaction(f.db, tx => {
    if (admitBeforeDeadline(tx, 10_000n, () => clock.now()) === null) {
      return { ok: false, error: { code: 'DEADLINE_EXCEEDED', effect: 'NONE' } };
    }
    return { ok: true, value: createUser(f) };
  });
  delayed.mock.restore();
  assert.equal(result.error.code, 'DEADLINE_EXCEEDED');
  assert.equal(f.users.findByUsername('host'), null);
  // Mô phỏng validation xong đã quá hạn; không mở exception nhận write trước BEGIN.
  clock.mono = 10_001n;
  assert.equal(commit(f, tx => ({ ok: true, value: admitBeforeDeadline(tx, 10_000n, () => clock.now()) })), null);
});

test('admit trước hạn vẫn commit hợp lệ qua hạn; rollback không giữ mutation', (t) => {
  const f = fixture(t);
  const clock = fakeClock(9_999n);
  const exec = f.db.exec.bind(f.db);
  t.mock.method(f.db, 'exec', sql => {
    if (sql === 'COMMIT') {
      clock.mono = 10_001n;
    }
    exec(sql);
  });
  const userId = commit(f, tx => {
    const admitted = admitBeforeDeadline(tx, 10_000n, () => clock.now());
    assert.equal(admitted.mono_ms, 9_999n);
    return { ok: true, value: createUser(f) };
  });
  assert.equal(clock.mono, 10_001n);
  assert.equal(f.users.findById(userId).username_key, 'host');
  const result = withTransaction(f.db, () => {
    createUser(f, 'rollback');
    return { ok: false, error: { code: 'TEST_ROLLBACK', effect: 'NONE' } };
  });
  assert.equal(result.ok, false);
  assert.equal(f.users.findByUsername('rollback'), null);
});

test('50 reservation toàn hệ thống, người thứ 51 bị chặn; rejoin cùng ref vẫn no-op khi đầy', (t) => {
  const f = fixture(t);
  const { users, refs } = commit(f, () => {
    const ids = Array.from({ length: 51 }, (_, index) => createUser(f, `user_${index}`));
    const first = createRoom(f, ids[0]);
    const second = createRoom(f, ids[30]);
    for (const id of ids.slice(1, 30)) f.members.add(first.id, id, 0);
    for (const id of ids.slice(31, 41)) f.members.add(second.id, id, 0);
    const refs = ids.map((id, index) => {
      if (index < 30) {
        return first;
      }
      if (index < 41) {
        return second;
      }
      return createPractice(f, id);
    });
    return { ok: true, value: { users: ids, refs } };
  });
  for (const [index, id] of users.slice(0, 50).entries()) commit(f, () => f.activity.reserve(id, refs[index]));
  assert.equal(f.repository.count(), 50);
  assert.deepEqual(withTransaction(f.db, () => f.activity.reserve(users[50], refs[50])),
    { ok: false, error: { code: 'RESOURCE_LIMIT', effect: 'NONE' } });
  commit(f, () => f.activity.reserve(users[0], ROOM));
  assert.equal(f.repository.count(), 50);
  assert.equal(f.repository.find(users[50]), null);
});

test('một user không thể giữ phòng khác hoặc PRACTICE; sai resource không xóa reservation', (t) => {
  const f = fixture(t);
  const { user, other, practice } = commit(f, () => {
    const user = createUser(f);
    createRoom(f, user);
    const other = createRoom(f, user);
    const practice = createPractice(f, user);
    return { ok: true, value: { user, other, practice } };
  });
  commit(f, () => f.activity.reserve(user, ROOM));
  for (const ref of [other, practice]) {
    assert.equal(withTransaction(f.db, () => f.activity.reserve(user, ref)).error.code, 'ACTIVE_ACTIVITY');
    commit(f, () => f.activity.release(user, ref));
    assert.deepEqual(f.repository.find(user), ROOM);
  }
  commit(f, () => f.activity.release(user, ROOM));
  commit(f, () => f.activity.release(user, ROOM));
  assert.equal(f.repository.find(user), null);
  commit(f, () => f.activity.reserve(user, practice));
  assert.deepEqual(f.repository.find(user), practice);
});

test('reserve/release yêu cầu transaction; membership/state sai rollback toàn use case', (t) => {
  const f = fixture(t);
  const user = commit(f, () => {
    const id = createUser(f);
    createRoom(f, id);
    return { ok: true, value: id };
  });
  assert.throws(() => f.activity.reserve(user, ROOM), /caller-owned transaction/);
  assert.throws(() => f.activity.release(user, ROOM), /caller-owned transaction/);
  const outsider = withTransaction(f.db, () => {
    const id = createUser(f, 'outsider');
    return f.activity.reserve(id, ROOM);
  });
  assert.equal(outsider.error.code, 'DATABASE_ERROR');
  assert.equal(f.users.findByUsername('outsider'), null);
  commit(f, () => { f.rooms.start(ROOM.id, 1, 0, 60_000); return { ok: true, value: null }; });
  assert.equal(withTransaction(f.db, () => f.activity.reserve(user, ROOM)).error.code, 'DATABASE_ERROR');
  assert.equal(f.repository.count(), 0);
});

test('PRACTICE cần OPEN đúng chủ, bài EXAM không thể dùng ref PRACTICE', (t) => {
  const f = fixture(t);
  const { user, other } = commit(f, () => {
    const user = createUser(f);
    const other = createUser(f, 'other');
    createRoom(f, user);
    createPractice(f, user);
    return { ok: true, value: { user, other } };
  });
  assert.equal(withTransaction(f.db, () => f.activity.reserve(other, PRACTICE)).error.code, 'DATABASE_ERROR');
  commit(f, () => f.activity.reserve(user, PRACTICE));
  const rolledBack = withTransaction(f.db, () => {
    f.db.exec("UPDATE attempts SET state='FINALIZED', finalized_at=1, finalize_reason='EARLY_SUBMIT', correct_count=0");
    f.activity.release(user, PRACTICE);
    return { ok: false, error: { code: 'TEST_ROLLBACK', effect: 'NONE' } };
  });
  assert.equal(rolledBack.ok, false);
  assert.deepEqual(f.repository.find(user), PRACTICE);
  commit(f, () => {
    f.db.exec("UPDATE attempts SET state='FINALIZED', finalized_at=1, finalize_reason='EARLY_SUBMIT', correct_count=0");
    return f.activity.release(user, PRACTICE);
  });
  assert.equal(f.repository.find(user), null);
  assert.equal(withTransaction(f.db, () => f.activity.reserve(user, PRACTICE)).error.code, 'DATABASE_ERROR');
  commit(f, () => {
    f.db.exec(`INSERT INTO attempts
      (id,user_id,room_id,kind,easy_count,medium_count,hard_count,duration_seconds,total_count,started_at,deadline_at)
      VALUES (2,1,1,'EXAM',1,0,0,60,1,0,60000)`);
    return { ok: true, value: null };
  });
  assert.equal(withTransaction(f.db, () => f.activity.reserve(user, { kind: 'PRACTICE', id: '2' })).error.code,
    'DATABASE_ERROR');
});

test('EXAM nộp sớm vẫn giữ chỗ tới ENDED; disconnect không có mutation hoặc xóa roster', (t) => {
  const f = fixture(t);
  const user = commit(f, () => {
    const user = createUser(f);
    createRoom(f, user);
    return { ok: true, value: user };
  });
  commit(f, () => f.activity.reserve(user, ROOM));
  commit(f, () => {
    f.rooms.start(ROOM.id, 1, 0, 60_000);
    f.db.exec(`INSERT INTO attempts
      (user_id,room_id,kind,easy_count,medium_count,hard_count,duration_seconds,total_count,started_at,deadline_at,
       state,finalized_at,finalize_reason,correct_count)
      VALUES (1,1,'EXAM',1,0,0,60,1,0,60000,'FINALIZED',1,'EARLY_SUBMIT',0)`);
    return { ok: true, value: null };
  });
  // Không có đường disconnect/early-submit tự release; rejoin vẫn cùng reservation cũ.
  commit(f, () => f.activity.reserve(user, ROOM));
  assert.deepEqual(f.repository.find(user), ROOM);
  commit(f, () => { f.rooms.end(ROOM.id, 60_000); return f.activity.release(user, ROOM); });
  assert.equal(f.repository.find(user), null);
  assert.equal(f.members.count(ROOM.id), 1);
  assert.equal(f.db.prepare('SELECT count(*) AS total FROM attempts').get().total, 1);
});

test('reservation mới rollback cùng phòng/membership, không rò chỗ', (t) => {
  const f = fixture(t);
  const result = withTransaction(f.db, () => {
    const id = createUser(f);
    createRoom(f, id);
    assert.equal(f.activity.reserve(id, ROOM).ok, true);
    return { ok: false, error: { code: 'TEST_ROLLBACK', effect: 'NONE' } };
  });
  assert.equal(result.ok, false);
  assert.equal(f.repository.count(), 0);
  assert.equal(f.rooms.findById(ROOM.id), null);
  assert.equal(f.members.count(ROOM.id), 0);
});

test('release cùng phòng vẫn ràng buộc user, không xóa reservation của thành viên khác', (t) => {
  const f = fixture(t);
  const { first, second } = commit(f, () => {
    const first = createUser(f);
    const second = createUser(f, 'second');
    createRoom(f, first);
    f.members.add(ROOM.id, second, 0);
    return { ok: true, value: { first, second } };
  });
  commit(f, () => f.activity.reserve(first, ROOM));
  commit(f, () => f.activity.reserve(second, ROOM));
  commit(f, () => f.activity.release('999', ROOM));
  assert.equal(f.repository.count(), 2);
  commit(f, () => f.activity.release(first, ROOM));
  assert.equal(f.repository.find(first), null);
  assert.deepEqual(f.repository.find(second), ROOM);
  assert.equal(f.repository.count(), 1);
});

test('timer trước/bằng/sau hạn, chạy theo deadline, thay lịch/cancel và ROOM/PRACTICE độc lập', (t) => {
  const f = fixture(t);
  const clock = fakeClock();
  const calls = [];
  const timers = new DeadlineTimers(f.db, () => {}, () => clock.now());
  t.after(() => timers.stop());
  timers.register(ROOM, 5n, () => calls.push('old'));
  timers.register(ROOM, 10n, () => calls.push('room'));
  timers.register(PRACTICE, 9n, () => calls.push('practice'));
  assert.equal(timers.size, 2);
  clock.mono = 8n;
  assert.equal(timers.runDue(), 0);
  clock.mono = 10n;
  assert.equal(timers.runDue(), 2);
  assert.deepEqual(calls, ['practice', 'room']);
  assert.equal(timers.getDeadline(ROOM), 10n);
  clock.mono = 11n;
  assert.equal(timers.runDue(), 0);
  timers.register(ROOM, 12n, () => calls.push('cancelled'));
  timers.cancel(ROOM);
  timers.cancel(ROOM);
  assert.equal(timers.getDeadline(ROOM), null);
  timers.stop();
  clock.mono = 13n;
  assert.equal(timers.runDue(), 0);
  assert.throws(() => timers.register(ROOM, 14n, () => {}), /stopped/);
  assert.deepEqual(calls, ['practice', 'room']);
});

test('timer không register/cancel/runDue trong transaction; rollback giữ lịch cũ, commit mới thay lịch', (t) => {
  const f = fixture(t);
  const clock = fakeClock();
  const timers = new DeadlineTimers(f.db, () => {}, () => clock.now());
  t.after(() => timers.stop());
  const calls = [];
  timers.register(ROOM, 10n, () => calls.push('waiting'));
  const failed = withTransaction(f.db, () => {
    for (const action of [() => timers.register(ROOM, 20n, () => {}),
      () => timers.register(PRACTICE, 30n, () => {}),
      () => timers.cancel(ROOM), () => timers.runDue()]) {
      assert.throws(action, /completed transaction/);
    }
    return { ok: false, error: { code: 'TEST_ROLLBACK', effect: 'NONE' } };
  });
  assert.equal(failed.ok, false);
  assert.equal(timers.size, 1);
  assert.equal(timers.getDeadline(PRACTICE), null);
  clock.mono = 10n;
  assert.equal(timers.runDue(), 1);
  assert.deepEqual(calls, ['waiting']);
});

test('start commit rồi callback WAITING cũ tới muộn vẫn kiểm DB, không hủy RUNNING', (t) => {
  const f = fixture(t);
  const clock = fakeClock();
  const timers = new DeadlineTimers(f.db, () => {}, () => clock.now());
  t.after(() => timers.stop());
  commit(f, () => { createRoom(f, createUser(f)); return { ok: true, value: null }; });
  const expireWaiting = () => withTransaction(f.db, () => {
    if (f.rooms.findById(ROOM.id).state === 'WAITING') {
      f.rooms.cancel(ROOM.id, 1_800_000, 'WAIT_TIMEOUT');
    }
    return { ok: true, value: null };
  });
  timers.register(ROOM, 10n, expireWaiting);
  // Giả lập start ghi được rồi generator lỗi: DB và lịch chờ đều phải giữ nguyên.
  const failedStart = withTransaction(f.db, () => {
    f.rooms.start(ROOM.id, 1, 0, 60_000);
    return { ok: false, error: { code: 'TEST_ROLLBACK', effect: 'NONE' } };
  });
  assert.equal(failedStart.ok, false);
  assert.equal(f.rooms.findById(ROOM.id).state, 'WAITING');
  assert.equal(timers.size, 1);
  commit(f, () => ({ ok: true, value: f.rooms.start(ROOM.id, 1, 0, 60_000) }));
  timers.register(ROOM, 60_000n, () => {});
  assert.equal(expireWaiting().ok, true);
  assert.equal(f.rooms.findById(ROOM.id).state, 'RUNNING');
  clock.mono = 10n;
  assert.equal(timers.runDue(), 0);
});

test('callback timer trước có thể cancel/thay lịch timer sau, bản cũ không được chạy', (t) => {
  const f = fixture(t);
  const clock = fakeClock();
  const timers = new DeadlineTimers(f.db, () => {}, () => clock.now());
  t.after(() => timers.stop());
  const calls = [];
  timers.register(ROOM, 1n, () => {
    calls.push('room');
    timers.register(PRACTICE, 10n, () => calls.push('new'));
  });
  timers.register(PRACTICE, 2n, () => calls.push('old'));
  clock.mono = 2n;
  assert.equal(timers.runDue(), 1);
  assert.deepEqual(calls, ['room']);
  clock.mono = 10n;
  assert.equal(timers.runDue(), 1);
  assert.deepEqual(calls, ['room', 'new']);
});

test('timer idle đánh thức rồi dispatcher test chốt WAITING thật khi không có client/command', async (t) => {
  const f = fixture(t);
  const clock = fakeClock(0n, 1_799_999);
  const user = commit(f, () => {
    const user = createUser(f);
    createRoom(f, user);
    return { ok: true, value: user };
  });
  commit(f, () => f.activity.reserve(user, ROOM));
  let finish;
  const completed = new Promise(resolve => { finish = resolve; });
  const timers = new DeadlineTimers(f.db, () => {
    // Đây là harness dispatcher tối thiểu, không phải startup BP/dispatcher sản phẩm.
    timers.runDue();
    finish();
  }, () => clock.now());
  t.after(() => timers.stop());
  timers.register(ROOM, restoreWaitingDeadline(1_800_000, () => clock.now()), () => {
    commit(f, () => {
      if (f.rooms.findById(ROOM.id).state === 'WAITING') {
        f.rooms.cancel(ROOM.id, 1_800_000, 'WAIT_TIMEOUT');
        return f.activity.release(user, ROOM);
      }
      return { ok: true, value: undefined };
    });
    timers.cancel(ROOM);
  });
  // Không chờ 30 phút: thay clock test, đánh thức bằng setTimeout Node thật.
  clock.mono = 1n;
  clock.utc = 1_800_000;
  await completed;
  assert.equal(f.rooms.findById(ROOM.id).state, 'CANCELLED');
  assert.equal(f.repository.count(), 0);
  assert.equal(f.members.count(ROOM.id), 1);
  assert.equal(timers.size, 0);
});

test('Node timer thức sớm phải kiểm monotonic và đặt lại, không gọi callback trước hạn', (t) => {
  const f = fixture(t);
  const clock = fakeClock();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let wakes = 0;
  const timers = new DeadlineTimers(f.db, () => { wakes++; timers.runDue(); }, () => clock.now());
  t.after(() => timers.stop());
  const calls = [];
  timers.register(ROOM, 10n, () => calls.push('due'));
  clock.mono = 9n;
  t.mock.timers.tick(10);
  assert.equal(wakes, 0);
  assert.deepEqual(calls, []);
  clock.mono = 10n;
  t.mock.timers.tick(1);
  assert.equal(wakes, 1);
  assert.deepEqual(calls, ['due']);
});

test('chỉnh UTC trong instance không thay deadline monotonic đã đăng ký', (t) => {
  const f = fixture(t);
  const clock = fakeClock(0n, 1_790_000);
  const timers = new DeadlineTimers(f.db, () => {}, () => clock.now());
  t.after(() => timers.stop());
  const calls = [];
  const deadline = restoreWaitingDeadline(1_800_000, () => clock.now());
  timers.register(ROOM, deadline, () => calls.push('expired'));
  clock.utc = 0;
  clock.mono = 9_999n;
  assert.equal(timers.runDue(), 0);
  clock.utc = 9_000_000;
  assert.equal(timers.runDue(), 0);
  clock.mono = 10_000n;
  assert.equal(timers.runDue(), 1);
  assert.deepEqual(calls, ['expired']);
});

test('timer chốt lỗi rollback giữ reservation; deadline vẫn khóa mutation mới', (t) => {
  const f = fixture(t);
  const clock = fakeClock();
  const timers = new DeadlineTimers(f.db, () => {}, () => clock.now());
  t.after(() => timers.stop());
  const user = commit(f, () => {
    const user = createUser(f);
    createPractice(f, user);
    return { ok: true, value: user };
  });
  commit(f, () => f.activity.reserve(user, PRACTICE));
  let outcome;
  timers.register(PRACTICE, 60_000n, () => {
    outcome = withTransaction(f.db, () => {
      f.db.exec("UPDATE attempts SET state='FINALIZED', finalized_at=60000, finalize_reason='TIME_EXPIRED', correct_count=0");
      f.activity.release(user, PRACTICE);
      return { ok: false, error: { code: 'DATABASE_ERROR', effect: 'NONE' } };
    });
  });
  clock.mono = 60_000n;
  assert.equal(timers.runDue(), 1);
  assert.equal(outcome.ok, false);
  assert.equal(f.db.prepare('SELECT state FROM attempts').get().state, 'OPEN');
  assert.deepEqual(f.repository.find(user), PRACTICE);
  assert.equal(timers.getDeadline(PRACTICE), 60_000n);
  assert.equal(timers.runDue(), 0);
  assert.equal(commit(f, tx => ({ ok: true,
    value: admitBeforeDeadline(tx, timers.getDeadline(PRACTICE), () => clock.now()) })), null);
  // Consumer finalizer sẽ ánh xạ FINALIZATION_PENDING và retry hữu hạn, không phải registry tự chốt.
});

test('callback throw không làm mất các timer khác; consumer nhận lỗi thay vì success giả', (t) => {
  const f = fixture(t);
  const clock = fakeClock();
  const timers = new DeadlineTimers(f.db, () => {}, () => clock.now());
  t.after(() => timers.stop());
  let nextRan = false;
  timers.register(ROOM, 1n, () => { throw new Error('fixture callback failed'); });
  timers.register(PRACTICE, 2n, () => { nextRan = true; });
  clock.mono = 2n;
  assert.throws(() => timers.runDue(), /fixture callback failed/);
  assert.equal(timers.size, 2);
  assert.equal(timers.getDeadline(ROOM), 1n);
  assert.equal(timers.runDue(), 1);
  assert.equal(nextRan, true);
});

test('retry chỉ dời lần đánh thức, không đổi deadline; vẫn qua dispatcher và dọn khi stop', (t) => {
  const f = fixture(t);
  const clock = fakeClock();
  const timers = new DeadlineTimers(f.db, () => {}, () => clock.now());
  t.after(() => timers.stop());
  let count = 0;
  timers.register(ROOM, 10n, () => {
    count++;
    timers.retry(ROOM, 1010n, () => { count++; });
  });
  clock.mono = 10n;
  assert.equal(timers.runDue(), 1);
  assert.equal(count, 1);
  assert.equal(timers.getDeadline(ROOM), 10n);
  assert.equal(timers.runDue(), 0, 'không chạy lại ngay trong cùng thời điểm');
  assert.equal(withTransaction(f.db, () => {
    assert.throws(() => timers.retry(ROOM, 1010n, () => {}), /transaction/);
    assert.equal(admitBeforeDeadline(f.db, timers.getDeadline(ROOM), () => clock.now()), null);
    return { ok: true, value: null };
  }).ok, true);
  clock.mono = 1009n;
  assert.equal(timers.runDue(), 0);
  clock.mono = 1010n;
  assert.equal(timers.runDue(), 1);
  assert.equal(count, 2);
  timers.cancel(ROOM);
  assert.throws(() => timers.retry(ROOM, 2010n, () => {}), /active deadline/);
  timers.stop();
  assert.throws(() => timers.retry(ROOM, 2010n, () => {}), /active deadline/);
});

test('giữ deadline start chưa nối callback chốt, vẫn xét hạn và thay được bằng callback thật', (t) => {
  const f = fixture(t);
  const clock = fakeClock(100n, 1000);
  const timers = new DeadlineTimers(f.db, () => assert.fail('chưa gắn callback thì không đánh thức'), () => clock.now());
  t.after(() => timers.stop());
  timers.register(ROOM, 200n, null);
  clock.mono = 200n;
  assert.equal(timers.getDeadline(ROOM), 200n);
  assert.equal(timers.runDue(), 0);
  assert.equal(commit(f, (tx) => ({ ok: true, value: admitBeforeDeadline(tx, timers.getDeadline(ROOM), () => clock.now()) })), null);
  let called = 0;
  timers.register(ROOM, 200n, () => { called++; });
  assert.equal(timers.runDue(), 1);
  assert.equal(called, 1);
  assert.equal(timers.getDeadline(ROOM), 200n);
});
