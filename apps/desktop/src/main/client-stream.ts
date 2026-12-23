/** @file Đóng và tách frame IPC với client C; quản lý queue ghi và đọc diagnostics riêng. */

import type { Readable, Writable } from 'node:stream';
import { decodeEnvelope, READ_TYPES, WRITE_TYPES } from '../../../business/src/validation/envelope.js';
import { channelLimits, decodeJsonObject } from '../../../business/src/validation/strict-json.js';
import { exactKeys, enumeration, hexId, text, boolean, type JsonObject } from '../../../business/src/validation/schema.js';

const HEADER = 4;
const PAYLOAD_MAX = channelLimits('IPC').bytes;
export const IPC_LIMIT = { bytes: 256 * 1024, frames: 32 };
const READ_BYTES = 64 * 1024;
const READ_FRAMES = 16;

/** @brief Mã hóa IPC bằng Buffer API; kiểm cả envelope lẫn byte trước khi enqueue. */
export function encodeIpc(value: unknown): Buffer {
  const json = JSON.stringify(value);
  // Dùng lại guard byte/depth/Unicode; type annotation không thay validation runtime.
  decodeEnvelope(Buffer.from(json), 'IPC');
  const buffer = Buffer.allocUnsafe(HEADER + Buffer.byteLength(json));
  buffer.writeUInt32BE(buffer.length - HEADER);
  buffer.write(json, HEADER, 'utf8');
  return buffer;
}

/** Tách frame trên Readable và giới hạn số message đưa sang bridge trong một lượt. */
export class IpcInput {
  private readonly header = Buffer.alloc(HEADER);
  private headerUsed = 0;
  private payload: Buffer | null = null;
  private payloadUsed = 0;
  private scheduled: NodeJS.Immediate | undefined;
  private partialTimer: NodeJS.Timeout | undefined;
  private stopped = false;

  /**
   * @brief Mượn stdout child, giữ một frame dở; không sở hữu/đóng stream.
   * @param onMessage Chỉ nhận response/event đã qua guard IPC; owner kiểm schema body/correlation.
   * @param onFailure Lỗi terminal không chứa dữ liệu peer; EOF cũng kết thúc bridge.
   */
  constructor(private readonly input: Readable, private readonly onMessage: (message: JsonObject) => void,
    private readonly onFailure: () => void, private readonly onEnd: () => void = onFailure) {
    input.on('readable', this.schedule);
    input.on('end', this.end);
    input.on('error', this.fail);
    input.once('close', this.close);
    this.schedule();
  }

  /** @brief Dọn state/frame dở; giữ listener error tới close để lỗi muộn không throw. */
  stop(): void {
    this.stopped = true;
    clearImmediate(this.scheduled);
    clearTimeout(this.partialTimer);
    this.input.off('readable', this.schedule);
    this.input.off('end', this.end);
    this.payload?.fill(0);
    this.payload = null;
    this.headerUsed = 0;
    this.payloadUsed = 0;
  }

  /** @brief Mỗi lúc chỉ lên lịch một lượt đọc, nhường event loop sau budget. */
  private readonly schedule = (): void => {
    if (!this.stopped && this.scheduled === undefined) {
      this.scheduled = setImmediate(this.pump);
    }
  };

  /** @brief Kiểm length trước cấp phát; chỉ đọc phần frame còn thiếu thay append chunk vô hạn. */
  private readonly pump = (): void => {
    this.scheduled = undefined;
    let bytes = READ_BYTES;
    let frames = READ_FRAMES;
    try {
      while (!this.stopped && bytes > 0 && frames > 0) {
        let buffer: Buffer = this.header;
        let used = this.headerUsed;
        if (this.payload !== null) {
          buffer = this.payload;
          used = this.payloadUsed;
        }
        const count = Math.min(buffer.length - used, bytes, this.input.readableLength);
        if (count === 0) {
          this.input.read(0);
          return;
        }
        const chunk = this.input.read(count) as Buffer | null;
        if (chunk === null) {
          return;
        }
        if (this.headerUsed === 0 && this.payload === null) {
          this.partialTimer = setTimeout(this.fail, 10000);
        }
        chunk.copy(buffer, used);
        bytes -= chunk.length;
        if (this.payload === null) {
          this.headerUsed += chunk.length;
          if (this.headerUsed === HEADER) {
            const length = this.header.readUInt32BE();
            if (length < 2 || length > PAYLOAD_MAX) {
              throw new Error('IPC length');
            }
            this.payload = Buffer.allocUnsafe(length);
          }
        } else {
          this.payloadUsed += chunk.length;
          if (this.payloadUsed === this.payload.length) {
            const payload = this.payload;
            this.payload = null;
            this.payloadUsed = 0;
            this.headerUsed = 0;
            clearTimeout(this.partialTimer);
            try {
              const row = decodeEnvelope(payload, 'IPC') as JsonObject;
              if (row.kind !== 'response' && row.kind !== 'event') {
                throw new Error('IPC direction');
              }
              frames--;
              this.onMessage(row);
            } finally {
              payload.fill(0);
            }
          }
        }
      }
      if (this.input.readableLength > 0) {
        this.schedule();
      } else {
        this.input.read(0);
      }
    } catch {
      this.fail();
    }
  };

