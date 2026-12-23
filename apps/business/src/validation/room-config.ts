/** @file Kiểm cấu hình đề dùng chung cho phòng thi và bài luyện tập. */

import type { RoomConfig } from '../storage/storage-types.js';
import { exactKeys, integer, invalid, nullableId } from './schema.js';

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
