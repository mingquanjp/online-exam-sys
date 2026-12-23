/** @file Quản lý phiên trong RAM và binding với từng kết nối đang được cấp quyền. */

import { hash, randomBytes } from 'node:crypto';
import type { ConnectionContext } from '../bridge/dispatcher.js';
import type { ClockNow } from '../domain/clock.js';
import type { DeadlineTimers } from '../domain/deadline-timers.js';
import { UsersRepository, type UserRow } from '../storage/users-repository.js';
import { UserActivityRepository } from '../storage/user-activity-repository.js';
import { bindId, type DbReadContext } from '../storage/storage-types.js';
import type { JsonObject } from '../validation/schema.js';

export const SESSION_IDLE_MS = 86400000;
const PIN_GRACE_MS = 300000n;

interface Session {
  userId: string;
  authVersion: number;
  tokenHash: string;
  idleUntil: bigint;
  pinUntil: bigint;
  context: ConnectionContext | null;
}

type PublicUser = { user_id: string; username: string; display_name: string; role: 'USER' | 'ADMIN' };
export type Authority = { ok: true; user: PublicUser } | { ok: false; code: string };

/** @brief Chỉ xuất bốn trường User công khai, không serialize hash/auth_version từ hàng DB. */
export function publicUser(user: UserRow): PublicUser {
  return { user_id: user.id, username: user.username_key, display_name: user.display_name, role: user.role };
}

/** Giữ phiên và binding theo người dùng; một kết nối đóng chỉ gỡ binding mà nó còn sở hữu. */
export class Sessions {
  private readonly users;
  private readonly activities;
  private readonly roomState;
  private readonly practiceState;
  private readonly roomAttempt;
  private readonly byUser = new Map<string, Session>();
  private readonly byToken = new Map<string, Session>();
  private readonly revoked = new WeakMap<ConnectionContext, string>();
  private nextEpoch = 1n;

  /**
   * @brief Giữ phiên RAM; DB/timer và transport thuộc dispatcher, không mở socket hoặc transaction.
   * @param binding Xuất mirror sau mỗi thay quyền; Node vẫn là nguồn authority.
   * @param close Yêu cầu C đóng đúng connection/generation khi phiên bị thay/hết hạn.
   */
  constructor(db: DbReadContext, private readonly timers: Pick<DeadlineTimers, 'getDeadline'>,
    private readonly now: ClockNow, private readonly binding: (context: ConnectionContext) => void,
    private readonly close: (context: ConnectionContext, reason: string) => void,
    private readonly presenceChanged?: (userId: string) => void) {
    this.users = new UsersRepository(db);
    this.activities = new UserActivityRepository(db);
    this.roomState = db.prepare('SELECT state FROM rooms WHERE id = ?');
    this.practiceState = db.prepare("SELECT state FROM attempts WHERE id = ? AND kind = 'PRACTICE'");
    this.roomAttempt = db.prepare("SELECT CAST(id AS TEXT) AS id FROM attempts WHERE room_id = ? AND user_id = ? AND kind = 'EXAM'");
  }

  /** @brief Tra tên của token đã băm chỉ để áp rate username; không tiết lộ tên ra response. */
  usernameForToken(token: string): string | null {
    const session = this.byToken.get(hash('sha256', token, 'hex'));
    if (session === undefined) {
      return null;
    }
    return this.users.findById(session.userId)?.username_key ?? null;
  }

  /** @brief Kết nối đã bị thu hồi phải đợi C đóng, không được login/resume để tự giành quyền lại. */
  contextError(context: ConnectionContext): string | null {
    return this.revoked.get(context) ?? null;
  }

  /** @brief Login thành công mới thay phiên cũ; token rõ chỉ bàn giao cho response login. */
  create(user: UserRow, context: ConnectionContext): string {
    const token = randomBytes(32).toString('hex');
    const previous = this.byUser.get(user.id);
    if (previous !== undefined) {
      this.revoke(previous, 'SESSION_REPLACED', true);
    }
    const session: Session = { userId: user.id, authVersion: user.auth_version,
      tokenHash: hash('sha256', token, 'hex'), idleUntil: this.now().mono_ms + BigInt(SESSION_IDLE_MS),
      pinUntil: 0n, context: null };
    this.byUser.set(user.id, session);
    this.byToken.set(session.tokenHash, session);
    this.attach(session, context);
    return token;
  }

