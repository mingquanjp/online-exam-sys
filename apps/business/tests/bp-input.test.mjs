/** @file Cho dữ liệu vào pipe giả lập từng đoạn để kiểm ghép frame, thứ tự và EOF. */

import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { setTimeout } from 'node:timers/promises';
import test from 'node:test';
import { BpInput } from '../dist/bridge/bp-input.js';

/** @brief Đóng frame test bằng Buffer API, không thay decoder sản phẩm. */
function frame(raw) {
  let payload = raw;
  if (!Buffer.isBuffer(payload)) {
    payload = Buffer.from(JSON.stringify(raw));
  }
  const header = Buffer.alloc(4);
  header.writeUInt32BE(payload.length);
  return Buffer.concat([header, payload]);
}

/** @brief Chờ điều kiện test hữu hạn để assertion lỗi không treo tiến trình. */
async function waitFor(check) {
  const deadline = Date.now() + 2000;
  while (!check()) {
    assert.ok(Date.now() < deadline, 'reader timed out');
    await setTimeout(1);
  }
}

/** @brief Tạo pipe giả chỉ trong test, ghi nhận output mà không sửa frame. */
function fixture(t) {
  const stream = new PassThrough();
  const messages = [];
  let failures = 0;
  let ended = false;
  const reader = new BpInput(stream, (message, bytes) => messages.push({ message, bytes }),
    () => { ended = true; }, () => { failures++; });
  t.after(() => {
    reader.stop();
    stream.destroy();
  });
  return { stream, reader, messages, get failures() { return failures; }, get ended() { return ended; } };
}

const init = { bridge_v: 1, kind: 'init', server_config_path: '/tmp/server.json' };
const opened = { bridge_v: 1, kind: 'opened', connection_id: '9007199254740993', generation: 1, peer_ip: '127.0.0.1' };

test('BP header 1+3, payload nhiều chunk, hai frame và nửa header giữ đúng FIFO', async (t) => {
  const f = fixture(t);
  const first = frame(init);
  f.stream.write(first.subarray(0, 1));
  await setTimeout(5);
  assert.equal(f.messages.length, 0);
  f.stream.write(first.subarray(1, 4));
  f.stream.write(first.subarray(4, 12));
  await setTimeout(5);
  assert.equal(f.messages.length, 0);
  f.stream.write(Buffer.concat([first.subarray(12), frame(opened), first.subarray(0, 2)]));
  await waitFor(() => f.messages.length === 2);
  assert.deepEqual(f.messages, [{ message: init, bytes: first.length }, { message: opened, bytes: frame(opened).length }]);
  f.stream.end(first.subarray(2));
  await waitFor(() => f.ended);
  assert.deepEqual(f.messages.map((row) => row.message), [init, opened, init]);
  assert.equal(f.failures, 0);
});

test('BP frame sát 69632 byte hợp lệ, length 0/1/vượt cap bị từ chối trước payload', async (t) => {
  const f = fixture(t);
  const source = JSON.stringify(init);
  f.stream.end(frame(Buffer.from(source + ' '.repeat(69632 - Buffer.byteLength(source)))));
  await waitFor(() => f.ended);
  assert.equal(f.messages[0].bytes, 69636);
  assert.equal(f.failures, 0);
  for (const length of [0, 1, 69633, 0xffffffff]) {
    const bad = fixture(t);
    const header = Buffer.alloc(4);
    header.writeUInt32BE(length);
    bad.stream.write(header);
    await waitFor(() => bad.failures === 1);
    assert.equal(bad.messages.length, 0);
    bad.stream.emit('error', new Error('late error'));
    assert.equal(bad.failures, 1);
  }
});

test('EOF giữa frame, JSON/UTF-8/duplicate key và chiều Node→C sai đều terminal', async (t) => {
  for (const bytes of [Buffer.from([0, 0]), frame(init).subarray(0, 12),
    frame(Buffer.from('{"bridge_v":1,"bridge_\\u0076":1,"kind":"shutdown"}')),
    frame(Buffer.from([0xff, 0xff])), frame(Buffer.from('{}')),
    frame({ bridge_v: 1, kind: 'stopped' })]) {
    const f = fixture(t);
    f.stream.end(bytes);
    await waitFor(() => f.failures === 1);
    assert.equal(f.messages.length, 0);
    assert.equal(f.ended, false);
  }
});

test('16 frame mỗi lượt nhường event loop, không nuốt type NET chưa hỗ trợ', async (t) => {
  const f = fixture(t);
  const request = { bridge_v: 1, kind: 'request', connection_id: '1', generation: 1,
    payload: { v: 1, kind: 'request', request_id: '1'.repeat(32), type: 'unknown.type', operation_id: null, body: {} } };
  let countAfterFirstTurn;
  f.stream.write(Buffer.concat(Array.from({ length: 40 }, () => frame(request))));
  setImmediate(() => { countAfterFirstTurn = f.messages.length; });
  await waitFor(() => f.messages.length === 40);
  assert.equal(countAfterFirstTurn, 16);
  assert.equal(f.failures, 0);
});
