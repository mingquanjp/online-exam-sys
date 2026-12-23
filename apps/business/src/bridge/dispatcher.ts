/** @file Điều phối message BP, completion xác thực và deadline theo từng lượt event loop. */

import { loadMetric, loadPeak, withLoadRequest } from './load-metrics.js';
import type { DatabaseSync } from 'node:sqlite';
import { DeadlineTimers } from '../domain/deadline-timers.js';
import { READ_TYPES, WRITE_TYPES, type RequestDto } from '../validation/envelope.js';
import { ValidationError, type JsonObject } from '../validation/schema.js';
import { BpOutputQueue, encodeBpOutput } from './bp-output.js';

const NORMAL_LIMIT = { frames: 960, bytes: 7680 * 1024 };
const CONTROL_LIMIT = { frames: 64, bytes: 512 * 1024 };
const RESPONSE_BYTES = 69636;
const MAX_PENDING = Math.floor(NORMAL_LIMIT.bytes / RESPONSE_BYTES);
const SUPPORTED_TYPES = new Set<string>([...READ_TYPES, ...WRITE_TYPES, 'auth.resume']);

export interface ConnectionContext {
  readonly connection_id: string;
  readonly generation: number;
  readonly peer_ip: string;
  closed: boolean;
  user_id: string | null;
  binding_epoch: string | null;
}

export interface PendingRequest {
  readonly context: ConnectionContext;
  readonly request: RequestDto;
  readonly authority_epoch: string | null;
}

export interface RequestReply {
  ok: boolean;
  effect: 'NONE' | 'APPLIED' | 'UNKNOWN';
  replayed: boolean;
  body: JsonObject | null;
  error: JsonObject | null;
}

interface HeldRequest extends PendingRequest {
  bytes: number;
  completionQueued: boolean;
}

interface DispatcherHooks {
  request?: (pending: PendingRequest, dispatcher: BusinessDispatcher) => void;
  closed?: (context: ConnectionContext) => void;
  shutdown?: () => void;
  // Auth nối counts.running/waiting của PasswordQueue: hủy logic chưa giải phóng scrypt đang chạy.
  backgroundIdle?: () => boolean;
  maintenance?: () => void;
  failure: () => void;
}

type Work = { message: JsonObject; bytes: number } | { pending: HeldRequest; complete: () => void };

/** @brief Dựng lỗi tương quan an toàn; không đưa exception/SQL/password vào response. */
export function requestError(code: string): RequestReply {
  return { ok: false, effect: 'NONE', replayed: false, body: null,
    error: { code, message: 'Không thể thực hiện yêu cầu.', retry_after_ms: null, details: {} } };
}

/** Sở hữu context kết nối, FIFO công việc và các request còn chờ completion. */
export class BusinessDispatcher {
  readonly timers: DeadlineTimers;
  private readonly contexts = new Map<string, ConnectionContext>();
  private readonly pending = new Map<string, HeldRequest>();
  private readonly queue: Work[] = [];
  private readonly normal = { frames: 0, bytes: 0 };
  private readonly control = { frames: 0, bytes: 0 };
  private readonly eventCredit = { frames: 0, bytes: 0 };
  private scheduled: NodeJS.Immediate | undefined;
  private executing = false;
  private stopped = false;
  private accepting = true;
  private stopping = false;

  /**
   * @brief Điều phối một kết nối SQLite và output mượn; không sở hữu close DB/stream.
   * @param db Kết nối đã migrate/K07, mọi handler và completion dùng chung.
   * @param output Queue Node→C có cap, transaction phải kết thúc trước enqueue.
   * @param maxConnections Cap context từ V03, không đọc metadata user từ NET.
   * @param hooks Điểm nối handler; callback hash chỉ gọi postCompletion, không sửa DB trực tiếp.
   */
  constructor(readonly db: DatabaseSync, private readonly output: BpOutputQueue,
    private readonly maxConnections: number, private readonly hooks: DispatcherHooks) {
    this.timers = new DeadlineTimers(db, this.schedule);
  }

  /** @brief Snapshot hạch toán input; không nhầm với credit C trả sau route TCP. */
  get counts(): { normal: number; normalBytes: number; control: number; controlBytes: number; pending: number } {
    return { normal: this.normal.frames, normalBytes: this.normal.bytes,
      control: this.control.frames, controlBytes: this.control.bytes, pending: this.pending.size };
  }

