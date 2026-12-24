/** @file Điều phối đăng ký, đăng nhập, resume và đăng xuất qua dispatcher và kho tài khoản. */

import { performance } from 'node:perf_hooks';
import { BusinessDispatcher, requestError, type ConnectionContext, type PendingRequest,
  type RequestReply } from '../bridge/dispatcher.js';
import { clockNow, type ClockNow } from '../domain/clock.js';
import { withTransaction } from '../storage/database.js';
import { UsersRepository } from '../storage/users-repository.js';
import { READ_TYPES, WRITE_TYPES, type RequestDto } from '../validation/envelope.js';
import { exactKeys, invalid, text, type JsonObject } from '../validation/schema.js';
import { AuthRateLimit } from './auth-rate-limit.js';
import { PasswordQueue, type PasswordAdmission, type PasswordCompletion, type PasswordTask } from './password-queue.js';
import { publicUser, Sessions, SESSION_IDLE_MS, type Authority } from './sessions.js';

const SUPPORTED_TYPES = new Set<string>([...READ_TYPES, ...WRITE_TYPES]);
interface AuthOptions {
  admitRegistration: () => boolean;
  handleBusiness?: (request: RequestDto, user: Extract<Authority, { ok: true }>['user']) => RequestReply | undefined;
  passwords?: PasswordQueue;
  now?: ClockNow;
  jobNow?: () => number;
  presenceChanged?: (userId: string) => void;
}
type AuthJob = Extract<PasswordAdmission, { status: 'accepted' }>;

/**
 * @brief Dựng response auth thành công từ DTO công khai đã lọc.
 * @param body Dữ liệu trả về của handler; không truyền hàng DB chứa password hash.
 * @param effect Mức thay đổi do handler xác định, auth không ghi operation ledger.
 * @returns Reply chuẩn cho dispatcher, không phải hành động gửi socket trực tiếp.
 */
function buildAuthSuccessReply(body: JsonObject, effect: 'NONE' | 'APPLIED' = 'NONE'): RequestReply {
  return { ok: true, effect, replayed: false, body, error: null };
}

/**
 * @brief Kiểm username ASCII rồi chuẩn hóa về chữ thường cho cả đăng ký và đăng nhập.
 * @param value Giá trị chưa tin cậy trong body; validator ném lỗi nếu sai độ dài/ký tự.
 * @returns Username dùng tra DB và áp rate limit, không đổi tên hiển thị.
 */
function parseAndNormalizeUsername(value: unknown): string {
  const name = text(value, 'username', 3, 32);
  if (!/^[a-zA-Z0-9_]+$/.test(name)) {
    invalid('username');
  }
  return name.toLowerCase();
}

/** Giữ tác vụ xác thực đang chờ theo từng ConnectionContext và cấp phiên qua Sessions. */
export class AuthService {
  readonly sessions: Sessions;
  readonly passwords: PasswordQueue;
  private readonly users;
  private readonly rates = new AuthRateLimit();
  private readonly jobs = new Map<ConnectionContext, AuthJob>();
  private readonly now: ClockNow;
  private readonly jobNow: () => number;
  private expiryTimer: NodeJS.Timeout | undefined;
  private stopped = false;

  /**
   * @brief Nối auth vào dispatcher hiện có; hash callback chỉ postCompletion, không truy cập DB trực tiếp.
   * @param options Admission dùng policy C08; clock/queue thay được trong test, runtime dùng API thật.
   */
  constructor(private readonly dispatcher: BusinessDispatcher, private readonly options: AuthOptions) {
    this.users = new UsersRepository(dispatcher.db);
    this.passwords = options.passwords ?? new PasswordQueue();
    this.now = options.now ?? clockNow;
    this.jobNow = options.jobNow ?? (() => performance.now());
    this.sessions = new Sessions(dispatcher.db, dispatcher.timers, this.now,
      (context) => dispatcher.publishBinding(context),
      (context, reason) => dispatcher.closeConnection(context, reason), options.presenceChanged);
  }

  /** @brief Runtime đợi workspace crypto thật kết thúc khi shutdown, không chỉ đợi BP response. */
  get idle(): boolean {
    const counts = this.passwords.counts;
    return counts.running === 0 && counts.waiting === 0;
  }