  /** @brief Resume giữ token ổn định, kiểm tài khoản/hạn rồi chuyển binding sang kết nối mới. */
  resume(token: string, context: ConnectionContext): Authority {
    const session = this.byToken.get(hash('sha256', token, 'hex'));
    if (session === undefined) {
      return { ok: false, code: 'SESSION_INVALID' };
    }
    const result = this.check(session);
    if (!result.ok) {
      return result;
    }
    if (session.context !== null) {
      this.detach(session, 'SESSION_REPLACED', true);
    }
    this.attach(session, context);
    return result;
  }

  /**
   * @brief Xác định authority hiện tại, có kiểm epoch mà caller đã giữ từ lúc bắt đầu thao tác.
   * @param epoch Epoch nội bộ, không nhận từ NET; completion cũ không được dùng binding mới.
   * @returns User đã lọc sau kiểm active/auth_version, hoặc mã lỗi phiên an toàn; không lộ hash cho consumer.
   */
  resolve(context: ConnectionContext, epoch: string | null): Authority {
    if (context.closed) {
      return { ok: false, code: 'AUTH_REQUIRED' };
    }
    const reason = this.revoked.get(context);
    if (reason !== undefined) {
      return { ok: false, code: reason };
    }
    if (context.user_id === null || epoch === null) {
      return { ok: false, code: 'AUTH_REQUIRED' };
    }
    const session = this.byUser.get(context.user_id);
    if (session === undefined || session.context !== context || context.binding_epoch !== epoch) {
      return { ok: false, code: 'SESSION_REPLACED' };
    }
    return this.check(session);
  }

  /** @brief Chỉ request nghiệp vụ đã thành công mới gia hạn idle; ping/auth thất bại không đi qua đây. */
  renew(context: ConnectionContext): void {
    if (context.user_id !== null) {
      const session = this.byUser.get(context.user_id);
      if (session?.context === context) {
        session.idleUntil = this.now().mono_ms + BigInt(SESSION_IDLE_MS);
      }
    }
  }

  /** @brief Revoke trước ACK logout, không thay reservation/bài/deadline và không đóng TCP trước ACK. */
  logout(context: ConnectionContext): void {
    const session = this.byUser.get(context.user_id!);
    if (session !== undefined && session.context === context) {
      this.revoke(session, 'AUTH_REQUIRED', false);
    }
  }

  /** @brief TCP đóng chỉ bỏ binding đúng context, token còn hạn vẫn có thể resume. */
  disconnected(context: ConnectionContext): void {
    if (context.user_id !== null) {
      const session = this.byUser.get(context.user_id);
      if (session?.context === context) {
        session.context = null;
        this.presenceChanged?.(session.userId);
      }
    }
  }

  /**
   * @brief Đọc binding còn quyền cho roster/event; không tin fd hay user_id từ request.
   * @param userId ID đã lấy từ membership/authority của server.
   * @returns Context hiện hành hoặc null nếu offline/không còn quyền.
   * @note Chỉ gọi qua dispatcher: kiểm phiên có thể revoke và phát binding/presence.
   */
  currentContext(userId: string): ConnectionContext | null {
    const session = this.byUser.get(userId);
    if (session === undefined || session.context === null || session.context.closed) {
      return null;
    }
    if (!this.check(session).ok) {
      return null;
    }
    return session.context;
  }

  /** @brief Dựng Activity từ reservation bền, kể cả thí sinh đã nộp sớm nhưng phòng chưa ENDED. */
  activity(userId: string): JsonObject {
    const ref = this.activities.find(userId);
    if (ref === null) {
      return { kind: 'NONE', room_id: null, attempt_id: null };
    }
    if (ref.kind === 'PRACTICE') {
      return { kind: 'PRACTICE', room_id: null, attempt_id: ref.id };
    }
    const attempt = this.roomAttempt.get(bindId(ref.id), bindId(userId));
    return { kind: 'ROOM', room_id: ref.id, attempt_id: attempt?.id ?? null };
  }