  /** @brief Shutdown đã đi qua FIFO và mọi request/callback đã kết thúc. */
  get idle(): boolean {
    return this.stopping && this.queue.length === 0 && this.pending.size === 0 && !this.executing &&
      (this.hooks.backgroundIdle?.() ?? true);
  }

  /**
   * @brief Nhận BP đã validate theo FIFO; giữ charge tới xử lý/hết giữ request.
   * @param message Object từ BpInput, không sửa sau bàn giao.
   * @param bytes Kích thước frame raw gồm header, không đo lại JSON đã normalize.
   */
  accept(message: JsonObject, bytes: number): void {
    if (this.stopped || !this.accepting || message.kind === 'init') {
      throw new Error('Unexpected BP lifecycle');
    }
    let held = this.control;
    let limit = CONTROL_LIMIT;
    if (message.kind === 'request') {
      held = this.normal;
      limit = NORMAL_LIMIT;
    }
    if (held.frames >= limit.frames || held.bytes + bytes > limit.bytes) {
      throw new Error('BP input capacity');
    }
    held.frames++;
    held.bytes += bytes;
    loadPeak(this.db, 'node_input_bytes', this.normal.bytes + this.control.bytes);
    this.queue.push({ message, bytes });
    if (message.kind === 'shutdown') {
      this.accepting = false;
    }
    this.schedule();
  }

  /** @brief EOF dừng nhận mới nhưng vẫn xử lý phần FIFO đã nhận; không giả gửi stopped. */
  endInput(): void {
    this.accepting = false;
    this.queue.push({ message: { bridge_v: 1, kind: 'input_end' }, bytes: 0 });
    this.schedule();
  }

  /**
   * @brief Hash completion quay về cùng dispatcher, tối đa một callback chờ/request.
   * @returns false nếu ticket đã kết thúc hoặc bridge dừng; callback muộn chỉ được cleanup bên provider.
   */
  postCompletion(pending: PendingRequest, complete: () => void): boolean {
    const held = this.findPending(pending);
    if (this.stopped || held === undefined || held.completionQueued) {
      return false;
    }
    held.completionQueued = true;
    this.queue.push({ pending: held, complete });
    this.schedule();
    return true;
  }

  /**
   * @brief Kết thúc request đúng một lần, dựng correlation từ ticket gốc sau transaction.
   * @param pending Ticket do dispatcher cấp; không nhận target/request ID mới từ handler.
   * @param reply DTO sau commit hoặc lỗi đã xác định; encoder kiểm lại wire.
   * @param authorityEpoch Epoch do auth/domain hiện hành quyết định, không lấy từ NET body.
   * @param terminalAuth Chỉ auth thành công mới dùng ngoại lệ đã chốt trong encoder.
   */
  complete(pending: PendingRequest, reply: RequestReply,
    authorityEpoch: string | null = pending.authority_epoch, terminalAuth = false): void {
    const held = this.findPending(pending);
    if (held === undefined) {
      return;
    }
    if (!this.executing || this.db.isTransaction) {
      throw new Error('Response requires dispatcher and completed transaction');
    }
    const { context, request } = held;
    const frame = encodeBpOutput({ bridge_v: 1, kind: 'response',
      connection_id: context.connection_id, generation: context.generation,
      authority_epoch: authorityEpoch, terminal_auth: terminalAuth,
      payload: { v: 1, kind: 'response', request_id: request.request_id, type: request.type,
        operation_id: request.operation_id, ok: reply.ok, effect: reply.effect,
        replayed: reply.replayed, body: reply.body, error: reply.error } });
    if (this.output.enqueue(frame) !== 'accepted') {
      throw new Error('Reserved response output unavailable');
    }
    withLoadRequest(this.db, { connection_id: context.connection_id, generation: context.generation,
      request_id: request.request_id }, () => loadMetric(this.db, 'node_response'));
    this.pending.delete(this.key(pending));
    this.normal.frames--;
    this.normal.bytes -= held.bytes;
  }

  /** @brief Auth xuất mirror sau thay quyền, trước terminal ACK; không đổi wire hoặc credit response. */
  publishBinding(context: ConnectionContext): void {
    this.publishControl(context, { kind: 'binding', user_id: context.user_id,
      binding_epoch: context.binding_epoch, authenticated: context.user_id !== null });
  }