  /**
   * @brief Phân phối auth/state và chặn API nghiệp vụ thiếu authority; handler domain nối ở ticket owner.
   * @param pending Ticket/epoch do dispatcher chụp, không dùng metadata quyền tự khai trong body.
   */
  handle(pending: PendingRequest): void {
    // Bước 1: Chặn request không hỗ trợ, job auth đang chạy và kết nối đã bị thu hồi.
    const { context, request } = pending;
    const type = request.type;
    if (!SUPPORTED_TYPES.has(type) && type !== 'auth.resume') {
      this.dispatcher.complete(pending, requestError('INVALID_ARGUMENT'));
      return;
    }
    if (this.jobs.has(context)) {
      this.dispatcher.complete(pending, requestError('AUTH_IN_PROGRESS'));
      return;
    }
    const revoked = this.sessions.contextError(context);
    if (revoked !== null && revoked !== 'AUTH_REQUIRED') {
      this.dispatcher.complete(pending, requestError(revoked), context.binding_epoch);
      return;
    }

    // Bước 2: Login/register/resume chỉ được chạy trên kết nối chưa gắn người dùng.
    if (type === 'auth.register' || type === 'auth.login' || type === 'auth.resume') {
      if (context.user_id !== null) {
        this.dispatcher.complete(pending, requestError('INVALID_ARGUMENT'));
        return;
      }
      if (type === 'auth.resume') {
        this.handleResumeRequest(pending);
      } else {
        this.handleLoginOrRegistration(pending);
      }
      return;
    }

    // Bước 3: Các lệnh còn lại phải có authority đúng binding/epoch hiện tại.
    const authority = this.resolveAuthority(pending);
    if (!authority.ok) {
      this.dispatcher.complete(pending, requestError(authority.code), context.binding_epoch);
      return;
    }
    // ADMIN chỉ quản trị ngân hàng; chặn cả read/write thi trước handler và receipt replay.
    const sharedRequest = type === 'auth.logout' || type === 'state.get' || type === 'operation.get';
    if (authority.user.role === 'ADMIN' && !sharedRequest && !type.startsWith('admin.')) {
      this.dispatcher.complete(pending, requestError('FORBIDDEN'));
      return;
    }

    // Bước 4: Xử lý phiên hoặc chuyển sang domain; chỉ gia hạn idle khi nghiệp vụ thành công.
    if (type === 'auth.logout') {
      exactKeys(request.body, []);
      this.sessions.logout(context);
      this.dispatcher.complete(pending, buildAuthSuccessReply({ logged_out: true }, 'APPLIED'), null, true);
    } else if (type === 'state.get') {
      exactKeys(request.body, []);
      const body = { user: authority.user, activity: this.sessions.activity(authority.user.user_id),
        server_time_ms: this.now().utc_ms };
      this.sessions.renew(context);
      this.dispatcher.complete(pending, buildAuthSuccessReply(body));
    } else {
      const reply = this.options.handleBusiness?.(request, authority.user);
      if (reply?.ok) {
        this.sessions.renew(context);
      }
      this.dispatcher.complete(pending, reply ?? requestError('INTERNAL_ERROR'));
    }
  }

  /** @brief Consumer gọi trước đọc/ghi hoặc tra receipt; quyền tài nguyên cụ thể do domain kiểm tiếp. */
  resolveAuthority(pending: PendingRequest): Authority {
    return this.sessions.resolve(pending.context, pending.authority_epoch);
  }

  /** @brief closed đúng context hủy job logic và bỏ binding, không xóa bài/reservation. */
  closed(context: ConnectionContext): void {
    this.sessions.disconnected(context);
    const job = this.jobs.get(context);
    if (job !== undefined) {
      this.jobs.delete(context);
      this.passwords.cancel(job.ticket);
    }
  }

  /** @brief Chạy sau mỗi lượt dispatcher; một timer chung chỉ đánh thức tại hạn phiên gần nhất. */
  maintenance(): void {
    if (this.stopped) {
      return;
    }
    this.sessions.expire();
    clearTimeout(this.expiryTimer);
    this.expiryTimer = undefined;
    const expiry = this.sessions.nextExpiry();
    if (expiry !== null) {
      const remaining = expiry - this.now().mono_ms;
      this.expiryTimer = setTimeout(() => this.dispatcher.wake(), Math.max(1, Number(remaining)));
      this.expiryTimer.unref();
    }
  }

  /** @brief Dừng admission/hủy logic; callback crypto đang chạy vẫn thuộc PasswordQueue tới khi thật sự xong. */
  stop(): void {
    this.stopped = true;
    clearTimeout(this.expiryTimer);
    this.jobs.clear();
    this.passwords.stop();
    this.sessions.stop();
  }

