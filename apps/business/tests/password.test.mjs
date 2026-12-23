/** @file Kiểm API mật khẩu hiện có và giới hạn queue với dữ liệu giả. */

import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import { hashPassword, verifyPassword, passwordBuffer, SCRYPT_PROFILE } from '../dist/auth/password.js';
import { PasswordQueue, PASSWORD_QUEUE_LIMITS } from '../dist/auth/password-queue.js';
import { ValidationError } from '../dist/validation/schema.js';

/** @brief Dùng password thử; xóa buffer caller ngay khi primitive kết thúc. */
async function hash(value) {
  const bytes = passwordBuffer(value);
  try { return await hashPassword(bytes); } finally { bytes.fill(0); }
}

/** @brief Verify bằng dữ liệu thử, không in password/hash trong tên test hoặc log. */
async function verify(value, encoded) {
  const bytes = passwordBuffer(value);
  try { return await verifyPassword(bytes, encoded); } finally { bytes.fill(0); }
}

/** @brief Runner điều khiển chỉ cho test queue; giữ buffer reference để kiểm ownership/cleanup. */
function fixture() {
  let now = 0;
  const calls = [];
  const outcomes = [];
  const queue = new PasswordQueue({ now: () => now, run: (work) => new Promise((resolve, reject) => {
    calls.push({ work, resolve, reject });
  }) });
  return { queue, calls, outcomes, time: (value) => { now = value; },
    submit: (connection, task = { kind: 'hash', password: 'fixture-password' }) =>
      queue.submit(connection, task, (result) => outcomes.push({ connection, result })) };
}

test('scrypt thật: profile cố định, random salt, đúng/sai password và không trim/normalize', async () => {
  const password = '  Mật khẩu e\u0301 fixture  ';
  const encoded = await hash(password);
  const other = await hash(password);
  const row = JSON.parse(encoded);
  for (const [name, value] of Object.entries(SCRYPT_PROFILE)) assert.equal(row[name], value);
  assert.match(row.salt, /^[0-9a-f]{32}$/);
  assert.match(row.key, /^[0-9a-f]{64}$/);
  assert.notEqual(row.salt, JSON.parse(other).salt);
  assert.equal(await verify(password, encoded), true);
  assert.equal(await verify('fixture-wrong-password', encoded), false);
  assert.equal(await verify(password.trim(), encoded), false);
  assert.equal(await verify(password.normalize('NFC'), encoded), false);
});

test('password tái sử dụng validator: byte UTF-8 8..128, scalar/control, giữ space', () => {
  for (const value of [null, 123, '', 'short', 'a'.repeat(129), 'á'.repeat(65),
    'fixture\0password', 'fixture\npassword', 'fixture\ud800password']) {
    assert.throws(() => passwordBuffer(value), ValidationError);
  }
  for (const value of ['12345678', 'a'.repeat(128), 'á'.repeat(64), '        ']) {
    const bytes = passwordBuffer(value);
    assert.equal(bytes.toString('utf8'), value);
    bytes.fill(0);
  }
});

test('hash lưu sai bị từ chối trước derive, không nhận profile tùy ý hoặc duplicate decoded key', async () => {
  const good = JSON.parse(await hash('fixture-password'));
  const bad = ['not-json', 'null', '[]', 'x'.repeat(1025), JSON.stringify({ ...good, version: 2 }),
    JSON.stringify({ ...good, N: 2 ** 30 }), JSON.stringify({ ...good, extra: true }),
    JSON.stringify({ ...good, salt: 'a'.repeat(31) }), JSON.stringify({ ...good, key: 'g'.repeat(64) }),
    JSON.stringify({ ...good, key: null }), JSON.stringify({ ...good, key: 'a'.repeat(62) }),
    JSON.stringify(good).replace('"version":1', '"version":1,"\\u0076ersion":1')];
  for (const value of bad) {
    await assert.rejects(verify('fixture-password', value), { message: 'Unsupported or invalid password hash' });
  }
});

