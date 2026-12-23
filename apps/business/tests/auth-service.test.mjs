/** @file Kiểm vòng đời tài khoản và thứ tự binding/ACK qua dispatcher với DB tạm. */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { AuthService } from '../dist/auth/auth-service.js';
import { AuthRateLimit } from '../dist/auth/auth-rate-limit.js';
import { PasswordQueue } from '../dist/auth/password-queue.js';
import { SESSION_IDLE_MS } from '../dist/auth/sessions.js';
import { BusinessDispatcher } from '../dist/bridge/dispatcher.js';
import { BpOutputQueue } from '../dist/bridge/bp-output.js';
import { openDatabase, withTransaction } from '../dist/storage/database.js';
import { UsersRepository } from '../dist/storage/users-repository.js';
import { READ_TYPES, WRITE_TYPES } from '../dist/validation/envelope.js';

/** @brief Chờ lượt dispatcher hữu hạn; lỗi chứa tên trạng thái test, không chứa token/password. */
async function waitFor(check) {
  const until = Date.now() + 4000;
  while (!check()) {
    assert.ok(Date.now() < until, 'auth fixture timed out');
    await delay(1);
  }
}

/**
 * @brief SQLite/dispatcher/BP encoder thật; runner điều khiển để tái hiện callback race.
 * @note real=true dùng scrypt thật; fake runner chỉ chứng minh orchestration, không chứng minh crypto.
 */
