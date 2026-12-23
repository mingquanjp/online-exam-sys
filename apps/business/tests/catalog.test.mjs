/** @file Dùng ID lớn và nhiều trang để bắt lỗi sắp ID theo chữ hoặc chỉ đếm câu trên một trang. */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openDatabase } from '../dist/storage/database.js';
import { CatalogRepository } from '../dist/storage/catalog-repository.js';

test('catalog sắp ID theo số, giữ ID int64 và tính tổng ngoài trang hiện tại', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'exam-catalog-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  using db = openDatabase(join(directory, 'exam.sqlite3'));
  db.exec(`
    INSERT INTO users (id, username_key, display_name, password_hash, role, created_at)
    VALUES (1, 'catalog_admin', 'Admin', 'fixture', 'ADMIN', 1);
    INSERT INTO topics (id, name, name_key, active, created_at, updated_at) VALUES
      (2, 'Mạng', 'Mạng', 1, 1, 1),
      (3, 'Ẩn', 'Ẩn', 0, 1, 1),
      (10, 'Trống', 'Trống', 1, 1, 1),
      (9007199254740993, 'SQL', 'SQL', 1, 1, 1);
    INSERT INTO questions (topic_id, difficulty, prompt, option_a, option_b, option_c, option_d,
      correct_option, active, updated_by, updated_at) VALUES
      (2, 'EASY', 'p', 'a', 'b', 'c', 'd', 'D', 1, 1, 1),
      (2, 'HARD', 'p', 'a', 'b', 'c', 'd', 'D', 0, 1, 1),
      (3, 'EASY', 'p', 'a', 'b', 'c', 'd', 'D', 1, 1, 1),
      (9007199254740993, 'MEDIUM', 'p', 'a', 'b', 'c', 'd', 'D', 1, 1, 1);
  `);
  const catalog = new CatalogRepository(db);
  const total = { easy: 1, medium: 1, hard: 0 };
  assert.deepEqual(catalog.list(null, 2), {
    items: [
      { topic_id: '2', name: 'Mạng', available: { easy: 1, medium: 0, hard: 0 } },
      { topic_id: '10', name: 'Trống', available: { easy: 0, medium: 0, hard: 0 } },
    ],
    has_more: true,
    next_after: '10',
    all_available: total,
  });
  assert.deepEqual(catalog.list('10', 1), {
    items: [{ topic_id: '9007199254740993', name: 'SQL', available: { easy: 0, medium: 1, hard: 0 } }],
    has_more: false,
    next_after: null,
    all_available: total,
  });
  assert.deepEqual(catalog.list('9007199254740993', 20), {
    items: [], has_more: false, next_after: null, all_available: total,
  });
  db.exec('UPDATE topics SET active = 0');
  assert.deepEqual(catalog.list(null, 20), {
    items: [], has_more: false, next_after: null, all_available: { easy: 0, medium: 0, hard: 0 },
  });
});
