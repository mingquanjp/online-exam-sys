/** @file Đưa log JSONL đã kiểm metadata ra stderr qua queue hữu hạn, độc lập với dữ liệu BP. */

import type { Writable } from 'node:stream';
import { LOAD_STAGES, type LoadStage } from './load-metrics.js';
import { enumeration, exactKeys, hexId, id, integer } from '../validation/schema.js';

export const LOG_LINE_BYTES = 1024;
export const LOG_QUEUE_BYTES = 1024 * 1024;
const LOG_SLOTS = LOG_QUEUE_BYTES / LOG_LINE_BYTES;
const EVENTS = ['transport_opened', 'transport_closed', 'request_finished', 'queue_pressure',
  'business_error', 'process_started', 'process_stopped', 'load_metric'] as const;
const SEVERITIES = ['INFO', 'WARN', 'ERROR'] as const;

export interface LogMetadata {
  connection_id?: string;
  generation?: number;
  request_id?: string;
  operation_id?: string;
  queue_bytes?: number;
  run_id?: string;
  stage?: LoadStage;
  mono_us?: number;
  value?: number;
}

/**
 * @brief Dựng JSONL metadata theo allowlist chung với C, không nhận message/body/Error.
 * @param severity Mức cố định, không dùng chuỗi lỗi hoặc dữ liệu request.
 * @param event Mã sự kiện cố định của module.
 * @param metadata IDs đã có từ context của dispatcher, không lấy nguyên DTO request.
 * @returns Buffer mới, tính cả newline trong cap 1 KiB; ném lỗi schema an toàn nếu input sai.
 */
export function encodeLog(severity: (typeof SEVERITIES)[number], event: (typeof EVENTS)[number], metadata: LogMetadata = {}): Buffer {
  const row = exactKeys(metadata, [], ['connection_id', 'generation', 'request_id', 'operation_id', 'queue_bytes',
    'run_id', 'stage', 'mono_us', 'value']);
  const output: Record<string, unknown> = {
    timestamp: new Date().toISOString(), severity: enumeration(severity, SEVERITIES, 'severity'),
    source: 'Node', event: enumeration(event, EVENTS, 'event'),
  };
  if (Object.hasOwn(row, 'connection_id') || Object.hasOwn(row, 'generation')) {
    output.connection_id = id(row.connection_id, 'connection_id');
    output.generation = integer(row.generation, 1, 0xffff_ffff, 'generation');
  }
  for (const field of ['request_id', 'operation_id']) {
    if (Object.hasOwn(row, field)) {
      output[field] = hexId(row[field], field);
    }
  }
  if (Object.hasOwn(row, 'queue_bytes')) {
    output.queue_bytes = integer(row.queue_bytes, 0, 8 * 1024 * 1024, 'queue_bytes');
  }
  if (event === 'load_metric') {
    output.run_id = hexId(row.run_id, 'run_id');
    output.stage = enumeration(row.stage, LOAD_STAGES, 'stage');
    output.mono_us = integer(row.mono_us, 0, Number.MAX_SAFE_INTEGER, 'mono_us');
    output.value = integer(row.value, 0, Number.MAX_SAFE_INTEGER, 'value');
  } else if (['run_id', 'stage', 'mono_us', 'value'].some((field) => Object.hasOwn(row, field))) {
    throw new Error('Measurement fields require load_metric');
  }
  const buffer = Buffer.from(`${JSON.stringify(output)}\n`, 'utf8');
  if (buffer.length > LOG_LINE_BYTES) {
    throw new Error('Log line exceeds limit');
  }
  return buffer;
}

export class LogQueue {
  private readonly queued: Buffer[] = [];
  private active = false;
  private waitingForDrain = false;
  private stopped = false;
  private held = 0;
  private records = 0;
  private dropped = 0;
  private errors = 0;

  /**
   * @brief Mượn stderr pipe riêng; không end/destroy stream, không chạm BP stdout.
   * @note Tối đa 1 MiB và 1024 record riêng tại Node, tính cả buffer đang write.
   * Không dùng file/TTY đồng bộ làm destination trong serve; C worker sở hữu file.
   */
  constructor(private readonly stderr: Writable) {
    stderr.on('drain', this.onDrain);
    stderr.on('error', this.onFailure);
    stderr.once('close', this.onClose);
  }

  /** @brief Snapshot counter hữu hạn, không log đệ quy khi sink lỗi. */
  get stats(): { held_bytes: number; held_records: number; dropped_log: number; sink_errors: number } {
    return { held_bytes: this.held, held_records: this.records, dropped_log: this.dropped, sink_errors: this.errors };
  }

  /**
   * @brief Lọc metadata và enqueue; lỗi schema/queue/sink chỉ tăng dropped_log.
   * @returns true nếu nhận vào queue, không hứa đã ghi pipe/file hoặc commit DB.
   */
  emit(severity: Parameters<typeof encodeLog>[0], event: Parameters<typeof encodeLog>[1], metadata: LogMetadata = {}): boolean {
    if (this.stopped) {
      this.dropped++;
      return false;
    }
    let buffer: Buffer;
    try {
      buffer = encodeLog(severity, event, metadata);
    } catch {
      this.dropped++;
      return false;
    }
    if (this.records >= LOG_SLOTS || this.held + buffer.length > LOG_QUEUE_BYTES) {
      this.dropped++;
      return false;
    }
    this.queued.push(buffer);
    this.held += buffer.length;
    this.records++;
    this.flush();
    return true;
  }

  /**
   * @brief Dừng nhận log, bỏ FIFO; buffer đang thuộc Writable vẫn tính tới callback.
   * @note Shutdown sạch: caller chờ held_records=0 rồi stop trước khi end stderr.
   */
  stop(): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.stderr.off('drain', this.onDrain);
    for (const buffer of this.queued) {
      this.held -= buffer.length;
      this.records--;
      this.dropped++;
    }
    this.queued.length = 0;
  }

  /** @brief Pipe đã nhả backpressure; tiếp tục FIFO mà không tạo vòng retry. */
  private readonly onDrain = (): void => {
    this.waitingForDrain = false;
    this.flush();
  };

  /** @brief Ghi lỗi sink đúng một lần; giữ listener error tới close để không throw ngoài ý muốn. */
  private readonly onFailure = (): void => {
    if (!this.stopped) {
      this.errors++;
      this.stop();
    }
  };

  /** @brief Close là lỗi nếu chưa stop; caller vẫn sở hữu vòng đời stream. */
  private readonly onClose = (): void => {
    this.onFailure();
    this.stderr.off('error', this.onFailure);
  };

  /** @brief Chỉ một write đang bay; callback trả bộ đếm, drain cho phép write kế tiếp. */
  private flush(): void {
    if (this.stopped || this.active || this.waitingForDrain || this.queued.length === 0) {
      return;
    }
    if (!this.stderr.writable) {
      this.onFailure();
      return;
    }
    const buffer = this.queued.shift()!;
    this.active = true;
    let completed = false;
    const complete = (error?: Error | null): void => {
      if (completed) {
        return;
      }
      completed = true;
      this.active = false;
      this.held -= buffer.length;
      this.records--;
      if (error) {
        this.dropped++;
        this.onFailure();
      }
      this.flush();
    };
    try {
      this.waitingForDrain = !this.stderr.write(buffer, complete);
    } catch {
      complete(new Error('Log pipe write failed'));
    }
  }
}
