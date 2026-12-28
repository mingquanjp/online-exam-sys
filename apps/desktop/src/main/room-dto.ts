/** @file Kiểm body lệnh phòng và lọc phòng, roster, kết quả thành dữ liệu giao cho renderer. */

import { boolean, enumeration, exactKeys, id, integer, invalid, nullableId, text } from '../../../business/src/validation/schema.js';
import { parseRoomConfig, parseRoomList } from '../../../business/src/validation/room-config.js';
import { catalogListBody } from '../../../business/src/validation/question-reads.js';
import type { RoomSummary, User } from '../shared/desktop-api.js';

export const ROOM_READS = ['catalog.list', 'room.list', 'room.get'] as const;
export const ROOM_WRITES = ['room.create', 'room.configure', 'room.join', 'room.leave', 'room.cancel', 'room.start', 'room.end'] as const;
const STATES = ['WAITING', 'RUNNING', 'ENDED', 'CANCELLED'] as const;
const MAX_TIME = Number.MAX_SAFE_INTEGER;

/** @brief Kiểm các API phòng có tên cố định; dùng cùng schema cấu hình với server. */
export function roomCommand(type: string, value: unknown): Record<string, unknown> {
  if (type === 'catalog.list') {
    return catalogListBody(value);
  }
  if (type === 'room.list') {
    return parseRoomList(value);
  }
  if (type === 'room.create' || type === 'room.configure') {
    const fields = ['name', 'config'];
    if (type === 'room.configure') {
      fields.push('room_id', 'expected_config_version');
    }
    const row = exactKeys(value, fields);
    const result: Record<string, unknown> = { name: text(row.name, 'name', 1, 100, { trim: true }),
      config: parseRoomConfig(row.config) };
    if (type === 'room.configure') {
      result.room_id = id(row.room_id, 'room_id');
      result.expected_config_version = integer(row.expected_config_version, 0, 2147483647, 'expected_config_version');
    }
    return result;
  }
  if (type === 'room.start') {
    const row = exactKeys(value, ['room_id', 'expected_config_version']);
    return { room_id: id(row.room_id, 'room_id'),
      expected_config_version: integer(row.expected_config_version, 0, 2147483647, 'expected_config_version') };
  }
  const row = exactKeys(value, ['room_id']);
  return { room_id: id(row.room_id, 'room_id') };
}

/** @brief Số đếm catalog không chứa nội dung câu hoặc khóa chấm. */
export function publicAvailable(value: unknown) {
  const row = exactKeys(value, ['easy', 'medium', 'hard']);
  return { easy: integer(row.easy, 0, MAX_TIME, 'easy'), medium: integer(row.medium, 0, MAX_TIME, 'medium'),
    hard: integer(row.hard, 0, MAX_TIME, 'hard') };
}

/** @brief Thời điểm nullable vẫn bắt buộc hiện diện; không biến undefined thành null. */
function nullableTime(value: unknown, field: string): number | null {
  if (value === null) {
    return null;
  }
  return integer(value, 0, MAX_TIME, field);
}

/** @brief Whitelist RoomSummary; ID giữ dạng chuỗi và User dùng validator sẵn có. */
function publicRoom(value: unknown, user: (value: unknown) => User): RoomSummary {
  const row = exactKeys(value, ['room_id', 'name', 'owner', 'state', 'member_count', 'capacity', 'config',
    'config_version', 'created_at', 'waiting_expires_at', 'cancelled_at', 'cancel_reason', 'started_at', 'deadline_at', 'ended_at']);
  let reason: RoomSummary['cancel_reason'] = null;
  if (row.cancel_reason !== null) {
    reason = enumeration(row.cancel_reason, ['HOST_CANCEL', 'WAIT_TIMEOUT'] as const, 'cancel_reason');
  }
  return { room_id: id(row.room_id, 'room_id'), name: text(row.name, 'name', 1, 100), owner: user(row.owner),
    state: enumeration(row.state, STATES, 'state'), member_count: integer(row.member_count, 1, 50, 'member_count'),
    capacity: integer(row.capacity, 50, 50, 'capacity'), config: parseRoomConfig(row.config),
    config_version: integer(row.config_version, 1, 2147483647, 'config_version'),
    created_at: integer(row.created_at, 0, MAX_TIME, 'created_at'),
    waiting_expires_at: integer(row.waiting_expires_at, 0, MAX_TIME, 'waiting_expires_at'),
    cancelled_at: nullableTime(row.cancelled_at, 'cancelled_at'), cancel_reason: reason,
    started_at: nullableTime(row.started_at, 'started_at'), deadline_at: nullableTime(row.deadline_at, 'deadline_at'),
    ended_at: nullableTime(row.ended_at, 'ended_at') };
}

/** @brief Chỉ nhận trang có cursor tiến đúng chiều và trỏ hàng cuối thực sự được trả. */
export function pageRows(row: Record<string, unknown>, field: 'room_id' | 'topic_id' | 'question_id' | 'attempt_id') {
  if (!Array.isArray(row.items) || row.items.length > 20) {
    invalid('items');
  }
  const items = row.items as Record<string, unknown>[];
  const hasMore = boolean(row.has_more, 'has_more');
  const cursor = nullableId(row.next_after, 'next_after');
  const descending = field === 'room_id' || field === 'attempt_id';
  for (let index = 0; index < items.length; index++) {
    const current = BigInt(id(items[index][field], field));
    if (index > 0) {
      const previous = BigInt(id(items[index - 1][field], field));
      if ((descending && current >= previous) || (!descending && current <= previous)) {
        invalid('items');
      }
    }
  }
  if ((hasMore && (items.length === 0 || cursor !== items.at(-1)?.[field])) || (!hasMore && cursor !== null)) {
    invalid('next_after');
  }
  return { items, has_more: hasMore, next_after: cursor };
}

