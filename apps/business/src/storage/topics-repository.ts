/** @file Đọc và ghi chủ đề ngân hàng, giữ kiểm tra version ở mức câu lệnh. */

import { bindId, prepareWrite, requireTransaction, type DbId, type DbReadContext } from './storage-types.js';

export type Topic = { topic_id: DbId; name: string; active: boolean; version: number };
export type TopicChange = { topic_id: DbId; expected_version: number; active: boolean };

export class TopicsRepository {
  private readonly selectPage;
  private readonly selectVersion;
  private readonly selectByName;
  private readonly insertTopic;
  private readonly updateTopic;

  /** @brief Chuẩn bị lệnh đọc/ghi chủ đề trên kết nối do dispatcher sở hữu. */
  constructor(private readonly db: DbReadContext) {
    this.selectPage = db.prepare(`SELECT CAST(id AS TEXT) AS topic_id, name, active, version
      FROM topics WHERE id > ? AND (? IS NULL OR active = ?) ORDER BY id LIMIT ?`);
    this.selectVersion = db.prepare('SELECT version FROM topics WHERE id = ?');
    this.selectByName = db.prepare('SELECT CAST(id AS TEXT) AS topic_id FROM topics WHERE name_key = ?');
    this.insertTopic = prepareWrite(db, 'INSERT INTO topics (name, name_key, created_at, updated_at) VALUES (?, ?, ?, ?)');
    this.updateTopic = prepareWrite(db, `UPDATE topics SET name = ?, name_key = ?, active = ?,
      version = version + 1, updated_at = ? WHERE id = ? AND version = ?`);
  }

  /**
   * @brief Đọc tối đa limit + 1 chủ đề theo ID số tăng dần để xác định còn trang.
   * @param filters Trạng thái, cursor và giới hạn đã qua validation.
   * @returns Các chủ đề gồm cả version phục vụ sửa.
   */
  list(filters: { active: boolean | null; after_id: DbId | null; limit: number }): Topic[] {
    let cursor = 0n;
    if (filters.after_id !== null) {
      cursor = bindId(filters.after_id);
    }
    let active: number | null = null;
    if (filters.active !== null) {
      active = Number(filters.active);
    }
    return this.selectPage.all(cursor, active, active, filters.limit + 1).map((row) => ({
      topic_id: row.topic_id as DbId, name: row.name as string, active: row.active === 1, version: row.version as number,
    }));
  }

  /**
   * @brief Tra version trước khi sửa trong transaction ghi.
   * @param topicId ID chủ đề.
   * @returns Version hiện tại hoặc null nếu thiếu chủ đề.
   */
  version(topicId: DbId): number | null {
    return (this.selectVersion.get(bindId(topicId))?.version as number | undefined) ?? null;
  }

  /**
   * @brief Tra tên đã trim bằng khóa duy nhất, giữ nguyên hoa và dấu.
   * @param name Tên đã validate.
   * @returns ID chủ đề mang tên đó hoặc null.
   */
  idByName(name: string): DbId | null {
    return (this.selectByName.get(name)?.topic_id as DbId | undefined) ?? null;
  }

  /**
   * @brief Tạo hoặc sửa chủ đề trong transaction sau khi đã kiểm tên và version.
   * @param name Tên đã trim, đồng thời là name_key.
   * @param now Thời gian máy chủ tính bằng UTC ms.
   * @param change ID/version/trạng thái khi sửa, null khi tạo.
   * @returns ID chính xác của chủ đề đã ghi.
   */
  save(name: string, now: number, change: TopicChange | null): DbId {
    requireTransaction(this.db);
    if (change === null) {
      return this.insertTopic.run(name, name, now, now).lastInsertRowid.toString();
    }
    const result = this.updateTopic.run(name, name, Number(change.active), now,
      bindId(change.topic_id), change.expected_version);
    if (result.changes !== 1n) {
      throw new Error('Topic version changed inside the write transaction');
    }
    return change.topic_id;
  }
}
