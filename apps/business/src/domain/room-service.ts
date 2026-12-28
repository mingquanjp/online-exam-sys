/** @file Quản lý vòng đời phòng, roster và deadline; phối hợp sinh đề/chốt bài trên transaction chung. */

import { publicUser } from '../auth/sessions.js';
import { loadDeadlineCommit } from '../bridge/load-metrics.js';
import { CatalogRepository } from '../storage/catalog-repository.js';
import { AttemptGenerator } from '../storage/attempt-generator.js';
import { withTransaction, type TransactionResult } from '../storage/database.js';
import { OperationsRepository, type OperationReceipt } from '../storage/operations-repository.js';
import { RoomMembersRepository } from '../storage/room-members-repository.js';
import { RoomsRepository, type RoomRow } from '../storage/rooms-repository.js';
import { UsersRepository } from '../storage/users-repository.js';
import { UserActivityRepository } from '../storage/user-activity-repository.js';
import { bindId, prepareWrite, type CancelReason, type DbReadContext, type RoomConfig } from '../storage/storage-types.js';
import { exactKeys, hexId, id, integer, text,
  ValidationError, type JsonObject } from '../validation/schema.js';
import { channelLimits } from '../validation/strict-json.js';
import { parseRoomConfig, parseRoomList } from '../validation/room-config.js';
import { ActivityReservations } from './activity.js';
import { AttemptFinalizer } from './attempt-finalizer.js';
import { admitBeforeDeadline, clockNow, restoreWaitingDeadline, type ClockNow, type ClockReading } from './clock.js';
import type { DeadlineTimers } from './deadline-timers.js';
import { canonicalOperation } from './operation-fingerprint.js';

export const ROOM_READ_TYPES = ['room.list', 'room.get', 'operation.get'] as const;
export const ROOM_WRITE_TYPES = ['room.create', 'room.configure', 'room.join', 'room.leave', 'room.cancel', 'room.start', 'room.end'] as const;

const MAX_VERSION = 2147483647;
const WAITING_MS = 1800000;
const EXPIRY_RETRY_MS = 1000n;
const FINALIZATION_RETRIES = 3;
// Chừa envelope NET của response; roster tối đa 50 được kiểm riêng trước trả.
const MAX_BODY_BYTES = channelLimits('NET').bytes - (Buffer.byteLength(JSON.stringify({
  v: 1, kind: 'response', request_id: '0'.repeat(32), type: 'room.configure',
  operation_id: '0'.repeat(32), ok: true, effect: 'APPLIED', replayed: false, body: null, error: null,
})) - 4);

type RoomWrite = (typeof ROOM_WRITE_TYPES)[number];
type RoomChangeReason = 'MEMBERSHIP' | 'CONFIG' | 'PRESENCE' | 'CANCELLED' | 'STARTED' | 'ENDED';
export type RoomResult = TransactionResult<{ body: JsonObject; replayed: boolean }>;
interface RoomOptions {
  connected: (userId: string) => boolean;
  changed: (roomId: string, members: string[], reason: RoomChangeReason) => void;
  allowsNewWrite: (type: RoomWrite, alreadyInRoom: boolean) => boolean;
  finalizationFailed?: () => void;
  now?: ClockNow;
}

/** @brief Dựng lỗi nghiệp vụ an toàn; không đưa hàng DB hoặc input vào diagnostic. */
function failure(code: string, details: JsonObject = {}): RoomResult {
  return { ok: false, error: { code, effect: 'NONE', details } };
}

/**
 * @brief Kiểm và chuẩn hóa body lệnh ghi phòng trước khi tạo fingerprint.
 * @param type Lệnh quyết định schema; ID giữ dạng chuỗi int64.
 * @param body Input chưa tin cậy, ném ValidationError khi không đúng schema.
 * @returns Body đã chuẩn hóa, chưa ghi DB hoặc tạo receipt.
 */
function parseRoomWriteBody(type: RoomWrite, body: unknown): JsonObject {
  if (type === 'room.create' || type === 'room.configure') {
    let keys = ['name', 'config'];
    if (type === 'room.configure') {
      keys = [...keys, 'room_id', 'expected_config_version'];
    }
    const row = exactKeys(body, keys);
    const result: JsonObject = { name: text(row.name, 'name', 1, 100, { trim: true }), config: parseRoomConfig(row.config) };
    if (type === 'room.configure') {
      result.room_id = id(row.room_id, 'room_id');
      result.expected_config_version = integer(row.expected_config_version, 0, MAX_VERSION, 'expected_config_version');
    }
    return result;
  }
  if (type === 'room.start') {
    const row = exactKeys(body, ['room_id', 'expected_config_version']);
    return { room_id: id(row.room_id, 'room_id'),
      expected_config_version: integer(row.expected_config_version, 0, MAX_VERSION, 'expected_config_version') };
  }
  const row = exactKeys(body, ['room_id']);
  return { room_id: id(row.room_id, 'room_id') };
}

