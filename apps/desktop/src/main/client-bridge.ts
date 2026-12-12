import { ROOM_READS, ROOM_WRITES } from './room-dto.js';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import type { ClientConfig } from '../../../business/src/config/config.js';
import { exactKeys, enumeration, integer, text, id } from '../../../business/src/validation/schema.js';
import type { ClientStatus, ExamReceipt, PendingOperation, Reply } from '../shared/desktop-api.js';
import { COMMANDS, AUTH_STATES, TRANSPORTS, commandBody, publicUser, publicReply, type Command } from './client-dto.js';
import { IpcInput, IpcOutput, encodeIpc, drainDiagnostics } from './client-stream.js';

interface Pending {
  item: PendingOperation;
  userId: string | null;
  epoch: number;
  forwarded: boolean;
  resolve: ((reply: Reply) => void) | null;
  timer: NodeJS.Timeout;
  receiptFor?: Pending;
}

export interface BridgeOptions {
  executable: string;
  args: string[];
  config: ClientConfig;
  onChanged: (kind: 'status' | 'pending') => void;
  onDomainEvent?: (type: 'room.changed' | 'attempt.changed', body: Record<string, unknown>) => void;
}

/** @brief Dựng lỗi local không mang exception, password hoặc payload peer. */
export function localFailure(request: Pick<Reply, 'request_id' | 'operation_id' | 'type'>,
  code: string, effect: 'NONE' | 'UNKNOWN' = 'NONE'): Reply {
  return { request_id: request.request_id, operation_id: request.operation_id, type: request.type,
    ok: false, effect, replayed: false, body: null,
    error: { code, message: 'Chưa xác nhận kết quả. Kiểm tra kết nối và đồng bộ lại trạng thái.',
      retry_after_ms: null, details: {} } };
}

export class ClientBridge {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly input: IpcInput;
  private readonly output: IpcOutput;
  private readonly stopDiagnostics: () => void;
  private readonly pending = new Map<string, Pending>();
  private readonly readyTimer: NodeJS.Timeout;
  private eventSeq = 0n;
  private epoch = 0;
  private closing = false;
  private logoutRequested = false;
  private failed = false;
  private exited = false;
  private shutdownPromise: Promise<boolean> | undefined;
  private state: ClientStatus = { bridge: 'STARTING', transport: 'DISCONNECTED',
    auth: 'UNAUTHENTICATED', user: null, server_instance_id: null };

