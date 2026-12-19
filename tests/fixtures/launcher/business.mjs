/** @file business.mjs
 * @brief Child kiểm thử launcher: DB/migration thật; dispatcher nghiệp vụ vẫn thuộc SCRUM-39.
 */
import assert from 'node:assert/strict';
import { fstatSync, writeFileSync, appendFileSync, closeSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { loadServerConfig } from '../../../apps/business/dist/config/config.js';
import { openDatabase } from '../../../apps/business/dist/storage/database.js';
import { encodeBpOutput } from '../../../apps/business/dist/bridge/bp-output.js';

const mode = process.env.EXAM_LAUNCHER_TEST_MODE ?? 'normal';
const marker = process.env.EXAM_LAUNCHER_TEST_MARKER;
const trace = process.env.EXAM_LAUNCHER_TEST_TRACE;
assert.deepEqual(process.argv.slice(2, 4), ['--serve', '--config']);
assert.ok(fstatSync(3).isFile());
const configPath = process.argv[4];
const config = loadServerConfig(configPath);
let db;
let pending = Buffer.alloc(0);
let initialized = false;
let heartbeat;
const shutdownFrames = [];

/** @brief Ghi metadata test riêng, không ghi vào stdout BP. */
function mark(stage) {
  writeFileSync(marker, JSON.stringify({ pid: process.pid, stage }));
}

/** @brief Ghi frame BP bằng encoder production, hỗ trợ tách header để kiểm RX tích hợp. */
function send(message) {
  const frame = encodeBpOutput(message).buffer;
  if (mode === 'split') {
    process.stdout.write(frame.subarray(0, 1));
    setTimeout(() => process.stdout.write(frame.subarray(1)), 5);
  } else {
    process.stdout.write(frame);
  }
}

/** @brief Đóng DB trước stopped; EOF bình thường cũng dọn DB và fd3. */
function finish(stopped) {
  if (mode === 'shutdown-burst' && stopped && process.ppid > 1) {
    // Giữ C đứng yên để child đóng stdin/exit trước lượt drain output tiếp theo.
    process.kill(process.ppid, 'SIGSTOP');
  }
  if (db?.isOpen) {
    db.close();
  }
  mark('closed');
  if (stopped) {
    // Không schedule phần đuôi sau stdout.end; ready/response đã kiểm split ở trên.
    process.stdout.write(Buffer.concat([
      ...shutdownFrames, encodeBpOutput({ bridge_v: 1, kind: 'stopped' }).buffer,
    ]));
  }
  if (mode === 'stopped-stay') {
    return;
  }
  clearInterval(heartbeat);
  process.stdin.destroy();
  process.stdout.end(() => {
    if (mode === 'shutdown-burst') {
      mark('shutdown-written');
    }
    closeSync(3);
    process.exit(0);
  });
}

/** @brief Consumer fixture chỉ phản hồi lỗi cố định, không giả nhận handler nghiệp vụ đã đạt. */
function dispatch(message) {
  appendFileSync(trace, `${JSON.stringify(message)}\n`);
  if (message.kind === 'init') {
    assert.equal(initialized, false);
    assert.equal(message.server_config_path, configPath);
    initialized = true;
    db = openDatabase(config.database_path);
    mark('db-open');
    if (mode === 'no-ready' || mode === 'orphan') {
      heartbeat = setInterval(() => {}, 100);
      return;
    }
    if (mode === 'raw-stdout') {
      process.stdout.write('not BP\n');
      return;
    }
    if (mode === 'truncated') {
      process.stdout.end(Buffer.from([0, 0, 0]));
      return;
    }
    const ready = {
      bridge_v: 1, kind: 'ready', server_instance_id: randomBytes(16).toString('hex'),
      protocol_version: 1, bridge_max_payload_bytes: 69632,
    };
    if (mode === 'bad-ready') {
      ready.protocol_version = 2;
      const bytes = Buffer.from(JSON.stringify(ready));
      const header = Buffer.alloc(4);
      header.writeUInt32BE(bytes.length);
      process.stdout.write(Buffer.concat([header, bytes]));
      return;
    }
    if (mode === 'stderr-flood') {
      // Raw stderr lạ phải bị bỏ; không được lọt sang BP/log file.
      process.stderr.write(('private-test-value\n').repeat(40000));
    }
    let readyDelay = 0;
    if (mode === 'delayed-ready') {
      readyDelay = 400;
    }
    if (mode === 'late-ready') {
      // Log gần hạn đánh thức poll; ready đến sau hạn trong lượt poll cuối.
      readyDelay = Number(process.env.EXAM_LAUNCHER_TEST_READY_AT_MS) - Date.now();
      setTimeout(() => process.stderr.write('test startup wake\n'), readyDelay - 40);
    }
    setTimeout(() => {
      send(ready);
      mark('ready-written');
      if (mode === 'no-read') {
        process.stdin.pause();
      }
      if (mode === 'paused-reader') {
        process.stdin.pause();
        setTimeout(() => process.stdin.resume(), 500);
      }
      if (mode === 'gated-reader') {
        process.stdin.pause();
        process.once('SIGUSR1', () => process.stdin.resume());
        mark('paused');
      }
    }, readyDelay);
    return;
  }
  assert.ok(initialized);
  if (message.kind === 'request') {
    // Chỉ chèn lỗi sau ready/request để kiểm fail-stop trong lúc đang phục vụ.
    if (mode === 'runtime-log') {
      process.stdout.write('not BP\n');
      return;
    }
    if (mode === 'runtime-truncated') {
      process.stdout.write(Buffer.from([0, 0, 0]), () => closeSync(1));
      return;
    }
    if (mode === 'runtime-overcap') {
      const header = Buffer.alloc(4);
      header.writeUInt32BE(69633);
      process.stdout.write(header);
      return;
    }
    const request = message.payload;
    const response = {
      v: 1, kind: 'response', request_id: request.request_id, type: request.type,
      operation_id: request.operation_id, ok: false, effect: 'NONE', replayed: false, body: null,
      error: { code: 'INVALID_ARGUMENT', message: 'Fixture response', retry_after_ms: null, details: {} },
    };
    const output = { bridge_v: 1, kind: 'response', connection_id: message.connection_id,
      generation: message.generation, authority_epoch: null, terminal_auth: false, payload: response };
    if (mode === 'shutdown-burst') {
      shutdownFrames.push(encodeBpOutput(output).buffer);
    } else if (mode === 'slow-response') {
      setTimeout(() => send(output), 150);
    } else {
      send(output);
    }
  }
  if (message.kind === 'shutdown') {
    if (mode === 'ignore-shutdown' || mode === 'no-read') {
      return;
    }
    if (mode === 'no-stopped') {
      finish(false);
      return;
    }
    if (mode === 'slow-response') {
      setTimeout(() => finish(true), 250);
    } else {
      finish(true);
    }
  }
}

if (mode === 'ignore-shutdown' || mode === 'stopped-stay' || mode === 'no-read') {
  process.on('SIGTERM', () => {});
  heartbeat = setInterval(() => {}, 100);
}
if (mode === 'gated-reader') {
  // stdin.pause có thể bỏ handle cuối khỏi event loop; fixture phải sống tới tín hiệu mở cổng đọc.
  heartbeat = setInterval(() => {}, 100);
}
process.stdin.on('data', (chunk) => {
  pending = Buffer.concat([pending, chunk]);
  while (pending.length >= 4 && pending.length >= pending.readUInt32BE(0) + 4) {
    const length = pending.readUInt32BE(0);
    const message = JSON.parse(pending.subarray(4, length + 4));
    pending = pending.subarray(length + 4);
    dispatch(message);
    if (mode === 'no-read' && initialized) {
      break;
    }
  }
});
process.stdin.on('end', () => {
  if (mode === 'orphan') {
    return;
  }
  finish(false);
});