  /** @brief Dọn phiên quá hạn qua dispatcher; pin được đọc lại từ resource đang hoạt động trước revoke. */
  expire(): void {
    const now = this.now().mono_ms;
    for (const session of this.byUser.values()) {
      if (now >= session.idleUntil && now >= session.pinUntil) {
        this.check(session);
      }
    }
  }

  /** @brief Hạn gần nhất cho một timer đánh thức chung; không tạo timer/thread theo người dùng. */
  nextExpiry(): bigint | null {
    let nearest: bigint | null = null;
    for (const session of this.byUser.values()) {
      let expiry = session.idleUntil;
      if (session.pinUntil > expiry) {
        expiry = session.pinUntil;
      }
      if (nearest === null || expiry < nearest) {
        nearest = expiry;
      }
    }
    return nearest;
  }

  /** @brief Dọn RAM khi instance dừng; token trước restart không còn tra được. */
  stop(): void {
    this.byToken.clear();
    this.byUser.clear();
  }

  /** @brief Kiểm dữ liệu tài khoản và deadline monotonic trước khi trao quyền hoặc xóa phiên hết hạn. */
  private check(session: Session): Authority {
    const user = this.users.findById(session.userId);
    if (user === null || user.active !== 1 || user.auth_version !== session.authVersion) {
      this.revoke(session, 'SESSION_INVALID', true);
      return { ok: false, code: 'SESSION_INVALID' };
    }
    const ref = this.activities.find(session.userId);
    if (ref !== null) {
      let active: boolean;
      if (ref.kind === 'ROOM') {
        active = this.roomState.get(bindId(ref.id))?.state === 'RUNNING';
      } else {
        active = this.practiceState.get(bindId(ref.id))?.state === 'OPEN';
      }
      if (active) {
        const deadline = this.timers.getDeadline(ref);
        if (deadline === null) {
          throw new Error('Active activity requires a monotonic deadline');
        }
        if (deadline + PIN_GRACE_MS > session.pinUntil) {
          session.pinUntil = deadline + PIN_GRACE_MS;
        }
      }
    }
    const now = this.now().mono_ms;
    if (now >= session.idleUntil && now >= session.pinUntil) {
      this.revoke(session, 'SESSION_EXPIRED', true);
      return { ok: false, code: 'SESSION_EXPIRED' };
    }
    return { ok: true, user: publicUser(user) };
  }

  /** @brief Gắn epoch tăng trong instance, xuất binding trước mọi output mang quyền mới. */
  private attach(session: Session, context: ConnectionContext): void {
    if (this.nextEpoch > 9223372036854775807n) {
      throw new Error('Binding epoch exhausted');
    }
    session.context = context;
    context.user_id = session.userId;
    context.binding_epoch = (this.nextEpoch++).toString();
    this.revoked.delete(context);
    this.binding(context);
    this.presenceChanged?.(session.userId);
  }

  /** @brief Thu hồi mirror trước close, giữ epoch cũ ở ticket để C loại output cũ. */
  private detach(session: Session, reason: string, close: boolean): void {
    const context = session.context;
    session.context = null;
    if (context !== null && !context.closed) {
      context.user_id = null;
      context.binding_epoch = null;
      this.revoked.set(context, reason);
      this.binding(context);
      if (close) {
        this.close(context, reason);
      }
      this.presenceChanged?.(session.userId);
    }
  }

  /** @brief Xóa cả hai chỉ mục token/user cùng một lượt dispatcher, không đụng dữ liệu SQLite. */
  private revoke(session: Session, reason: string, close: boolean): void {
    this.byToken.delete(session.tokenHash);
    this.byUser.delete(session.userId);
    this.detach(session, reason, close);
  }
}
