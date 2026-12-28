/** @file Kiểm DTO phòng và kết quả ở ranh giới main bằng ID lớn, cursor và trường dư. */

import test from 'node:test';
import assert from 'node:assert/strict';
import { commandBody, publicReply, publicUser } from '../.test-output/apps/desktop/src/main/client-dto.js';
import { roomReply, ROOM_WRITES } from '../.test-output/apps/desktop/src/main/room-dto.js';

const user = { user_id: '9223372036854775807', username: 'student_a', display_name: 'Thí sinh', role: 'USER' };
const config = { topic_id: null, easy_count: 4, medium_count: 4, hard_count: 2, duration_seconds: 900 };
const room = { room_id: '9223372036854775806', name: 'Phòng mạng', owner: user, state: 'WAITING', member_count: 1,
  capacity: 50, config, config_version: 1, created_at: 1000, waiting_expires_at: 1801000, cancelled_at: null,
  cancel_reason: null, started_at: null, deadline_at: null, ended_at: null };
const view = { room, members: [{ user, is_owner: true, connected: false }], my_attempt_id: null, server_time_ms: 2000,
  remaining_ms: null, waiting_remaining_ms: 1799000, accepts_members: true };

/** @brief Envelope thử không chứa token; read/write giữ đúng semantics của giao thức. */
function response(type, body) {
  let operation_id = null;
  let effect = 'NONE';
  if (ROOM_WRITES.includes(type)) {
    operation_id = 'b'.repeat(32);
    effect = 'APPLIED';
  }
  return { request_id: 'a'.repeat(32), operation_id, type, ok: true, effect, replayed: false, body, error: null };
}

test('room command: Config dùng cùng giới hạn server, ID int64 và exact keys', () => {
  const draft = { name: ' Phòng mạng ', config };
  assert.deepEqual(commandBody('room.create', draft), { ...draft, name: 'Phòng mạng' });
  assert.deepEqual(commandBody('room.configure', { ...draft, room_id: room.room_id, expected_config_version: 1 }).config, config);
  assert.equal(commandBody('room.start', { room_id: room.room_id, expected_config_version: 0 }).room_id, room.room_id);
  for (const type of ['room.get', 'room.join', 'room.leave', 'room.cancel', 'room.end']) {
    assert.deepEqual(commandBody(type, { room_id: room.room_id }), { room_id: room.room_id });
    assert.throws(() => commandBody(type, { room_id: room.room_id, user_id: '1' }));
  }
  for (const bad of [{ ...config, topic_id: 1 }, { ...config, easy_count: -1 }, { ...config, hard_count: 93 },
    { ...config, easy_count: 0, medium_count: 0, hard_count: 0 }, { ...config, duration_seconds: 59 },
    { ...config, duration_seconds: 7201 }, { ...config, medium_count: 1.5 }, { ...config, extra: true }]) {
    assert.throws(() => commandBody('room.create', { name: 'Phòng', config: bad }));
  }
  assert.throws(() => commandBody('room.start', { room_id: room.room_id, expected_config_version: null }));
  assert.throws(() => commandBody('room.create', { name: 'đ'.repeat(51), config }));
});

test('catalog/room paging default, nullable required và giới hạn', () => {
  assert.deepEqual(commandBody('catalog.list', { after_id: null }), { after_id: null, limit: 20 });
  assert.deepEqual(commandBody('room.list', { state: null, after_id: null }), { state: null, after_id: null, limit: 20 });
  for (const bad of [{}, { after_id: 1 }, { after_id: null, limit: null }, { after_id: null, limit: 21 }]) {
    assert.throws(() => commandBody('catalog.list', bad));
  }
  const counts = { easy: 10, medium: 9, hard: 8 };
  const page = { items: [{ topic_id: user.user_id, name: 'TCP', available: counts }], all_available: counts,
    has_more: false, next_after: null };
  assert.deepEqual(publicReply(response('catalog.list', page)).body, page);
  assert.throws(() => publicReply(response('catalog.list', { ...page, items: [{ ...page.items[0], correct_option: 'A' }] })));
  assert.throws(() => publicReply(response('catalog.list', { ...page, has_more: true, next_after: '1' })));
  const rooms = { items: [room, { ...room, room_id: '1' }], next_after: '1', has_more: true };
  assert.deepEqual(publicReply(response('room.list', rooms)).body, rooms);
  assert.throws(() => publicReply(response('room.list', { ...rooms, items: [...rooms.items].reverse() })));
});

test('RoomView public không lộ dữ liệu, roster đúng owner/count/ID', () => {
  assert.deepEqual(publicReply(response('room.get', view)).body, view);
  for (const bad of [{ ...view, correct_option: 'A' }, { ...view, room: { ...room, token: 'secret' } },
    { ...view, members: [{ ...view.members[0], attempt_id: '7' }] },
    { ...view, members: [{ ...view.members[0], is_owner: false }] },
    { ...view, room: { ...room, member_count: 2 } }, { ...view, my_attempt_id: 9007199254740992 }]) {
    assert.throws(() => roomReply('room.get', bad, publicUser));
  }
});