function fixture(t, { manual = false, real = false, admit = () => true, presence = () => {}, handleBusiness } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'exam-auth-'));
  const db = openDatabase(join(directory, 'exam.sqlite3'));
  const frames = [];
  const failures = [];
  const calls = [];
  const clock = { mono: 0n, job: 0, utc: 1000 };
  const users = new UsersRepository(db);
  let passwords;
  if (!real) {
    passwords = new PasswordQueue({ now: () => clock.job, run: (work) => {
      if (manual) {
        return new Promise((resolve, reject) => calls.push({ work, resolve, reject }));
      }
      if (work.kind === 'hash') {
        return Promise.resolve({ status: 'hashed', encoded: 'fixture-encoded' });
      }
      return Promise.resolve({ status: 'verified', matches: work.password.toString() === 'fixture-password' });
    } });
  }
  const stream = new Writable({ write(bytes, _encoding, callback) {
    assert.equal(db.isTransaction, false, 'output must follow COMMIT');
    frames.push(JSON.parse(bytes.subarray(4)));
    callback();
  } });
  const output = new BpOutputQueue(stream, () => failures.push('output'));
  let auth;
  const dispatcher = new BusinessDispatcher(db, output, 128, {
    request: (pending) => auth.handle(pending),
    closed: (context) => auth.closed(context),
    shutdown: () => auth.stop(),
    backgroundIdle: () => auth.idle,
    maintenance: () => auth.maintenance(),
    failure: () => failures.push('dispatcher'),
  });
  const options = { admitRegistration: admit, presenceChanged: presence, handleBusiness,
    now: () => ({ mono_ms: clock.mono, utc_ms: clock.utc }) };
  if (!real) {
    options.passwords = passwords;
    options.jobNow = () => clock.job;
  }
  auth = new AuthService(dispatcher, options);
  t.after(() => {
    auth.stop();
    dispatcher.stop();
    output.stop();
    stream.destroy();
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  let requestNumber = 0;
  const opened = new Map();
  const f = { db, users, auth, dispatcher, frames, failures, calls, clock,
    accept(message) { dispatcher.accept(message, Buffer.byteLength(JSON.stringify(message)) + 4); },
    open(connection = '1', generation = 1, ip = '127.0.0.1') {
      opened.set(connection, generation);
      f.accept({ bridge_v: 1, kind: 'opened', connection_id: connection, generation, peer_ip: ip });
    },
    send(type, body = {}, connection = '1') {
      if (!opened.has(connection)) {
        f.open(connection);
      }
      const requestId = (++requestNumber).toString(16).padStart(32, '0');
      let operationId = null;
      if (WRITE_TYPES.includes(type)) {
        operationId = requestId;
      }
      f.accept({ bridge_v: 1, kind: 'request', connection_id: connection, generation: opened.get(connection),
        payload: { v: 1, kind: 'request', request_id: requestId,
          operation_id: operationId, type, body } });
      return requestId;
    },
    async response(requestId) {
      await waitFor(() => frames.some((frame) => frame.payload?.request_id === requestId) || failures.length);
      assert.deepEqual(failures, []);
      return frames.find((frame) => frame.payload?.request_id === requestId);
    },
    async call(type, body = {}, connection = '1') {
      return (await f.response(f.send(type, body, connection))).payload;
    },
    user(name = 'fixture', role = 'USER') {
      const result = withTransaction(db, () => ({ ok: true, value: users.create({ username_key: name,
        display_name: 'Thí sinh', password_hash: 'fixture-encoded', role, created_at: 0 }) }));
      assert.equal(result.ok, true);
      return result.value;
    },
    login(connection = '1', name = 'fixture') {
      return f.call('auth.login', { username: name, password: 'fixture-password' }, connection);
    },
    close(connection = '1') {
      f.accept({ bridge_v: 1, kind: 'closed', connection_id: connection,
        generation: opened.get(connection), reason: 'EOF' });
      opened.delete(connection);
    },
  };
  return f;
}

test('register USER: chuẩn hóa username, trim display, không tự login hoặc xuất hash/quyền tự khai', async (t) => {
  const f = fixture(t);
  const body = { username: 'New_User', display_name: '  Thí sinh  ', password: 'fixture-password' };
  const reply = await f.call('auth.register', body);
  assert.deepEqual(reply.body, { user: { user_id: '1', username: 'new_user', display_name: 'Thí sinh', role: 'USER' } });
  assert.equal(reply.effect, 'APPLIED');
  assert.equal(f.users.findByUsername('new_user').password_hash, 'fixture-encoded');
  assert.equal(f.frames.some((frame) => frame.kind === 'binding'), false);
  assert.equal((await f.call('state.get')).error.code, 'AUTH_REQUIRED');
  assert.equal((await f.call('auth.register', { ...body, username: 'NEW_USER' })).error.code, 'USERNAME_TAKEN');
  for (const invalid of [{ ...body, role: 'ADMIN' }, { ...body, username: 'bad name' },
    { ...body, display_name: null }, { ...body, password: 'short' }, { ...body, username: null }]) {
    assert.equal((await f.call('auth.register', invalid)).error.code, 'INVALID_ARGUMENT');
  }
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM users').get().n, 1);
});

test('login mới chỉ thay phiên sau verify đúng; token cũ hết hiệu lực và binding đứng trước ACK', async (t) => {
  const f = fixture(t);
  f.user();
  const first = await f.login();
  assert.match(first.body.resume_token, /^[0-9a-f]{64}$/);
  assert.equal(first.body.idle_ttl_ms, SESSION_IDLE_MS);
  assert.equal(first.effect, 'APPLIED');
  assert.equal((await f.call('auth.login', { username: 'fixture', password: 'wrong-password' }, '2')).error.code,
    'INVALID_CREDENTIALS');
  assert.equal((await f.call('state.get')).ok, true, 'failed login leaves old session intact');
  const second = await f.login('2');
  assert.notEqual(first.body.resume_token, second.body.resume_token);
  const ack = f.frames.findIndex((frame) => frame.payload === second);
  assert.equal(f.frames[ack - 1].kind, 'binding');
  assert.equal(f.frames[ack - 1].connection_id, '2');
  assert.equal(f.frames[ack].terminal_auth, true);
  assert.ok(f.frames.some((frame) => frame.kind === 'close' && frame.connection_id === '1' && frame.reason === 'SESSION_REPLACED'));
  assert.equal((await f.call('state.get', {}, '1')).error.code, 'SESSION_REPLACED');
  assert.equal((await f.call('auth.resume', { resume_token: first.body.resume_token }, '3')).error.code, 'SESSION_INVALID');
  assert.equal((await f.call('auth.resume', { resume_token: second.body.resume_token }, '1')).error.code, 'SESSION_REPLACED');
});

test('resume giữ token, thay đúng generation; old closed không gỡ binding mới; logout revoke trước ACK', async (t) => {
  const f = fixture(t);
  f.user();
  const token = (await f.login()).body.resume_token;
  const resumed = await f.call('auth.resume', { resume_token: token }, '2');
  assert.equal(resumed.ok, true);
  assert.equal(resumed.effect, 'APPLIED');
  assert.equal(Object.hasOwn(resumed.body, 'resume_token'), false);
  f.close('1');
  assert.equal((await f.call('state.get', {}, '2')).ok, true);
  assert.equal((await f.call('auth.resume', { resume_token: token }, '3')).ok, true, 'same token can recover a lost resume ACK');
  const logout = await f.call('auth.logout', {}, '3');
  assert.deepEqual(logout.body, { logged_out: true });
  assert.equal(logout.effect, 'APPLIED');
  const ack = f.frames.findIndex((frame) => frame.payload === logout);
  assert.deepEqual(f.frames[ack - 1], { bridge_v: 1, kind: 'binding', user_id: null,
    binding_epoch: null, authenticated: false, connection_id: '3', generation: 1 });
  assert.equal(f.frames[ack].terminal_auth, true);
  assert.equal(f.frames[ack].authority_epoch, null);
  assert.equal((await f.call('auth.resume', { resume_token: token }, '4')).error.code, 'SESSION_INVALID');
  assert.equal((await f.call('state.get', {}, '3')).error.code, 'AUTH_REQUIRED');
});

test('unauth/API lạ/schema sai bị chặn; không cho login đổi user ngay trên connection đã auth', async (t) => {
  const f = fixture(t);
  f.user('fixture', 'ADMIN');
  assert.equal((await f.call('admin.topic.list')).error.code, 'AUTH_REQUIRED');
  assert.equal((await f.call('unknown.type')).error.code, 'INVALID_ARGUMENT');
  assert.equal((await f.call('auth.login', { username: 'missing', password: 'fixture-password' })).error.code, 'INVALID_CREDENTIALS');
  const logged = await f.login();
  assert.equal(logged.body.user.role, 'ADMIN');
  assert.equal((await f.call('auth.login', { username: 'fixture', password: 'fixture-password' })).error.code, 'INVALID_ARGUMENT');
  assert.equal((await f.call('state.get', { user_id: '2' })).error.code, 'INVALID_ARGUMENT');
  assert.equal((await f.call('admin.topic.list')).error.code, 'INTERNAL_ERROR', 'fixture Auth không gắn handler ngân hàng');
  f.db.exec('UPDATE users SET active=0 WHERE id=1');
  assert.equal((await f.call('state.get')).error.code, 'SESSION_INVALID');
});

test('ADMIN chỉ tới handler ngân hàng/receipt; USER giữ các API thi, resume và logout không đổi', async (t) => {
  const handled = [];
  const f = fixture(t, { handleBusiness: (request, user) => {
    handled.push({ type: request.type, role: user.role });
    // Không dựng DTO thành công giả: chỉ kiểm request có qua ranh giới auth hay không.
    return { ok: false, effect: 'NONE', replayed: false, body: null,
      error: { code: 'NOT_FOUND', message: 'Fixture', retry_after_ms: null, details: {} } };
  } });
  f.user('admin', 'ADMIN');
  f.user('student', 'USER');
  const login = await f.login('1', 'admin');
  const shared = ['state.get', 'operation.get', 'auth.register', 'auth.login', 'auth.logout'];
  const examTypes = [...READ_TYPES, ...WRITE_TYPES].filter(type => !type.startsWith('admin.') && !shared.includes(type));
  for (const type of examTypes) {
    const denied = await f.call(type);
    assert.equal(denied.error.code, 'FORBIDDEN', type);
    assert.equal(denied.effect, 'NONE', type);
    assert.equal(denied.body, null, type);
  }
  assert.deepEqual(handled, [], 'API bị cấm không được gọi handler hoặc replay receipt');
  assert.equal((await f.call('state.get')).body.user.role, 'ADMIN');
  const bankTypes = [...READ_TYPES, ...WRITE_TYPES].filter(type => type.startsWith('admin.'));
  for (const type of [...bankTypes, 'operation.get']) {
    assert.equal((await f.call(type)).error.code, 'NOT_FOUND', type);
  }
  assert.deepEqual(handled.map(item => item.type), [...bankTypes, 'operation.get']);
  f.close();
  assert.equal((await f.call('auth.resume', { resume_token: login.body.resume_token }, '2')).body.user.role, 'ADMIN');
  assert.equal((await f.call('room.list', {}, '2')).error.code, 'FORBIDDEN');
  assert.equal((await f.call('auth.logout', {}, '2')).ok, true);
  assert.equal((await f.call('state.get', {}, '2')).error.code, 'AUTH_REQUIRED');
  handled.length = 0;
  await f.login('3', 'student');
  for (const type of examTypes) {
    assert.equal((await f.call(type, {}, '3')).error.code, 'NOT_FOUND', type);
  }
  assert.deepEqual(handled.map(item => item.type), examTypes);
  assert.ok(handled.every(item => item.role === 'USER'));
});

test('auth pending: chỉ một job/context, closed/hủy vẫn chốt đúng một BP response và không tạo user muộn', async (t) => {
  const f = fixture(t, { manual: true });
  const requestId = f.send('auth.register', { username: 'fixture', display_name: 'Thử', password: 'fixture-password' });
  await waitFor(() => f.calls.length === 1);
  assert.equal((await f.call('state.get')).error.code, 'AUTH_IN_PROGRESS');
  assert.equal((await f.login()).error.code, 'AUTH_IN_PROGRESS');
  f.close();
  const reply = await f.response(requestId);
  assert.equal(reply.payload.error.code, 'INTERNAL_ERROR');
  assert.equal(reply.terminal_auth, false);
  assert.equal(f.auth.passwords.counts.running, 1);
  f.calls[0].resolve({ status: 'hashed', encoded: 'fixture-encoded' });
  await waitFor(() => f.auth.idle);
  assert.equal(f.frames.filter((frame) => frame.payload?.request_id === requestId).length, 1);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM users').get().n, 0);
  assert.ok(f.calls[0].work.password.every((byte) => byte === 0));
  assert.equal(f.dispatcher.counts.pending, 0);
});

test('completion đến trước hạn nhưng xử lý sau 60s không được tạo user hoặc cấp phiên', async (t) => {
  for (const kind of ['auth.register', 'auth.login']) {
    const f = fixture(t, { manual: true });
    if (kind === 'auth.login') {
      f.user();
    }
    const body = { username: 'fixture', password: 'fixture-password' };
    if (kind === 'auth.register') {
      body.display_name = 'Thử';
    }
    const id = f.send(kind, body);
    await waitFor(() => f.calls.length === 1);
    let outcome = { status: 'verified', matches: true };
    if (kind === 'auth.register') {
      outcome = { status: 'hashed', encoded: 'fixture-encoded' };
    }
    f.calls[0].resolve(outcome);
    // Promise completion enqueue trước khi setImmediate dispatcher kiểm lại deadline.
    await Promise.resolve();
    await Promise.resolve();
    f.clock.job = 60000;
    assert.equal((await f.response(id)).payload.error.code, 'INTERNAL_ERROR');
    assert.equal(f.frames.some((frame) => frame.kind === 'binding'), false);
    if (kind === 'auth.register') {
      assert.equal(f.db.prepare('SELECT count(*) AS n FROM users').get().n, 0);
    }
  }
});

test('active/auth_version được kiểm lại sau verify; lỗi crypto không cấp quyền', async (t) => {
  for (const mode of ['version', 'inactive', 'crypto']) {
    const f = fixture(t, { manual: true });
    f.user();
    const id = f.send('auth.login', { username: 'fixture', password: 'fixture-password' });
    await waitFor(() => f.calls.length === 1);
    if (mode === 'version') {
      f.db.exec('UPDATE users SET auth_version=2 WHERE id=1');
    } else if (mode === 'inactive') {
      f.db.exec('UPDATE users SET active=0 WHERE id=1');
    }
    if (mode === 'crypto') {
      f.calls[0].reject(new Error('private fixture diagnostic'));
    } else {
      f.calls[0].resolve({ status: 'verified', matches: true });
    }
    const reply = await f.response(id);
    let expected = 'INVALID_CREDENTIALS';
    if (mode === 'crypto') {
      expected = 'INTERNAL_ERROR';
    }
    assert.equal(reply.payload.error.code, expected);
    assert.equal(f.frames.some((frame) => frame.kind === 'binding'), false);
    assert.equal(JSON.stringify(reply).includes('private fixture'), false);
  }
});

test('register kiểm lại username và C08 sau hash, không giữ transaction khi chờ', async (t) => {
  for (const mode of ['duplicate', 'admission', 'rollback']) {
    let admitted = true;
    const f = fixture(t, { manual: true, admit: () => admitted });
    const id = f.send('auth.register', { username: 'fixture', display_name: 'Thử', password: 'fixture-password' });
    await waitFor(() => f.calls.length === 1);
    assert.equal(f.db.isTransaction, false);
    if (mode === 'duplicate') {
      f.user();
    } else if (mode === 'admission') {
      admitted = false;
    } else {
      f.db.exec("CREATE TRIGGER deny_registration BEFORE INSERT ON users BEGIN SELECT RAISE(ABORT, 'fixture'); END");
    }
    f.calls[0].resolve({ status: 'hashed', encoded: 'fixture-encoded' });
    const reply = (await f.response(id)).payload;
    const expected = { duplicate: 'USERNAME_TAKEN', admission: 'RESOURCE_LIMIT', rollback: 'DATABASE_ERROR' };
    assert.equal(reply.error.code, expected[mode]);
    assert.equal(reply.effect, 'NONE');
    let count = 0;
    if (mode === 'duplicate') {
      count = 1;
    }
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM users').get().n, count);
  }
});

test('idle TTL dùng monotonic; state thành công gia hạn, auth thất bại không giữ phiên; timer revoke qua dispatcher', async (t) => {
  const f = fixture(t);
  f.user();
  await f.login();
  f.clock.mono = BigInt(SESSION_IDLE_MS - 1);
  f.clock.utc = 1; // UTC chỉnh lùi không hết hạn phiên.
  assert.equal((await f.call('state.get')).ok, true);
  f.clock.mono += BigInt(SESSION_IDLE_MS - 1);
  assert.equal((await f.call('auth.login', { username: 'fixture', password: 'wrong-password' })).error.code, 'INVALID_ARGUMENT');
  f.clock.mono++;
  f.dispatcher.wake();
  await waitFor(() => f.frames.some((frame) => frame.kind === 'close' && frame.reason === 'SESSION_EXPIRED'));
  assert.equal((await f.call('state.get')).error.code, 'SESSION_EXPIRED');
});

test('state.get ROOM/PRACTICE và pin deadline+5 phút; logout giữ nguyên membership, bài, đáp án và reservation', async (t) => {
  const f = fixture(t);
  f.user();
  await f.login();
  const room = f.db.prepare(`INSERT INTO rooms(owner_id,name,easy_count,medium_count,hard_count,duration_seconds,created_at,waiting_expires_at)
    VALUES(1,'Thử',1,0,0,60,0,1800000)`).run().lastInsertRowid;
  f.db.prepare('INSERT INTO room_members VALUES(?,1,0)').run(room);
  f.db.prepare('INSERT INTO user_activity(user_id,room_id) VALUES(1,?)').run(room);
  const waiting = (await f.call('state.get')).body.activity;
  assert.deepEqual(waiting, { kind: 'ROOM', room_id: room.toString(), attempt_id: null });
  f.db.prepare("UPDATE rooms SET state='RUNNING', started_at=0,deadline_at=60000 WHERE id=?").run(room);
  const attempt = f.db.prepare(`INSERT INTO attempts(user_id,room_id,kind,easy_count,medium_count,hard_count,duration_seconds,total_count,started_at,deadline_at)
    VALUES(1,?,'EXAM',1,0,0,60,1,0,60000)`).run(room).lastInsertRowid;
  f.db.exec(`INSERT INTO topics(id,name,name_key,created_at,updated_at) VALUES(1,'TCP','TCP',0,0);
    INSERT INTO questions(id,topic_id,difficulty,prompt,option_a,option_b,option_c,option_d,correct_option,updated_by,updated_at)
    VALUES(1,1,'EASY','Câu thử','A','B','C','D','A',1,0)`);
  f.db.prepare(`INSERT INTO attempt_items VALUES(?,1,1,1,1,'TCP','EASY','Câu thử','A','B','C','D','A')`).run(attempt);
  f.db.prepare("INSERT INTO answers VALUES(?,1,'B',2,1000)").run(attempt);
  const deadline = BigInt(SESSION_IDLE_MS + 10000);
  f.dispatcher.timers.register({ kind: 'ROOM', id: room.toString() }, deadline, () => {});
  f.clock.mono = BigInt(SESSION_IDLE_MS);
  // Không gọi state (sẽ gia hạn idle); resume chứng minh pin giữ phiên qua idle expiry.
  const original = f.frames.find((frame) => frame.payload?.type === 'auth.login').payload.body.resume_token;
  assert.equal((await f.call('auth.resume', { resume_token: original }, '2')).ok, true);
  assert.deepEqual((await f.call('state.get', {}, '2')).body.activity,
    { kind: 'ROOM', room_id: room.toString(), attempt_id: attempt.toString() });
  assert.equal((await f.call('auth.logout', {}, '2')).ok, true);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM user_activity').get().n, 1);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM room_members').get().n, 1);
  assert.equal(f.db.prepare('SELECT state FROM attempts').get().state, 'OPEN');
  assert.deepEqual({ ...f.db.prepare('SELECT selected_option,revision,saved_at FROM answers').get() },
    { selected_option: 'B', revision: 2, saved_at: 1000 });
  assert.equal(f.dispatcher.timers.getDeadline({ kind: 'ROOM', id: room.toString() }), deadline);
  // PRACTICE cũng được đọc từ reservation, không suy từ trạng thái UI.
  f.db.exec('DELETE FROM user_activity');
  const practice = f.db.prepare(`INSERT INTO attempts(user_id,kind,easy_count,medium_count,hard_count,duration_seconds,total_count,started_at,deadline_at)
    VALUES(1,'PRACTICE',1,0,0,60,1,0,60000)`).run().lastInsertRowid;
  f.db.prepare('INSERT INTO user_activity(user_id,practice_attempt_id) VALUES(1,?)').run(practice);
  f.dispatcher.timers.register({ kind: 'PRACTICE', id: practice.toString() }, deadline, () => {});
  await f.login('3');
  assert.deepEqual((await f.call('state.get', {}, '3')).body.activity,
    { kind: 'PRACTICE', room_id: null, attempt_id: practice.toString() });
});