  /** @brief Báo lỗi một lần; không thử bỏ log/byte sai để nối lại stream. */
  private readonly fail = (): void => {
    if (!this.stopped) {
      this.stop();
      this.onFailure();
    }
  };

  /** @brief EOF đúng ranh giới có policy lifecycle riêng; EOF dở luôn là lỗi protocol. */
  private readonly end = (): void => {
    if (this.stopped) {
      return;
    }
    if (this.headerUsed !== 0 || this.payload !== null) {
      this.fail();
    } else {
      this.stop();
      this.onEnd();
    }
  };

  /** @brief Stream đóng trước EOF vẫn là lỗi; bỏ listener khi không còn error muộn. */
  private readonly close = (): void => {
    this.fail();
    this.input.off('error', this.fail);
  };
}

interface OutputItem { buffer: Buffer; onForwarded: () => void }

/** Giữ buffer ghi cho đến callback của Writable, tiếp tục khi pipe phát drain. */
export class IpcOutput {
  private readonly queue: OutputItem[] = [];
  private bytes = 0;
  private frames = 0;
  private active = false;
  private waitingDrain = false;
  private stopped = false;
  private scheduled: NodeJS.Immediate | undefined;

  /** @brief Mượn stdin child; tính cap cả buffer đã đưa Writable nhưng chưa có write callback. */
  constructor(private readonly output: Writable, private readonly onFailure: () => void) {
    output.on('drain', this.drain);
    output.on('error', this.fail);
    output.once('close', () => {
      this.fail();
      output.off('error', this.fail);
    });
  }

  /**
   * @brief Nhận ownership buffer khi true; false thì caller phải dọn buffer.
   * @param onForwarded Gọi ngay trước write: từ mốc này mất kết quả chỉ kết luận UNKNOWN.
   */
  enqueue(buffer: Buffer, onForwarded: () => void): boolean {
    if (this.stopped || !this.output.writable ||
        this.frames >= IPC_LIMIT.frames || this.bytes + buffer.length > IPC_LIMIT.bytes) {
      return false;
    }
    this.queue.push({ buffer, onForwarded });
    this.bytes += buffer.length;
    this.frames++;
    this.schedule();
    return true;
  }

  /** @brief Snapshot counter dùng kiểm cap, không xuất nội dung queued frame. */
  get held(): { bytes: number; frames: number } {
    return { bytes: this.bytes, frames: this.frames };
  }

  /** @brief Dừng queue và wipe buffer chưa gửi; buffer của Writable chỉ wipe khi callback trả lại. */
  stop(): void {
    this.stopped = true;
    clearImmediate(this.scheduled);
    this.output.off('drain', this.drain);
    for (const item of this.queue) {
      this.bytes -= item.buffer.length;
      this.frames--;
      item.buffer.fill(0);
    }
    this.queue.length = 0;
  }

  /** @brief Gộp lịch flush để callback đồng bộ cũng không đệ quy hoặc vượt drain. */
  private schedule(): void {
    if (!this.stopped && this.scheduled === undefined) {
      this.scheduled = setImmediate(this.flush);
    }
  }

  /** @brief Drain chỉ cho phép tiếp tục ghi; không chứng minh child/server đã xử lý request. */
  private readonly drain = (): void => {
    this.waitingDrain = false;
    this.schedule();
  };

  /** @brief Chỉ một write đang bay; buffer còn tính cap tới callback, kể cả write trả true. */
  private readonly flush = (): void => {
    this.scheduled = undefined;
    if (this.stopped || this.active || this.waitingDrain || this.queue.length === 0) {
      return;
    }
    const item = this.queue.shift()!;
    this.active = true;
    item.onForwarded();
    const complete = (error?: Error | null): void => {
      this.active = false;
      this.bytes -= item.buffer.length;
      this.frames--;
      item.buffer.fill(0);
      if (error) {
        this.fail();
      } else {
        this.schedule();
      }
    };
    try {
      this.waitingDrain = !this.output.write(item.buffer, complete);
    } catch {
      complete(new Error('IPC write'));
    }
  };

  /** @brief Lỗi pipe terminal chỉ báo một lần, không log frame/password. */
  private readonly fail = (): void => {
    if (!this.stopped) {
      this.stop();
      this.onFailure();
    }
  };
}

