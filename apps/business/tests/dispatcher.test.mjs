/** @file Kiểm thứ tự FIFO, lượt nhường event loop và completion khi kết nối cũ đã đóng. */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { setTimeout } from 'node:timers/promises';
import test from 'node:test';
import { BusinessDispatcher, requestError } from '../dist/bridge/dispatcher.js';
import { BpOutputQueue } from '../dist/bridge/bp-output.js';
import { openDatabase, withTransaction } from '../dist/storage/database.js';
import { ValidationError } from '../dist/validation/schema.js';

const opened = { bridge_v: 1, kind: 'opened', connection_id: '1', generation: 1, peer_ip: '127.0.0.1' };
const closed = { ...opened, kind: 'closed', reason: 'EOF' };
delete closed.peer_ip;
const shutdown = { bridge_v: 1, kind: 'shutdown' };

/** @brief Request test giữ correlation int64/operation riêng, không có metadata user từ NET. */
function request(number, type = 'room.create') {
  let operation = null;
  if (type === 'room.create') {
    operation = number.toString(16).padStart(32, '0');
  }
  return { bridge_v: 1, kind: 'request', connection_id: '1', generation: 1,
    payload: { v: 1, kind: 'request', request_id: number.toString(16).padStart(32, '0'),
      type, operation_id: operation, body: {} } };
}

/** @brief Chờ counter test hữu hạn, gồm các lượt setImmediate giữa command. */
async function waitFor(check) {
  const deadline = Date.now() + 2000;
  while (!check()) {
    assert.ok(Date.now() < deadline, 'dispatcher timed out');
    await setTimeout(1);
  }
}