test('pin hết ở đúng deadline+5 phút và resume không gia hạn idle', async (t) => {
  const f = fixture(t);
  f.user();
  const token = (await f.login()).body.resume_token;
  const practice = f.db.prepare(`INSERT INTO attempts(user_id,kind,easy_count,medium_count,hard_count,duration_seconds,total_count,started_at,deadline_at)
    VALUES(1,'PRACTICE',1,0,0,60,1,0,60000)`).run().lastInsertRowid;
  f.db.prepare('INSERT INTO user_activity(user_id,practice_attempt_id) VALUES(1,?)').run(practice);
  const deadline = BigInt(SESSION_IDLE_MS + 10000);
  f.dispatcher.timers.register({ kind: 'PRACTICE', id: practice.toString() }, deadline, () => {});
  f.clock.mono = deadline + 299999n;
  assert.equal((await f.call('auth.resume', { resume_token: token }, '2')).ok, true);
  f.clock.mono++;
  assert.equal((await f.call('state.get', {}, '2')).error.code, 'SESSION_EXPIRED');
});

test('WAITING không pin phiên; disconnect không giải phóng phòng chờ', async (t) => {
  const f = fixture(t);
  f.user();
  const token = (await f.login()).body.resume_token;
  f.db.exec(`INSERT INTO rooms(owner_id,name,easy_count,medium_count,hard_count,duration_seconds,created_at,waiting_expires_at)
    VALUES(1,'Thử',1,0,0,60,0,1800000);
    INSERT INTO room_members VALUES(1,1,0);
    INSERT INTO user_activity(user_id,room_id) VALUES(1,1)`);
  f.close();
  f.clock.mono = BigInt(SESSION_IDLE_MS);
  const reply = await f.call('auth.resume', { resume_token: token }, '2');
  // Maintenance sau opened đã dọn phiên hết hạn trước request resume.
  assert.equal(reply.error.code, 'SESSION_INVALID');
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM user_activity').get().n, 1);
  assert.equal(f.db.prepare('SELECT state FROM rooms').get().state, 'WAITING');
});

