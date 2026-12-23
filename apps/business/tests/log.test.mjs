/** @file Thử JSONL và sink chậm để kiểm giới hạn bộ nhớ và luồng log khi đầu ra lỗi. */

import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { encodeLog, LogQueue, LOG_QUEUE_BYTES } from '../dist/bridge/log.js';
import { encodeBpOutput } from '../dist/bridge/bp-output.js';
import { decodeEnvelope } from '../dist/validation/envelope.js';

const metadata = { connection_id: '9007199254740993', generation: 4,
  request_id: '1'.repeat(32), operation_id: '2'.repeat(32), queue_bytes: 8388608 };

test('Vectors dùng chung với C nhận/từ chối cùng metadata', () => {
  const fixture = JSON.parse(readFileSync(new URL('../../../tests/fixtures/log/records.json', import.meta.url)));
  for (const item of fixture.cases) {
    const encode = () => encodeLog(item.severity, item.event, item.metadata);
    if (item.valid) {
      const row = JSON.parse(encode());
      assert.deepEqual(row, { timestamp: row.timestamp, source: 'Node', severity: item.severity, event: item.event, ...item.metadata });
    } else {
      assert.throws(encode, undefined, item.name);
    }
  }
});

/** @brief Writable thật giữ callback, mô phỏng pipe C chưa đọc mà không sleep. */
function slowSink() {
  const writes = [];
  const callbacks = [];
  const stream = new Writable({ highWaterMark: 1, write(chunk, _encoding, callback) {
    writes.push(chunk);
    callbacks.push(callback);
  } });
  const queue = new LogQueue(stream);
  return { queue, writes, callbacks, stream };
}

test('JSONL safe metadata/correlation giữ ID lớn và UTC, không nhận payload/Error tùy ý', () => {
  const buffer = encodeLog('INFO', 'request_finished', metadata);
  assert.ok(buffer.length <= 1024);
  assert.equal(buffer.at(-1), 10);
  const row = JSON.parse(buffer);
  assert.deepEqual(row, { timestamp: row.timestamp, severity: 'INFO', source: 'Node', event: 'request_finished', ...metadata });
  assert.equal(new Date(row.timestamp).toISOString(), row.timestamp);
  for (const bad of [
    { password: 'SECRET' }, { token: 'SECRET' }, { body: { answer: 'SECRET' } },
    { message: 'SECRET' }, new Error('SECRET'), { connection_id: '1' },
    { generation: 1 }, { ...metadata, connection_id: '9223372036854775808' },
    { request_id: 'SECRET' }, { operation_id: null }, { queue_bytes: 8388609 },
  ]) {
    assert.throws(() => encodeLog('INFO', 'request_finished', bad));
  }
  assert.throws(() => encodeLog('SECRET', 'request_finished'));
  assert.throws(() => encodeLog('INFO', 'SECRET'));
});

test('pipe chậm: FIFO, write(false)/drain, cap gồm in-flight, drop và tiếp tục sau khi nhả', async () => {
  const { queue, writes, callbacks, stream } = slowSink();
  for (let i = 0; i < 1024; i++) {
    assert.equal(queue.emit('INFO', 'request_finished', { ...metadata, generation: i + 1 }), true);
  }
  assert.equal(writes.length, 1);
  assert.equal(queue.stats.held_records, 1024);
  assert.ok(queue.stats.held_bytes <= LOG_QUEUE_BYTES);
  assert.equal(queue.emit('WARN', 'queue_pressure'), false);
  assert.equal(queue.stats.dropped_log, 1);
  for (let i = 0; i < 1024; i++) {
    assert.equal(JSON.parse(writes.at(-1)).generation, i + 1);
    callbacks.shift()();
    await setImmediate();
  }
  assert.equal(queue.stats.held_records, 0);
  assert.equal(queue.stats.held_bytes, 0);
  assert.equal(queue.emit('WARN', 'queue_pressure'), true);
  callbacks.shift()();
  await setImmediate();
  queue.stop();
  stream.destroy();
  await setImmediate();
  assert.equal(queue.stats.sink_errors, 0);
});

test('stop bỏ FIFO nhưng giữ khoản Writable đang dùng tới callback; không đóng stream', async () => {
  const { queue, callbacks, stream } = slowSink();
  queue.emit('INFO', 'process_started');
  queue.emit('INFO', 'process_stopped');
  queue.stop();
  assert.equal(queue.stats.held_records, 1);
  assert.equal(queue.stats.dropped_log, 1);
  assert.equal(stream.destroyed, false);
  callbacks.shift()();
  await setImmediate();
  assert.equal(queue.stats.held_bytes, 0);
  assert.equal(queue.emit('INFO', 'process_started'), false);
  stream.destroy();
});

test('sink lỗi chỉ đếm một lần, không throw payload hay ảnh hưởng nơi ghi BP', async () => {
  const { queue, callbacks, stream, writes } = slowSink();
  queue.emit('INFO', 'request_finished', metadata);
  queue.emit('ERROR', 'business_error');
  callbacks.shift()(new Error('SECRET sink failed'));
  await setImmediate();
  assert.equal(queue.stats.sink_errors, 1);
  assert.equal(queue.stats.dropped_log, 2);
  assert.equal(queue.stats.held_records, 0);
  assert.equal(queue.emit('INFO', 'process_started'), false);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].includes('SECRET'), false);
  assert.equal(stream.destroyed, true);
});

test('Node child thật: logger chỉ ghi stderr JSONL, stdout vẫn nguyên frame', async () => {
  const module = new URL('../dist/bridge/log.js', import.meta.url).href;
  const bpModule = new URL('../dist/bridge/bp-output.js', import.meta.url).href;
  const script = `import { LogQueue } from ${JSON.stringify(module)};
    import { BpOutputQueue, encodeBpOutput } from ${JSON.stringify(bpModule)};
    const log = new LogQueue(process.stderr);
    const bp = new BpOutputQueue(process.stdout, () => { process.exitCode = 2; });
    log.emit('INFO', 'process_started');
    log.emit('ERROR', 'business_error', {password: 'SECRET'});
    bp.enqueue(encodeBpOutput({bridge_v: 1, kind: 'stopped'}));
    const timer = setInterval(() => {
      if (log.stats.held_records === 0 && bp.pendingFrames === 0) {
        log.stop(); bp.stop(); clearInterval(timer);
      }
    }, 1);`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
  const stdout = [], stderr = [];
  child.stdout.on('data', (chunk) => stdout.push(chunk));
  child.stderr.on('data', (chunk) => stderr.push(chunk));
  const [code] = await once(child, 'close');
  assert.equal(code, 0);
  const frame = Buffer.concat(stdout);
  assert.deepEqual(frame, encodeBpOutput({ bridge_v: 1, kind: 'stopped' }).buffer);
  assert.equal(frame.readUInt32BE(0), frame.length - 4);
  assert.deepEqual(decodeEnvelope(frame.subarray(4), 'BP'), { bridge_v: 1, kind: 'stopped' });
  const output = Buffer.concat(stderr).toString();
  assert.equal(output.includes('SECRET'), false);
  assert.equal(output.trim().split('\n').length, 1);
  assert.equal(JSON.parse(output).event, 'process_started');
});
