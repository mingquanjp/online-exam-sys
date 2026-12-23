/** @file Đối chiếu chính tả JSON canonical với vector; kiểm default, key lồng nhau và thứ tự mảng. */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { canonicalOperation } from '../dist/domain/operation-fingerprint.js';
import { exactKeys, id, integer, nullableId, optionalInteger, enumeration } from '../dist/validation/schema.js';
import { decodeObject } from '../dist/validation/strict-json.js';

const vectors = JSON.parse(readFileSync(new URL('../../../tests/fixtures/validation/canonical-vectors.json', import.meta.url)));

for (const { name, type, raw, canonical, bytes, sha256 } of vectors) {
  test(name, () => {
    const row = exactKeys(decodeObject(Buffer.from(raw), 'NET'), ['selected_option', 'position', 'expected_revision', 'attempt_id']);
    const body = {
      selected_option: enumeration(row.selected_option, ['A', 'B', 'C', 'D'], 'selected_option'),
      position: integer(row.position, 1, 100, 'position'),
      expected_revision: integer(row.expected_revision, 0, Number.MAX_SAFE_INTEGER, 'expected_revision'),
      attempt_id: id(row.attempt_id, 'attempt_id'),
    };
    const result = canonicalOperation(type, body);
    assert.equal(result.utf8, canonical);
    assert.equal(Buffer.byteLength(result.utf8, 'utf8'), bytes);
    assert.equal(result.sha256_hex, sha256);
    assert.deepEqual(canonicalOperation(type, JSON.parse(canonical).body), result);
    assert.notEqual(canonicalOperation(type, { ...body, selected_option: 'C' }).sha256_hex, sha256);
  });
}

test('DTO sau áp dụng default cho cùng canonical với default tường minh', () => {
  const [implicit, explicit] = ['{"after_id":null}', '{"limit":20.0,"after_id":null}'].map((raw) => {
    const row = exactKeys(decodeObject(Buffer.from(raw), 'NET'), ['after_id'], ['limit']);
    return canonicalOperation('catalog.list', {
      after_id: nullableId(row.after_id, 'after_id'),
      limit: optionalInteger(row, 'limit', 20, 1, 20),
    });
  });
  const expected = '{"body":{"after_id":null,"limit":20},"type":"catalog.list"}';
  assert.equal(implicit.utf8, expected);
  assert.deepEqual(implicit, explicit);
});

test('sắp key object ở mọi cấp, giữ thứ tự mảng và escape JSON đúng', () => {
  const body = { z: [{ b: true, A: 'Đề "thi"\\\n\t📝' }, null, false], a: { 2: 2, 10: 10 } };
  const expected = String.raw`{"body":{"a":{"10":10,"2":2},"z":[{"A":"Đề \"thi\"\\\n\t📝","b":true},null,false]},"type":"room.create"}`;
  const result = canonicalOperation('room.create', body);
  assert.equal(result.utf8, expected);
  const reverse = canonicalOperation('room.create', { ...body, z: [...body.z].reverse() });
  assert.notEqual(result.sha256_hex, reverse.sha256_hex);
  assert.notEqual(result.sha256_hex, canonicalOperation('room.configure', body).sha256_hex);
});