/** @brief Lọc DTO phòng/catalog trước khi trả renderer; không relay hàng DB hoặc body tùy ý. */
export function roomReply(type: string, value: unknown, user: (value: unknown) => User): Record<string, unknown> {
  if (type === 'room.list' || type === 'catalog.list') {
    const fields = ['items', 'has_more', 'next_after'];
    if (type === 'catalog.list') {
      fields.push('all_available');
    }
    const row = exactKeys(value, fields, type === 'room.list' ? ['directory'] : []);
    let key: 'room_id' | 'topic_id' = 'room_id';
    if (type === 'catalog.list') {
      key = 'topic_id';
    }
    const page = pageRows(row, key);
    if (type === 'room.list') {
      const items = page.items.map((item) => publicRoom(item, user));
      if (!Object.hasOwn(row, 'directory')) {
        return { ...page, items };
      }
      const meta = exactKeys(row.directory, ['counts', 'remaining_ms']);
      const keys = ['ALL', 'OPEN', ...STATES];
      const raw = exactKeys(meta.counts, keys);
      const counts = Object.fromEntries(keys.map((key) => [key, integer(raw[key], 0, MAX_TIME, key)]));
      if (counts.ALL !== STATES.reduce((n, key) => n + counts[key], 0) || counts.OPEN > counts.WAITING ||
          counts.ALL < items.length || !Array.isArray(meta.remaining_ms) || meta.remaining_ms.length !== items.length) {
        invalid('directory');
      }
      const times = meta.remaining_ms.map((value, index) => {
        if (items[index].state === 'WAITING' || items[index].state === 'RUNNING') {
          return integer(value, 0, MAX_TIME, 'remaining_ms');
        }
        if (value !== null) {
          invalid('remaining_ms');
        }
        return null;
      });
      return { ...page, items, directory: { counts, remaining_ms: times } };
    }
    return { ...page, items: page.items.map((item) => {
      const topic = exactKeys(item, ['topic_id', 'name', 'available']);
      return { topic_id: id(topic.topic_id, 'topic_id'), name: text(topic.name, 'name', 1, 100),
        available: publicAvailable(topic.available) };
    }), all_available: publicAvailable(row.all_available) };
  }
  if (type === 'room.get') {
    const row = exactKeys(value, ['room', 'members', 'my_attempt_id', 'server_time_ms', 'remaining_ms', 'waiting_remaining_ms', 'accepts_members']);
    const room = publicRoom(row.room, user);
    if (!Array.isArray(row.members) || row.members.length !== room.member_count) {
      invalid('members');
    }
    const members = row.members.map((value) => {
      const member = exactKeys(value, ['user', 'is_owner', 'connected']);
      return { user: user(member.user), is_owner: boolean(member.is_owner, 'is_owner'),
        connected: boolean(member.connected, 'connected') };
    });
    if (new Set(members.map((member) => member.user.user_id)).size !== members.length ||
        members.filter((member) => member.is_owner).length !== 1 ||
        members.some((member) => member.is_owner !== (member.user.user_id === room.owner.user_id))) {
      invalid('members');
    }
    return { room, members, my_attempt_id: nullableId(row.my_attempt_id, 'my_attempt_id'),
      server_time_ms: integer(row.server_time_ms, 0, MAX_TIME, 'server_time_ms'),
      remaining_ms: nullableTime(row.remaining_ms, 'remaining_ms'),
      waiting_remaining_ms: nullableTime(row.waiting_remaining_ms, 'waiting_remaining_ms'),
      accepts_members: boolean(row.accepts_members, 'accepts_members') };
  }
  if (type === 'room.create' || type === 'room.configure') {
    const row = exactKeys(value, ['room_id', 'config_version']);
    return { room_id: id(row.room_id, 'room_id'), config_version: integer(row.config_version, 1, 2147483647, 'config_version') };
  }
  if (type === 'room.join' || type === 'room.leave') {
    let field = 'joined';
    if (type === 'room.leave') {
      field = 'left';
    }
    const row = exactKeys(value, ['room_id', field]);
    if (row[field] !== true) {
      invalid(field);
    }
    return { room_id: id(row.room_id, 'room_id'), [field]: true };
  }
  if (type === 'room.start') {
    const row = exactKeys(value, ['room_id', 'state', 'started_at', 'deadline_at', 'my_attempt_id']);
    return { room_id: id(row.room_id, 'room_id'), state: enumeration(row.state, ['RUNNING'], 'state'),
      started_at: integer(row.started_at, 0, MAX_TIME, 'started_at'), deadline_at: integer(row.deadline_at, 0, MAX_TIME, 'deadline_at'),
      my_attempt_id: id(row.my_attempt_id, 'my_attempt_id') };
  }
  if (type === 'room.end') {
    const row = exactKeys(value, ['room_id', 'state', 'ended_at']);
    return { room_id: id(row.room_id, 'room_id'), state: enumeration(row.state, ['ENDED'], 'state'),
      ended_at: integer(row.ended_at, 0, MAX_TIME, 'ended_at') };
  }
  const row = exactKeys(value, ['room_id', 'state', 'cancelled_at', 'cancel_reason']);
  return { room_id: id(row.room_id, 'room_id'), state: enumeration(row.state, ['CANCELLED'], 'state'),
    cancelled_at: integer(row.cancelled_at, 0, MAX_TIME, 'cancelled_at'),
    cancel_reason: enumeration(row.cancel_reason, ['HOST_CANCEL', 'WAIT_TIMEOUT'], 'cancel_reason') };
}
