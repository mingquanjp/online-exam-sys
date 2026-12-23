/** @file Đọc frame C → Node từ pipe, kiểm envelope rồi giao lần lượt cho dispatcher. */

import type { Readable } from 'node:stream';
import { decodeEnvelope } from '../validation/envelope.js';
import { channelLimits } from '../validation/strict-json.js';
import type { JsonObject } from '../validation/schema.js';

const HEADER_BYTES = 4;
const MAX_PAYLOAD = channelLimits('BP').bytes;
const READ_BUDGET = 64 * 1024;
const FRAME_BUDGET = 16;
const INPUT_KINDS = ['init', 'opened', 'request', 'closed', 'event_credit', 'shutdown'];

/** Giữ byte chưa đủ frame giữa các lượt đọc và trả lỗi terminal cho runtime khi stream không thể dùng tiếp. */
export class BpInput {
  private readonly header = Buffer.alloc(HEADER_BYTES);
  private headerUsed = 0;
  private payload: Buffer | null = null;
  private payloadUsed = 0;
  private scheduled: NodeJS.Immediate | undefined;
  private stopped = false;

  /**
   * @brief Đọc BP từ stream mượn, giữ một frame dở và nhường event loop theo budget.
   * @param input Pipe từ C; reader không đóng descriptor của caller.
   * @param onMessage Nhận object đã validate cùng số byte frame, gồm header.
   * @param onEnd EOF sạch tại ranh giới frame; caller quyết định lifecycle.
   * @param onFailure Lỗi framing/schema/stream terminal, không mang payload bí mật.
   */
  constructor(private readonly input: Readable,
    private readonly onMessage: (message: JsonObject, bytes: number) => void,
    private readonly onEnd: () => void, private readonly onFailure: () => void) {
    input.on('readable', this.schedule);
    input.on('end', this.end);
    input.on('error', this.fail);
    input.once('close', this.close);
    this.schedule();
  }

  /** @brief Dọn reader khi caller đóng tiến trình; không free object đã bàn giao dispatcher. */
  stop(): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    clearImmediate(this.scheduled);
    this.scheduled = undefined;
    this.input.off('readable', this.schedule);
    this.input.off('end', this.end);
    // Giữ error listener đến close để lỗi stream muộn không thành uncaught exception.
    this.payload?.fill(0);
    this.payload = null;
    this.headerUsed = 0;
    this.payloadUsed = 0;
  }

  /** @brief Gộp các lần readable thành một lượt đọc, không tạo nhiều callback chờ. */
  private readonly schedule = (): void => {
    if (!this.stopped && this.scheduled === undefined) {
      this.scheduled = setImmediate(this.pump);
    }
  };

  /** @brief Chỉ đọc phần còn thiếu; kiểm length trước cấp phát và chuyển object theo FIFO. */
  private readonly pump = (): void => {
    this.scheduled = undefined;
    let bytesLeft = READ_BUDGET;
    let framesLeft = FRAME_BUDGET;
    try {
      while (!this.stopped && bytesLeft > 0 && framesLeft > 0) {
        let buffer: Buffer = this.header;
        let offset = this.headerUsed;
        if (this.payload !== null) {
          buffer = this.payload;
          offset = this.payloadUsed;
        }
        const count = Math.min(buffer.length - offset, bytesLeft, this.input.readableLength);
        if (count === 0) {
          // read(0) cho Readable phát end sau khi byte cuối đã được tiêu thụ.
          this.input.read(0);
          return;
        }
        const chunk = this.input.read(count) as Buffer | null;
        if (chunk === null) {
          return;
        }
        chunk.copy(buffer, offset);
        bytesLeft -= chunk.length;
        if (this.payload === null) {
          this.headerUsed += chunk.length;
          if (this.headerUsed === HEADER_BYTES) {
            const length = this.header.readUInt32BE(0);
            if (length < 2 || length > MAX_PAYLOAD) {
              throw new Error('BP length');
            }
            this.payload = Buffer.allocUnsafe(length);
          }
        } else {
          this.payloadUsed += chunk.length;
          if (this.payloadUsed === this.payload.length) {
            const payload = this.payload;
            try {
              const message = decodeEnvelope(payload, 'BP') as JsonObject;
              if (!INPUT_KINDS.includes(message.kind as string)) {
                throw new Error('BP direction');
              }
              // Reset trước callback: receiver sở hữu object, reader chỉ giữ frame kế tiếp.
              this.payload = null;
              this.payloadUsed = 0;
              this.headerUsed = 0;
              framesLeft--;
              this.onMessage(message, payload.length + HEADER_BYTES);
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

  /** @brief EOF giữa header/payload là lỗi, không dispatch frame thiếu. */
  private readonly end = (): void => {
    if (this.stopped) {
      return;
    }
    if (this.headerUsed !== 0 || this.payload !== null) {
      this.fail();
      return;
    }
    this.stop();
    this.onEnd();
  };

  /** @brief Báo lỗi một lần; không chuyển exception/raw bytes ra log. */
  private readonly fail = (): void => {
    if (this.stopped) {
      return;
    }
    this.stop();
    this.onFailure();
  };

  /** @brief Close thiếu end không là EOF sạch; bỏ error listener khi stream đã đóng hẳn. */
  private readonly close = (): void => {
    this.fail();
    this.input.off('error', this.fail);
  };
}
