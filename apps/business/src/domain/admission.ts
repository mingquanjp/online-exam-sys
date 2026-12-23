/** @file Dùng ngân sách dữ liệu và dung lượng đĩa để quyết định nhận thao tác mới theo loại lệnh. */

import { statfsSync, statSync } from 'node:fs';
import { WRITE_TYPES } from '../validation/envelope.js';

const MIB = 1024n * 1024n;
const DATABASE_LIMIT = 768n * MIB;
const OPERATIONS_LIMIT = 900_000;
const MINIMUM_FREE_SPACE = 1024n * MIB;

const NEW_WORK = new Set<string>([
  'auth.register', 'room.create', 'room.configure', 'room.join', 'room.start', 'practice.start',
  ...WRITE_TYPES.filter((type) => type.startsWith('admin.')),
]);

interface AdmissionCapacity {
  databaseBytes: bigint;
  freeBytes: bigint;
}

/**
 * @brief Đo kích thước DB và WAL cùng dung lượng còn dùng được trên filesystem (04 §5.3).
 * @param databasePath Đường dẫn DB đã resolve từ cấu hình server.
 * @returns Số byte DB+WAL và số byte khả dụng cho tiến trình.
 * @note WAL chưa tồn tại tính là 0 byte. Lỗi đo khác được ném để caller ghi chẩn đoán và hạn chế nhận mới.
 */
export function readAdmissionCapacity(databasePath: string): AdmissionCapacity {
  const database = statSync(databasePath, { bigint: true });
  const wal = statSync(`${databasePath}-wal`, { bigint: true, throwIfNoEntry: false });
  const filesystem = statfsSync(databasePath, { bigint: true });
  return { databaseBytes: database.size + (wal?.size ?? 0n), freeBytes: filesystem.bavail * filesystem.bsize };
}

/**
 * @brief Áp ma trận C08 cho thao tác mới sau bước kiểm quyền và tra replay (03 §12.3).
 * @param type Loại thao tác đã qua schema.
 * @param capacity Mẫu dung lượng gần nhất, null khi chưa đo được hoặc lần đo mới thất bại.
 * @param operationCount Số receipt đã commit, lấy từ bộ đếm của dispatcher.
 * @param options Dự toán bytes do server tính và cờ xác nhận user đã là thành viên đúng phòng đang join.
 * @returns true nếu caller phải trả RESOURCE_LIMIT/NONE trước mutation mới.
 */
export function rejectsNewOperation(
  type: string,
  capacity: AdmissionCapacity | null,
  operationCount: number,
  { estimatedBytes = 0n, alreadyInRoom = false }: { estimatedBytes?: bigint; alreadyInRoom?: boolean } = {},
): boolean {
  if (!NEW_WORK.has(type) || (type === 'room.join' && alreadyInRoom)) {
    return false;
  }
  return capacity === null
    || capacity.databaseBytes + estimatedBytes >= DATABASE_LIMIT
    || capacity.freeBytes - estimatedBytes < MINIMUM_FREE_SPACE
    || operationCount >= OPERATIONS_LIMIT;
}