  /**
   * @brief Tiêu thụ quota xác thực; nếu vượt thì hoàn tất request bằng RATE_LIMITED.
   * @param pending Request có peer IP từ transport, không lấy IP do client tự khai.
   * @param name Username đã chuẩn hóa, hoặc null khi chưa tra được tên từ token.
   * @returns true để tiếp tục; false khi đã trả lỗi, caller không gửi thêm response.
   */
  private checkAuthRateLimit(pending: PendingRequest, name: string | null): boolean {
    const retry = this.rates.take(pending.context.peer_ip, name, this.jobNow());
    if (retry === null) {
      return true;
    }
    const reply = requestError('RATE_LIMITED');
    reply.error!.retry_after_ms = retry;
    this.dispatcher.complete(pending, reply);
    return false;
  }

  /**
   * @brief Kiểm request đăng ký/đăng nhập và đưa hash hoặc verify vào queue mật khẩu.
   * @param pending Ticket thuộc dispatcher; body chứa mật khẩu được bỏ sau khi queue đã copy.
   * @note Không giữ transaction DB trong lúc chờ crypto; callback phải kiểm lại tài khoản/epoch.
   */
  private handleLoginOrRegistration(pending: PendingRequest): void {
    // Bước 1: Kiểm body và rate limit trước khi đưa công việc vào queue mật khẩu.
    const register = pending.request.type === 'auth.register';
    let keys = ['username', 'password'];
    if (register) {
      keys = [...keys, 'display_name'];
    }
    const row = exactKeys(pending.request.body, keys);
    const name = parseAndNormalizeUsername(row.username);
    const password = text(row.password, 'password', 8, 128);
    let display = '';
    if (register) {
      display = text(row.display_name, 'display_name', 1, 100, { trim: true });
    }
    if (!this.checkAuthRateLimit(pending, name)) {
      return;
    }

    // Bước 2: Chọn hash khi đăng ký hoặc verify bản ghi hiện tại khi đăng nhập.
    const user = this.users.findByUsername(name);
    if (register) {
      if (user !== null) {
        this.dispatcher.complete(pending, requestError('USERNAME_TAKEN'));
      } else if (!this.options.admitRegistration()) {
        this.dispatcher.complete(pending, requestError('RESOURCE_LIMIT'));
      } else {
        this.submitPasswordTask(pending, { kind: 'hash', password }, (result, deadline) =>
          this.completeRegistration(pending, name, display, result, deadline));
      }
    } else if (user === null || user.active !== 1) {
      this.dispatcher.complete(pending, requestError('INVALID_CREDENTIALS'));
    } else {
      const userId = user.id;
      const authVersion = user.auth_version;
      this.submitPasswordTask(pending, { kind: 'verify', password, encoded: user.password_hash }, (result, deadline) => {
        // Bước 3: Hoàn tất đăng nhập sau verify. Đọc lại tài khoản vì trạng thái
        // hoặc auth_version có thể đã đổi trong lúc chờ kiểm mật khẩu.
        const current = this.users.findById(userId);
        if (result.status !== 'verified') {
          this.dispatcher.complete(pending, requestError('INTERNAL_ERROR'));
        } else if (!result.matches || current === null || current.active !== 1 || current.auth_version !== authVersion) {
          this.dispatcher.complete(pending, requestError('INVALID_CREDENTIALS'));
        } else if (this.jobNow() >= deadline) {
          this.dispatcher.complete(pending, requestError('INTERNAL_ERROR'));
        } else {
          // Chỉ tạo phiên/gắn binding sau các kiểm tra trên; ACK dùng epoch vừa được cấp.
          const token = this.sessions.create(current, pending.context);
          this.dispatcher.complete(pending, buildAuthSuccessReply({ user: publicUser(current), resume_token: token,
            idle_ttl_ms: SESSION_IDLE_MS }, 'APPLIED'), pending.context.binding_epoch, true);
        }
      });
    }

    // Queue đã copy password vào buffer riêng. Pending chỉ cần correlation/bytes, không cần body auth nữa.
    pending.request.body = {};
  }

