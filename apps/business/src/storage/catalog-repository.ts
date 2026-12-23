/** @file Đọc danh mục chủ đề và số câu khả dụng cho cấu hình phòng, luyện tập và ngân hàng. */

import { bindId, type DbId, type DbReadContext } from './storage-types.js';

interface QuestionCounts {
  easy: number;
  medium: number;
  hard: number;
}

interface CatalogRow extends QuestionCounts {
  topic_id: DbId;
  name: string;
}

interface CatalogPage {
  items: { topic_id: DbId; name: string; available: QuestionCounts }[];
  has_more: boolean;
  next_after: DbId | null;
  all_available: QuestionCounts;
}

const countsByDifficulty = `
  COUNT(*) FILTER (WHERE q.difficulty = 'EASY') AS easy,
  COUNT(*) FILTER (WHERE q.difficulty = 'MEDIUM') AS medium,
  COUNT(*) FILTER (WHERE q.difficulty = 'HARD') AS hard`;

export class CatalogRepository {
  private readonly listPage;
  private readonly countAll;
  private readonly countTopic;

  /**
   * @brief Chuẩn bị trang catalog và số đếm khả dụng toàn kho/theo chủ đề.
   * @param db Kết nối SQLite đã migrate, do dispatcher quản lý.
   */
  constructor(db: DbReadContext) {
    // Giới hạn chủ đề trước khi join. LEFT JOIN giữ cả chủ đề active chưa có câu.
    this.listPage = db.prepare(`WITH page AS (
      SELECT id, name FROM topics WHERE active = 1 AND id > ? ORDER BY id LIMIT ?
    )
    SELECT CAST(page.id AS TEXT) AS topic_id, page.name, ${countsByDifficulty}
    FROM page LEFT JOIN questions AS q ON q.topic_id = page.id AND q.active = 1
    GROUP BY page.id ORDER BY page.id`);
    this.countAll = db.prepare(`SELECT ${countsByDifficulty}
      FROM questions AS q JOIN topics AS t ON t.id = q.topic_id
      WHERE q.active = 1 AND t.active = 1`);
    this.countTopic = db.prepare(`SELECT ${countsByDifficulty}
      FROM questions AS q JOIN topics AS t ON t.id = q.topic_id
      WHERE q.active = 1 AND t.active = 1 AND q.topic_id = ?`);
  }

  /**
   * @brief Đếm đúng nguồn câu active của cấu hình, không phụ thuộc trang catalog.
   * @param topicId null chọn toàn kho; ID cụ thể chỉ tính chủ đề đó.
   * @returns Số câu từng độ khó; chủ đề thiếu/ngừng dùng có số đếm bằng 0.
   */
  available(topicId: DbId | null): QuestionCounts {
    if (topicId === null) {
      return { ...this.countAll.get() } as unknown as QuestionCounts;
    }
    return { ...this.countTopic.get(bindId(topicId)) } as unknown as QuestionCounts;
  }

  /**
   * @brief Đọc trang chủ đề active theo ID tăng dần và tổng câu khả dụng toàn kho.
   * @param afterId ID cuối trang trước đã validate, null là trang đầu.
   * @param limit Số chủ đề tối đa, trong miền 1..20.
   * @returns Catalog DTO gồm tên, số câu theo độ khó và cursor của hàng thực trả.
   */
  list(afterId: DbId | null, limit: number): CatalogPage {
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) {
      throw new RangeError('Catalog page limit must be 1..20');
    }
    let cursor = 0n;
    if (afterId !== null) {
      cursor = bindId(afterId);
    }

    const rows = this.listPage.all(cursor, limit + 1) as unknown as CatalogRow[];
    const items = rows.slice(0, limit).map(({ topic_id, name, easy, medium, hard }) => ({
      topic_id,
      name,
      available: { easy, medium, hard },
    }));
    const has_more = rows.length > limit;
    let next_after: DbId | null = null;
    if (has_more) {
      next_after = rows[limit - 1].topic_id;
    }
    const all_available = this.countAll.get() as unknown as QuestionCounts;
    return { items, has_more, next_after, all_available: { ...all_available } };
  }
}
