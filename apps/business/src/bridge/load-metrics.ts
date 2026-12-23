/** @file Gắn mẫu đo vào đúng request và mốc xử lý khi lượt chạy tải bật run ID. */

import { performance } from 'node:perf_hooks';
import type { DatabaseSync } from 'node:sqlite';
import type { LogMetadata, LogQueue } from './log.js';

export const LOAD_STAGES = ['net_frame', 'bp_enqueue', 'bp_sent', 'node_dispatch', 'commit_done',
  'node_response', 'bp_response', 'tcp_enqueue', 'bp_tx_bytes', 'tcp_tx_bytes',
  'node_input_bytes', 'node_output_bytes', 'auth_waiting', 'auth_running',
  'event_loop_lag_us', 'log_dropped', 'deadline_commit'] as const;
export type LoadStage = (typeof LOAD_STAGES)[number];
type Correlation = Pick<LogMetadata, 'connection_id' | 'generation' | 'request_id' | 'operation_id'>;
interface Measurement {
  log: LogQueue;
  runId: string;
  current: Correlation;
  peaks: Map<LoadStage, number>;
}
const measurements = new WeakMap<DatabaseSync, Measurement>();

/**
 * @brief Bật đo cho đúng DB/instance test, không tạo sink/thread hoặc thay wire/config V03.
 * @returns Callback đo mượn DB/logger cho queue; không sở hữu hoặc đóng tài nguyên.
 * @note Run ID không hợp lệ thì no-op. Runtime dọn bằng disableLoadMetrics trước close DB.
 */
export function enableLoadMetrics(db: DatabaseSync, log: LogQueue, runId: string | undefined):
  (stage: LoadStage, value: number) => void {
  if (runId !== undefined && /^[0-9a-f]{32}$/.test(runId)) {
    measurements.set(db, { log, runId, current: {}, peaks: new Map() });
  }
  return (stage, value) => loadPeak(db, stage, value);
}

/** @brief Bỏ context đo khi shutdown; không close DB/logger do runtime sở hữu. */
export function disableLoadMetrics(db: DatabaseSync): void {
  measurements.delete(db);
}

/** @brief Ghi mốc monotonic Node; không trừ trực tiếp với clock C/client. */
export function loadMetric(db: DatabaseSync, stage: LoadStage, value = 0): void {
  const metric = measurements.get(db);
  if (metric === undefined) {
    return;
  }
  metric.log.emit('INFO', 'load_metric', { ...metric.current, run_id: metric.runId,
    stage, mono_us: Math.floor(performance.now() * 1000), value });
}

/**
 * @brief Đo tự chốt sau COMMIT: mono_us là lúc commit xong, value là deadline, cùng clock domain.
 * @note Chỉ dùng cho run test một phòng; không ghi body/key và không trừ với clock C/generator.
 */
export function loadDeadlineCommit(db: DatabaseSync, deadline: bigint, committed: bigint): void {
  const metric = measurements.get(db);
  if (metric === undefined) {
    return;
  }
  metric.log.emit('INFO', 'load_metric', { run_id: metric.runId, stage: 'deadline_commit',
    mono_us: Number(committed) * 1000, value: Number(deadline) * 1000 });
}

/** @brief Ghi mỗi peak mới ngay lúc queue tăng, không phụ thuộc chu kỳ lấy mẫu 1 giây. */
export function loadPeak(db: DatabaseSync, stage: LoadStage, value: number): void {
  const metric = measurements.get(db);
  if (metric !== undefined && (!metric.peaks.has(stage) || value > metric.peaks.get(stage)!)) {
    metric.peaks.set(stage, value);
    loadMetric(db, stage, value);
  }
}

/**
 * @brief Gắn correlation trong đúng callback đồng bộ của dispatcher, kể cả completion auth.
 * @param work Không await/Promise; callback async sau này phải quay lại dispatcher với ticket gốc.
 * @returns Kết quả callback, không bắt/đổi lỗi nghiệp vụ.
 */
export function withLoadRequest<T>(db: DatabaseSync, correlation: Correlation, work: () => T): T {
  const metric = measurements.get(db);
  if (metric === undefined) {
    return work();
  }
  const previous = metric.current;
  metric.current = correlation;
  try {
    return work();
  } finally {
    metric.current = previous;
  }
}
