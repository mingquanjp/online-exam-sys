/** @file Lắp ghép nghiệp vụ Node: khởi tạo BP và SQLite, đăng ký handler, phát ready rồi nhận lệnh. */

import { enableLoadMetrics, disableLoadMetrics, loadMetric, loadPeak } from './load-metrics.js';
import { PasswordQueue } from '../auth/password-queue.js';
import { randomBytes } from 'node:crypto';
import { closeSync, fstatSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { DatabaseSync } from 'node:sqlite';
import { loadServerConfig } from '../config/config.js';
import { openDatabase } from '../storage/database.js';
import { BpInput } from './bp-input.js';
import { BpOutputQueue, encodeBpOutput } from './bp-output.js';
import { BusinessDispatcher, requestError } from './dispatcher.js';
import { LogQueue } from './log.js';
import { AuthService } from '../auth/auth-service.js';
import { readAdmissionCapacity, rejectsNewOperation } from '../domain/admission.js';
import { AnswerSave } from '../domain/answer-save.js';
import { AttemptFinalizer } from '../domain/attempt-finalizer.js';
import { AttemptRead } from '../domain/attempt-read.js';
import { Practice } from '../domain/practice.js';
import { AttemptSubmit } from '../domain/attempt-submit.js';
import { OperationsRepository } from '../storage/operations-repository.js';
import { RoomService, ROOM_READ_TYPES, ROOM_WRITE_TYPES } from '../domain/room-service.js';
import { questionBankRequests } from './question-bank-requests.js';
import { PublishedResults } from '../domain/published-results.js';

/**
 * @brief Chạy Node child của launcher: init → DB ready → FIFO → drain/close.
 * @param configPath Absolute config path do C truyền bằng argv, phải trùng init.
 * @note fd 3 là bản kế thừa khóa flock do C giữ, không mở/khóa lại hoặc unlink file.
 * Kiểm descriptor chỉ bảo vệ điều kiện chạy; không là cơ chế chống tiến trình local giả launcher.
 */
export function serveBusiness(configPath: string): void {
  const startedAt = performance.now();
  let db: DatabaseSync | undefined;
  let input: BpInput | undefined;
  let dispatcher: BusinessDispatcher | undefined;
  let auth: AuthService | undefined;
  let rooms: RoomService | undefined;
  let output: BpOutputQueue | undefined;
  let log: LogQueue | undefined;
  let startupTimer: NodeJS.Timeout | undefined;
  let drainTimer: NodeJS.Timeout | undefined;
  let shutdownDeadline = 0;
  let requestedShutdown = false;
  let finished = false;
  let lockInherited = false;
  let metricTimer: NodeJS.Timeout | undefined;

  /** @brief Dọn tài nguyên một lần; không tạo stopped khi lỗi startup/BP/EOF. */
  function fail(): void {
    if (finished) {
      return;
    }
    finished = true;
    clearInterval(metricTimer);
    if (db !== undefined) {
      disableLoadMetrics(db);
    }
    clearTimeout(startupTimer);
    clearTimeout(drainTimer);
    input?.stop();
    auth?.stop();
    dispatcher?.stop();
    output?.stop();
    log?.emit('ERROR', 'business_error');
    log?.stop();
    try {
      if (db?.isOpen) {
        db.close();
      }
    } catch {
      // Tiến trình phải thoát để SQLite/OS thu hồi; không báo đóng DB thành công.
    }
    if (lockInherited) {
      closeSync(3);
      lockInherited = false;
    }
    // Lỗi BP không hứa flush. Exit hữu hạn kể cả pipe treo hoặc provider async chưa trả.
    process.exit(1);
  }

  /** @brief Chờ drain trong cùng thời hạn V03, không busy-loop hoặc await trong transaction. */
  function finishShutdown(): void {
    if (finished) {
      return;
    }
    try {
      if (performance.now() >= shutdownDeadline) {
        fail();
        return;
      }
      if (!dispatcher?.idle) {
        drainTimer = setTimeout(finishShutdown, 10);
        return;
      }
      if (db?.isOpen) {
        clearInterval(metricTimer);
        disableLoadMetrics(db);
        db.close();
        if (requestedShutdown) {
          output!.enqueue(encodeBpOutput({ bridge_v: 1, kind: 'stopped' }));
        }
        log!.emit('INFO', 'process_stopped');
      }
      if (output!.pendingFrames !== 0 || log!.stats.held_records !== 0) {
        drainTimer = setTimeout(finishShutdown, 10);
        return;
      }
      if (!requestedShutdown) {
        // Parent mất chiều ghi: đã xử lý FIFO/đóng DB nhưng không là shutdown có ACK.
        fail();
        return;
      }
      finished = true;
      clearTimeout(startupTimer);
      input!.stop();
      dispatcher!.stop();
      output!.stop();
      log!.stop();
      closeSync(3);
      lockInherited = false;
      process.stdin.destroy();
      process.stdout.end();
      process.stderr.end();
      process.exitCode = 0;
    } catch {
      fail();
    }
  }

  try {
    if (!isAbsolute(configPath) || !fstatSync(3).isFile()) {
      throw new Error('Launcher required');
    }
    lockInherited = true;
    for (const fd of [0, 1, 2]) {
      const stat = fstatSync(fd);
      // Node test child có thể dùng Unix socket; C production dùng anonymous pipe.
      if (!stat.isFIFO() && !stat.isSocket()) {
        throw new Error('Private pipes required');
      }
    }
    const config = loadServerConfig(configPath);
    const startupDeadline = startedAt + config.business_startup_timeout_ms;
    startupTimer = setTimeout(fail, Math.max(1, startupDeadline - performance.now()));
    log = new LogQueue(process.stderr);
    output = new BpOutputQueue(process.stdout, fail, (bytes) => {
      if (db !== undefined) {
        loadPeak(db, 'node_output_bytes', bytes);
      }
    });
    input = new BpInput(process.stdin, (message, bytes) => {
      if (dispatcher === undefined) {
        if (message.kind !== 'init' || message.server_config_path !== configPath) {
          throw new Error('Expected matching init');
        }
        // Bước 1: Chỉ mở DB khi nhận đúng init từ launcher giữ khóa.
        db = openDatabase(config.database_path);
        const peak = enableLoadMetrics(db, log!, process.env.EXAM_LOAD_RUN_ID);
        if (/^[0-9a-f]{32}$/.test(process.env.EXAM_LOAD_RUN_ID ?? '')) {
          let expected = performance.now() + 1000;
          metricTimer = setInterval(() => {
            const now = performance.now();
            loadMetric(db!, 'event_loop_lag_us', Math.floor(Math.max(0, now - expected) * 1000));
            loadMetric(db!, 'log_dropped', log!.stats.dropped_log);
            expected = now + 1000;
          }, 1000);
          metricTimer.unref();
        }
        // Bước 2: Dùng chung một kết nối DB cho dispatcher và các service.
        // Thứ tự xử lý lệnh và deadline được điều phối tại dispatcher.
        const results = new PublishedResults(db);
        const operations = new OperationsRepository(db);
        let sampledAt = -Infinity;
        let capacity: ReturnType<typeof readAdmissionCapacity> | null = null;
        dispatcher = new BusinessDispatcher(db, output!, config.max_connections, {
          failure: fail,
          request: (pending) => auth!.handle(pending),
          closed: (context) => auth!.closed(context),
          maintenance: () => auth!.maintenance(),
          backgroundIdle: () => auth?.idle ?? true,
          shutdown: () => {
            auth!.stop();
            shutdownDeadline = performance.now() + config.business_shutdown_timeout_ms;
            finishShutdown();
          },
        });
        /**
         * @brief Dùng chung mẫu filesystem C08 cho auth, phòng và ngân hàng, ngoài transaction.
         * @param type Lệnh đã validate ở tầng nghiệp vụ.
         * @param alreadyInRoom Thành viên đang join lại đúng phòng, được giữ ngoại lệ C08.
         * @return true nếu C08 cho phép thao tác mới.
         */
        function allowsNewWrite(type: string, alreadyInRoom = false): boolean {
          // Policy C08 dùng mẫu filesystem tối đa một lần/giây, không đọc file trong transaction.
          if (performance.now() - sampledAt >= 1000) {
            sampledAt = performance.now();
            try {
              capacity = readAdmissionCapacity(config.database_path);
            } catch {
              capacity = null;
            }
          }
          return !rejectsNewOperation(type, capacity, operations.count(), { alreadyInRoom });
        }
        const bankRequests = questionBankRequests(db, allowsNewWrite,
          (user, type, resourceId) => rooms!.canReadReceipt(user.user_id, type, resourceId));
        const attempts = new AttemptRead(db, dispatcher.timers);
        const answers = new AnswerSave(db, dispatcher.timers,
          (userId, type, resourceId) => rooms!.canReadReceipt(userId, type, resourceId));
        const finalizer = new AttemptFinalizer(db);
        const submissions = new AttemptSubmit(db, finalizer, dispatcher.timers,
          (userId, type, resourceId) => rooms!.canReadReceipt(userId, type, resourceId));
        /** @brief Gửi hint chốt bài cho binding hiện hành sau commit. */
        function attemptChanged(userId: string, attemptId: string): void {
          const context = auth!.sessions.currentContext(userId);
          if (context !== null) {
            dispatcher!.sendEvent(context, 'attempt.changed', { attempt_id: attemptId, reason: 'FINALIZED' });
          }
        }
        const practice = new Practice(db, dispatcher.timers, finalizer, allowsNewWrite,
          (userId, type, resourceId) => rooms!.canReadReceipt(userId, type, resourceId), attemptChanged,
          () => log?.emit('ERROR', 'business_error'));
        auth = new AuthService(dispatcher, {
          passwords: new PasswordQueue({}, (waiting, running) => {
            peak('auth_waiting', waiting);
            peak('auth_running', running);
          }),
          admitRegistration: () => allowsNewWrite('auth.register'),
          presenceChanged: (userId) => rooms!.presenceChanged(userId),
          handleBusiness: (request, user) => {
            const type = request.type;
            if (type === 'result.get' || type === 'room.results' || type === 'result.items' || type === 'history.list') {
              let published;
              if (type === 'result.get') {
                published = results.get(user.user_id, request.body);
              } else if (type === 'result.items') {
                published = results.items(user.user_id, request.body);
              } else if (type === 'history.list') {
                published = results.history(user.user_id, request.body);
              } else {
                published = results.roomResults(user.user_id, request.body);
              }
              if (!published.ok) {
                return requestError(published.error.code);
              }
              return { ok: true, effect: 'NONE', replayed: false, body: published.value, error: null };
            }
            const read = ROOM_READ_TYPES.includes(type as (typeof ROOM_READ_TYPES)[number]);
            const attemptWrite = type === 'answer.save' || type === 'attempt.submit';
            const write = attemptWrite || type === 'practice.start' || ROOM_WRITE_TYPES.includes(type as (typeof ROOM_WRITE_TYPES)[number]);
            if (type === 'attempt.get' || type === 'attempt.items') {
              let attempt;
              if (type === 'attempt.get') {
                attempt = attempts.get(user.user_id, request.body);
              } else {
                attempt = attempts.items(user.user_id, request.body);
              }
              if (!attempt.ok) {
                return requestError(attempt.error.code);
              }
              return { ok: true, effect: 'NONE', replayed: false, body: { ...attempt.value }, error: null };
            }
            if (!read && !write) {
              return bankRequests(request, user);
            }
            let result;
            if (type === 'practice.start') {
              if (request.operation_id === null) {
                return requestError('INVALID_ARGUMENT');
              }
              result = practice.start(user.user_id, request.operation_id, request.body);
            } else if (attemptWrite) {
              if (request.operation_id === null) {
                return requestError('INVALID_ARGUMENT');
              }
              if (type === 'answer.save') {
                result = answers.save(user.user_id, request.operation_id, request.body);
              } else {
                const submitted = submissions.submit(user.user_id, request.operation_id, request.body);
                if (submitted.ok && submitted.value.finalizedActivity !== null) {
                  const activity = submitted.value.finalizedActivity;
                  // Nộp một bài thi không kết thúc phòng. Chỉ timer riêng của bài luyện mới được hủy.
                  if (activity.kind === 'PRACTICE') {
                    dispatcher!.timers.cancel(activity);
                  }
                  attemptChanged(user.user_id, submitted.value.body.attempt_id);
                }
                result = submitted;
              }
            } else {
              result = rooms!.handle(type, user.user_id, request.operation_id, request.body);
            }
            if (result.ok) {
              let effect: 'APPLIED' | 'NONE' = 'NONE';
              if (write) {
                effect = 'APPLIED';
              }
              return { ok: true, effect, replayed: result.value.replayed, body: result.value.body, error: null };
            }
            const reply = requestError(result.error.code);
            reply.effect = result.error.effect;
            reply.error!.details = result.error.details ?? {};
            reply.error!.retry_after_ms = result.error.retry_after_ms ?? null;
            return reply;
          },
        });
        rooms = new RoomService(db, dispatcher.timers, { allowsNewWrite,
          connected: (userId) => auth!.sessions.currentContext(userId) !== null,
          finalizationFailed: () => {
            log?.emit('ERROR', 'business_error');
          },
          changed: (roomId, members, reason) => {
            for (const userId of members) {
              const context = auth!.sessions.currentContext(userId);
              if (context !== null) {
                dispatcher!.sendEvent(context, 'room.changed', { room_id: roomId, reason });
              }
            }
          },
        });
        // DB đồng bộ có thể làm callback timeout trễ: xét lại trước khi phát ready.
        if (performance.now() >= startupDeadline) {
          throw new Error('Startup deadline');
        }
        // Bước 3: Công bố instance sau khi hoàn tất khởi tạo và kiểm hạn startup.
        output!.enqueue(encodeBpOutput({ bridge_v: 1, kind: 'ready',
          server_instance_id: randomBytes(16).toString('hex'), protocol_version: 1,
          bridge_max_payload_bytes: config.bridge_max_payload_bytes }));
        log!.emit('INFO', 'process_started');
        clearTimeout(startupTimer);
        return;
      }
      dispatcher.accept(message, bytes);
      if (message.kind === 'shutdown') {
        requestedShutdown = true;
      }
    }, () => {
      if (dispatcher === undefined) {
        fail();
      } else if (!requestedShutdown) {
        dispatcher.endInput();
      }
    }, fail);
    process.once('SIGTERM', fail);
    process.once('SIGINT', fail);
  } catch {
    fail();
  }
}
