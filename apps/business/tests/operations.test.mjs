/** @file Kiểm receipt được lưu cùng thay đổi, tra replay đúng quyền và ngân sách admission. */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statfsSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { canonicalOperation } from '../dist/domain/operation-fingerprint.js';
import { readAdmissionCapacity, rejectsNewOperation } from '../dist/domain/admission.js';
import { openDatabase, withTransaction } from '../dist/storage/database.js';
import { OperationsRepository } from '../dist/storage/operations-repository.js';
import { UsersRepository } from '../dist/storage/users-repository.js';

const operationId = '1'.repeat(32);
const type = 'answer.save';
const attemptId = '9007199254740993';
const request = { attempt_id: attemptId, position: 1, selected_option: 'B', expected_revision: 0 };
const fingerprint = canonicalOperation(type, request).sha256_hex;
const receipt = { type, body: { attempt_id: attemptId, position: 1, selected_option: 'B', revision: 1, saved_at: 2 } };
const allow = () => true;

/** @brief Tạo đường dẫn riêng cho từng fixture, không dùng DB của ứng dụng. */
function tempPath(t) {
  const directory = mkdtempSync(join(tmpdir(), 'exam-operations-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, 'exam.sqlite3');
}

/** @brief Tạo hai chủ thể và một hàng mô phỏng revision để kiểm transaction thật. */
function setupUsers(db) {
  const users = new UsersRepository(db);
  db.exec('CREATE TEMP TABLE test_answer (revision INTEGER NOT NULL); INSERT INTO test_answer VALUES (0)');
  const result = withTransaction(db, () => ({ ok: true, value: ['first', 'second'].map((username) =>
    users.create({ username_key: username, display_name: 'Test', password_hash: 'fixture', role: 'USER', created_at: 1 })) }));
  assert.equal(result.ok, true);
  return result.value;
}

test('ghi thay đổi và receipt cùng commit, mở lại đọc đúng user và so fingerprint', (t) => {
  const path = tempPath(t);
  {
    using db = openDatabase(path);
    const [userId, otherUserId] = setupUsers(db);
    const ledger = new OperationsRepository(db);
    assert.equal(ledger.count(), 0);
    assert.deepEqual(withTransaction(db, () => {
      db.exec('UPDATE test_answer SET revision = revision + 1');
      ledger.record(userId, operationId, attemptId, fingerprint, receipt, 2);
      return { ok: true, value: undefined };
    }), { ok: true, value: undefined });
    assert.deepEqual(ledger.lookup(userId, operationId, allow, fingerprint), { ok: true, value: receipt });
    const changed = canonicalOperation(type, { ...request, selected_option: 'C' }).sha256_hex;
    assert.deepEqual(ledger.lookup(userId, operationId, allow, changed), {
      ok: false, error: { code: 'OPERATION_CONFLICT', effect: 'NONE', retry_after_ms: null },
    });
    assert.deepEqual(ledger.lookup(otherUserId, operationId, () => assert.fail('Receipt thuộc user khác'), fingerprint),
      { ok: true, value: null });
    assert.deepEqual(ledger.lookup(userId, operationId, () => false, changed), {
      ok: false, error: { code: 'FORBIDDEN', effect: 'NONE', retry_after_ms: null },
    });
    assert.equal(db.prepare('SELECT revision FROM test_answer').get().revision, 1);
  }
  using reopened = openDatabase(path);
  const ledger = new OperationsRepository(reopened);
  assert.deepEqual(ledger.lookup('1', operationId, (storedType, resourceId) => {
    assert.equal(storedType, type);
    assert.equal(resourceId, attemptId);
    return true;
  }), { ok: true, value: receipt });
  assert.equal(ledger.count(), 1);
});

test('no-op vẫn lưu receipt, rollback hoặc ghi trùng không thay đổi dữ liệu', (t) => {
  using db = openDatabase(tempPath(t));
  const [userId, otherUserId] = setupUsers(db);
  const ledger = new OperationsRepository(db);
  assert.throws(() => ledger.record(userId, operationId, attemptId, fingerprint, receipt, 2), /caller-owned transaction/);
  assert.equal(withTransaction(db, () => {
    db.exec('UPDATE test_answer SET revision = 1');
    ledger.record(userId, operationId, attemptId, fingerprint, receipt, 2);
    return { ok: false, error: { code: 'INVALID_ARGUMENT', effect: 'NONE', retry_after_ms: null } };
  }).ok, false);
  assert.equal(db.prepare('SELECT revision FROM test_answer').get().revision, 0);
  assert.deepEqual(ledger.lookup(userId, operationId, allow), { ok: true, value: null });
  assert.equal(ledger.count(), 0);

  assert.equal(withTransaction(db, () => {
    ledger.record(userId, operationId, attemptId, fingerprint, receipt, 2);
    ledger.record(otherUserId, operationId, attemptId, fingerprint, receipt, 2);
    return { ok: true, value: undefined };
  }).ok, true);
  assert.equal(db.prepare('SELECT revision FROM test_answer').get().revision, 0);
  assert.equal(ledger.count(), 2);
  const duplicate = withTransaction(db, () => {
    db.exec('UPDATE test_answer SET revision = 1');
    ledger.record(userId, operationId, attemptId, fingerprint, { type, body: {} }, 3);
    return { ok: true, value: undefined };
  });
  assert.equal(duplicate.error.code, 'DATABASE_ERROR');
  assert.equal(db.prepare('SELECT revision FROM test_answer').get().revision, 0);
  assert.deepEqual(ledger.lookup(userId, operationId, allow), { ok: true, value: receipt });
});

test('C08 đo kích thước file DB/WAL và dung lượng khả dụng bằng API filesystem', (t) => {
  const path = tempPath(t);
  assert.throws(() => readAdmissionCapacity(path), { code: 'ENOENT' });
  writeFileSync(path, Buffer.alloc(4096));
  assert.equal(readAdmissionCapacity(path).databaseBytes, 4096n);
  writeFileSync(`${path}-wal`, Buffer.alloc(512));
  const sample = readAdmissionCapacity(path);
  assert.equal(sample.databaseBytes, statSync(path, { bigint: true }).size + 512n);
  const stats = statfsSync(path, { bigint: true });
  assert.ok(sample.freeBytes >= 0n && sample.freeBytes <= stats.bsize * stats.blocks);
});

test('C08 áp ngưỡng và dự toán cho nhận mới, vẫn cho phép phục vụ ca hiện hữu', () => {
  const databaseLimit = 768n * 1024n * 1024n;
  const freeLimit = 1024n * 1024n * 1024n;
  const normal = { databaseBytes: databaseLimit - 1n, freeBytes: freeLimit };
  assert.equal(rejectsNewOperation('room.create', normal, 899999), false);
  assert.equal(rejectsNewOperation('room.start', normal, 899999, { estimatedBytes: 1n }), true);
  const restricted = [
    [{ ...normal, databaseBytes: databaseLimit }, 899999],
    [{ ...normal, freeBytes: freeLimit - 1n }, 899999],
    [normal, 900000],
    [null, 0],
  ];
  for (const [sample, rows] of restricted) {
    for (const operation of ['auth.register', 'room.create', 'room.configure', 'room.join', 'room.start', 'practice.start', 'admin.question.update']) {
      assert.equal(rejectsNewOperation(operation, sample, rows), true, operation);
    }
    for (const operation of ['answer.save', 'attempt.submit', 'room.leave', 'room.cancel', 'room.end', 'operation.get', 'admin.question.list', 'auth.login', 'auth.resume', 'auth.logout']) {
      assert.equal(rejectsNewOperation(operation, sample, rows), false, operation);
    }
    assert.equal(rejectsNewOperation('room.join', sample, rows, { alreadyInRoom: true }), false);
  }
});
