/** @file Kiểm dữ liệu và nguồn gọi IPC ở main, gồm URL và WebContents. */

import test from 'node:test';
import assert from 'node:assert/strict';
import { assertIpcSource, validateIpcCall } from '../.test-output/apps/desktop/src/main/ipc-validation.js';
import { decodeObject } from '../.test-output/apps/business/src/validation/strict-json.js';
import { readFileSync } from 'node:fs';
import { commandBody, publicReply } from '../.test-output/apps/desktop/src/main/client-dto.js';

const url = 'http://127.0.0.1:5173/';
const frame = { url };
const contents = { mainFrame: frame };
const event = { sender: contents, senderFrame: frame };
const request = (type = 'local.status', body = {}) => ({ v: 1, kind: 'request', request_id: 'a'.repeat(32), type, operation_id: null, body });

test('S-013 kiểm bộ lọc, cursor và dữ liệu Admin cần để chỉnh sửa', () => {
  const filters = { topic_id: null, difficulty: 'EASY', active: false, after_id: null };
  assert.deepEqual(commandBody('admin.question.list', filters), { ...filters, limit: 20 });
  assert.throws(() => commandBody('admin.question.list', { ...filters, role: 'ADMIN' }));
  const row = { question_id: '9007199254740993', topic_id: '2', difficulty: 'EASY', prompt: 'Câu hỏi', active: true };
  const question = { ...row, options: { A: 'a', B: 'b', C: 'c', D: 'd' }, correct_option: 'A', version: 1 };
  const response = { ...request('admin.question.list'), ok: true, effect: 'NONE', replayed: false, error: null,
    body: { items: [question],
      has_more: true, next_after: row.question_id } };
  assert.deepEqual(publicReply(response).body, { items: [question], has_more: true, next_after: row.question_id });
  assert.throws(() => publicReply({ ...response, effect: 'APPLIED' }));
  assert.throws(() => publicReply({ ...response, body: { ...response.body, next_after: null } }));
});

test('ghi ngân hàng kiểm version, giới hạn byte và không nhận nội dung thừa trong biên nhận', () => {
  const update = { topic_id: '2', name: ' Mạng ', active: false, expected_version: 1 };
  assert.deepEqual(commandBody('admin.topic.update', update), { ...update, name: 'Mạng' });
  assert.throws(() => commandBody('admin.topic.update', { ...update, expected_version: '1' }));
  assert.throws(() => commandBody('admin.topic.create', { name: 'ệ'.repeat(34) }));
  const saved = { topic_id: '2', version: 2 };
  const ack = { ...request('admin.topic.update'), ok: true, effect: 'APPLIED', replayed: true, error: null, body: saved };
  assert.deepEqual(publicReply(ack).body, saved);
  assert.throws(() => publicReply({ ...ack, body: { ...saved, name: 'Mạng' } }));
});

test('IPC bài thi kiểm cursor và chỉ nhận snapshot công khai', () => {
  const input = { attempt_id: '7', after_position: 0 };
  assert.deepEqual(commandBody('attempt.items', input), input);
  assert.throws(() => commandBody('attempt.items', { ...input, limit: 6 }));
  const item = { position: 1, topic_name: 'TCP', difficulty: 'EASY', prompt: 'Câu hỏi',
    options: { A: 'a', B: 'b', C: 'c', D: 'd' } };
  const body = { attempt_id: '7', items: [item], has_more: true, next_after_position: 1 };
  const reply = { ...request('attempt.items'), ok: true, effect: 'NONE', replayed: false, body, error: null };
  assert.deepEqual(publicReply(reply).body, body);
  assert.throws(() => publicReply({ ...reply, body: { ...body, next_after_position: 2 } }));
  assert.throws(() => publicReply({ ...reply, body: { ...body, items: [{ ...item, correct_option: 'A' }] } }));
});

test('main dùng cùng bộ wire vectors, không copy validator', () => {
  const vectors = JSON.parse(readFileSync(new URL('../../../tests/fixtures/validation/wire-vectors.json', import.meta.url)));
  for (const vector of vectors) {
    const bytes = vector.hex ? Buffer.from(vector.hex, 'hex') : Buffer.from(vector.raw);
    if (vector.expected_reason) {
      assert.throws(() => decodeObject(bytes, vector.channel), (e) => e.reason === vector.expected_reason);
    } else {
      decodeObject(bytes, vector.channel);
    }
  }
});

