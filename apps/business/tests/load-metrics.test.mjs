/** @file Kiểm correlation theo request và chỉ tính mốc COMMIT cho transaction đã ghi thành công. */

import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { Writable } from 'node:stream';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { LogQueue } from '../dist/bridge/log.js';
import { enableLoadMetrics, disableLoadMetrics, loadPeak, withLoadRequest } from '../dist/bridge/load-metrics.js';
import { withTransaction } from '../dist/storage/database.js';
import { BpOutputQueue, encodeBpOutput } from '../dist/bridge/bp-output.js';

test('commit metric chỉ sau COMMIT thật, rollback không nhận commit, context không rò sang callback khác', async () => {
  using db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE entries(value INTEGER)');
  const records = [];
  const log = new LogQueue(new Writable({ write(chunk, _encoding, done) {
    records.push(JSON.parse(chunk));
    done();
  } }));
  const observe = enableLoadMetrics(db, log, 'a'.repeat(32));
  const context = { connection_id: '9007199254740993', generation: 7, request_id: 'b'.repeat(32) };
  withLoadRequest(db, context, () => {
    assert.equal(withTransaction(db, (tx) => {
      tx.exec('INSERT INTO entries VALUES(1)');
      return { ok: true, value: null };
    }).ok, true);
    assert.equal(withTransaction(db, () => ({ ok: false, error: { code: 'CONFLICT', effect: 'NONE' } })).ok, false);
  });
  assert.equal(records.filter((row) => row.stage === 'commit_done').length, 1);
  assert.equal(records[0].request_id, context.request_id);
  assert.equal(records[0].connection_id, context.connection_id);
  observe('node_input_bytes', 100);
  observe('node_input_bytes', 1);
  observe('node_input_bytes', 200);
  await setImmediate();
  assert.equal(records.length, 3);
  assert.equal(records[1].request_id, undefined);
  assert.equal(records[2].value, 200);
  disableLoadMetrics(db);
  loadPeak(db, 'auth_waiting', 20);
  assert.equal(records.length, 3);
  log.stop();
});

test('run ID sai không bật metrics; BP peak đo cả Writable đang giữ dù chưa có sample 1s', () => {
  using db = new DatabaseSync(':memory:');
  let logged = 0;
  const log = new LogQueue(new Writable({ write(_chunk, _encoding, done) { logged++; done(); } }));
  enableLoadMetrics(db, log, 'invalid')('auth_waiting', 5);
  assert.equal(logged, 0);
  const callbacks = [];
  const samples = [];
  const output = new BpOutputQueue(new Writable({ write(_chunk, _encoding, done) {
    callbacks.push(done);
  } }), () => assert.fail('unexpected output error'), (bytes) => samples.push(bytes));
  const frame = encodeBpOutput({ bridge_v: 1, kind: 'stopped' });
  output.enqueue(frame);
  output.enqueue(frame);
  assert.deepEqual(samples, [frame.buffer.length, frame.buffer.length * 2]);
  callbacks.shift()();
  callbacks.shift()();
  assert.equal(output.pendingFrames, 0);
  output.stop();
  log.stop();
});