test('admission hoặc BEGIN tới đúng hạn job phải rollback, không INSERT sau mốc 60s', async (t) => {
  for (const mode of ['admission', 'begin']) {
    let checks = 0;
    let f;
    f = fixture(t, { manual: true, admit: () => {
      checks++;
      if (mode === 'admission' && checks === 2) {
        f.clock.job = 60000;
      }
      return true;
    } });
    const id = f.send('auth.register', { username: 'fixture', display_name: 'Thử', password: 'fixture-password' });
    await waitFor(() => f.calls.length === 1);
    if (mode === 'begin') {
      const exec = f.db.exec.bind(f.db);
      f.db.exec = (sql) => {
        exec(sql);
        if (sql === 'BEGIN IMMEDIATE') {
          f.clock.job = 60000;
        }
      };
    }
    f.calls[0].resolve({ status: 'hashed', encoded: 'fixture-encoded' });
    assert.equal((await f.response(id)).payload.error.code, 'INTERNAL_ERROR');
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM users').get().n, 0);
    assert.equal(f.db.isTransaction, false);
  }
});

test('closed generation cũ rồi tái dùng connection ID không áp callback vào context mới', async (t) => {
  const f = fixture(t, { manual: true });
  f.user();
  const old = f.send('auth.login', { username: 'fixture', password: 'fixture-password' });
  await waitFor(() => f.calls.length === 1);
  f.close();
  f.open('1', 2);
  const next = f.send('auth.login', { username: 'fixture', password: 'fixture-password' });
  assert.equal((await f.response(old)).generation, 1);
  assert.equal((await f.response(old)).payload.error.code, 'INTERNAL_ERROR');
  f.calls[0].resolve({ status: 'verified', matches: true });
  await waitFor(() => f.calls.length === 2);
  assert.equal(f.frames.some((frame) => frame.kind === 'binding'), false);
  f.calls[1].resolve({ status: 'verified', matches: true });
  assert.equal((await f.response(next)).generation, 2);
  assert.equal((await f.response(next)).payload.ok, true);
  assert.equal(f.frames.filter((frame) => frame.kind === 'binding').length, 1);
  assert.equal(f.dispatcher.counts.pending, 0);
});

