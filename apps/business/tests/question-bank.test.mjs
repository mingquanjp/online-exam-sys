/** @file Kiểm quyền ADMIN, version và việc giữ snapshot khi câu trong kho thay đổi. */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { QuestionBank } from '../dist/domain/question-bank.js';
import { CatalogRepository } from '../dist/storage/catalog-repository.js';
import { openDatabase, withTransaction } from '../dist/storage/database.js';
import { OperationsRepository } from '../dist/storage/operations-repository.js';
import { channelLimits } from '../dist/validation/strict-json.js';

const admin = { user_id: '1', role: 'ADMIN' };
const user = { user_id: '2', role: 'USER' };
const create = 'admin.question.create';
const update = 'admin.question.update';
const filters = { topic_id: null, difficulty: null, active: null, after_id: null };
const draft = { topic_id: '1', difficulty: 'EASY', prompt: 'Câu hỏi',
  options: { A: 'a', B: 'b', C: 'c', D: 'd' }, correct_option: 'A', active: true };

function fixture(t, allowsNewWrite = () => true, canReadOtherReceipt = () => false) {
  const directory = mkdtempSync(join(tmpdir(), 'exam-bank-'));
  const db = openDatabase(join(directory, 'exam.sqlite3'));
  t.after(() => {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  db.exec(`INSERT INTO users (id, username_key, display_name, password_hash, role, created_at)
    VALUES (1, 'test_admin', 'Admin', 'fixture', 'ADMIN', 1), (2, 'test_user', 'User', 'fixture', 'USER', 1);
    INSERT INTO topics (id, name, name_key, active, created_at, updated_at)
    VALUES (1, 'Mạng', 'Mạng', 1, 1, 1), (2, 'Cũ', 'Cũ', 0, 1, 1);`);
  return { db, bank: new QuestionBank(db, allowsNewWrite, canReadOtherReceipt) };
}

function op(n) {
  return n.toString(16).padStart(32, '0');
}

test('chỉ ADMIN đọc key hoặc ghi, body sai và chủ đề không hợp lệ không tạo receipt', (t) => {
  const { bank, db } = fixture(t);
  assert.equal(bank.list(null, filters).error.code, 'AUTH_REQUIRED');
  assert.equal(bank.list(user, filters).error.code, 'FORBIDDEN');
  assert.equal(bank.write(user, create, op(1), draft, 10).error.code, 'FORBIDDEN');
  assert.equal(bank.write(user, update, op(2), {}, 10).error.code, 'FORBIDDEN');
  assert.equal(bank.list(admin, { ...filters, limit: 21 }).error.details.field, 'limit');
  for (const [body, field] of [
    [{ ...draft, prompt: 'ệ'.repeat(1366) }, 'prompt'],
    [{ ...draft, options: { ...draft.options, A: 'a'.repeat(1025) } }, 'options.A'],
    [{ ...draft, correct_option: 'E' }, 'correct_option'],
    [{ ...draft, role: 'ADMIN' }, 'body'],
    [{ ...draft, topic_id: '2' }, 'topic_id'],
  ]) {
    const result = bank.write(admin, create, op(3), body, 10);
    assert.equal(result.error.code, 'INVALID_ARGUMENT');
    assert.equal(result.error.details.field, field);
  }
  assert.equal(bank.write(admin, create, op(3), { ...draft, topic_id: '99' }, 10).error.code, 'NOT_FOUND');
  assert.equal(db.prepare('SELECT count(*) AS n FROM questions').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM operations').get().n, 0);
});

test('tạo, sửa, ngừng dùng theo version; replay trước admission và giữ nguyên snapshot', (t) => {
  let admitted = true;
  const { bank, db } = fixture(t, () => admitted);
  const created = bank.write(admin, create, op(1), draft, 10);
  assert.deepEqual(created, { ok: true, value: { body: { question_id: '1', version: 1 }, replayed: false } });
  db.exec(`INSERT INTO attempts (id, user_id, kind, topic_id, easy_count, medium_count, hard_count,
      duration_seconds, total_count, started_at, deadline_at) VALUES (1, 2, 'PRACTICE', 1, 1, 0, 0, 60, 1, 1, 60001);
    INSERT INTO attempt_items VALUES (1, 1, 1, 1, 1, 'Mạng', 'EASY', 'Câu hỏi', 'a', 'b', 'c', 'd', 'A');`);
  const edited = { ...draft, question_id: '1', expected_version: 1, topic_id: '2', difficulty: 'HARD',
    prompt: 'Đã sửa', options: { A: 'a2', B: 'b2', C: 'c2', D: 'd2' }, correct_option: 'D', active: false };
  assert.deepEqual(bank.write(admin, update, op(2), edited, 11).value.body, { question_id: '1', version: 2 });
  assert.deepEqual(bank.write(admin, update, op(3), edited, 12).error,
    { code: 'VERSION_CONFLICT', effect: 'NONE', details: { current_version: 2 } });
  admitted = false;
  assert.equal(bank.write(admin, update, op(2), edited, 13).value.replayed, true);
  assert.equal(bank.write(admin, update, op(2), { ...edited, correct_option: 'C' }, 13).error.code, 'OPERATION_CONFLICT');
  assert.equal(bank.write(admin, create, op(4), draft, 13).error.code, 'RESOURCE_LIMIT');
  const page = bank.list(admin, { ...filters, active: false, difficulty: 'HARD', topic_id: '2' }).value;
  assert.deepEqual(page.items, [{ question_id: '1', topic_id: '2', difficulty: 'HARD', prompt: 'Đã sửa',
    options: edited.options, correct_option: 'D', active: false, version: 2 }]);
  const snapshot = db.prepare('SELECT source_version, prompt_snapshot, correct_option_snapshot FROM attempt_items').get();
  assert.deepEqual({ ...snapshot }, { source_version: 1, prompt_snapshot: 'Câu hỏi', correct_option_snapshot: 'A' });
  const receipts = db.prepare('SELECT receipt FROM operations ORDER BY operation_id').all();
  assert.deepEqual(receipts.map(({ receipt }) => JSON.parse(receipt)), [created.value.body, { question_id: '1', version: 2 }]);
});

test('lỗi ghi receipt rollback câu hỏi và version max trả RESOURCE_LIMIT', (t) => {
  const { bank, db } = fixture(t);
  assert.equal(bank.write(admin, create, op(1), draft, 10).ok, true);
  db.exec(`CREATE TRIGGER fixture_receipt BEFORE INSERT ON operations
    BEGIN SELECT RAISE(ABORT, 'fixture receipt error'); END;`);
  assert.equal(bank.write(admin, update, op(2), { ...draft, question_id: '1', expected_version: 1,
    prompt: 'Không được lưu' }, 11).error.code, 'DATABASE_ERROR');
  assert.deepEqual(bank.list(admin, filters).value.items, [{ ...draft, question_id: '1', version: 1 }]);
  assert.equal(db.prepare('SELECT count(*) AS n FROM operations').get().n, 1);
  db.exec('UPDATE questions SET version = 2147483647');
  assert.equal(bank.write(admin, update, op(3), { ...draft, question_id: '1', expected_version: 2147483647 }, 12)
    .error.code, 'RESOURCE_LIMIT');
});

test('ngừng chủ đề đổi nguồn câu mới, giữ snapshot và rollback nếu không ghi được receipt', (t) => {
  const { bank, db } = fixture(t);
  const catalog = new CatalogRepository(db);
  assert.equal(bank.write(admin, create, op(1), draft, 10).ok, true);
  db.exec(`INSERT INTO attempts (id, user_id, kind, topic_id, easy_count, medium_count, hard_count,
      duration_seconds, total_count, started_at, deadline_at) VALUES (1, 2, 'PRACTICE', 1, 1, 0, 0, 60, 1, 1, 60001);
    INSERT INTO attempt_items VALUES (1, 1, 1, 1, 1, 'Mạng', 'EASY', 'Câu hỏi', 'a', 'b', 'c', 'd', 'A');
    CREATE TRIGGER fixture_receipt BEFORE INSERT ON operations
    BEGIN SELECT RAISE(ABORT, 'fixture receipt error'); END;`);
  const snapshot = db.prepare('SELECT * FROM attempt_items WHERE attempt_id = 1');
  const before = snapshot.get();
  const retire = { topic_id: '1', expected_version: 1, name: 'Mạng mới', active: false };
  const updateTopic = 'admin.topic.update';
  assert.equal(bank.writeTopic(admin, updateTopic, op(2), retire, 11).error.code, 'DATABASE_ERROR');
  const page = { active: true, after_id: null };
  assert.deepEqual(bank.listTopics(admin, page).value.items,
    [{ topic_id: '1', name: 'Mạng', active: true, version: 1 }]);
  assert.deepEqual(catalog.available('1'), { easy: 1, medium: 0, hard: 0 });

  db.exec('DROP TRIGGER fixture_receipt');
  assert.deepEqual(bank.writeTopic(admin, updateTopic, op(2), retire, 12).value.body,
    { topic_id: '1', version: 2 });
  assert.deepEqual(catalog.available('1'), { easy: 0, medium: 0, hard: 0 });
  assert.deepEqual(snapshot.get(), before);
  assert.equal(bank.list(admin, filters).value.items[0].active, true);
  assert.equal(bank.writeTopic(admin, updateTopic, op(3), { ...retire, expected_version: 2, name: 'Cũ' }, 13)
    .error.details.field, 'name');
  assert.equal(bank.writeTopic(admin, 'admin.topic.create', op(3), { name: 'ệ'.repeat(34) }, 13)
    .error.details.field, 'name');
  assert.equal(db.prepare('SELECT count(*) AS n FROM operations').get().n, 2);
});

test('kiểm quyền tài nguyên gốc trước khi báo trùng operation_id với lệnh khác', (t) => {
  let allowed = false;
  const { bank, db } = fixture(t, () => true, (authority, type, resourceId) => {
    assert.deepEqual([authority.user_id, type, resourceId], ['1', 'room.create', '3']);
    return allowed;
  });
  const operations = new OperationsRepository(db);
  assert.equal(withTransaction(db, () => {
    operations.record('1', op(1), '3', 'f'.repeat(64), { type: 'room.create', body: { room_id: '3' } }, 1);
    return { ok: true, value: null };
  }).ok, true);
  assert.equal(bank.write(admin, create, op(1), draft, 10).error.code, 'FORBIDDEN');
  allowed = true;
  assert.equal(bank.write(admin, create, op(1), draft, 10).error.code, 'OPERATION_CONFLICT');
  assert.deepEqual(bank.list(admin, filters).value.items, []);
});

test('trang giới hạn theo byte JSON đã escape, cursor theo ID số kể cả int64 lớn', (t) => {
  const { bank, db } = fixture(t);
  const large = { ...draft, prompt: '\n'.repeat(4096),
    options: { A: '\t'.repeat(1024), B: '\\'.repeat(1024), C: '"'.repeat(1024), D: 'ệ'.repeat(341) } };
  for (let i = 1; i <= 8; i++) {
    assert.equal(bank.write(admin, create, op(i), large, 10).ok, true);
  }
  db.exec('UPDATE questions SET id = 9007199254740993 WHERE id = 8; UPDATE questions SET id = 10 WHERE id = 7');
  const seen = [];
  let after_id = null;
  do {
    const page = bank.list(admin, { ...filters, after_id }).value;
    const encoded = JSON.stringify({ v: 1, kind: 'response', request_id: op(1), type: 'admin.question.list',
      operation_id: null, ok: true, effect: 'NONE', replayed: false, body: page, error: null });
    assert.ok(Buffer.byteLength(encoded) <= channelLimits('NET').bytes);
    assert.ok(page.items.length > 0 && page.items.length < 8);
    seen.push(...page.items.map((item) => item.question_id));
    assert.equal(page.next_after, page.has_more ? seen.at(-1) : null);
    after_id = page.next_after;
  } while (after_id !== null);
  assert.deepEqual(seen, ['1', '2', '3', '4', '5', '6', '10', '9007199254740993']);
  assert.deepEqual(bank.list(admin, { ...filters, after_id: seen.at(-1) }).value,
    { items: [], next_after: null, has_more: false });
});
