/** @file Quản lý tiến trình client C và sổ pending ở Electron main để sống qua lượt reload renderer. */

import { ROOM_WRITES } from './room-dto.js';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import type { ClientConfig } from '../../../business/src/config/config.js';
import { exactKeys, enumeration, integer, text, id, hexId, ValidationError } from '../../../business/src/validation/schema.js';
import type { ClientStatus, ExamReceipt, PendingOperation, Reply, BankReceipt, PracticeReceipt, RoomReceipt } from '../shared/desktop-api.js';
import { ACCOUNT_READS, COMMANDS, AUTH_STATES, TRANSPORTS, commandBody, publicUser, publicReply, type Command } from './client-dto.js';
import { IpcInput, IpcOutput, encodeIpc, drainDiagnostics } from './client-stream.js';

interface Pending {
  item: PendingOperation;
  userId: string | null;
  epoch: number;
  writeVersion: number;
  forwarded: boolean;
  resolve: ((reply: Reply) => void) | null;
  timer: NodeJS.Timeout;
  receiptFor?: Pending;
  retryOf?: Pending;
  practiceConfig?: unknown;
}

export interface BridgeOptions {
  executable: string;
  args: string[];
  config: ClientConfig;
  onChanged: (kind: 'status' | 'pending') => void;
  onDiagnostic?: (line: string) => void;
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

/** Giữ context theo user và server instance, kèm trạng thái child, request và ACK IPC. */
export class ClientBridge {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly input: IpcInput;
  private readonly output: IpcOutput;
  private readonly stopDiagnostics: () => void;
  private readonly pending = new Map<string, Pending>();
  private readonly readyTimer: NodeJS.Timeout;
  private eventSeq = 0n;
  private epoch = 0;
  // epoch tách phiên/dataset; writeVersion chỉ phát hiện pending đổi giữa một lượt đọc state.
  private writeVersion = 0;
  private contextUserId: string | null = null;
  private statusRequest: Promise<ClientStatus> | undefined;
  private statusDirty = false;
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
   * @note Registry giữ dữ liệu tối thiểu để đối soát hoặc gửi lại; buffer password được wipe khi write callback trả ownership.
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
    this.stopDiagnostics = drainDiagnostics(this.child.stderr, options.onDiagnostic);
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
   * @brief Gửi lại đúng thao tác bài thi UNKNOWN sau khi người dùng xác nhận trên snapshot mới.
   * @param input Chỉ nhận ID thao tác; main lấy lại body gốc từ metadata, không nhận lựa chọn mới.
   * @returns ACK hoặc lỗi nếu pending đã đổi, mất quyền hoặc sai kết quả.
   */
  retryExam(input: unknown): Promise<Reply> {
    return this.retryOperation(input, 'exam');
  }

  /** @brief Gửi lại ý định bắt đầu luyện tập đã xác nhận, giữ cấu hình gốc trong main. */
  retryPractice(input: unknown): Promise<Reply> {
    return this.retryOperation(input, 'practice');
  }

  /** @brief Chỉ lấy lại thao tác UNKNOWN cùng phiên và đúng loại mà preload cho phép. */
  private retryOperation(input: unknown, scope: 'exam' | 'practice'): Promise<Reply> {
    const body = exactKeys(input, ['operation_id']);
    const operationId = hexId(body.operation_id, 'operation_id');
    const retry = [...this.pending.values()].find((p) => p.item.operation_id === operationId &&
      p.item.status === 'UNKNOWN' && p.epoch === this.epoch && p.userId === this.state.user?.user_id &&
      p.item.server_instance_id === this.state.server_instance_id);
    if (retry && this.state.transport === 'CONNECTED' && this.state.auth === 'AUTHENTICATED') {
      const item = retry.item;
      if (scope === 'practice' && item.type === 'practice.start') {
        return this.send('practice.start', { config: retry.practiceConfig }, retry);
      }
      if (scope === 'exam' && item.type === 'answer.save') {
        return this.send('answer.save', { attempt_id: item.resource_id, position: item.position,
          selected_option: item.selected_option, expected_revision: item.base_revision }, retry);
      }
      if (scope === 'exam' && item.type === 'attempt.submit') {
        return this.send('attempt.submit', { attempt_id: item.resource_id }, retry);
      }
    }
    return Promise.resolve(localFailure({ type: 'operation.get', request_id: randomBytes(16).toString('hex'),
      operation_id: operationId }, 'LOCAL_OPERATION_PENDING'));
  }