  /**
   * @brief Gửi tác vụ crypto và đưa completion về dispatcher trước khi áp kết quả.
   * @param pending Request được giữ theo context để hủy logic khi kết nối đóng.
   * @param task Hash hoặc verify; PasswordQueue quản lý buffer mật khẩu.
   * @param apply Xử lý kết quả chỉ sau kiểm deadline và binding epoch tại dispatcher.
   * @note Callback crypto không tự ghi DB/cấp phiên. Queue đầy trả BUSY, không tạo job giả.
   */
  private submitPasswordTask(pending: PendingRequest, task: PasswordTask,
    apply: (result: PasswordCompletion, deadline: number) => void): void {
    const context = pending.context;
    const result = this.passwords.submit(`${context.connection_id}:${context.generation}`, task, (completion) => {
      // Callback báo kết quả vào FIFO. Dispatcher kiểm lại target trước khi
      // gọi closure này, tránh để công việc cũ áp quyền lên phiên đã thay.
      const queued = this.dispatcher.postCompletion(pending, () => {
        this.jobs.delete(context);
        if (result.status !== 'accepted' || this.jobNow() >= result.deadline ||
            completion.status === 'expired' || completion.status === 'cancelled' || completion.status === 'failed') {
          this.dispatcher.complete(pending, requestError('INTERNAL_ERROR'));
        } else if (context.binding_epoch !== pending.authority_epoch) {
          this.dispatcher.complete(pending, requestError('SESSION_REPLACED'));
        } else {
          apply(completion, result.deadline);
        }
      });
      if (!queued) {
        this.jobs.delete(context);
      }
    });
    if (result.status === 'accepted') {
      this.jobs.set(context, result);
    } else {
      const reply = requestError('BUSY');
      reply.error!.retry_after_ms = 100;
      this.dispatcher.complete(pending, reply);
    }
  }

  /**
   * @brief Hoàn tất đăng ký sau hash: kiểm trùng/hạn, tạo USER rồi ACK sau commit.
   * @param pending Request gốc đã qua kiểm completion ở submitPasswordTask.
   * @param name Username đã chuẩn hóa để kiểm trùng và lưu DB.
   * @param display Tên hiển thị của tài khoản mới.
   * @param result Kết quả crypto; chỉ nhận nhánh hashed để tạo tài khoản.
   * @param deadline Hạn monotonic của job; xét lại ngay trước INSERT.
   */
  private completeRegistration(pending: PendingRequest, name: string, display: string,
    result: PasswordCompletion, deadline: number): void {
    if (result.status !== 'hashed') {
      this.dispatcher.complete(pending, requestError('INTERNAL_ERROR'));
      return;
    }
    // Bước 1: Đọc admission trước transaction; bên trong vẫn kiểm trùng tên và hạn job.
    const canRegister = this.options.admitRegistration();
    const registered = withTransaction(this.dispatcher.db, () => {
      if (this.users.findByUsername(name) !== null) {
        return { ok: false, error: { code: 'USERNAME_TAKEN', effect: 'NONE' } };
      }
      if (!canRegister) {
        return { ok: false, error: { code: 'RESOURCE_LIMIT', effect: 'NONE' } };
      }
      // Admission/BEGIN có thể tốn thời gian; xét lại ngay trước INSERT, không chỉ ở đầu callback.
      if (this.jobNow() >= deadline) {
        return { ok: false, error: { code: 'INTERNAL_ERROR', effect: 'NONE' } };
      }
      const userId = this.users.create({ username_key: name, display_name: display,
        password_hash: result.encoded, role: 'USER', created_at: this.now().utc_ms });
      return { ok: true, value: publicUser(this.users.findById(userId)!) };
    });

    // Bước 2: Chỉ công bố APPLIED sau khi transaction đã commit thành công.
    if (registered.ok) {
      this.dispatcher.complete(pending, buildAuthSuccessReply({ user: registered.value }, 'APPLIED'));
    } else {
      const reply = requestError(registered.error.code);
      reply.effect = registered.error.effect;
      reply.error!.retry_after_ms = registered.error.retry_after_ms ?? null;
      this.dispatcher.complete(pending, reply);
    }
  }

  /**
   * @brief Kiểm token resume rồi nhờ Sessions chuyển binding sang kết nối mới.
   * @param pending Request chưa có user; token được bỏ khỏi body sau validation.
   * @note Token giữ nguyên và không xuất lại trong response; resume không tạo tài khoản/phiên mới.
   */
  private handleResumeRequest(pending: PendingRequest): void {
    const row = exactKeys(pending.request.body, ['resume_token']);
    const token = text(row.resume_token, 'resume_token', 64, 64);
    if (!/^[0-9a-f]{64}$/.test(token)) {
      invalid('resume_token');
    }
    pending.request.body = {};
    if (!this.checkAuthRateLimit(pending, this.sessions.usernameForToken(token))) {
      return;
    }
    const result = this.sessions.resume(token, pending.context);
    if (result.ok) {
      this.dispatcher.complete(pending, buildAuthSuccessReply({ user: result.user, idle_ttl_ms: SESSION_IDLE_MS }, 'APPLIED'),
        pending.context.binding_epoch, true);
    } else {
      this.dispatcher.complete(pending, requestError(result.code));
    }
  }
}