test('hash queue đầy được map BUSY với backoff; không chạy thêm scrypt hoặc tạo tài khoản', async (t) => {
  const f = fixture(t, { manual: true });
  for (let i = 0; i < 65; i++) {
    const admission = f.auth.passwords.submit(`held-${i}`, { kind: 'hash', password: 'fixture-password' }, () => {});
    assert.equal(admission.status, 'accepted');
  }
  const result = await f.call('auth.register', { username: 'fixture', display_name: 'Thử', password: 'fixture-password' });
  assert.equal(result.error.code, 'BUSY');
  assert.equal(result.error.retry_after_ms, 100);
  assert.equal(result.effect, 'NONE');
  assert.deepEqual(f.auth.passwords.counts, { running: 1, waiting: 64 });
  f.auth.stop();
  f.calls[0].resolve({ status: 'hashed', encoded: 'fixture-encoded' });
  await waitFor(() => f.auth.idle);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM users').get().n, 0);
});

test('rate auth 50 login cùng IP có cơ hội; username giới hạn, refill/prune không dùng UTC', () => {
  const rates = new AuthRateLimit();
  for (let i = 0; i < 50; i++) {
    assert.equal(rates.take('127.0.0.1', `user_${i}`, 0), null);
  }
  assert.equal(rates.take('127.0.0.1', 'another', 0), 200);
  assert.equal(rates.take('127.0.0.1', 'another', 200), null);
  for (let i = 0; i < 5; i++) {
    assert.equal(rates.take(`192.0.2.${i}`, 'repeated', 0), null);
  }
  assert.equal(rates.take('192.0.2.10', 'repeated', 0), 60000);
  assert.equal(rates.take('192.0.2.10', 'repeated', 59999), 100);
  assert.equal(rates.take('192.0.2.10', 'repeated', 60000), null);
});