/**
 * @brief Chỉ nhận diagnostic ClientC có schema metadata, bỏ raw stderr và mọi trường ngoài allowlist.
 * @param bytes Một dòng tối đa 511 byte, không giữ payload sau khi kiểm.
 * @returns JSONL đã kiểm hoặc null; lỗi diagnostic không làm hỏng IPC.
 */
export function clientDiagnostic(bytes: Uint8Array): string | null {
  try {
    const row = exactKeys(decodeJsonObject(bytes, { bytes: 511, depth: 4 }),
      ['timestamp', 'source', 'event', 'socket_generation', 'severity'],
      ['type', 'request_id', 'operation_id', 'ok', 'error_code', 'reason']);
    enumeration(row.source, ['ClientC'], 'source');
    enumeration(row.event, ['request_queued', 'response_received', 'connection_changed', 'auth_changed'], 'event');
    enumeration(row.severity, ['INFO', 'WARN', 'ERROR'], 'severity');
    const stamp = text(row.timestamp, 'timestamp', 24, 24);
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(stamp) ||
        !/^(0|[1-9][0-9]{0,19})$/.test(text(row.socket_generation, 'socket_generation', 1, 20))) {
      return null;
    }
    if (Object.hasOwn(row, 'type')) {
      enumeration(row.type, [...READ_TYPES, ...WRITE_TYPES, 'auth.resume', 'sys.hello', 'sys.ping', 'unknown'], 'type');
    }
    for (const field of ['request_id', 'operation_id']) {
      if (Object.hasOwn(row, field)) {
        hexId(row[field], field);
      }
    }
    if (Object.hasOwn(row, 'ok')) {
      boolean(row.ok, 'ok');
    }
    if (Object.hasOwn(row, 'error_code') &&
        !/^[A-Z][A-Z0-9_]{0,63}$/.test(text(row.error_code, 'error_code', 1, 64))) {
      return null;
    }
    if (Object.hasOwn(row, 'reason')) {
      enumeration(row.reason, ['START', 'RETRY', 'CONNECTED', 'SERVER_CHANGED', 'NETWORK_ERROR',
        'STOPPED', 'TIMEOUT', 'PROCESS_START', 'LOGIN', 'LOGOUT', 'RESUME', 'EXPIRED', 'REPLACED'], 'reason');
    }
    return JSON.stringify(row);
  } catch {
    return null;
  }
}

/**
 * @brief Tiêu thụ stderr theo budget; chỉ chuyển dòng metadata ClientC đã kiểm, bỏ raw/oversize.
 * @param input Stream stderr borrowed của child, không đóng/destroy từ reader.
 * @param onDiagnostic Sink tùy chọn chỉ nhận JSON đã kiểm; lỗi sink bị bỏ, không ảnh hưởng IPC.
 * @returns Hàm dừng reader; caller sở hữu descriptor và vòng đời child.
 */
export function drainDiagnostics(input: Readable, onDiagnostic?: (line: string) => void): () => void {
  const line = Buffer.alloc(512);
  let used = 0;
  let discard = false;
  let scheduled: NodeJS.Immediate | undefined;
  let stopped = false;
  /** @brief Đọc tối đa 64 KiB rồi nhường lượt; không nối chuỗi/chờ newline. */
  const pump = (): void => {
    scheduled = undefined;
    let budget = READ_BYTES;
    while (!stopped && input.readableLength > 0 && budget > 0) {
      const chunk = input.read(Math.min(input.readableLength, budget)) as Buffer | null;
      if (chunk === null) {
        break;
      }
      budget -= chunk.length;
      if (onDiagnostic) {
        for (const byte of chunk) {
          if (byte === 10) {
            if (!discard && used > 0) {
              const safe = clientDiagnostic(line.subarray(0, used));
              if (safe !== null) {
                try {
                  onDiagnostic(safe);
                } catch {
                  // Lỗi sink diagnostic không được làm hỏng cầu nối ứng dụng.
                }
              }
            }
            used = 0;
            discard = false;
          } else if (!discard && used < 511) {
            line[used++] = byte;
          } else {
            used = 0;
            discard = true;
          }
        }
      }
    }
    if (!stopped && input.readableLength > 0) {
      scheduled = setImmediate(pump);
    } else {
      input.read(0);
    }
  };
  /** @brief Không tạo nhiều callback khi stderr liên tục readable. */
  const schedule = (): void => {
    if (!stopped && scheduled === undefined) {
      scheduled = setImmediate(pump);
    }
  };
  /** @brief Bỏ listener readable; listener error cố ý giữ tới close. */
  const stop = (): void => {
    stopped = true;
    clearImmediate(scheduled);
    input.off('readable', schedule);
  };
  input.on('readable', schedule);
  input.on('error', stop);
  input.once('close', () => {
    stop();
    input.off('error', stop);
  });
  schedule();
  return stop;
}
