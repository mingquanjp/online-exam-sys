/** @file Đóng frame Node → C và giữ thứ tự qua Writable, kể cả lúc pipe báo backpressure. */

import type { Writable } from 'node:stream';
import { bpEnvelope } from '../validation/envelope.js';
import { enumeration, ValidationError } from '../validation/schema.js';
import { channelLimits } from '../validation/strict-json.js';

const HEADER_BYTES = 4;
const BP_MAX_PAYLOAD = channelLimits('BP').bytes;
const CONTROL_LIMIT = { frames: 64, bytes: 512 * 1024 };
const ORDINARY_LIMIT = { frames: 960, bytes: 7680 * 1024 };
const OUTPUT_KINDS = ['ready', 'binding', 'close', 'stopped', 'response', 'event'] as const;
const TERMINAL_AUTH_TYPES = ['auth.login', 'auth.resume', 'auth.logout'] as const;

export interface BpOutputFrame {
  readonly kind: (typeof OUTPUT_KINDS)[number];
  readonly buffer: Buffer;
}

/**
 * @brief Mã hóa message Node→C thành length uint32 BE và JSON UTF-8.
 * @param message DTO do dispatcher dựng từ đầu ra nghiệp vụ đã kiểm tra.
 * @returns Frame mới; caller dùng cả header khi tính byte credit.
 */
export function encodeBpOutput(message: unknown): BpOutputFrame {
  const row = bpEnvelope(message);
  const kind = enumeration(row.kind, OUTPUT_KINDS, 'kind');
  if (kind === 'response' && row.terminal_auth === true) {
    // bpEnvelope đã kiểm NET response. Lỗi auth vẫn chốt request nhưng không được qua ngoại lệ epoch.
    const payload = row.payload as { ok: boolean; type: string };
    if (!payload.ok) {
      throw new ValidationError('boundary', 'TERMINAL_AUTH');
    }
    enumeration(payload.type, TERMINAL_AUTH_TYPES, 'payload.type');
  }
  const json = JSON.stringify(row);
  const length = Buffer.byteLength(json, 'utf8');
  if (length < 2 || length > BP_MAX_PAYLOAD) {
    throw new ValidationError('boundary', 'LENGTH');
  }

  const buffer = Buffer.allocUnsafe(HEADER_BYTES + length);
  buffer.writeUInt32BE(length);
  buffer.write(json, HEADER_BYTES, 'utf8');
  return { kind, buffer };
}

/** Tính cả frame Writable đang giữ vào ngân sách; write callback trả lại phần chỗ đó. */
export class BpOutputQueue {
  private readonly queued: BpOutputFrame[] = [];
  private readonly control = { frames: 0, bytes: 0 };
  private readonly ordinary = { frames: 0, bytes: 0 };
  private waitingForDrain = false;
  private stopped = false;

  /**
   * @brief Khởi tạo FIFO dùng riêng cho BP stdout, với hai ngân sách giữ buffer theo 03 §18.4.
   * @param stdout Writable mượn từ dispatcher; queue không gọi end hoặc destroy.
   * @param onFailure Báo lỗi terminal để dispatcher dừng nhận việc và dọn tiến trình.
   * @param observeBytes Callback đo peak ngay sau nhận buffer; không sửa queue/reenter/throw.
   */
  constructor(private readonly stdout: Writable, private readonly onFailure: (error: Error) => void,
    private readonly observeBytes?: (bytes: number) => void) {
    stdout.on('drain', this.onDrain);
    stdout.on('error', this.fail);
    stdout.once('close', () => {
      stdout.off('error', this.fail);
      this.fail(new Error('BP stdout closed'));
    });
  }

  /** @brief Đếm cả frame trong FIFO và frame mà Writable còn giữ. */
  get pendingFrames(): number {
    return this.control.frames + this.ordinary.frames;
  }

  /**
   * @brief Nhận frame theo FIFO. Dispatcher enqueue binding trước terminal ACK và kiểm credit thường.
   * @param frame Frame do encodeBpOutput tạo; sau accepted không sửa buffer.
   * @returns accepted đã nhận, full nếu vùng thường đầy, closed nếu output đã dừng.
   * @note Control đầy phải báo lỗi terminal. Write callback chỉ trả bộ đếm cục bộ, không trả credit end-to-end.
   */
  enqueue(frame: BpOutputFrame): 'accepted' | 'full' | 'closed' {
    if (this.stopped) {
      return 'closed';
    }
    if (!this.stdout.writable) {
      this.fail(new Error('BP stdout is not writable'));
      return 'closed';
    }
    const isOrdinary = frame.kind === 'response' || frame.kind === 'event';
    let held = this.control;
    let limit = CONTROL_LIMIT;
    if (isOrdinary) {
      held = this.ordinary;
      limit = ORDINARY_LIMIT;
    }
    if (held.frames >= limit.frames || held.bytes + frame.buffer.length > limit.bytes) {
      if (isOrdinary) {
        return 'full';
      }
      this.fail(new Error('BP control output capacity exceeded'));
      return 'closed';
    }

    held.frames++;
    held.bytes += frame.buffer.length;
    this.observeBytes?.(this.control.bytes + this.ordinary.bytes);
    this.queued.push(frame);
    this.flush();
    return 'accepted';
  }

  /**
   * @brief Dừng output và bỏ các khoản còn giữ khi dispatcher đang dọn BP.
   * @note Khi shutdown bình thường, chỉ gọi sau khi pendingFrames về 0 và trước stdout.end().
   */
  stop(): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.stdout.off('drain', this.onDrain);
    this.queued.length = 0;
    this.control.frames = 0;
    this.control.bytes = 0;
    this.ordinary.frames = 0;
    this.ordinary.bytes = 0;
  }

  /** @brief Thử gửi các frame còn chờ khi Writable đã nhả backpressure. */
  private readonly onDrain = (): void => {
    this.waitingForDrain = false;
    this.flush();
  };

  /** @brief Dọn buffer và báo lỗi đúng một lần, kể cả callback đến sau khi đóng. */
  private readonly fail = (error: Error): void => {
    if (this.stopped) {
      return;
    }
    this.stop();
    this.onFailure(error);
  };

  /** @brief Chuyển frame theo FIFO cho Writable, dừng ngay khi write trả false. */
  private flush(): void {
    while (!this.stopped && !this.waitingForDrain) {
      const frame = this.queued.shift();
      if (!frame) {
        return;
      }
      let held = this.control;
      if (frame.kind === 'response' || frame.kind === 'event') {
        held = this.ordinary;
      }
      this.waitingForDrain = !this.stdout.write(frame.buffer, (error) => {
        if (error) {
          this.fail(error);
        }
        if (this.stopped) {
          return;
        }
        // Writable còn sở hữu buffer từ lúc write đến callback, dù write đã trả true.
        held.frames--;
        held.bytes -= frame.buffer.length;
      });
    }
  }
}