/** Nối các repository với timer và callback báo thay đổi, chỉ cập nhật lịch sau commit. */
export class RoomService {
  private readonly rooms;
  private readonly members;
  private readonly users;
  private readonly activities;
  private readonly reservations;
  private readonly catalog;
  private readonly operations;
  private readonly ownAttempt;
  private readonly generator;
  private readonly finalizer;
  private readonly startAttempts;
  private readonly now: ClockNow;

  /**
   * @brief Dùng DB/timer dispatcher; module sở hữu transaction use case, không sở hữu kết nối.
   * @param db Kết nối đã migrate, cùng kết nối mà dispatcher và repository đang dùng.
   * @param timers Registry deadline mượn; caller dọn khi shutdown.
   * @param options Presence/event/admission từ runtime; callback event chỉ chạy sau commit.
   * @note Startup xử lý WAITING quá hạn trước ready; chưa có binding nên không phát event lúc khôi phục.
   */
  constructor(private readonly db: DbReadContext, private readonly timers: DeadlineTimers,
    private readonly options: RoomOptions) {
    this.rooms = new RoomsRepository(db);
    this.members = new RoomMembersRepository(db);
    this.users = new UsersRepository(db);
    this.activities = new UserActivityRepository(db);
    this.reservations = new ActivityReservations(db);
    this.catalog = new CatalogRepository(db);
    this.operations = new OperationsRepository(db);
    this.ownAttempt = db.prepare('SELECT CAST(id AS TEXT) AS id FROM attempts WHERE room_id = ? AND user_id = ?');
    this.generator = new AttemptGenerator(db);
    this.finalizer = new AttemptFinalizer(db);
    this.startAttempts = prepareWrite(db, `UPDATE attempts SET started_at = ?, deadline_at = ?
      WHERE room_id = ? AND state = 'OPEN'`);
    this.now = options.now ?? clockNow;
    // Khôi phục đúng thời gian còn lại, không cấp lại 30 phút khi restart.
    const waiting = db.prepare("SELECT CAST(id AS TEXT) AS id, waiting_expires_at FROM rooms WHERE state = 'WAITING'");
    for (const row of waiting.all()) {
      const roomId = row.id as string;
      const deadline = restoreWaitingDeadline(row.waiting_expires_at as number, this.now);
      this.timers.register({ kind: 'ROOM', id: roomId }, deadline, () => this.expireWaitingRoom(roomId));
      if (deadline <= this.now().mono_ms) {
        this.expireWaitingRoom(roomId, true);
      }
    }
  }

  /**
   * @brief Điểm vào đồng bộ sau auth; không tin user_id hoặc role do request tự khai.
   * @param type Một trong các API room core hoặc operation.get đã khai báo.
   * @param userId User do authority đã kiểm ở lượt dispatcher hiện tại, null khi chưa auth.
   * @param operationId ID envelope đã validate cho W, null cho R.
   * @param body Body không tin cậy, phải qua schema nghiệp vụ tại đây.
   * @returns DTO đã lọc sau commit/read, hoặc lỗi nghiệp vụ an toàn.
   */
  handle(type: string, userId: string | null, operationId: string | null, body: unknown): RoomResult {
    if (userId === null) {
      return failure('AUTH_REQUIRED');
    }
    try {
      if (ROOM_READ_TYPES.includes(type as (typeof ROOM_READ_TYPES)[number])) {
        return this.handleRoomRead(type, userId, body);
      }
      if (ROOM_WRITE_TYPES.includes(type as RoomWrite) && operationId !== null) {
        return this.handleRoomWrite(type as RoomWrite, userId, operationId, body);
      }
      return failure('INVALID_ARGUMENT');
    } catch (error) {
      if (error instanceof ValidationError) {
        const details: JsonObject = {};
        if (error.field !== null) {
          details.field = error.field;
        }
        return failure('INVALID_ARGUMENT', details);
      }
      throw error;
    }
  }

  /** @brief Presence chỉ thông báo phòng hiện hành; không xóa membership khi logout/disconnect. */
  presenceChanged(userId: string): void {
    const ref = this.activities.find(userId);
    if (ref?.kind === 'ROOM') {
      this.publishRoomChange(ref.id, 'PRESENCE');
    }
  }