  /** @brief Node yêu cầu đóng đúng target; C vẫn sở hữu socket và phát closed theo FIFO. */
  closeConnection(context: ConnectionContext, reason: string): void {
    this.publishControl(context, { kind: 'close', reason });
  }

  /** @brief Timer phiên chỉ đánh thức; mọi thay đổi authority vẫn chạy trong dispatcher. */
  wake(): void {
    this.schedule();
  }

  /** @brief Control auth cần cùng lượt dispatcher, ngoài transaction và đúng context còn sống. */
  private publishControl(context: ConnectionContext, fields: JsonObject): void {
    if (!this.executing || this.db.isTransaction) {
      throw new Error('Control requires dispatcher and completed transaction');
    }
    if (context.closed || this.contexts.get(context.connection_id) !== context) {
      return;
    }
    const frame = encodeBpOutput({ bridge_v: 1, ...fields,
      connection_id: context.connection_id, generation: context.generation });
    if (this.output.enqueue(frame) !== 'accepted') {
      throw new Error('Control output unavailable');
    }
  }

  /**
   * @brief Nhận event của domain đã kiểm quyền khi đủ cả slot và byte credit từ C.
   * @param context Binding hiện hành do server quản lý; không tự chọn target từ body.
   * @param type Loại event BP đã có, C sẽ thêm event_seq NET.
   * @param body DTO đã lọc của owner nghiệp vụ, không chứa key/điểm chưa công bố.
   * @returns false nếu target cũ, đang shutdown hoặc thiếu credit/cap; caller sync/coalesce theo nghiệp vụ.
   */
  sendEvent(context: ConnectionContext, type: 'room.changed' | 'attempt.changed', body: JsonObject): boolean {
    if (!this.executing || this.db.isTransaction) {
      throw new Error('Event requires dispatcher and completed transaction');
    }
    if (this.stopping || context.closed || context.binding_epoch === null ||
        this.contexts.get(context.connection_id) !== context) {
      return false;
    }
    const frame = encodeBpOutput({ bridge_v: 1, kind: 'event', connection_id: context.connection_id,
      generation: context.generation, authority_epoch: context.binding_epoch, type, body });
    if (this.eventCredit.frames === 0 || this.eventCredit.bytes < frame.buffer.length) {
      return false;
    }
    const result = this.output.enqueue(frame);
    if (result === 'closed') {
      throw new Error('BP output unavailable');
    }
    if (result === 'full') {
      return false;
    }
    this.eventCredit.frames--;
    this.eventCredit.bytes -= frame.buffer.length;
    return true;
  }

  /** @brief Dọn dispatcher khi runtime đóng DB; callback muộn không được chạy nghiệp vụ. */
  stop(): void {
    this.stopped = true;
    this.accepting = false;
    clearImmediate(this.scheduled);
    this.scheduled = undefined;
    this.timers.stop();
    this.queue.length = 0;
    this.pending.clear();
    this.contexts.clear();
    this.normal.frames = 0;
    this.normal.bytes = 0;
    this.control.frames = 0;
    this.control.bytes = 0;
  }

  /** @brief Khóa nội bộ giữ đúng generation/request, không chuyển ID qua Number. */
  private key(pending: PendingRequest): string {
    return `${pending.context.connection_id}:${pending.context.generation}:${pending.request.request_id}`;
  }

  /** @brief So identity ticket, tránh callback cũ kết thúc nhầm request cùng khóa. */
  private findPending(pending: PendingRequest): HeldRequest | undefined {
    const held = this.pending.get(this.key(pending));
    if (held === pending) {
      return held;
    }
    return undefined;
  }

  /** @brief Một công việc/lượt setImmediate, không Promise chain giữ event loop liên tục. */
  private readonly schedule = (): void => {
    if (!this.stopped && this.scheduled === undefined) {
      this.scheduled = setImmediate(this.run);
    }
  };

