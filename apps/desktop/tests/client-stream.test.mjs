/** @file Dùng stream giả lập để kiểm ghép frame, backpressure và giải phóng buffer IPC. */

import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Writable } from 'node:stream';
import { setImmediate as tick } from 'node:timers/promises';
import { IpcInput, IpcOutput, encodeIpc, drainDiagnostics, clientDiagnostic, IPC_LIMIT } from '../.test-output/apps/desktop/src/main/client-stream.js';

const frame = (value) => {
  const body = Buffer.from(JSON.stringify(value));
  const buffer = Buffer.alloc(body.length + 4);
  buffer.writeUInt32BE(body.length);
  body.copy(buffer, 4);
  return buffer;
};
const event = (n = 1) => ({ v: 1, kind: 'event', type: 'local.ready', event_seq: String(n),
  body: { client_version: '0.1.0', protocol_version: 1 } });

test('RX giữ header 1+3, payload nhiều chunk; hai frame và nửa header', async () => {
  const stream = new PassThrough();
  const rows = [];
  let failures = 0;
  const input = new IpcInput(stream, (row) => rows.push(row), () => failures++);
  const first = frame(event(1));
  stream.write(first.subarray(0, 1));
  await tick();
  stream.write(first.subarray(1, 4));
  await tick();
  assert.equal(rows.length, 0);
  stream.write(first.subarray(4, 9));
  await tick();
  stream.write(first.subarray(9));
  const next = frame(event(4));
  stream.write(Buffer.concat([frame(event(2)), frame(event(3)), next.subarray(0, 2)]));
  await tick();
  await tick();
  assert.deepEqual(rows.map((r) => r.event_seq), ['1', '2', '3']);
  stream.write(next.subarray(2));
  await tick();
  await tick();
  assert.equal(rows[3].event_seq, '4');
  assert.equal(failures, 0);
  input.stop();
  stream.destroy();
});

test('RX kiểm 0/1/65537/UINT32_MAX, UTF-8, key trùng và chiều IPC trước dispatch', async () => {
  const cases = [0, 1, 65537, 0xffffffff].map((length) => {
    const buffer = Buffer.alloc(4);
    buffer.writeUInt32BE(length);
    return buffer;
  });
  const raw = Buffer.from('{"v":1,"v":1}');
  const duplicate = Buffer.alloc(4 + raw.length);
  duplicate.writeUInt32BE(raw.length);
  raw.copy(duplicate, 4);
  cases.push(duplicate, Buffer.from([0, 0, 0, 2, 0xff, 0xfe]),
    frame({ v: 1, kind: 'request', type: 'local.status', request_id: 'a'.repeat(32), operation_id: null, body: {} }));
  for (const bytes of cases) {
    const stream = new PassThrough();
    let failures = 0;
    const input = new IpcInput(stream, () => assert.fail('invalid dispatch'), () => failures++);
    stream.write(bytes);
    await tick();
    assert.equal(failures, 1);
    input.stop();
    stream.destroy();
  }
});

test('RX EOF giữa frame khác EOF sạch; dừng không báo lỗi hai lần', async () => {
  for (const partial of [true, false]) {
    const stream = new PassThrough();
    let failures = 0;
    let ends = 0;
    const input = new IpcInput(stream, () => {}, () => failures++, () => ends++);
    if (partial) {
      stream.write(Buffer.from([0, 0]));
    }
    stream.end();
    await tick();
    await tick();
    assert.equal(failures, Number(partial));
    assert.equal(ends, Number(!partial));
    input.stop();
    stream.destroy();
  }
});

test('RX nhường lượt sau 16 frame, giữ đủ thứ tự phần còn lại', async () => {
  const stream = new PassThrough();
  const rows = [];
  const input = new IpcInput(stream, (row) => rows.push(row.event_seq), () => assert.fail('bridge'));
  stream.write(Buffer.concat(Array.from({ length: 40 }, (_, i) => frame(event(i + 1)))));
  await tick();
  assert.equal(rows.length, 16);
  await tick();
  await tick();
  assert.deepEqual(rows, Array.from({ length: 40 }, (_, i) => String(i + 1)));
  input.stop();
  stream.destroy();
});