  /**
   * @brief Báo thay đổi phòng cho runtime để gửi hint tới các thành viên hiện tại.
   * @param roomId Phòng có roster cần đọc lại.
   * @param reason Loại thay đổi; với mutation chỉ gọi sau commit.
   * @note Runtime kiểm binding và BP credit; hint yêu cầu client đọc trạng thái mới.
   */
  private publishRoomChange(roomId: string, reason: RoomChangeReason): void {
    this.options.changed(roomId, this.members.list(roomId).map((member) => member.user_id), reason);
  }

  /**
   * @brief Ghi hủy và nhả đúng activity trong transaction của caller; giữ nguyên roster.
   * @param room Phòng đã được caller kiểm WAITING và quyền/hạn tương ứng.
   * @param cancelledAt UTC do server đọc trong transaction, không lấy từ client.
   * @param reason Chủ hủy còn hạn hoặc server xác định đã hết hạn.
   * @returns DTO terminal; caller ghi receipt nếu có và commit trước event/dọn timer.
   */
  private cancelWaitingRoom(room: RoomRow, cancelledAt: number, reason: CancelReason): JsonObject {
    if (!this.rooms.cancel(room.id, cancelledAt, reason)) {
      throw new Error('Expected a WAITING room');
    }
    for (const member of this.members.list(room.id)) {
      this.reservations.release(member.user_id, { kind: 'ROOM', id: room.id });
    }
    return { room_id: room.id, state: 'CANCELLED', cancelled_at: cancelledAt, cancel_reason: reason };
  }

  /**
   * @brief Callback nội bộ qua dispatcher, hoặc bảo trì startup trước ready; không cần client online.
   * @param roomId Phòng gắn với timer chờ; luôn đọc lại state để bỏ callback cũ sau start.
   * @param startup Không phát event; lỗi DB làm startup thất bại thay vì phục vụ phòng chưa bảo trì.
   * @note Lỗi rollback được hẹn lại sau một giây, vẫn giữ deadline cũ để khóa mutation quá hạn.
   */
  private expireWaitingRoom(roomId: string, startup = false): void {
    const ref = { kind: 'ROOM' as const, id: roomId };
    const result = withTransaction(this.db, () => {
      const room = this.rooms.findById(roomId);
      if (room === null || room.state !== 'WAITING') {
        return { ok: true as const, value: false };
      }
      const deadline = this.timers.getDeadline(ref);
      if (deadline === null) {
        throw new Error('WAITING room requires a deadline');
      }
      const current = this.now();
      if (current.mono_ms < deadline) {
        return { ok: true as const, value: false };
      }
      this.cancelWaitingRoom(room, current.utc_ms, 'WAIT_TIMEOUT');
      return { ok: true as const, value: true };
    });
    if (!result.ok) {
      if (startup || result.error.effect === 'UNKNOWN') {
        throw new Error('Could not commit WAITING expiry');
      }
      this.timers.retry(ref, this.now().mono_ms + EXPIRY_RETRY_MS, () => this.expireWaitingRoom(roomId));
      return;
    }
    if (result.value) {
      this.timers.cancel(ref);
      if (!startup) {
        this.publishRoomChange(roomId, 'CANCELLED');
      }
    }
  }

  /**
   * @brief Chốt RUNNING bằng finalizer dùng chung, không đưa outcome chứa điểm vào ACK/event.
   * @param room Phòng đã được kiểm state/quyền; caller sở hữu transaction trên cùng DB.
   * @param current Mốc server ngay trước chốt; bằng/quá deadline luôn dùng TIME_EXPIRED.
   * @returns DTO kết thúc hoặc lỗi; caller ghi receipt nếu có và commit trước công bố.
   */
  private endRunningRoom(room: RoomRow, current: ClockReading): TransactionResult<JsonObject> {
    const deadline = this.timers.getDeadline({ kind: 'ROOM', id: room.id });
    if (deadline === null) {
      throw new Error('RUNNING room requires a deadline');
    }
    let cause: 'HOST_END' | 'DEADLINE' = 'HOST_END';
    if (current.mono_ms >= deadline) {
      cause = 'DEADLINE';
    }
    const finalized = this.finalizer.finalizeRoom(room.id, cause, current.utc_ms);
    if (!finalized.ok) {
      return finalized;
    }
    return { ok: true, value: { room_id: room.id, state: 'ENDED', ended_at: current.utc_ms } };
  }