/** @brief Fixture DB SQLite thật và Writable test; đóng mọi tài nguyên qua teardown. */
function fixture(t, hooks = {}, slow = false) {
  const directory = mkdtempSync(join(tmpdir(), 'exam-dispatcher-'));
  const db = openDatabase(join(directory, 'exam.sqlite3'));
  const frames = [];
  const writes = [];
  const failures = [];
  const stream = new Writable({ highWaterMark: 1, write(bytes, _encoding, callback) {
    frames.push(JSON.parse(bytes.subarray(4)));
    writes.push({ inTransaction: db.isTransaction, callback });
    if (!slow) {
      callback();
    }
  } });
  const output = new BpOutputQueue(stream, () => failures.push('output'));
  const dispatcher = new BusinessDispatcher(db, output, 128, { ...hooks, failure: () => failures.push('dispatcher') });
  t.after(() => {
    dispatcher.stop();
    output.stop();
    stream.destroy();
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { db, dispatcher, output, stream, frames, writes, failures,
    accept(message, bytes = Buffer.byteLength(JSON.stringify(message)) + 4) { dispatcher.accept(message, bytes); } };
}

test('opened/request/closed FIFO, transaction kết thúc trước output và nhường giữa handler', async (t) => {
  const order = [];
  const f = fixture(t, { request(pending, dispatcher) {
    assert.equal(pending.context.user_id, null);
    assert.equal(pending.context.closed, false);
    order.push('request');
    const result = withTransaction(dispatcher.db, (db) => {
      db.prepare(`INSERT INTO users(username_key,display_name,password_hash,created_at)
        VALUES('fixture','Fixture','fixture',1)`).run();
      return { ok: true, value: undefined };
    });
    assert.equal(result.ok, true);
    dispatcher.complete(pending, { ok: true, effect: 'APPLIED', replayed: false, body: {}, error: null });
    setImmediate(() => order.push('yield'));
  }, closed(context) {
    assert.equal(context.closed, true);
    order.push('closed');
  } });
  f.accept(opened);
  f.accept(request(1));
  f.accept(closed);
  f.accept(shutdown);
  await waitFor(() => f.dispatcher.idle);
  assert.deepEqual(order, ['request', 'yield', 'closed']);
  assert.equal(f.frames[0].payload.request_id, '1'.padStart(32, '0'));
  assert.equal(f.frames[0].payload.operation_id, '1'.padStart(32, '0'));
  assert.equal(f.writes[0].inTransaction, false);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM users').get().n, 1);
  assert.deepEqual(f.failures, []);
});

test('body ValidationError và unknown type trả lỗi; rollback không ACK thành công giả', async (t) => {
  const f = fixture(t, { request(pending, dispatcher) {
    const result = withTransaction(dispatcher.db, (db) => {
      db.exec(`INSERT INTO users(username_key,display_name,password_hash,created_at)
        VALUES('fixture','Fixture','fixture',1)`);
      return { ok: false, error: { code: 'INVALID_ARGUMENT', effect: 'NONE' } };
    });
    assert.equal(result.ok, false);
    throw new ValidationError('body', 'INVALID_ARGUMENT', 'name');
  } });
  f.accept(opened);
  f.accept(request(1));
  await waitFor(() => f.frames.length === 1);
  assert.equal(f.frames[0].payload.error.code, 'INVALID_ARGUMENT');
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM users').get().n, 0);
  assert.equal(f.frames[0].payload.effect, 'NONE');
  assert.deepEqual(f.failures, []);
  const plain = fixture(t);
  plain.accept(opened);
  plain.accept(request(2, 'unknown.type'));
  plain.accept(request(3, 'auth.login'));
  await waitFor(() => plain.frames.length === 2);
  assert.equal(plain.frames[0].payload.error.code, 'INVALID_ARGUMENT');
  assert.equal(plain.frames[1].payload.error.code, 'INTERNAL_ERROR');
});

test('completion sau closed không áp kết quả, trả đúng một lỗi về target gốc', async (t) => {
  let pending;
  const f = fixture(t, { request(value) { pending = value; } });
  f.accept(opened);
  f.accept(request(1));
  f.accept(closed);
  await waitFor(() => pending?.context.closed);
  let applied = false;
  assert.equal(f.dispatcher.postCompletion(pending, () => { applied = true; }), true);
  assert.equal(f.dispatcher.postCompletion(pending, () => {}), false);
  await waitFor(() => f.frames.length === 1);
  assert.equal(applied, false);
  assert.equal(f.frames[0].payload.error.code, 'INTERNAL_ERROR');
  assert.equal(f.frames[0].generation, 1);
  assert.equal(f.dispatcher.postCompletion(pending, () => { applied = true; }), false);
  assert.equal(f.dispatcher.counts.pending, 0);
  assert.deepEqual(f.failures, []);
});

test('timer idle được gọi trong dispatcher; completion không chen transaction và không trả hai lần', async (t) => {
  let pending;
  const f = fixture(t, { request(value) { pending = value; } });
  const ref = { kind: 'ROOM', id: '1' };
  let timerCalled = false;
  f.dispatcher.timers.register(ref, process.hrtime.bigint() / 1000000n + 10n, () => {
    timerCalled = true;
    assert.equal(f.db.isTransaction, false);
    f.dispatcher.timers.cancel(ref);
  });
  await waitFor(() => timerCalled);
  f.accept(opened);
  f.accept(request(1));
  await waitFor(() => pending !== undefined);
  f.dispatcher.postCompletion(pending, () => {
    f.dispatcher.complete(pending, requestError('AUTH_REQUIRED'));
    f.dispatcher.complete(pending, requestError('INTERNAL_ERROR'));
  });
  await waitFor(() => f.frames.length === 1);
  assert.equal(f.frames[0].payload.error.code, 'AUTH_REQUIRED');
  assert.equal(f.dispatcher.counts.normal, 0);
  assert.deepEqual(f.failures, []);
});

test('control/ordinary slot và byte cap riêng, credit event vượt grant bị dừng', async (t) => {
  const controls = fixture(t);
  for (let i = 0; i < 64; i++) {
    controls.accept({ bridge_v: 1, kind: 'event_credit', frames: 0, bytes: 0 });
  }
  assert.throws(() => controls.accept(opened), /capacity/);
  const bytes = fixture(t);
  bytes.accept(opened, 524288);
  assert.throws(() => bytes.accept(opened, 1), /capacity/);
  const normal = fixture(t);
  for (let i = 0; i < 960; i++) {
    normal.accept(request(i + 1), 6);
  }
  assert.throws(() => normal.accept(request(961)), /capacity/);
  normal.accept(opened);
  const ordinaryBytes = fixture(t);
  for (let i = 0; i < 112; i++) {
    ordinaryBytes.accept(request(i + 1), 69636);
  }
  assert.throws(() => ordinaryBytes.accept(request(113), 69636), /capacity/);
  const grant = fixture(t);
  grant.accept({ bridge_v: 1, kind: 'event_credit', frames: 16, bytes: 16 * 69636 });
  grant.accept({ bridge_v: 1, kind: 'event_credit', frames: 1, bytes: 1 });
  await waitFor(() => grant.failures.length === 1);
});

test('generation sai, request trùng, quá 8 pending và handler để transaction mở đều fail-stop', async (t) => {
  for (const mode of ['generation', 'duplicate', 'pending', 'transaction', 'async']) {
    const f = fixture(t, { request(_pending, dispatcher) {
      if (mode === 'transaction') {
        dispatcher.db.exec('BEGIN');
      }
      if (mode === 'async') {
        return Promise.resolve();
      }
    } });
    f.accept(opened);
    let message = request(1);
    if (mode === 'generation') {
      message = { ...message, generation: 2 };
    }
    f.accept(message);
    if (mode === 'duplicate') {
      f.accept(message);
    }
    if (mode === 'pending') {
      for (let i = 2; i <= 9; i++) {
        f.accept(request(i));
      }
    }
    await waitFor(() => f.failures.length === 1);
    assert.deepEqual(f.frames, []);
  }
});

test('output bị backpressure vẫn không giữ transaction và shutdown đợi request completion', async (t) => {
  let pending;
  let dispatcher;
  const f = fixture(t, { request(value, owner) { pending = value; dispatcher = owner; },
    shutdown() {
      dispatcher.postCompletion(pending, () => { throw new Error('must not apply during shutdown'); });
    } }, true);
  f.accept(opened);
  f.accept(request(1));
  f.accept(shutdown);
  assert.throws(() => f.accept(opened), /lifecycle/);
  await waitFor(() => f.dispatcher.idle);
  assert.equal(f.frames[0].payload.error.code, 'INTERNAL_ERROR');
  assert.equal(f.output.pendingFrames, 1);
  assert.equal(f.db.isTransaction, false);
  f.writes[0].callback();
  await waitFor(() => f.output.pendingFrames === 0);
  assert.deepEqual(f.failures, []);
});

test('stdout chờ drain không giữ transaction hoặc chặn timer/control của dispatcher', async (t) => {
  let closedHandled = false;
  const f = fixture(t, { request(pending, dispatcher) {
    if (pending.request.request_id === '1'.padStart(32, '0')) {
      const result = withTransaction(dispatcher.db, (db) => {
        db.prepare(`INSERT INTO users(username_key,display_name,password_hash,created_at)
          VALUES('blocked','Thử','fixture',1)`).run();
        return { ok: true, value: undefined };
      });
      assert.equal(result.ok, true);
      dispatcher.complete(pending, { ok: true, effect: 'APPLIED', replayed: false, body: {}, error: null });
    } else {
      dispatcher.complete(pending, requestError('AUTH_REQUIRED'));
    }
  }, closed() {
    closedHandled = true;
  } }, true);
  f.accept(opened);
  f.accept(request(1));
  await waitFor(() => f.frames.length === 1);
  assert.equal(f.db.isTransaction, false);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM users').get().n, 1);
  assert.equal(f.output.pendingFrames, 1, 'Writable vẫn giữ response đã commit');
  assert.equal(f.dispatcher.counts.pending, 0, 'vé response bên C có vòng đời riêng');

  let timerRan = false;
  f.dispatcher.timers.register({ kind: 'ROOM', id: '1' }, 0n, () => {
    assert.equal(f.db.isTransaction, false);
    timerRan = true;
  });
  f.accept(request(2, 'state.get'));
  f.accept(closed);
  await waitFor(() => timerRan && closedHandled);
  assert.equal(f.output.pendingFrames, 2);
  assert.equal(f.frames.length, 1, 'response thứ hai còn trong FIFO');
  assert.equal(f.dispatcher.counts.pending, 0);
  f.writes[0].callback();
  await waitFor(() => f.frames.length === 2);
  assert.equal(f.frames[1].payload.error.code, 'AUTH_REQUIRED');
  f.writes[1].callback();
  await waitFor(() => f.output.pendingFrames === 0);
  assert.deepEqual(f.failures, []);
});

test('event trừ credit theo byte encoded, không nhầm write callback là grant từ C', async (t) => {
  const sent = [];
  const f = fixture(t, { request(pending, dispatcher) {
    pending.context.user_id = '9007199254740993';
    pending.context.binding_epoch = '2';
    sent.push(dispatcher.sendEvent(pending.context, 'room.changed', { room_id: '1' }));
    dispatcher.complete(pending, requestError('AUTH_REQUIRED'));
  } });
  f.accept(opened);
  f.accept({ bridge_v: 1, kind: 'event_credit', frames: 1, bytes: 69636 });
  f.accept(request(1));
  f.accept(request(2));
  await waitFor(() => f.frames.length === 3);
  assert.deepEqual(sent, [true, false]);
  const bytes = Buffer.byteLength(JSON.stringify(f.frames[0])) + 4;
  f.accept({ bridge_v: 1, kind: 'event_credit', frames: 1, bytes });
  f.accept(request(3));
  await waitFor(() => f.frames.length === 5);
  assert.deepEqual(sent, [true, false, true]);
  assert.equal(f.frames[0].authority_epoch, '2');
  assert.deepEqual(f.failures, []);
});

test('hash provider trả completion qua dispatcher; shutdown đợi cả workspace running sau hủy logic', async (t) => {
  const { PasswordQueue } = await import('../dist/auth/password-queue.js');
  let finishCrypto;
  const passwords = new PasswordQueue({ run: () => new Promise((resolve) => { finishCrypto = resolve; }) });
  t.after(() => passwords.stop());
  const f = fixture(t, {
    request(pending, dispatcher) {
      const result = passwords.submit('1:1', { kind: 'hash', password: 'fixture-password' }, () => {
        dispatcher.postCompletion(pending, () => {
          dispatcher.complete(pending, requestError('INTERNAL_ERROR'));
        });
      });
      assert.equal(result.status, 'accepted');
    },
    shutdown() { passwords.stop(); },
    backgroundIdle() { return passwords.counts.running === 0 && passwords.counts.waiting === 0; },
  });
  f.accept(opened);
  f.accept(request(1, 'auth.register'));
  await waitFor(() => finishCrypto !== undefined);
  f.accept(shutdown);
  await waitFor(() => f.frames.length === 1);
  assert.equal(f.dispatcher.counts.pending, 0);
  assert.equal(f.dispatcher.idle, false);
  finishCrypto({ status: 'hashed', encoded: 'fixture' });
  await waitFor(() => f.dispatcher.idle);
  assert.equal(f.frames.length, 1);
  assert.deepEqual(f.failures, []);
});
