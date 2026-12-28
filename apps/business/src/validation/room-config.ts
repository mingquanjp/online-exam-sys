/** @file Kiểm cấu hình đề dùng chung cho phòng thi và bài luyện tập. */

import type { RoomConfig } from '../storage/storage-types.js';
import { boolean, enumeration, exactKeys, integer, invalid, nullableId, optionalInteger, text } from './schema.js';

/** @brief Kiểm đủ năm trường cấu hình; không tự bù câu hoặc chọn chủ đề khác. */
export function parseRoomConfig(value: unknown): RoomConfig {
  const row = exactKeys(value, ['topic_id', 'easy_count', 'medium_count', 'hard_count', 'duration_seconds'], [], 'config');
  const config = { topic_id: nullableId(row.topic_id, 'topic_id'),
    easy_count: integer(row.easy_count, 0, 100, 'easy_count'),
    medium_count: integer(row.medium_count, 0, 100, 'medium_count'),
    hard_count: integer(row.hard_count, 0, 100, 'hard_count'),
    duration_seconds: integer(row.duration_seconds, 60, 7200, 'duration_seconds') };
  const total = config.easy_count + config.medium_count + config.hard_count;
  if (total < 1 || total > 100) {
    invalid('config');
  }
  return config;
}

/** @brief Cả main và server kiểm cùng bộ lọc tùy chọn. Dạng cũ giữ nguyên DTO. */
export function parseRoomList(value: unknown) {
  const row = exactKeys(value, ['state', 'after_id'], ['limit', 'directory']);
  const state = row.state === null ? null : enumeration(row.state, ['WAITING', 'RUNNING', 'ENDED', 'CANCELLED'] as const, 'state');
  const page = { after_id: nullableId(row.after_id, 'after_id'), limit: optionalInteger(row, 'limit', 20, 1, 20), state };
  if (!Object.hasOwn(row, 'directory')) {
    return page;
  }
  const options = exactKeys(row.directory, ['query', 'open_only']);
  const openOnly = boolean(options.open_only, 'open_only');
  if (openOnly && state !== null) {
    invalid('state');
  }
  return { ...page, directory: { query: text(options.query, 'query', 0, 400), open_only: openOnly } };
}