test('queue thật chạy hash rồi verify và event loop vẫn hoạt động', async () => {
  const queue = new PasswordQueue();
  let ticked = false;
  const hashed = new Promise((resolve) => {
    const admitted = queue.submit('1:1', { kind: 'hash', password: 'fixture-password' }, resolve);
    assert.equal(admitted.status, 'accepted');
    assert.equal(typeof admitted.ticket, 'symbol');
  });
  setImmediate(() => { ticked = true; });
  const result = await hashed;
  assert.equal(result.status, 'hashed');
  assert.equal(ticked, true);
  const checked = await new Promise((resolve) => {
    queue.submit('1:1', { kind: 'verify', password: 'fixture-password', encoded: result.encoded }, resolve);
  });
  assert.deepEqual(checked, { status: 'verified', matches: true });
  const wrong = await new Promise((resolve) => {
    queue.submit('1:1', { kind: 'verify', password: 'fixture-wrong-password', encoded: result.encoded }, resolve);
  });
  assert.deepEqual(wrong, { status: 'verified', matches: false });
  const corrupt = await new Promise((resolve) => {
    queue.submit('1:1', { kind: 'verify', password: 'fixture-password', encoded: 'not-a-stored-hash' }, resolve);
  });
  assert.deepEqual(corrupt, { status: 'failed' });
  await turn();
  assert.deepEqual(queue.counts, { running: 0, waiting: 0 });
  queue.stop();
});

test('65 job được nhận: 1 running + 64 waiting; job 66 full, không giữ thêm hoặc hoàn tất nó', async () => {
  const f = fixture();
  for (let i = 0; i < 65; i++) assert.equal(f.submit(`${i}:1`).status, 'accepted');
  assert.deepEqual(f.queue.counts, { running: 1, waiting: 64 });
  assert.equal(f.submit('overflow:1').status, 'full');
  assert.equal(f.calls.length, 1);
  assert.equal(f.outcomes.length, 0);
  f.queue.stop();
  assert.equal(f.outcomes.length, 65);
  assert.deepEqual(f.queue.counts, { running: 1, waiting: 0 });
  f.calls[0].resolve({ status: 'hashed', encoded: 'fixture' });
  await turn();
  assert.equal(f.outcomes.length, 65);
  assert.deepEqual(f.queue.counts, { running: 0, waiting: 0 });
});

test('FIFO, chỉ một job/connection generation, secret được copy và dọn sau callback', async () => {
  const f = fixture();
  const input = { kind: 'hash', password: 'fixture-password' };
  const a = f.submit('1:1', input);
  input.password = 'changed-after-admission';
  assert.equal(f.submit('1:1').status, 'connection_busy');
  const b = f.submit('1:2');
  assert.equal(b.status, 'accepted');
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].work.password.toString(), 'fixture-password');
  f.calls[0].resolve({ status: 'hashed', encoded: 'first' });
  await turn();
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[0].work.password.every((byte) => byte === 0), true);
  assert.deepEqual(f.outcomes, [{ connection: '1:1', result: { status: 'hashed', encoded: 'first' } }]);
  f.calls[1].resolve({ status: 'verified', matches: false });
  await turn();
  assert.deepEqual(f.outcomes[1], { connection: '1:2', result: { status: 'verified', matches: false } });
  assert.equal(f.calls[1].work.password.every((byte) => byte === 0), true);
  f.queue.cancel(a.ticket);
  assert.equal(f.outcomes.length, 2);
  f.queue.stop();
});

test('hủy running giữ slot/buffer tới callback; hủy waiting không gọi primitive', async () => {
  const f = fixture();
  const a = f.submit('1:1');
  const b = f.submit('2:1');
  f.submit('3:1');
  f.queue.cancel(a.ticket);
  f.queue.cancel(a.ticket);
  f.queue.cancel(b.ticket);
  assert.equal(f.submit('1:1').status, 'connection_busy');
  assert.deepEqual(f.queue.counts, { running: 1, waiting: 1 });
  assert.equal(f.calls[0].work.password.toString(), 'fixture-password');
  assert.deepEqual(f.outcomes.map((entry) => entry.result.status), ['cancelled', 'cancelled']);
  f.calls[0].resolve({ status: 'hashed', encoded: 'must-not-escape' });
  await turn();
  assert.equal(f.outcomes.length, 2);
  assert.equal(f.calls[0].work.password.every((byte) => byte === 0), true);
  assert.equal(f.calls.length, 2);
  f.queue.stop();
  f.calls[1].resolve({ status: 'hashed', encoded: 'must-not-escape' });
  await turn();
});