test('nguồn đúng WebContents, mainFrame và URL; hash route được phép', () => {
  assertIpcSource(event, contents, url);
  frame.url = url + '#/login';
  assertIpcSource(event, contents, url);
  frame.url = url;
  for (const bad of [
    { sender: {}, senderFrame: frame },
    { sender: contents, senderFrame: null },
    { sender: contents, senderFrame: { url } },
  ]) assert.throws(() => assertIpcSource(bad, contents, url), (e) => e.layer === 'source');
  for (const bad of ['http://127.0.0.1:5173.evil/', 'http://127.0.0.1:5173/other', 'https://evil.test', url + '?x=1', 'not-a-url']) {
    frame.url = bad;
    assert.throws(() => assertIpcSource(event, contents, url), (e) => e.layer === 'source');
  }
  frame.url = url;
});

test('production file URL phải khớp file ứng dụng, không chỉ origin file://', () => {
  frame.url = 'file:///Applications/Exam/renderer/index.html';
  assertIpcSource(event, contents, frame.url);
  assert.throws(() => assertIpcSource(event, contents, 'file:///tmp/other.html'));
  frame.url = url;
});

test('guard source chạy trước schema, không nhận API tùy ý hoặc NET-only', () => {
  assert.equal(validateIpcCall(event, contents, url, request()).type, 'local.status');
  assert.deepEqual(validateIpcCall(event, contents, url, request('local.connect', { host: '127.0.0.1', port: 1234 })).body, { host: '127.0.0.1', port: 1234 });
  for (const type of ['auth.resume', 'sys.ping', 'execute', 'ipcRenderer.invoke']) assert.throws(() => validateIpcCall(event, contents, url, request(type)));
  assert.throws(() => validateIpcCall({ ...event, senderFrame: null }, contents, url, null), (e) => e.layer === 'source');
  assert.throws(() => validateIpcCall(event, contents, url, request('local.status', { token: 'secret' })), (e) => e.layer === 'body');
});

test('object renderer vẫn bị kiểm byte/depth/Unicode trước serialize sang pipe', () => {
  const body = {}; body.self = body;
  assert.throws(() => validateIpcCall(event, contents, url, request('room.list', body)), (e) => e.reason === 'DEPTH');
  assert.throws(() => validateIpcCall(event, contents, url, request('room.list', { x: 1n })), (e) => e.layer === 'body');
  assert.throws(() => validateIpcCall(event, contents, url, request('room.list', { x: '\ud800' })), (e) => e.reason === 'STRING_ESCAPE');
  assert.throws(() => validateIpcCall(event, contents, url, request('room.list', { x: 'x'.repeat(65536) })), (e) => e.reason === 'LENGTH');
});

test('main chạy cùng schema vectors và expected DTO sau default', async () => {
  const { checkSchemaVectors } = await import('../../../tests/fixtures/validation/check-schema-vectors.mjs');
  const schema = await import('../.test-output/apps/business/src/validation/schema.js');
  checkSchemaVectors(decodeObject, schema);
});

test('lịch sử và chi tiết chỉ đưa DTO đã công bố, từ chối key lạ và cursor sai', () => {
  assert.deepEqual(commandBody('history.list', { after_id: '9007199254740993' }),
    { after_id: '9007199254740993', limit: 20 });
  assert.throws(() => commandBody('history.list', { after_id: null, user_id: '2' }));
  assert.throws(() => commandBody('result.items', { attempt_id: '1', after_position: 0, limit: 6 }));
  const base = { ...request('result.items'), ok: true, effect: 'NONE', replayed: false, error: null };
  const item = { position: 1, selected_option: 'B', is_correct: false };
  const page = { attempt_id: '1', items: [item], has_more: true, next_after_position: 1 };
  assert.deepEqual(publicReply({ ...base, body: page }).body, page);
  assert.throws(() => publicReply({ ...base, body: { ...page, next_after_position: 2 } }));
  const wrong = { ...item, correct_option: 'A' };
  const blank = { ...wrong, selected_option: null };
  for (const allowed of [wrong, blank]) {
    const body = { ...page, items: [allowed] };
    assert.deepEqual(publicReply({ ...base, body }).body, body);
  }
  for (const invalid of [{ ...item, correct_option: 'X' }, { ...item, correct_option: 'B' },
    { ...wrong, is_correct: true }]) {
    assert.throws(() => publicReply({ ...base, body: { ...page, items: [invalid] } }));
  }
});