test('rate/BUSY/RESOURCE_LIMIT có effect NONE, không nhận thêm hash hoặc ghi DB', async (t) => {
  const denied = fixture(t, { admit: () => false });
  assert.equal((await denied.call('auth.register', { username: 'fixture', display_name: 'Thử', password: 'fixture-password' })).error.code,
    'RESOURCE_LIMIT');
  assert.equal(denied.auth.passwords.counts.running, 0);
  const f = fixture(t);
  for (let i = 0; i < 5; i++) {
    assert.equal((await f.login()).error.code, 'INVALID_CREDENTIALS');
  }
  const limited = await f.login();
  assert.equal(limited.error.code, 'RATE_LIMITED');
  assert.equal(limited.error.retry_after_ms, 60000);
  assert.equal(limited.effect, 'NONE');
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM users').get().n, 0);
});

test('shutdown hủy logic trước, chờ hash thật cleanup sau; không cấp user từ callback muộn', async (t) => {
  const f = fixture(t, { manual: true });
  const id = f.send('auth.register', { username: 'fixture', display_name: 'Thử', password: 'fixture-password' });
  await waitFor(() => f.calls.length === 1);
  f.accept({ bridge_v: 1, kind: 'shutdown' });
  assert.equal((await f.response(id)).payload.error.code, 'INTERNAL_ERROR');
  assert.equal(f.dispatcher.idle, false);
  f.calls[0].resolve({ status: 'hashed', encoded: 'fixture-encoded' });
  await waitFor(() => f.dispatcher.idle);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM users').get().n, 0);
  assert.equal(f.frames.filter((frame) => frame.payload?.request_id === id).length, 1);
});