  /**
   * @brief Timer thi chạy qua dispatcher, chốt cả phòng dù không có client online.
   * @param roomId Phòng đã start; đọc lại state để callback cũ không chấm/công bố lần nữa.
   * @param retries Số lần thử lại đã dùng sau rollback; tối đa ba lần, không đổi deadline.
   * @note Hết lượt vẫn giữ hạn khóa write và báo lỗi nội bộ; chủ có thể gọi room.end để thử tiếp.
   */
  private expireRunningRoom(roomId: string, retries = 0): void {
    const ref = { kind: 'ROOM' as const, id: roomId };
    let measuredDeadline: bigint | null = null;
    const result = withTransaction(this.db, () => {
      const room = this.rooms.findById(roomId);
      if (room === null || room.state !== 'RUNNING') {
        return { ok: true as const, value: false };
      }
      const deadline = this.timers.getDeadline(ref);
      if (deadline === null) {
        throw new Error('RUNNING room requires a deadline');
      }
      const current = this.now();
      if (current.mono_ms < deadline) {
        return { ok: true as const, value: false };
      }
      measuredDeadline = deadline;
      const ended = this.endRunningRoom(room, current);
      if (!ended.ok) {
        return ended;
      }
      return { ok: true as const, value: true };
    });
    if (!result.ok) {
      if (result.error.effect === 'UNKNOWN') {
        throw new Error('Could not determine exam finalization outcome');
      }
      if (retries < FINALIZATION_RETRIES) {
        this.timers.retry(ref, this.now().mono_ms + EXPIRY_RETRY_MS,
          () => this.expireRunningRoom(roomId, retries + 1));
      } else {
        this.options.finalizationFailed?.();
      }
      return;
    }
    if (result.value) {
      loadDeadlineCommit(this.db, measuredDeadline!, this.now().mono_ms);
      this.timers.cancel(ref);
      this.publishRoomChange(roomId, 'ENDED');
    }
  }

  /**
   * @brief Dựng DTO tổng quan phòng với danh sách trường công khai cố định.
   * @param room Hàng phòng do repository trả; đọc thêm owner và số thành viên.
   * @returns RoomSummary không chứa password hash hoặc bài của thành viên khác.
   */
  private buildRoomSummary(room: RoomRow): JsonObject {
    return { room_id: room.id, name: room.name, owner: publicUser(this.users.findById(room.owner_id)!),
      state: room.state, member_count: this.members.count(room.id), capacity: room.capacity,
      config: { topic_id: room.topic_id, easy_count: room.easy_count, medium_count: room.medium_count,
        hard_count: room.hard_count, duration_seconds: room.duration_seconds }, config_version: room.config_version,
      created_at: room.created_at, waiting_expires_at: room.waiting_expires_at,
      cancelled_at: room.cancelled_at, cancel_reason: room.cancel_reason, started_at: room.started_at,
      deadline_at: room.deadline_at, ended_at: room.ended_at };
  }

  /**
   * @brief Tính thời gian phòng còn lại từ deadline monotonic đang giữ trong instance.
   * @param room Phòng có lịch chờ/thi đã đăng ký; thiếu lịch là lỗi invariant.
   * @returns Số mili giây còn lại, tối thiểu 0; không đọc đồng hồ từ client.
   */
  private getRemainingRoomTimeMs(room: RoomRow): number {
    const deadline = this.timers.getDeadline({ kind: 'ROOM', id: room.id });
    if (deadline === null) {
      throw new Error('Active room requires a monotonic deadline');
    }
    return Math.max(0, Number(deadline - this.now().mono_ms));
  }

  /**
   * @brief Trả lỗi nếu phòng không còn WAITING hoặc đã hết hạn nhận lệnh mới.
   * @param room Phòng hiện hành trong transaction, sau bước tra receipt.
   * @returns Mã lỗi hoặc null khi được tiếp tục; không tự đổi state hay commit DB.
   */
  private getWaitingRoomError(room: RoomRow): string | null {
    if (room.state === 'CANCELLED') {
      return 'ROOM_CANCELLED';
    }
    if (room.state !== 'WAITING') {
      return 'ROOM_NOT_WAITING';
    }
    if (this.getRemainingRoomTimeMs(room) === 0) {
      return 'ROOM_WAIT_EXPIRED';
    }
    return null;
  }