  /** @brief Chạy timer trước command và trước yield, không cho handler để transaction mở. */
  private readonly run = (): void => {
    this.scheduled = undefined;
    this.executing = true;
    try {
      // Bước 1: Xử lý hạn đã tới trước khi lấy công việc kế tiếp từ FIFO.
      this.timers.runDue();
      const work = this.queue.shift();
      // Bước 2: Chạy một message BP hoặc completion còn khớp với request giữ chỗ.
      if (work !== undefined) {
        if ('message' in work) {
          try {
            this.dispatch(work.message, work.bytes);
          } finally {
            if (work.message.kind !== 'request' && work.bytes !== 0) {
              this.control.frames--;
              this.control.bytes -= work.bytes;
            }
          }
        } else if (this.findPending(work.pending) !== undefined) {
          work.pending.completionQueued = false;
          if (work.pending.context.closed || this.stopping) {
            this.complete(work.pending, requestError('INTERNAL_ERROR'));
          } else {
            const result: unknown = withLoadRequest(this.db, {
              connection_id: work.pending.context.connection_id, generation: work.pending.context.generation,
              request_id: work.pending.request.request_id,
            }, work.complete);
            if (result !== undefined) {
              throw new Error('Completion must be synchronous');
            }
          }
        }
      }
      // Bước 3: Kiểm transaction đã đóng trước khi nhường event loop.
      if (this.db.isTransaction) {
        throw new Error('Handler left transaction open');
      }
      this.timers.runDue();
      if (!this.stopping) {
        this.hooks.maintenance?.();
      }
    } catch {
      this.stop();
      this.hooks.failure();
    } finally {
      this.executing = false;
    }
    if (!this.stopped && this.queue.length > 0) {
      this.schedule();
    }
  };

  /** @brief Xử lý lifecycle/credit và chuyển request cho owner nghiệp vụ. */
  private dispatch(message: JsonObject, bytes: number): void {
    const kind = message.kind;
    if (kind === 'shutdown' || kind === 'input_end') {
      this.stopping = true;
      this.timers.stop();
      this.hooks.shutdown?.();
      return;
    }
    if (kind === 'event_credit') {
      this.eventCredit.frames += message.frames as number;
      this.eventCredit.bytes += message.bytes as number;
      if (this.eventCredit.frames > 16 || this.eventCredit.bytes > NORMAL_LIMIT.bytes) {
        throw new Error('BP event credit overflow');
      }
      return;
    }
    const connectionId = message.connection_id as string;
    const generation = message.generation as number;
    if (kind === 'opened') {
      if (this.contexts.has(connectionId) || this.contexts.size >= this.maxConnections) {
        throw new Error('BP connection context');
      }
      this.contexts.set(connectionId, { connection_id: connectionId, generation,
        peer_ip: message.peer_ip as string, closed: false, user_id: null, binding_epoch: null });
      return;
    }
    const context = this.contexts.get(connectionId);
    if (context === undefined || context.generation !== generation || context.closed) {
      throw new Error('BP target context');
    }
    if (kind === 'closed') {
      context.closed = true;
      this.contexts.delete(connectionId);
      this.hooks.closed?.(context);
      return;
    }
    if (kind !== 'request') {
      throw new Error('BP input kind');
    }
    const request = message.payload as unknown as RequestDto;
    const pending: HeldRequest = { context, request, authority_epoch: context.binding_epoch,
      bytes, completionQueued: false };
    const count = [...this.pending.values()].filter((item) => item.context === context).length;
    if (count >= 8 || this.pending.size >= MAX_PENDING || this.pending.has(this.key(pending))) {
      throw new Error('BP request capacity or duplicate');
    }
    this.pending.set(this.key(pending), pending);
    try {
      if (this.hooks.request !== undefined) {
        const result: unknown = withLoadRequest(this.db, {
          connection_id: context.connection_id, generation: context.generation, request_id: request.request_id,
        }, () => {
          loadMetric(this.db, 'node_dispatch');
          return this.hooks.request!(pending, this);
        });
        if (result !== undefined) {
          throw new Error('Handler must be synchronous');
        }
      } else if (SUPPORTED_TYPES.has(request.type)) {
        // Nếu runtime chưa gắn handler cho lệnh đã biết, trả lỗi nội bộ để caller biết lệnh chưa chạy.
        this.complete(pending, requestError('INTERNAL_ERROR'));
      } else {
        this.complete(pending, requestError('INVALID_ARGUMENT'));
      }
    } catch (error) {
      if (error instanceof ValidationError && error.layer === 'body' && !this.db.isTransaction) {
        this.complete(pending, requestError('INVALID_ARGUMENT'));
      } else {
        throw error;
      }
    }
  }
}
