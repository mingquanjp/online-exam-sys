/** @file Giả lập Writable chậm để kiểm FIFO, credit và khoảng trống dành cho control. */

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Writable } from 'node:stream';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { BpOutputQueue, encodeBpOutput } from '../dist/bridge/bp-output.js';
import { decodeEnvelope } from '../dist/validation/envelope.js';

const target = { connection_id: '9007199254740993', generation: 4 };
const binding = { bridge_v: 1, kind: 'binding', ...target, user_id: null, binding_epoch: null, authenticated: false };
const response = {
  bridge_v: 1, kind: 'response', ...target, authority_epoch: '8', terminal_auth: true,
  payload: { v: 1, kind: 'response', request_id: '1'.repeat(32), type: 'auth.logout',
    operation_id: null, ok: true, effect: 'NONE', replayed: false, body: {}, error: null },
};
const event = { bridge_v: 1, kind: 'event', ...target, authority_epoch: '8', type: 'room.changed', body: {} };

/** @brief Mở đúng frame BP để kiểm prefix và envelope của bytes thật. */
function decodeFrame(buffer) {
  assert.equal(buffer.readUInt32BE(0), buffer.length - 4);
  return decodeEnvelope(buffer.subarray(4), 'BP');
}

/** @brief Giữ callback của Writable để test chủ động nhả từng lần ghi stdout. */
function slowOutput(highWaterMark = 1) {
  const writes = [];
  const callbacks = [];
  const failures = [];
  const stream = new Writable({ highWaterMark, write(chunk, _encoding, callback) {
    writes.push(chunk);
    callbacks.push(callback);
  } });
  const queue = new BpOutputQueue(stream, (error) => failures.push(error));
  return { queue, stream, writes, callbacks, failures };
}

test('encoder viết prefix theo byte UTF-8 và kiểm chiều, schema, giới hạn', () => {
  const message = { ...event, body: { name: 'Đề thi 📝' } };
  const frame = encodeBpOutput(message);
  assert.equal(frame.kind, 'event');
  assert.deepEqual(decodeFrame(frame.buffer), message);
  assert.equal(frame.buffer.length - 4, Buffer.byteLength(JSON.stringify(message)));
  assert.throws(() => encodeBpOutput({ bridge_v: 1, kind: 'shutdown' }));
  assert.throws(() => encodeBpOutput({ ...event, generation: 0 }));
  assert.throws(() => encodeBpOutput({ ...response, payload: { ...response.payload, type: 'room.get' } }));
  const authError = { ...response, payload: { ...response.payload, ok: false, body: null,
    error: { code: 'SESSION_INVALID', message: 'Phiên không hợp lệ.', retry_after_ms: null, details: {} } } };
  assert.throws(() => encodeBpOutput(authError), /TERMINAL_AUTH/);
  assert.deepEqual(decodeFrame(encodeBpOutput({ ...authError, terminal_auth: false }).buffer).payload, authError.payload);

  const net = { ...response.payload, body: { value: '' } };
  const available = 65536 - Buffer.byteLength(JSON.stringify(net));
  net.body.value = 'a'.repeat(available);
  const boundary = encodeBpOutput({ ...response, payload: net });
  assert.equal(Buffer.byteLength(JSON.stringify(decodeFrame(boundary.buffer).payload)), 65536);
  net.body.value += 'é';
  assert.throws(() => encodeBpOutput({ ...response, payload: net }), /LENGTH/);
});

test('write(false) chờ drain và giữ binding trước terminal ACK theo FIFO', async () => {
  const { queue, writes, callbacks, failures, stream } = slowOutput();
  assert.equal(queue.enqueue(encodeBpOutput(binding)), 'accepted');
  assert.equal(queue.enqueue(encodeBpOutput(response)), 'accepted');
  assert.equal(queue.enqueue(encodeBpOutput(event)), 'accepted');
  assert.equal(writes.length, 1);
  assert.equal(queue.pendingFrames, 3);
  for (const expected of [binding, response, event]) {
    assert.deepEqual(decodeFrame(writes.at(-1)), expected);
    callbacks.shift()();
    await setImmediate();
  }
  assert.equal(writes.length, 3);
  assert.equal(queue.pendingFrames, 0);
  assert.deepEqual(failures, []);
  queue.stop();
  stream.destroy();
});