  /**
   * @brief Kiểm role hiện hành rồi quyền tài nguyên gốc của receipt, dùng chung giữa các domain.
   * @param userId Người gọi đã xác thực, không lấy ID từ body để chọn tài khoản.
   * @param type Loại mutation đã lưu trong ledger.
   * @param resourceId Tài nguyên gốc của receipt, không phải tài nguyên của yêu cầu mới.
   * @returns true nếu role và quyền tài nguyên hiện hành cho phép đọc/replay.
   * @note Chỉ gọi trong lookup đã giới hạn user+operation; không theo reservation/state của W mới.
   */
  canReadReceipt(userId: string, type: OperationReceipt['type'], resourceId: string): boolean {
    const user = this.users.findById(userId);
    if (type.startsWith('admin.')) {
      return user?.role === 'ADMIN';
    }
    if (user?.role !== 'USER') {
      return false;
    }
    if (type.startsWith('room.')) {
      const room = this.rooms.findById(resourceId);
      if (room === null) {
        return false;
      }
      if (type === 'room.leave') {
        return true; // lookup đã giới hạn user+op; người đã leave vẫn tra receipt của mình.
      }
      if (type === 'room.join') {
        return this.members.find(resourceId, userId) !== null;
      }
      return room.owner_id === userId;
    }
    return this.db.prepare('SELECT 1 FROM attempts WHERE id = ? AND user_id = ?')
      .get(bindId(resourceId), bindId(userId)) !== undefined;
  }

  /**
   * @brief Xử lý truy vấn danh sách, chi tiết phòng hoặc receipt theo quyền hiện hành.
   * @param type Lệnh đọc đã được handle phân loại.
   * @param userId Danh tính đã xác thực để kiểm membership/quyền receipt.
   * @param body Input cần kiểm theo schema của từng lệnh.
   * @returns DTO đã lọc hoặc lỗi; không ghi thay đổi nghiệp vụ.
   */
  private handleRoomRead(type: string, userId: string, body: unknown): RoomResult {
    if (type === 'operation.get') {
      const row = exactKeys(body, ['operation_id']);
      // Envelope operation_id của R luôn null; ID cần tra nằm trong body.
      const operationId = hexId(row.operation_id, 'operation_id');
      const found = this.operations.lookup(userId, operationId,
        (receiptType, resourceId) => this.canReadReceipt(userId, receiptType, resourceId));
      if (!found.ok) {
        return failure(found.error.code);
      }
      return { ok: true, value: { body: { found: found.value !== null, receipt: found.value }, replayed: false } };
    }
    if (type === 'room.list') {
      const input = parseRoomList(body);
      const remaining: (number | null)[] = [];
      let page;
      const extra: JsonObject = {};
      if ('directory' in input && input.directory) {
        const result = this.rooms.directory(input.after_id, input.limit, input.state, input.directory.query, input.directory.open_only);
        extra.directory = { counts: result.counts, remaining_ms: remaining };
        page = result;
      } else {
        page = this.rooms.list(input.after_id, input.limit, input.state);
      }
      const items: JsonObject[] = [];
      let hasMore = page.has_more;
      for (const room of page.items) {
        const next = this.buildRoomSummary(room);
        if (extra.directory) {
          const active = room.state === 'WAITING' || room.state === 'RUNNING';
          remaining.push(active ? this.getRemainingRoomTimeMs(room) : null);
        }
        if (Buffer.byteLength(JSON.stringify({ ...extra, items: [...items, next], has_more: true, next_after: room.id })) > MAX_BODY_BYTES) {
          remaining.pop();
          hasMore = true;
          break;
        }
        items.push(next);
      }
      let nextAfter: string | null = null;
      if (hasMore && items.length > 0) {
        nextAfter = items[items.length - 1].room_id as string;
      }
      return { ok: true, value: { body: { ...extra, items, has_more: hasMore, next_after: nextAfter }, replayed: false } };
    }
    const row = exactKeys(body, ['room_id']);
    const roomId = id(row.room_id, 'room_id');
    const room = this.rooms.findById(roomId);
    if (room === null) {
      return failure('NOT_FOUND');
    }
    if (this.members.find(roomId, userId) === null) {
      return failure('FORBIDDEN');
    }
    const members = this.members.list(roomId).map((member) => ({
      user: publicUser(this.users.findById(member.user_id)!), is_owner: member.user_id === room.owner_id,
      connected: this.options.connected(member.user_id),
    }));
    let remaining: number | null = null;
    let waitingRemaining: number | null = null;
    if (room.state === 'WAITING') {
      waitingRemaining = this.getRemainingRoomTimeMs(room);
    } else if (room.state === 'RUNNING') {
      remaining = this.getRemainingRoomTimeMs(room);
    } else if (room.state === 'ENDED') {
      remaining = 0;
    }
    const view = { room: this.buildRoomSummary(room), members,
      my_attempt_id: this.ownAttempt.get(bindId(roomId), bindId(userId))?.id ?? null,
      server_time_ms: this.now().utc_ms, remaining_ms: remaining, waiting_remaining_ms: waitingRemaining,
      accepts_members: room.state === 'WAITING' && waitingRemaining !== 0 && members.length < room.capacity };
    if (Buffer.byteLength(JSON.stringify(view)) > MAX_BODY_BYTES) {
      return failure('RESOURCE_LIMIT');
    }
    return { ok: true, value: { body: view, replayed: false } };
  }