  /**
   * @brief Sở hữu đúng một child và hai codec IPC; không mở TCP hoặc giữ token.
   * @param options Đường binary/argv đã chọn ở main, không nhận từ renderer.
   * @note Registry chỉ giữ metadata; buffer password được wipe khi write callback trả ownership.
   */
  constructor(private readonly options: BridgeOptions) {
    this.child = spawn(options.executable, options.args, { shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
    this.output = new IpcOutput(this.child.stdin, () => {
      // Khi đang quit, child có thể đóng đầu đọc trước khi stdout được main đọc hết.
      // Writer tự dừng; tiếp tục drain response/EOF và chờ close thật thay giết child sạch.
      if (!this.closing) {
        this.fail('LOCAL_BRIDGE_CLOSED');
      }
    });
    this.input = new IpcInput(this.child.stdout, this.receive, () => this.fail('LOCAL_BRIDGE_PROTOCOL_ERROR'), () => {
      if (!this.closing) {
        this.fail('LOCAL_BRIDGE_CLOSED');
      }
    });
    this.stopDiagnostics = drainDiagnostics(this.child.stderr);
    this.readyTimer = setTimeout(() => this.fail('LOCAL_TIMEOUT'), 5000);
    this.child.once('error', () => this.fail('LOCAL_BRIDGE_CLOSED'));
    this.child.once('close', () => {
      this.exited = true;
      this.dispose('LOCAL_BRIDGE_CLOSED');
    });
  }

  /** @brief Snapshot copy, renderer không sửa được state/user mà main đang giữ. */
  get status(): ClientStatus {
    return structuredClone(this.state);
  }

  /** @brief Chỉ current user/instance/epoch; không xuất registry user cũ hay toàn body auth/admin. */
  getPendingOperations(): { items: PendingOperation[] } {
    const userId = this.state.user?.user_id ?? null;
    const items = [...this.pending.values()].filter((p) =>
      p.userId === userId && p.epoch === this.epoch && !p.item.type.startsWith('local.'))
      .map((p) => ({ ...p.item }));
    return { items };
  }

  /**
   * @brief Nhận một ý định đã qua source guard; main cấp IPC/op ID, không chờ renderer giữ Promise.
   * @note API nội bộ, không xuất type hoặc envelope tùy ý qua preload. Không tự retry/replay.
   */
  request(type: Command, value: unknown): Promise<Reply> {
    enumeration(type, COMMANDS, 'type');
    const body = commandBody(type, value);
    const roomWrite = ROOM_WRITES.includes(type as (typeof ROOM_WRITES)[number]);
    const roomRead = ROOM_READS.includes(type as (typeof ROOM_READS)[number]);
    const ref = { request_id: randomBytes(16).toString('hex'), operation_id: null as string | null, type };
    const examWrite = type === 'answer.save' || type === 'attempt.submit';
    if (examWrite || roomWrite) {
      ref.operation_id = randomBytes(16).toString('hex');
    }
    if (this.failed || this.exited || this.state.bridge !== 'READY' || (this.closing && type !== 'local.shutdown')) {
      return Promise.resolve(localFailure(ref, 'LOCAL_BRIDGE_CLOSED'));
    }
    if (this.logoutRequested && type !== 'local.status' && type !== 'local.shutdown') {
      return Promise.resolve(localFailure(ref, 'LOCAL_AUTH_REQUIRED'));
    }
    if (type === 'auth.logout') {
      // Tách UI context ngay khi có logout intent; không đợi ACK mới khóa lưu bài.
      this.logoutRequested = true;
      this.changeContext();
      this.state.auth = 'PENDING';
      this.options.onChanged('status');
    }
    // Chừa một lượt đọc receipt khi cả 32 slot đang giữ thao tác cần đối soát.
    const limit = type === 'operation.get' ? 33 : 32;
    if (this.pending.size >= limit) {
      if (type === 'auth.logout') {
        // Không còn slot để gửi logout: đóng child/TCP, không bỏ qua ý định thoát phiên local.
        this.fail('LOCAL_BRIDGE_CLOSED');
      }
      return Promise.resolve(localFailure(ref, 'LOCAL_QUEUE_FULL'));
    }
    if ((examWrite || roomRead || roomWrite || type === 'operation.get' || type === 'state.get' ||
        type === 'attempt.get' || type === 'attempt.items') &&
        this.state.auth !== 'AUTHENTICATED') {
      return Promise.resolve(localFailure(ref, 'LOCAL_AUTH_REQUIRED'));
    }
    const items = this.getPendingOperations().items;
    if (examWrite && items.some((item) => item.resource_id === body.attempt_id &&
        (item.type === 'attempt.submit' || (type === 'attempt.submit' && item.type === 'answer.save')))) {
      return Promise.resolve(localFailure(ref, 'LOCAL_OPERATION_PENDING'));
    }
    let receiptFor: Pending | undefined;
    if (type === 'operation.get') {
      const tracked = items.find((item) => item.operation_id === body.operation_id && item.status === 'UNKNOWN');
      if (tracked === undefined) {
        return Promise.resolve(localFailure(ref, 'INVALID_ARGUMENT'));
      }
      receiptFor = this.pending.get(tracked.request_id);
    }
    const buffer = encodeIpc({ v: 1, kind: 'request', ...ref, body });
    let timeout = 7000;
    if (type === 'auth.register' || type === 'auth.login') {
      timeout = 67000;
    } else if (type === 'local.connect') {
      timeout = this.options.config.connect_timeout_ms + 7000;
    }
    return new Promise((resolve) => {
      const item: PendingOperation = { ...ref, server_instance_id: this.state.server_instance_id,
        resource_id: null, position: null, selected_option: null, status: 'PENDING' };
      if (examWrite) {
        item.resource_id = body.attempt_id as string;
      }
      if (type === 'answer.save') {
        item.position = body.position as number;
        item.selected_option = body.selected_option as string;
      }
      if (type.startsWith('room.')) {
        item.resource_id = (body.room_id as string | undefined) ?? null;
      }
      const p: Pending = { item, userId: this.state.user?.user_id ?? null, epoch: this.epoch,
        forwarded: false, resolve, receiptFor, timer: setTimeout(() => this.fail('LOCAL_TIMEOUT'), timeout) };
      this.pending.set(item.request_id, p);
      if (!this.output.enqueue(buffer, () => {
        p.forwarded = true;
      })) {
        buffer.fill(0);
        this.finish(p, localFailure(ref, 'LOCAL_QUEUE_FULL'));
        if (type === 'auth.logout') {
          this.fail('LOCAL_BRIDGE_CLOSED');
        }
      }
      if (!type.startsWith('local.')) {
        this.options.onChanged('pending');
      }
    });
  }

  /** @brief Kết nối đúng endpoint config; renderer không chọn host/binary/path qua API public. */
  connect(): Promise<Reply> {
    return this.request('local.connect', { host: this.options.config.server_host, port: this.options.config.server_port });
  }

  /**
   * @brief Dừng có giới hạn, chờ close thật; ACK shutdown không chứng minh child exit.
   * @returns true chỉ khi child thoát code 0; TERM sau 2s, KILL sau 3s, hết 4s trả false.
   */
  shutdown(): Promise<boolean> {
    if (this.shutdownPromise !== undefined) {
      return this.shutdownPromise;
    }
    this.closing = true;
    this.shutdownPromise = new Promise((resolve) => {
      if (this.exited) {
        resolve(!this.failed);
        return;
      }
      const term = setTimeout(() => this.child.kill('SIGTERM'), 2000);
      const kill = setTimeout(() => this.child.kill('SIGKILL'), 3000);
      const limit = setTimeout(() => resolve(false), 4000);
      this.child.once('close', (code) => {
        clearTimeout(term);
        clearTimeout(kill);
        clearTimeout(limit);
        resolve(code === 0 && !this.failed);
      });
      if (this.state.bridge === 'READY' && !this.failed) {
        void this.request('local.shutdown', {}).then((reply) => {
          if (!reply.ok && this.child.stdin.writable) {
            this.output.stop();
            this.child.stdin.end();
          }
        });
      } else {
        this.child.stdin.end();
      }
    });
    return this.shutdownPromise;
  }

  /** @brief IPC event/response đã qua JSON guard; schema/correlation sai làm lỗi toàn bridge. */
  private readonly receive = (row: Record<string, unknown>): void => {
    if (row.kind === 'event') {
      this.receiveEvent(row);
      return;
    }
    if (this.state.bridge !== 'READY') {
      throw new Error('IPC before ready');
    }
    const p = this.pending.get(row.request_id as string);
    if (p === undefined || p.resolve === null) {
      throw new Error('IPC correlation');
    }
    if (p.item.type !== row.type || p.item.operation_id !== row.operation_id) {
      throw new Error('IPC correlation');
    }
    const reply = publicReply(row);
    const before = JSON.stringify(this.state);
    const roomRead = ROOM_READS.includes(reply.type as (typeof ROOM_READS)[number]);
    if ((reply.type === 'state.get' || reply.type === 'attempt.get' || reply.type === 'attempt.items' ||
        reply.type === 'operation.get' || roomRead) &&
        (p.epoch !== this.epoch || this.logoutRequested || this.state.auth !== 'AUTHENTICATED')) {
      // Snapshot cũ không được đưa hoạt động cá nhân trở lại sau logout/đổi phiên.
      this.finish(p, localFailure(p.item, 'LOCAL_AUTH_REQUIRED'));
      return;
    }
    if (reply.type === 'local.status' && (this.logoutRequested || p.epoch !== this.epoch)) {
      // Snapshot đọc trước logout/user switch không được mở lại auth hoặc đưa user cũ vào main.
      this.finish(p, localFailure(p.item, 'LOCAL_AUTH_REQUIRED'));
      return;
    }
    if (p.epoch !== this.epoch && p.item.operation_id !== null) {
      let effect: 'NONE' | 'UNKNOWN' = 'UNKNOWN';
      if (reply.effect === 'NONE') {
        effect = 'NONE';
      }
      this.finish(p, localFailure(p.item, 'LOCAL_CONNECTION_LOST', effect));
      return;
    }
    if (reply.ok && p.receiptFor && reply.body?.found === true) {
      const tracked = p.receiptFor.item;
      const receipt = reply.body.receipt as ExamReceipt;
      if (receipt.type !== tracked.type || receipt.body.attempt_id !== tracked.resource_id ||
          (receipt.type === 'answer.save' &&
            (receipt.body.position !== tracked.position || receipt.body.selected_option !== tracked.selected_option))) {
        throw new Error('IPC receipt correlation');
      }
      this.pending.delete(tracked.request_id);
    }
    if (reply.ok && reply.type === 'local.connect') {
      const instance = reply.body!.server_instance_id as string;
      if (this.state.server_instance_id !== null && this.state.server_instance_id !== instance) {
        this.changeContext();
      }
      this.state.server_instance_id = instance;
      this.state.transport = 'CONNECTED';
    } else if (reply.ok && reply.type === 'local.status') {
      // Không cho snapshot cũ vượt qua event auth mới: client trả FIFO, main áp ngay khi đọc.
      this.applyUser(publicUserOrNull(reply.body!.user));
      Object.assign(this.state, reply.body);
    } else if (reply.ok && reply.type === 'auth.login' && !this.logoutRequested && p.epoch === this.epoch) {
      this.applyUser(publicUser(reply.body!.user));
      this.state.auth = 'AUTHENTICATED';
    }
    this.finish(p, reply);
    if (before !== JSON.stringify(this.state)) {
      this.options.onChanged('status');
    }
  };

  /** @brief Kiểm seq/schema và chỉ chuyển event public; token/khóa lạ bị từ chối trước UI. */
  private receiveEvent(row: Record<string, unknown>): void {
    const seq = BigInt(row.event_seq as string);
    if (seq <= this.eventSeq) {
      throw new Error('IPC event order');
    }
    this.eventSeq = seq;
    if (this.state.bridge === 'STARTING') {
      if (row.type !== 'local.ready') {
        throw new Error('IPC ready order');
      }
      const body = exactKeys(row.body, ['client_version', 'protocol_version']);
      text(body.client_version, 'client_version', 1, 32);
      integer(body.protocol_version, 1, 1, 'protocol_version');
      clearTimeout(this.readyTimer);
      this.state.bridge = 'READY';
      this.options.onChanged('status');
      // C khởi tạo auth event sau ready; connect được queue ở main sau cùng lượt đọc.
      void this.connect();
      return;
    }
    if (row.type === 'local.connection_changed') {
      const body = exactKeys(row.body, ['transport', 'reason']);
      this.state.transport = enumeration(body.transport, TRANSPORTS, 'transport');
      enumeration(body.reason, ['START', 'NETWORK_ERROR', 'TIMEOUT', 'RETRY', 'CONNECTED', 'STOPPED', 'SERVER_CHANGED'], 'reason');
    } else if (row.type === 'local.auth_changed') {
      const body = exactKeys(row.body, ['auth', 'user', 'reason']);
      const reason = enumeration(body.reason, ['LOGIN', 'RESUME', 'LOGOUT', 'REPLACED', 'EXPIRED', 'PROCESS_START', 'SERVER_CHANGED'], 'reason');
      const user = publicUserOrNull(body.user);
      const auth = enumeration(body.auth, AUTH_STATES, 'auth');
      if (this.logoutRequested && reason !== 'LOGOUT') {
        // C có thể đã queue LOGIN trước lúc nhận logout; vẫn kiểm schema nhưng không mở lại UI.
        return;
      }
      if (reason === 'LOGOUT') {
        this.logoutRequested = false;
      }
      this.applyUser(user);
      this.state.auth = auth;
    } else if (row.type === 'room.changed' || row.type === 'attempt.changed') {
      let field = 'room_id';
      let reasons = ['MEMBERSHIP', 'PRESENCE', 'CONFIG', 'STARTED', 'ENDED', 'CANCELLED'];
      if (row.type === 'attempt.changed') {
        field = 'attempt_id';
        reasons = ['FINALIZED'];
      }
      const body = exactKeys(row.body, [field, 'reason']);
      const safe = { [field]: id(body[field], field), reason: enumeration(body.reason, reasons, 'reason') };
      if (this.state.auth === 'AUTHENTICATED') {
        this.options.onDomainEvent?.(row.type, safe);
      }
    } else {
      throw new Error('IPC event type');
    }
    this.options.onChanged('status');
  }

  /** @brief Thay user chỉ theo dữ liệu C đã validate; các request login terminal vẫn nhận ACK của nó. */
  private applyUser(user: ClientStatus['user']): void {
    if ((user?.user_id ?? null) !== (this.state.user?.user_id ?? null)) {
      const disconnected = user === null && this.state.transport === 'DISCONNECTED' && !this.logoutRequested;
      this.changeContext(disconnected || this.state.user === null,
        user?.user_id ?? this.state.user?.user_id ?? null);
    }
    this.state.user = user;
  }

  /** @brief Tách registry cũ khỏi renderer mới, giữ request đang bay tới response/cleanup. */
  private changeContext(keepExamIntent = false, userId: string | null = null): void {
    this.epoch++;
    for (const [key, p] of this.pending) {
      if (p.resolve === null) {
        if (keepExamIntent && userId !== null && p.userId === userId &&
            p.item.server_instance_id === this.state.server_instance_id && p.item.operation_id !== null) {
          p.epoch = this.epoch;
          continue;
        }
        this.pending.delete(key);
      }
    }
    this.options.onChanged('pending');
  }

  /** @brief Resolve đúng một lần; UNKNOWN chỉ giữ metadata của context hiện hành, không giữ callback. */
  private finish(p: Pending, reply: Reply): void {
    clearTimeout(p.timer);
    const resolve = p.resolve;
    p.resolve = null;
    if (reply.effect === 'UNKNOWN' && p.item.operation_id !== null && p.epoch === this.epoch) {
      p.item.status = 'UNKNOWN';
    } else {
      this.pending.delete(p.item.request_id);
    }
    resolve?.(reply);
    if (!p.item.type.startsWith('local.')) {
      this.options.onChanged('pending');
    }
  }

  /** @brief Lỗi terminal dừng queue trước khi settle để request chưa write không chạy muộn. */
  private fail(code: string): void {
    if (this.failed || this.exited) {
      return;
    }
    this.failed = true;
    this.dispose(code);
    void this.shutdown();
    this.child.stdin.destroy();
  }

  /** @brief Dọn stream/timer, phân loại theo mốc forward; đóng app không tạo mutation server. */
  private dispose(code: string): void {
    clearTimeout(this.readyTimer);
    this.input.stop();
    this.output.stop();
    this.stopDiagnostics();
    this.state.bridge = 'CLOSED';
    this.state.transport = 'DISCONNECTED';
    this.state.auth = 'REAUTH_REQUIRED';
    for (const p of this.pending.values()) {
      if (p.resolve !== null) {
        let effect: 'NONE' | 'UNKNOWN' = 'NONE';
        if (p.forwarded) {
          effect = 'UNKNOWN';
        }
        this.finish(p, localFailure(p.item, code, effect));
      }
    }
    this.options.onChanged('status');
  }
}

/** @brief User null giữ null; object luôn kiểm allowlist trước khi vào main state. */
function publicUserOrNull(value: unknown): ClientStatus['user'] {
  if (value === null) {
    return null;
  }
  return publicUser(value);
}