test('deadline từ admission: 59999 còn hạn, 60000 hết hạn cả waiting/running; callback muộn bị loại', async () => {
  const f = fixture();
  const a = f.submit('1:1');
  assert.equal(a.deadline, PASSWORD_QUEUE_LIMITS.timeout_ms);
  f.submit('2:1');
  f.time(59999);
  f.queue.expire();
  assert.equal(f.outcomes.length, 0);
  f.time(60000);
  f.queue.expire();
  assert.deepEqual(f.outcomes.map((entry) => entry.result.status), ['expired', 'expired']);
  assert.deepEqual(f.queue.counts, { running: 1, waiting: 0 });
  f.submit('3:1');
  assert.equal(f.calls.length, 1);
  f.calls[0].resolve({ status: 'hashed', encoded: 'late' });
  await turn();
  assert.equal(f.outcomes.length, 2);
  assert.equal(f.calls.length, 2);
  f.queue.stop();
  f.calls[1].resolve({ status: 'hashed', encoded: 'late' });
  await turn();
});

test('callback tự xét deadline dù timer chưa được xử lý; không trả success tại đúng hạn', async () => {
  for (const time of [59999, 60000, 60001]) {
    const f = fixture();
    f.submit('1:1');
    f.time(time);
    f.calls[0].resolve({ status: 'hashed', encoded: 'fixture' });
    await turn();
    assert.equal(f.outcomes[0].result.status, time < 60000 ? 'hashed' : 'expired');
    f.queue.stop();
  }
});

test('không chạy job chờ đã hết hạn khi callback đầu về trước lượt xử lý timer', async () => {
  const f = fixture();
  f.submit('1:1');
  f.time(1000);
  f.submit('2:1');
  f.time(2000);
  f.submit('3:1');
  f.time(62000);
  f.calls[0].resolve({ status: 'hashed', encoded: 'late' });
  await turn();
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.outcomes.map((entry) => entry.result.status), ['expired', 'expired', 'expired']);
  assert.deepEqual(f.queue.counts, { running: 0, waiting: 0 });
  f.queue.stop();
});

test('timer runtime kết thúc yêu cầu dù primitive chưa trả; không mở thêm slot', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  f.submit('1:1');
  f.submit('2:1');
  f.time(60000);
  t.mock.timers.tick(60000);
  assert.deepEqual(f.outcomes.map((entry) => entry.result.status), ['expired', 'expired']);
  assert.deepEqual(f.queue.counts, { running: 1, waiting: 0 });
  f.calls[0].resolve({ status: 'hashed', encoded: 'late' });
  await turn();
  assert.equal(f.outcomes.length, 2);
  f.queue.stop();
});

test('timer đánh thức sớm phải đặt lại, không để job treo khi primitive chưa trả', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture();
  f.submit('1:1');
  f.time(59999);
  t.mock.timers.tick(60000);
  assert.equal(f.outcomes.length, 0);
  f.time(60000);
  t.mock.timers.tick(1);
  assert.deepEqual(f.outcomes[0].result, { status: 'expired' });
  f.calls[0].resolve({ status: 'hashed', encoded: 'late' });
  await turn();
  assert.equal(f.outcomes.length, 1);
  f.queue.stop();
});

test('lỗi primitive không lộ secret, queue tiếp tục và input sai không chiếm slot', async () => {
  const f = fixture();
  assert.throws(() => f.submit('bad:1', { kind: 'hash', password: '\0invalid' }), ValidationError);
  assert.deepEqual(f.queue.counts, { running: 0, waiting: 0 });
  f.submit('1:1');
  f.submit('2:1');
  f.calls[0].reject(new Error('fixture-secret-error-must-not-escape'));
  await turn();
  assert.deepEqual(f.outcomes[0].result, { status: 'failed' });
  assert.equal(f.calls.length, 2);
  f.queue.stop();
  assert.equal(f.submit('3:1').status, 'stopped');
  f.calls[1].reject(new Error('fixture-secret-error-must-not-escape'));
  await turn();
  assert.equal(f.outcomes.length, 2);
});

test('lỗi đồng bộ khi gọi runner cũng trả failed và giải phóng slot', () => {
  const outcomes = [];
  const queue = new PasswordQueue({ run: () => { throw new Error('fixture-internal-error'); } });
  queue.submit('1:1', { kind: 'hash', password: 'fixture-password' }, (result) => outcomes.push(result));
  assert.deepEqual(outcomes, [{ status: 'failed' }]);
  assert.deepEqual(queue.counts, { running: 0, waiting: 0 });
  queue.stop();
});