  /**
   * @brief Kiểm đủ nguồn câu đang được phép dùng theo cấu hình tạo/sửa phòng.
   * @param config Cấu hình đã validate; chỉ đọc số đếm, không sinh đề hay lấy đáp án.
   * @returns Lỗi INSUFFICIENT_QUESTIONS kèm số đếm, hoặc null nếu đủ nguồn.
   */
  private getQuestionAvailabilityError(config: RoomConfig): RoomResult | null {
    const available = this.catalog.available(config.topic_id);
    if (available.easy < config.easy_count || available.medium < config.medium_count || available.hard < config.hard_count) {
      return failure('INSUFFICIENT_QUESTIONS', { available });
    }
    return null;
  }

  /**
   * @brief Điều phối lệnh ghi phòng: kiểm quyền, replay, transaction rồi cập nhật timer/event.
   * @param type Lệnh phòng đã được handle phân loại.
   * @param userId Danh tính server đã kiểm, không lấy từ body.
   * @param operationId ID giữ nguyên khi retry cùng thao tác.
   * @param body Input cần validate trước khi tạo fingerprint.
   * @returns Kết quả đã commit hoặc lỗi; receipt được ghi cùng thay đổi để tránh áp dụng trùng.
   * @note Generator/finalizer dùng chung transaction; chỉ thay lịch RAM sau commit.
   */
  private handleRoomWrite(type: RoomWrite, userId: string, operationId: string, body: unknown): RoomResult {
    // Bước 1: Chuẩn hóa lệnh và kiểm quyền chủ phòng trước khi đọc receipt.
    const request = parseRoomWriteBody(type, body);
    const roomId = request.room_id as string | undefined;
    let existing: RoomRow | null = null;
    if (roomId !== undefined) {
      existing = this.rooms.findById(roomId);
    }
    if (roomId !== undefined && existing === null) {
      return failure('NOT_FOUND');
    }
    if ((type === 'room.configure' || type === 'room.cancel' || type === 'room.start' || type === 'room.end') &&
        existing?.owner_id !== userId) {
      return failure('FORBIDDEN');
    }
    // Bước 2: Trả kết quả đã commit trước khi xét ngân sách dung lượng cho lượt ghi mới.
    const { sha256_hex: fingerprint } = canonicalOperation(type, request as Parameters<typeof canonicalOperation>[1]);
    const replay = this.operations.lookup(userId, operationId,
      (receiptType, resourceId) => this.canReadReceipt(userId, receiptType, resourceId), fingerprint);
    if (!replay.ok) {
      return failure(replay.error.code);
    }
    if (replay.value !== null) {
      return { ok: true, value: { body: replay.value.body, replayed: true } };
    }
    const alreadyInRoom = existing !== null && this.members.find(existing.id, userId) !== null;
    // Filesystem sampling nằm ngoài transaction; phép đọc/leave/replay vẫn được phục vụ khi gần đầy.
    if (!this.options.allowsNewWrite(type, alreadyInRoom)) {
      return failure('RESOURCE_LIMIT');
    }
    let createdDeadline: bigint | null = null;
    let examDeadline: bigint | null = null;
    let cancelled = false;
    let ended = false;
    // Bước 3: Đổi trạng thái phòng, thành viên, bài và receipt trong cùng transaction tùy lệnh.
    const result = withTransaction(this.db, () => {
      // Tạo phòng: giữ chỗ chủ phòng và ghi receipt cùng bản ghi phòng mới.
      if (type === 'room.create') {
        const config = request.config as RoomConfig;
        const error = this.getQuestionAvailabilityError(config);
        if (error !== null) {
          return error;
        }
        if (this.activities.find(userId) !== null) {
          return failure('ACTIVE_ACTIVITY');
        }
        const createdClock = this.now();
        const createdAt = createdClock.utc_ms;
        createdDeadline = createdClock.mono_ms + BigInt(WAITING_MS);
        const createdId = this.rooms.create({ ...config, owner_id: userId, name: request.name as string, created_at: createdAt });
        this.members.add(createdId, userId, createdAt);
        const reserved = this.reservations.reserve(userId, { kind: 'ROOM', id: createdId });
        if (!reserved.ok) {
          return reserved;
        }
        const saved = { room_id: createdId, config_version: 1 };
        this.operations.record(userId, operationId, createdId, fingerprint, { type, body: saved }, createdAt);
        return { ok: true as const, value: { body: saved, replayed: false } };
      }
      const room = this.rooms.findById(request.room_id as string);
      if (room === null) {
        return failure('NOT_FOUND');
      }

      // Kết thúc phòng: chốt bài qua finalizer; phòng đã ENDED trả trạng thái hiện có.
      if (type === 'room.end') {
        if (room.owner_id !== userId) {
          return failure('FORBIDDEN');
        }
        let saved: JsonObject;
        const current = this.now();
        if (room.state === 'ENDED') {
          saved = { room_id: room.id, state: room.state, ended_at: room.ended_at };
        } else {
          if (room.state !== 'RUNNING') {
            return failure('ROOM_NOT_RUNNING');
          }
          const finalized = this.endRunningRoom(room, current);
          if (!finalized.ok) {
            return finalized;
          }
          saved = finalized.value;
          ended = true;
        }
        this.operations.record(userId, operationId, room.id, fingerprint, { type, body: saved }, current.utc_ms);
        return { ok: true as const, value: { body: saved, replayed: false } };
      }

      // Hủy phòng chờ: phân biệt chủ hủy với hết hạn, không tạo attempt/điểm.
      if (type === 'room.cancel') {
        if (room.owner_id !== userId) {
          return failure('FORBIDDEN');
        }
        let saved: JsonObject;
        const current = this.now();
        if (room.state === 'CANCELLED') {
          saved = { room_id: room.id, state: room.state,
            cancelled_at: room.cancelled_at, cancel_reason: room.cancel_reason };
        } else {
          if (room.state !== 'WAITING') {
            return failure('ROOM_NOT_WAITING');
          }
          const deadline = this.timers.getDeadline({ kind: 'ROOM', id: room.id });
          if (deadline === null) {
            throw new Error('WAITING room requires a deadline');
          }
          let reason: CancelReason = 'HOST_CANCEL';
          if (current.mono_ms >= deadline) {
            reason = 'WAIT_TIMEOUT';
          }
          saved = this.cancelWaitingRoom(room, current.utc_ms, reason);
          cancelled = true;
        }
        this.operations.record(userId, operationId, room.id, fingerprint, { type, body: saved }, current.utc_ms);
        return { ok: true as const, value: { body: saved, replayed: false } };
      }

      // Start/configure/join/leave còn lại chỉ nhận khi phòng chờ vẫn trong hạn.
      const stateError = this.getWaitingRoomError(room);
      if (stateError !== null) {
        return failure(stateError);
      }
      // getWaitingRoomError đã kiểm lịch tồn tại; trong dispatcher đồng bộ không có callback xen giữa.
      const deadline = this.timers.getDeadline({ kind: 'ROOM', id: room.id })!;

      // Bắt đầu thi: kiểm roster, sinh toàn bộ đề rồi chuyển RUNNING trong cùng transaction.
      if (type === 'room.start') {
        if (room.owner_id !== userId) {
          return failure('FORBIDDEN');
        }
        if (room.config_version !== request.expected_config_version) {
          return failure('VERSION_CONFLICT', { current_version: room.config_version });
        }
        const roster = this.members.list(room.id).map((member) => member.user_id);
        if (roster.length === 0 || roster.length > room.capacity || !roster.includes(userId)) {
          throw new Error('Room start requires its owner and a valid roster');
        }
        if (admitBeforeDeadline(this.db, deadline, this.now) === null) {
          return failure('ROOM_WAIT_EXPIRED');
        }
        // Generator kiểm lại kho active và tạo toàn bộ snapshot trong chính transaction này.
        const prepared = this.generator.prepareRoomAttempts(room.id, roster, room);
        if (!prepared.ok) {
          return prepared;
        }
        // Chỉ tính giờ thi sau khi sinh xong đề; nếu đã hết hạn chờ thì rollback cả lượt.
        const started = admitBeforeDeadline(this.db, deadline, this.now);
        if (started === null) {
          return failure('ROOM_WAIT_EXPIRED');
        }
        const durationMs = room.duration_seconds * 1000;
        const deadlineAt = started.utc_ms + durationMs;
        const updated = this.startAttempts.run(started.utc_ms, deadlineAt, bindId(room.id));
        const ownAttempt = prepared.value.find((attempt) => attempt.user_id === userId);
        if (updated.changes !== BigInt(roster.length) || ownAttempt === undefined ||
            !this.rooms.start(room.id, room.config_version, started.utc_ms, deadlineAt)) {
          throw new Error('Room start did not prepare the whole roster');
        }
        examDeadline = started.mono_ms + BigInt(durationMs);
        const saved = { room_id: room.id, state: 'RUNNING', started_at: started.utc_ms,
          deadline_at: deadlineAt, my_attempt_id: ownAttempt.attempt_id };
        this.operations.record(userId, operationId, room.id, fingerprint, { type, body: saved }, started.utc_ms);
        return { ok: true as const, value: { body: saved, replayed: false } };
      }
      if (type === 'room.configure') {
        const config = request.config as RoomConfig;
        const error = this.getQuestionAvailabilityError(config);
        if (error !== null) {
          return error;
        }
        if (room.config_version !== request.expected_config_version) {
          return failure('VERSION_CONFLICT', { current_version: room.config_version });
        }
        if (room.config_version === MAX_VERSION) {
          return failure('RESOURCE_LIMIT');
        }
        const admitted = admitBeforeDeadline(this.db, deadline, this.now);
        if (admitted === null) {
          return failure('ROOM_WAIT_EXPIRED');
        }
        this.rooms.configure(room.id, room.config_version, request.name as string, config);
        const saved = { room_id: room.id, config_version: room.config_version + 1 };
        this.operations.record(userId, operationId, room.id, fingerprint, { type, body: saved }, admitted.utc_ms);
        return { ok: true as const, value: { body: saved, replayed: false } };
      }

      // Tham gia/rời: kiểm activity và capacity trước khi đổi membership/reservation.
      const joined = this.members.find(room.id, userId) !== null;
      if (type === 'room.join') {
        const current = this.activities.find(userId);
        if (current !== null && (current.kind !== 'ROOM' || current.id !== room.id)) {
          return failure('ACTIVE_ACTIVITY');
        }
        if (!joined && this.members.count(room.id) >= room.capacity) {
          return failure('ROOM_FULL');
        }
      } else if (room.owner_id === userId) {
        return failure('OWNER_CANNOT_LEAVE');
      }
      const admitted = admitBeforeDeadline(this.db, deadline, this.now);
      if (admitted === null) {
        return failure('ROOM_WAIT_EXPIRED');
      }
      if (type === 'room.join') {
        if (!joined) {
          this.members.add(room.id, userId, admitted.utc_ms);
        }
        const reserved = this.reservations.reserve(userId, { kind: 'ROOM', id: room.id });
        if (!reserved.ok) {
          return reserved;
        }
      } else {
        this.members.remove(room.id, userId);
        this.reservations.release(userId, { kind: 'ROOM', id: room.id });
      }
      const saved: JsonObject = { room_id: room.id };
      if (type === 'room.join') {
        saved.joined = true;
      } else {
        saved.left = true;
      }
      this.operations.record(userId, operationId, room.id, fingerprint, { type, body: saved }, admitted.utc_ms);
      return { ok: true as const, value: { body: saved, replayed: false } };
    });
    // Bước 4: Đồng bộ lịch RAM và báo thay đổi chỉ sau khi DB đã commit.
    if (result.ok) {
      const savedId = result.value.body.room_id as string;
      if (type === 'room.create') {
        // Giữ deadline monotonic đã tính lúc tạo phòng, kể cả khi ACK đến sau.
        this.timers.register({ kind: 'ROOM', id: savedId }, createdDeadline!, () => this.expireWaitingRoom(savedId));
      }
      if (type === 'room.start') {
        this.timers.register({ kind: 'ROOM', id: savedId }, examDeadline!, () => this.expireRunningRoom(savedId));
      }
      if (type === 'room.end') {
        if (ended) {
          this.timers.cancel({ kind: 'ROOM', id: savedId });
          this.publishRoomChange(savedId, 'ENDED');
        }
      } else if (type === 'room.cancel') {
        if (cancelled) {
          this.timers.cancel({ kind: 'ROOM', id: savedId });
          this.publishRoomChange(savedId, 'CANCELLED');
        }
      } else {
        let reason: RoomChangeReason = 'MEMBERSHIP';
        if (type === 'room.configure') {
          reason = 'CONFIG';
        } else if (type === 'room.start') {
          reason = 'STARTED';
        }
        this.publishRoomChange(savedId, reason);
      }
    }
    return result;
  }
}