test('cap tính cả frame Writable đang giữ và chừa chỗ riêng cho control', async () => {
  const { queue, callbacks, failures, stream } = slowOutput();
  const frame = encodeBpOutput(response);
  for (let i = 0; i < 960; i++) assert.equal(queue.enqueue(frame), 'accepted');
  assert.equal(queue.pendingFrames, 960);
  assert.equal(queue.enqueue(frame), 'full');
  assert.equal(queue.enqueue(encodeBpOutput(binding)), 'accepted');
  callbacks.shift()();
  await setImmediate();
  assert.equal(queue.pendingFrames, 960);
  assert.equal(queue.enqueue(frame), 'accepted');
  assert.deepEqual(failures, []);
  queue.stop();
  callbacks.shift()();
  stream.destroy();
  await setImmediate();
  assert.equal(queue.pendingFrames, 0);
});

test('cap byte thường dừng queue trước cap slot', () => {
  const { queue, stream } = slowOutput();
  const frame = encodeBpOutput({ ...response, payload: { ...response.payload, body: { large: 'a'.repeat(65_000) } } });
  const slots = Math.floor((7_864_320) / frame.buffer.length);
  for (let index = 0; index < slots; index++) assert.equal(queue.enqueue(frame), 'accepted');
  assert.ok(slots < 960);
  assert.equal(queue.enqueue(frame), 'full');
  queue.stop();
  stream.destroy();
});

test('write(true) vẫn giữ khoản control cho tới write callback', async () => {
  const { queue, stream, callbacks } = slowOutput(4096);
  const frame = encodeBpOutput(binding);
  assert.equal(queue.enqueue(frame), 'accepted');
  assert.equal(queue.enqueue(frame), 'accepted');
  assert.equal(stream.writableNeedDrain, false);
  assert.equal(queue.pendingFrames, 2);
  callbacks.shift()();
  await setImmediate();
  assert.equal(queue.pendingFrames, 1);
  callbacks.shift()();
  await setImmediate();
  assert.equal(queue.pendingFrames, 0);
  queue.stop();
  stream.destroy();
});

test('shutdown sạch gửi hết stopped rồi đóng stdout mà không báo lỗi', async () => {
  const { queue, stream, writes, callbacks, failures } = slowOutput();
  const stopped = { bridge_v: 1, kind: 'stopped' };
  assert.equal(queue.enqueue(encodeBpOutput(stopped)), 'accepted');
  assert.equal(queue.pendingFrames, 1);
  callbacks.shift()();
  await setImmediate();
  assert.equal(queue.pendingFrames, 0);

  const closed = once(stream, 'close');
  queue.stop();
  stream.end();
  await closed;
  assert.deepEqual(writes.map(decodeFrame), [stopped]);
  assert.deepEqual(failures, []);
});

test('pipe đóng bất ngờ khi còn frame vẫn báo lỗi và dọn queue', async () => {
  const { queue, stream, failures } = slowOutput();
  const frame = encodeBpOutput(binding);
  assert.equal(queue.enqueue(frame), 'accepted');
  assert.equal(queue.pendingFrames, 1);

  const closed = once(stream, 'close');
  stream.destroy();
  await closed;
  assert.equal(failures.length, 1);
  assert.match(failures[0].message, /BP stdout closed/);
  assert.equal(queue.pendingFrames, 0);
  assert.equal(queue.enqueue(frame), 'closed');
});

test('control đầy hoặc pipe lỗi gọi fail-stop một lần và bỏ khoản đang giữ', async () => {
  const full = slowOutput();
  const frame = encodeBpOutput(binding);
  for (let i = 0; i < 64; i++) assert.equal(full.queue.enqueue(frame), 'accepted');
  assert.equal(full.queue.enqueue(frame), 'closed');
  assert.equal(full.queue.enqueue(encodeBpOutput(response)), 'closed');
  assert.equal(full.queue.pendingFrames, 0);
  full.callbacks.shift()();
  full.stream.destroy();

  const broken = slowOutput();
  assert.equal(broken.queue.enqueue(frame), 'accepted');
  assert.equal(broken.queue.enqueue(encodeBpOutput(response)), 'accepted');
  broken.callbacks.shift()(new Error('fixture pipe error'));
  await setImmediate();
  assert.equal(full.failures.length, 1);
  assert.equal(broken.failures.length, 1);
  assert.equal(broken.writes.length, 1);
  assert.equal(broken.queue.pendingFrames, 0);
  assert.equal(broken.queue.enqueue(frame), 'closed');
});