test('result reads giữ ID và điểm công khai, từ chối đáp án hoặc kết quả lẫn phòng', () => {
  const result = { attempt_id: user.user_id, room_id: room.room_id, kind: 'EXAM',
    finalized_at: 5000, finalize_reason: 'EARLY_SUBMIT',
    score: { correct_count: 2, total_count: 3, score_text: '6.67' } };
  const board = { room_id: room.room_id, items: [{ user, result }] };
  assert.deepEqual(commandBody('result.get', { attempt_id: user.user_id }), { attempt_id: user.user_id });
  assert.throws(() => commandBody('room.results', { room_id: room.room_id, user_id: user.user_id }));
  assert.deepEqual(publicReply(response('result.get', { result })).body, { result });
  assert.deepEqual(publicReply(response('room.results', board)).body, board);
  assert.throws(() => publicReply(response('result.get', { result: { ...result, correct_option: 'A' } })));
  assert.throws(() => publicReply(response('room.results', { ...board, room_id: '1' })));
  const pending = { ...response('result.get', null), ok: false,
    error: { code: 'RESULTS_NOT_RELEASED', message: 'ignored', retry_after_ms: null, details: {} } };
  assert.equal(publicReply(pending).error.code, 'RESULTS_NOT_RELEASED');
});

test('ACK/replay từng W và effect: không coi event/read là ghi thành công', () => {
  const bodies = {
    'room.create': { room_id: '7', config_version: 1 }, 'room.configure': { room_id: '7', config_version: 2 },
    'room.join': { room_id: '7', joined: true }, 'room.leave': { room_id: '7', left: true },
    'room.cancel': { room_id: '7', state: 'CANCELLED', cancelled_at: 4000, cancel_reason: 'WAIT_TIMEOUT' },
    'room.start': { room_id: '7', state: 'RUNNING', started_at: 3000, deadline_at: 903000, my_attempt_id: '9' },
    'room.end': { room_id: '7', state: 'ENDED', ended_at: 4000 },
  };
  for (const [type, body] of Object.entries(bodies)) {
    const row = response(type, body);
    assert.deepEqual(publicReply(row).body, body);
    assert.equal(publicReply({ ...row, replayed: true }).replayed, true);
    const receipt = { found: true, receipt: { type, body } };
    assert.deepEqual(publicReply(response('operation.get', receipt)).body, receipt);
    assert.throws(() => publicReply(response('operation.get', {
      found: true, receipt: { type, body: { ...body, score: {} } },
    })));
    assert.throws(() => publicReply({ ...row, effect: 'NONE' }));
    assert.throws(() => publicReply({ ...row, body: { ...body, score: {} } }));
  }
  assert.throws(() => publicReply({ ...response('room.get', view), effect: 'APPLIED' }));
  assert.throws(() => publicReply({ ...response('room.get', view), replayed: true }));
});

test('mã lỗi phòng và details được lọc, không làm lỗi toàn bridge vì lỗi nghiệp vụ hợp lệ', () => {
  for (const code of ['VERSION_CONFLICT', 'INSUFFICIENT_QUESTIONS', 'ACTIVE_ACTIVITY', 'ROOM_FULL', 'ROOM_NOT_WAITING',
    'ROOM_NOT_RUNNING', 'ROOM_CANCELLED', 'ROOM_WAIT_EXPIRED', 'OWNER_CANNOT_LEAVE']) {
    const row = { ...response('room.start', null), ok: false, effect: 'NONE', error: {
      code, message: 'raw-secret', retry_after_ms: null, details: {},
    } };
    if (code === 'VERSION_CONFLICT') {
      row.error.details.current_version = 3;
    }
    if (code === 'INSUFFICIENT_QUESTIONS') {
      row.error.details.available = { easy: 1, medium: 2, hard: 3 };
    }
    assert.equal(publicReply(row).error.code, code);
    assert.doesNotMatch(JSON.stringify(publicReply(row)), /raw-secret/);
    assert.throws(() => publicReply({ ...row, error: { ...row.error, details: { secret: 'x' } } }));
  }
});


test('roster 50 và catalog nhiều trang vẫn giữ ID/thứ tự; không lẫn tổng kho với trang', () => {
  const members = Array.from({ length: 50 }, (_, index) => ({ user: { ...user, user_id: String(index + 1) },
    is_owner: index === 0, connected: index % 2 === 0 }));
  const full = { ...view, room: { ...room, owner: members[0].user, member_count: 50 }, members, accepts_members: false };
  assert.equal(publicReply(response('room.get', full)).body.members.length, 50);
  assert.throws(() => publicReply(response('room.get', { ...full, members: [...members, members[0]] })));
  const available = { easy: 2, medium: 3, hard: 4 };
  const page = { items: Array.from({ length: 20 }, (_, index) => ({ topic_id: String(index + 1), name: `Topic ${index}`, available })),
    has_more: true, next_after: '20', all_available: { easy: 100, medium: 200, hard: 300 } };
  assert.deepEqual(publicReply(response('catalog.list', page)).body.all_available, page.all_available);
  assert.throws(() => publicReply(response('catalog.list', { ...page, items: [...page.items].reverse() })));
});

test('room.list directory kiểm bộ lọc, tổng và số mốc thời gian', () => {
  const body = { state: null, after_id: null, limit: 6, directory: { query: 'tcp', open_only: true } };
  assert.deepEqual(commandBody('room.list', body), body);
  assert.throws(() => commandBody('room.list', { ...body, state: 'WAITING' }));
  const counts = { ALL: 1, OPEN: 1, WAITING: 1, CANCELLED: 0, RUNNING: 0, ENDED: 0 };
  const page = { items: [room], next_after: null, has_more: false, directory: { counts, remaining_ms: [123] } };
  assert.deepEqual(publicReply(response('room.list', page)).body, page);
  page.directory.remaining_ms = [];
  assert.throws(() => publicReply(response('room.list', page)));
});