  /**
   * @brief Nhận một ý định đã qua source guard; main cấp IPC/op ID, không chờ renderer giữ Promise.
   * @param type Lệnh đã khai báo trong whitelist.
   * @param value Input được kiểm theo lệnh trước khi chuyển cho C.
   * @param receiptScope Giới hạn loại biên nhận theo API đọc do preload gọi.
   * @returns ACK, lỗi local hoặc kết quả chưa rõ nếu mất phản hồi sau khi chuyển lệnh.
   * @note API nội bộ, không xuất type hoặc envelope tùy ý qua preload. Không tự retry/replay.
   */
  request(type: Command, value: unknown, receiptScope?: 'exam' | 'bank' | 'practice' | 'room'): Promise<Reply> {
    return this.send(type, value, undefined, receiptScope);
  }

  /** @brief Dùng chung đường gửi IPC; retry chỉ nhận từ registry nội bộ. */
  private send(type: Command, value: unknown, retry?: Pending, receiptScope?: 'exam' | 'bank' | 'practice' | 'room'): Promise<Reply> {
    // Bước 1: Kiểm lệnh và tạo request_id cho lần gửi này. Retry giữ operation_id
    // để server nhận ra cùng một thao tác dù request_id đã đổi.
    enumeration(type, COMMANDS, 'type');
    const roomWrite = ROOM_WRITES.includes(type as (typeof ROOM_WRITES)[number]);
    const ref = { request_id: randomBytes(16).toString('hex'), operation_id: null as string | null, type };
    const bankWrite = type.startsWith('admin.') && !ACCOUNT_READS.includes(type);
    let body: Record<string, unknown>;
    try {
      body = commandBody(type, value);
    } catch (error) {
      if (!bankWrite || !(error instanceof ValidationError)) {
        throw error;
      }
      const reply = localFailure(ref, 'INVALID_ARGUMENT');
      if (reply.error !== null && error.field !== null) {
        reply.error.details.field = error.field;
      }
      return Promise.resolve(reply);
    }
    const examWrite = type === 'answer.save' || type === 'attempt.submit';
    const practiceStart = type === 'practice.start';
    if (examWrite || roomWrite || bankWrite || practiceStart) {
      ref.operation_id = retry?.item.operation_id ?? randomBytes(16).toString('hex');
    }
    // Bước 2: Xét vòng đời bridge, quyền và các thao tác đang chờ trước khi đưa byte vào pipe.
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
      this.contextUserId = null;
      this.state.user = null;
      this.state.auth = 'PENDING';
      this.options.onChanged('status');
    }
    // Chừa một lượt đọc receipt khi cả 32 slot đang giữ thao tác cần đối soát.
    let limit = 32;
    if (type === 'operation.get') {
      limit = 33;
    }
    if (this.pending.size >= limit && retry === undefined) {
      if (type === 'auth.logout') {
        // Không còn slot để gửi logout: đóng child/TCP, không bỏ qua ý định thoát phiên local.
        this.fail('LOCAL_BRIDGE_CLOSED');
      }
      return Promise.resolve(localFailure(ref, 'LOCAL_QUEUE_FULL'));
    }
    if ((examWrite || roomWrite || bankWrite || practiceStart || ACCOUNT_READS.includes(type)) &&
        this.state.auth !== 'AUTHENTICATED') {
      return Promise.resolve(localFailure(ref, 'LOCAL_AUTH_REQUIRED'));
    }
    if (type.startsWith('admin.') && this.state.user?.role !== 'ADMIN') {
      return Promise.resolve(localFailure(ref, 'FORBIDDEN'));
    }
    const items = this.getPendingOperations().items;
    if (practiceStart && items.some((item) => item.type === 'practice.start' && item.request_id !== retry?.item.request_id)) {
      return Promise.resolve(localFailure(ref, 'LOCAL_OPERATION_PENDING'));
    }
    if (bankWrite && items.some((item) => item.operation_id !== null && item.type.startsWith('admin.'))) {
      return Promise.resolve(localFailure(ref, 'LOCAL_OPERATION_PENDING'));
    }
    if (examWrite && items.some((item) => item.request_id !== retry?.item.request_id && item.resource_id === body.attempt_id &&
        (item.type === 'attempt.submit' || (item.type === 'answer.save' &&
          (type === 'attempt.submit' || item.position === body.position))))) {
      return Promise.resolve(localFailure(ref, 'LOCAL_OPERATION_PENDING'));
    }
    let receiptFor: Pending | undefined;
    if (type === 'operation.get') {
      const tracked = items.find((item) => item.operation_id === body.operation_id && item.status === 'UNKNOWN');
      if (tracked === undefined) {
        return Promise.resolve(localFailure(ref, 'INVALID_ARGUMENT'));
      }
      if ((receiptScope === 'practice' && tracked.type !== 'practice.start') ||
          (receiptScope === 'bank' && !tracked.type.startsWith('admin.')) ||
          (receiptScope === 'room' && !ROOM_WRITES.includes(tracked.type as (typeof ROOM_WRITES)[number])) ||
          (receiptScope === 'exam' && tracked.type !== 'answer.save' && tracked.type !== 'attempt.submit')) {
        return Promise.resolve(localFailure(ref, 'INVALID_ARGUMENT'));
      }
      if (tracked.type.startsWith('admin.') && this.state.user?.role !== 'ADMIN') {
        return Promise.resolve(localFailure(ref, 'FORBIDDEN'));
      }
      receiptFor = this.pending.get(tracked.request_id);
    }
    // Bước 3: Đóng frame và giữ metadata trong main để đối chiếu ACK hoặc receipt sau này.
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
        item.base_revision = body.expected_revision as number;
      }
      if (type === 'admin.topic.update') {
        item.resource_id = body.topic_id as string;
      } else if (type === 'admin.question.update') {
        item.resource_id = body.question_id as string;
      }
      if (type.startsWith('room.')) {
        item.resource_id = (body.room_id as string | undefined) ?? null;
      }
      const p: Pending = { item, userId: this.state.user?.user_id ?? null, epoch: this.epoch,
        writeVersion: this.writeVersion, forwarded: false, resolve, receiptFor, retryOf: retry, timer: setTimeout(() => this.fail('LOCAL_TIMEOUT'), timeout) };
      if (practiceStart) {
        p.practiceConfig = body.config;
      }
      if (retry !== undefined) {
        this.pending.delete(retry.item.request_id);
      }
      this.pending.set(item.request_id, p);
      if (item.operation_id !== null) {
        this.writeVersion++;
      }
      if (!this.output.enqueue(buffer, () => {
        p.forwarded = true;
      })) {
        buffer.fill(0);
        this.settlePendingRequest(p, localFailure(ref, 'LOCAL_QUEUE_FULL'));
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
   * @brief Đọc lại C theo một request chung; event reconnect không phụ thuộc renderer còn sống.
   * @returns Snapshot public đã copy, không trả state/token nội bộ cho caller sửa.
   */
  refreshStatus(): Promise<ClientStatus> {
    if (this.statusRequest !== undefined) {
      this.statusDirty = true;
      return this.statusRequest;
    }
    if (this.state.bridge !== 'READY') {
      return Promise.resolve(this.status);
    }
    this.statusRequest = (async () => {
      do {
        this.statusDirty = false;
        await this.request('local.status', {});
      } while (this.statusDirty && !this.logoutRequested && this.state.bridge === 'READY');
      return this.status;
    })().finally(() => {
      this.statusRequest = undefined;
    });
    return this.statusRequest;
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
    if (ACCOUNT_READS.includes(reply.type) &&
        (p.epoch !== this.epoch || this.logoutRequested || this.state.auth !== 'AUTHENTICATED')) {
      // Snapshot cũ không được đưa hoạt động cá nhân trở lại sau logout/đổi phiên.
      this.settlePendingRequest(p, localFailure(p.item, 'LOCAL_AUTH_REQUIRED'));
      return;
    }
    if (reply.type.startsWith('admin.') && ACCOUNT_READS.includes(reply.type) && this.state.user?.role !== 'ADMIN') {
      this.settlePendingRequest(p, localFailure(p.item, 'FORBIDDEN'));
      return;
    }
    if ((reply.type === 'state.get' || reply.type === 'attempt.get') && p.writeVersion !== this.writeVersion) {
      // Pending đổi giữa lượt đọc: caller phải đọc registry + state mới trước mở sửa.
      this.settlePendingRequest(p, localFailure(p.item, 'LOCAL_OPERATION_PENDING'));
      return;
    }
    if (reply.type === 'local.status' && (this.logoutRequested || p.epoch !== this.epoch)) {
      // Snapshot đọc trước logout/user switch không được mở lại auth hoặc đưa user cũ vào main.
      this.settlePendingRequest(p, localFailure(p.item, 'LOCAL_AUTH_REQUIRED'));
      return;
    }
    if (p.epoch !== this.epoch && p.item.operation_id !== null) {
      let effect: 'NONE' | 'UNKNOWN' = 'UNKNOWN';
      if (reply.effect === 'NONE') {
        effect = 'NONE';
      }
      this.settlePendingRequest(p, localFailure(p.item, 'LOCAL_CONNECTION_LOST', effect));
      return;
    }
    // Receipt xác nhận lần ghi cũ khi sai lệch context đã được lọc. Chỉ xóa
    // mục UNKNOWN sau khi loại lệnh và tài nguyên khớp thao tác đang đối soát.
    if (reply.ok && p.receiptFor && reply.body?.found === true) {
      const tracked = p.receiptFor.item;
      const receipt = reply.body.receipt as ExamReceipt | BankReceipt | PracticeReceipt | RoomReceipt;
      if (receipt.type !== tracked.type) {
        throw new Error('IPC receipt type');
      }
      if ('attempt_id' in receipt.body) {
        if (receipt.body.attempt_id !== tracked.resource_id ||
            (receipt.type === 'answer.save' &&
              (receipt.body.position !== tracked.position || receipt.body.selected_option !== tracked.selected_option))) {
          throw new Error('IPC receipt correlation');
        }
      } else if ('room_id' in receipt.body) {
        // Create chưa biết ID trước commit; các W phòng khác phải khớp tài nguyên gốc.
        if (tracked.resource_id !== null && receipt.body.room_id !== tracked.resource_id) {
          throw new Error('IPC room receipt correlation');
        }
      } else if (!('attempt' in receipt.body) && tracked.resource_id !== null) {
        let resourceId: string;
        if ('topic_id' in receipt.body) {
          resourceId = receipt.body.topic_id;
        } else {
          resourceId = receipt.body.question_id;
        }
        if (resourceId !== tracked.resource_id) {
          throw new Error('IPC bank receipt correlation');
        }
      }
      if (this.pending.delete(tracked.request_id)) {
        this.writeVersion++;
      }
    }
    if (reply.ok && reply.type === 'local.connect') {
      const instance = reply.body!.server_instance_id as string;
      this.applyInstance(instance);
      this.state.transport = 'CONNECTED';
    } else if (reply.ok && reply.type === 'local.status') {
      // Không cho snapshot cũ vượt qua event auth mới: client trả FIFO, main áp ngay khi đọc.
      this.applyInstance(reply.body!.server_instance_id as string | null);
      this.applyUser(publicUserOrNull(reply.body!.user));
      Object.assign(this.state, reply.body);
    } else if (reply.ok && reply.type === 'auth.login' && !this.logoutRequested && p.epoch === this.epoch) {
      this.applyUser(publicUser(reply.body!.user));
      this.state.auth = 'AUTHENTICATED';
    }
    this.settlePendingRequest(p, reply);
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
      const reason = enumeration(body.reason, ['START', 'NETWORK_ERROR', 'TIMEOUT', 'RETRY', 'CONNECTED', 'STOPPED', 'SERVER_CHANGED'], 'reason');
      if (reason === 'SERVER_CHANGED') {
        // ID tài nguyên có thể trùng ở DB khác; tách UNKNOWN cũ, không coi là rollback.
        this.changeContext();
        this.contextUserId = null;
        this.state.server_instance_id = null;
        this.state.user = null;
        this.state.auth = 'REAUTH_REQUIRED';
      } else if (this.state.transport !== 'CONNECTED' && !this.logoutRequested) {
        // C đã đóng stream: không cho user cũ tiếp tục ghi trong lúc đợi status/resume.
        this.state.user = null;
        this.state.auth = 'UNAUTHENTICATED';
      }
      if (this.state.transport === 'CONNECTED') {
        void this.refreshStatus();
      }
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
      if (reason === 'REPLACED' || reason === 'EXPIRED') {
        this.changeContext();
        this.contextUserId = null;
      }
      this.applyUser(user);
      this.state.auth = auth;
      if (reason === 'RESUME' || reason === 'SERVER_CHANGED') {
        void this.refreshStatus();
      }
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

  /** @brief Instance chỉ lấy từ hello/status C; đổi instance tách toàn bộ ý định cũ. */
  private applyInstance(instance: string | null): void {
    if (instance !== null && this.state.server_instance_id !== null && instance !== this.state.server_instance_id) {
      this.changeContext();
      this.contextUserId = null;
    }
    this.state.server_instance_id = instance;
  }

  /** @brief User null khi mất TCP chỉ ẩn registry; cùng user/instance resume vẫn giữ UNKNOWN. */
  private applyUser(user: ClientStatus['user']): void {
    if (user !== null && user.user_id !== this.contextUserId) {
      this.changeContext();
      this.contextUserId = user.user_id;
    }
    this.state.user = user;
  }

  /** @brief Tách registry cũ khỏi renderer mới, giữ request đang bay tới response/cleanup. */
  private changeContext(): void {
    this.epoch++;
    this.writeVersion++;
    for (const [key, p] of this.pending) {
      if (p.resolve === null) {
        this.pending.delete(key);
      }
    }
    this.options.onChanged('pending');
  }

  /**
   * @brief Hoàn tất Promise một lần và cập nhật pending theo mức xác nhận của response.
   * @param p Request đang chờ; timer/callback được dọn kể cả khi kết quả UNKNOWN.
   * @param reply Kết quả local/server; không suy timeout thành chưa ghi DB.
   * @note UNKNOWN giữ metadata trong context hiện hành để đối soát, không tự gửi lại mutation.
   */
  private settlePendingRequest(p: Pending, reply: Reply): void {
    // Bước 1: Gỡ timer/callback trước khi resolve để không hoàn tất Promise hai lần.
    clearTimeout(p.timer);
    const resolve = p.resolve;
    p.resolve = null;
    if (p.item.operation_id !== null) {
      this.writeVersion++;
    }

    // Bước 2: Giữ thao tác chưa rõ kết quả; chỉ bỏ pending khi đã có kết luận phù hợp.
    if (reply.effect === 'UNKNOWN' && p.item.operation_id !== null && p.epoch === this.epoch) {
      p.item.status = 'UNKNOWN';
    } else {
      this.pending.delete(p.item.request_id);
      // Lỗi trước khi server kiểm bài/receipt chưa kết luận được thao tác gốc đã ghi hay chưa.
      const code = reply.error?.code ?? '';
      const obsolete = code === 'REVISION_CONFLICT' || code === 'DEADLINE_EXCEEDED' || code === 'ATTEMPT_FINALIZED';
      if (p.retryOf && p.epoch === this.epoch && !reply.ok && !obsolete) {
        const original = p.retryOf;
        this.pending.set(original.item.request_id, original);
      }
    }

    // Bước 3: Bỏ liên kết retry và thông báo UI sau khi sổ pending đã được cập nhật.
    p.retryOf = undefined;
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
        this.settlePendingRequest(p, localFailure(p.item, code, effect));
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