test('auth/SQLite/dispatcher dùng scrypt thật: register, sai/đúng password, state, logout', async (t) => {
  const f = fixture(t, { real: true });
  const registered = await f.call('auth.register', { username: 'Real_User', display_name: 'Thí sinh', password: 'fixture-password' });
  assert.equal(registered.ok, true);
  assert.equal(JSON.parse(f.users.findByUsername('real_user').password_hash).algorithm, 'scrypt');
  assert.equal((await f.call('auth.login', { username: 'REAL_USER', password: 'wrong-password' })).error.code, 'INVALID_CREDENTIALS');
  assert.equal((await f.login('1', 'real_user')).ok, true);
  assert.deepEqual((await f.call('state.get')).body.activity, { kind: 'NONE', room_id: null, attempt_id: null });
  assert.equal((await f.call('auth.logout')).ok, true);
});


test('presence dùng binding mới: closed cũ sau resume không đánh offline, logout bỏ online', async (t) => {
  const changes = [];
  const f = fixture(t, { presence: (userId) => changes.push(userId) });
  f.user();
  const login = await f.login();
  assert.equal(f.auth.sessions.currentContext('1').connection_id, '1');
  assert.equal(changes.length, 1);
  const resumed = await f.call('auth.resume', { resume_token: login.body.resume_token }, '2');
  assert.equal(resumed.ok, true);
  const current = f.auth.sessions.currentContext('1');
  assert.equal(current.connection_id, '2');
  const beforeClose = changes.length;
  f.close('1');
  await f.call('state.get', {}, '2');
  assert.equal(f.auth.sessions.currentContext('1'), current);
  assert.equal(changes.length, beforeClose);
  const logout = await f.call('auth.logout', {}, '2');
  assert.equal(logout.ok, true);
  assert.equal(f.auth.sessions.currentContext('1'), null);
  assert.equal(changes.length, beforeClose + 1);
});
