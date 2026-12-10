import type { Authority } from '../auth/sessions.js';
import type { OperationReceipt, OperationsRepository } from '../storage/operations-repository.js';
import { RoomMembersRepository } from '../storage/room-members-repository.js';
import { RoomsRepository } from '../storage/rooms-repository.js';
import { bindId, type DbId, type DbReadContext } from '../storage/storage-types.js';
import { exactKeys, hexId } from '../validation/schema.js';
import { requestError, type RequestReply } from './dispatcher.js';

type User = Extract<Authority, { ok: true }>['user'];

/**
 * @brief Nối operation.get vào ledger trên kết nối đọc của dispatcher.
 * @param db Kết nối SQLite do dispatcher quản lý.
 * @param operations Ledger dùng chung; thao tác tra cứu không mở transaction ghi.
 * @return Handler đọc receipt dưới quyền do Auth vừa xác thực.
 */
export function operationLookup(db: DbReadContext, operations: OperationsRepository) {
  const rooms = new RoomsRepository(db);
  const members = new RoomMembersRepository(db);
  const ownsAttempt = db.prepare('SELECT 1 FROM attempts WHERE id = ? AND user_id = ?');

  /**
   * @brief Kiểm quyền trên tài nguyên gốc sau khi ledger đã lọc theo người tạo.
   * @param user User từ authority hiện hành.
   * @param type Loại thao tác đã ghi trong ledger.
   * @param resourceId ID phòng, bài hoặc mục ngân hàng của thao tác gốc.
   * @return true nếu user còn quyền đọc receipt đó.
   */
  function canRead(user: User, type: OperationReceipt['type'], resourceId: DbId): boolean {
    switch (type) {
      case 'admin.topic.create':
      case 'admin.topic.update':
      case 'admin.question.create':
      case 'admin.question.update':
        return user.role === 'ADMIN';
      case 'room.create':
      case 'room.configure':
      case 'room.cancel':
      case 'room.start':
      case 'room.end':
        return rooms.findById(resourceId)?.owner_id === user.user_id;
      case 'room.join':
        return members.find(resourceId, user.user_id) !== null;
      case 'room.leave':
        // Ledger đã kiểm người tạo. Sau khi rời, membership không còn nhưng receipt vẫn hợp lệ.
        return rooms.findById(resourceId) !== null;
      case 'practice.start':
      case 'answer.save':
      case 'attempt.submit':
        return ownsAttempt.get(bindId(resourceId), bindId(user.user_id)) !== undefined;
      default:
        return false;
    }
  }

  /**
   * @brief Trả receipt đã lưu hoặc found=false; lệnh đọc không phát lại mutation.
   * @param user User từ Auth, không lấy ID hay role từ body NET.
   * @param body Body operation.get chứa operation_id của lần ghi cần tra.
   * @return NET reply với effect NONE hoặc lỗi quyền.
   */
  return (user: User, body: unknown): RequestReply => {
    const operationId = hexId(exactKeys(body, ['operation_id']).operation_id, 'operation_id');
    const result = operations.lookup(user.user_id, operationId, (type, resourceId) => canRead(user, type, resourceId));
    if (!result.ok) {
      return requestError(result.error.code);
    }
    return { ok: true, effect: 'NONE', replayed: false,
      body: { found: result.value !== null, receipt: result.value }, error: null };
  };
}