test('TX cap gồm write đang bay, không reserve IPC; đợi drain và wipe khi trả ownership', async () => {
  let callback;
  let writes = 0;
  const output = new Writable({ highWaterMark: 1, write(_bytes, _encoding, done) { callback = done; writes++; } });
  const queue = new IpcOutput(output, () => assert.fail('write'));
  const buffer = Buffer.alloc(65202, 1);
  for (let i = 0; i < 4; i++) {
    assert.equal(queue.enqueue(Buffer.from(buffer), () => {}), true);
  }
  assert.equal(queue.held.bytes, 260808);
  assert.equal(queue.enqueue(Buffer.from(buffer), () => {}), false);
  await tick();
  assert.equal(writes, 1);
  await tick();
  assert.equal(writes, 1);
  callback();
  await tick();
  await tick();
  assert.equal(writes, 2);
  assert.equal(queue.held.frames, 3);
  queue.stop();
  callback();
  await tick();
  assert.deepEqual(queue.held, { frames: 0, bytes: 0 });
  output.destroy();
});

test('TX 32 frame, full chưa forward; pipe error báo một lần; encode dùng byte UTF-8', async () => {
  const output = new PassThrough();
  let forwarded = 0;
  let errors = 0;
  const queue = new IpcOutput(output, () => errors++);
  const ref = { v: 1, kind: 'request', request_id: 'a'.repeat(32), operation_id: null,
    type: 'auth.login', body: { username: 'user', password: 'mậtkhẩu123' } };
  const bytes = encodeIpc(ref);
  assert.equal(bytes.readUInt32BE(), bytes.length - 4);
  for (let i = 0; i < IPC_LIMIT.frames; i++) {
    assert.equal(queue.enqueue(Buffer.from(bytes), () => forwarded++), true);
  }
  assert.equal(queue.enqueue(Buffer.from(bytes), () => forwarded++), false);
  assert.equal(forwarded, 0);
  output.emit('error', new Error('EPIPE'));
  output.emit('error', new Error('EPIPE'));
  assert.equal(errors, 1);
  assert.equal(forwarded, 0);
  assert.equal(queue.held.frames, 0);
  output.destroy();
});

test('stderr liên tục được drain hữu hạn và không relay raw diagnostic', async () => {
  const input = new PassThrough();
  const stop = drainDiagnostics(input);
  input.write(Buffer.alloc(150000, 65));
  await tick();
  assert.equal(input.readableLength, 150000 - 65536);
  await tick();
  await tick();
  assert.equal(input.readableLength, 0);
  stop();
  input.destroy();
});


test('diagnostic chỉ relay metadata ClientC hợp lệ, giữ split và bỏ raw/secret/oversize', async () => {
  const row = { timestamp: '2026-12-23T01:02:03.004Z', source: 'ClientC', severity: 'WARN',
    event: 'response_received', socket_generation: '1', type: 'auth.login',
    request_id: 'a'.repeat(32), ok: false, error_code: 'INVALID_CREDENTIALS' };
  const encoded = JSON.stringify(row);
  assert.equal(clientDiagnostic(Buffer.from(encoded)), encoded);
  for (const invalid of [{ ...row, password: 'SECRET' }, { ...row, body: { resume_token: 'SECRET' } },
    { ...row, source: 'Node' }, { ...row, type: 'SECRET' }, { ...row, error_code: 'raw error SECRET' }]) {
    assert.equal(clientDiagnostic(Buffer.from(JSON.stringify(invalid))), null);
  }
  assert.equal(clientDiagnostic(Buffer.from(encoded.replace('"ok":false', '"ok":false,"ok":true'))), null);
  const input = new PassThrough();
  const rows = [];
  const stop = drainDiagnostics(input, (line) => rows.push(JSON.parse(line)));
  input.write(encoded.slice(0, 20));
  await tick();
  assert.equal(rows.length, 0);
  input.write(encoded.slice(20) + '\nraw SECRET\n' + 'x'.repeat(800) + '\n' + encoded + '\n');
  await tick();
  await tick();
  await tick();
  assert.deepEqual(rows, [row, row]);
  input.write(encoded.slice(0, 30));
  stop();
  input.destroy();
});
