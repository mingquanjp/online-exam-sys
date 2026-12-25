/** @file Chạy main bridge với child fixture để kiểm lifecycle và sổ pending qua reload hoặc mất ACK. */

import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay, setImmediate as tick } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createExamPeer } from './fixtures/tcp-exam-peer.mjs';
import { ClientBridge } from '../.test-output/apps/desktop/src/main/client-bridge.js';
import { bindDesktopIpc } from '../.test-output/apps/desktop/src/main/desktop-ipc.js';
import { CHANNELS } from '../.test-output/apps/desktop/src/shared/desktop-api.js';
import { parseClientConfig } from '../.test-output/apps/business/src/config/config.js';

const childPath = fileURLToPath(new URL('fixtures/client-child.mjs', import.meta.url));
const config = parseClientConfig(Buffer.from('{"server_host":"127.0.0.1","server_port":5550}'));
const credentials = { username: 'student_a', password: 'fixture-password' };
const answer = { attempt_id: '9223372036854775807', position: 1, selected_option: 'B', expected_revision: 0 };

async function waitFor(predicate, timeout = 2500) {
  const until = Date.now() + timeout;
  while (!predicate()) {
    assert.ok(Date.now() < until, 'condition timed out');
    await delay(10);
  }
}

function fixture(t, mode = 'normal', options = {}) {
  const bridge = new ClientBridge({ executable: process.execPath, args: [childPath, mode], config,
    onChanged: () => {}, ...options });
  t.after(() => bridge.shutdown());
  return bridge;
}

async function login(bridge) {
  await waitFor(() => bridge.status.transport === 'CONNECTED');
  const result = await bridge.request('auth.login', credentials);
  assert.equal(result.ok, true);
  await waitFor(() => bridge.status.auth === 'AUTHENTICATED');
}

test('spawn/ready/connect; snapshot copy, auth public và đăng ký không tự login', async (t) => {
  const bridge = fixture(t);
  await waitFor(() => bridge.status.transport === 'CONNECTED');
  const register = await bridge.request('auth.register', { ...credentials, display_name: 'Minh Quân' });
  assert.equal(register.effect, 'APPLIED');
  assert.equal(bridge.status.auth, 'UNAUTHENTICATED');
  await login(bridge);
  const snapshot = bridge.status;
  snapshot.user.display_name = 'changed';
  assert.equal(bridge.status.user.display_name, 'Minh Quân');
  const saved = await bridge.request('answer.save', answer);
  assert.equal(saved.ok, true);
  assert.match(saved.operation_id, /^[0-9a-f]{32}$/);
  assert.equal(saved.body.attempt_id, answer.attempt_id);
  assert.equal(bridge.getPendingOperations().items.length, 0);
  assert.equal(await bridge.shutdown(), true);
});

test('pending giữ ý định/operation qua reload consumer, không thêm child hoặc password', async (t) => {
  const bridge = fixture(t, 'hold');
  await login(bridge);
  const pid = bridge.child.pid;
  void bridge.request('answer.save', answer);
  const first = bridge.getPendingOperations();
  const second = bridge.getPendingOperations();
  assert.equal(first.items.length, 1);
  assert.deepEqual(first, second);
  assert.equal(bridge.child.pid, pid);
  assert.equal(first.items[0].status, 'PENDING');
  assert.equal(first.items[0].resource_id, answer.attempt_id);
  assert.equal(first.items[0].server_instance_id, 'a'.repeat(32));
  first.items[0].selected_option = 'D';
  assert.equal(bridge.getPendingOperations().items[0].selected_option, 'B');
  assert.doesNotMatch(JSON.stringify(second), /fixture-password|resume_token|expected_revision/);
});

test('main giữ tối đa 32 pending/UNKNOWN; request vượt cap trả NONE, không auto replay', async (t) => {
  const bridge = fixture(t, 'unknown');
  await login(bridge);
  for (let i = 0; i < 32; i++) {
    const result = await bridge.request('answer.save', { ...answer, position: i + 1 });
    assert.equal(result.effect, 'UNKNOWN');
    assert.doesNotMatch(JSON.stringify(result), /raw-secret/);
  }
  const rejected = await bridge.request('answer.save', answer);
  assert.equal(rejected.error.code, 'LOCAL_QUEUE_FULL');
  assert.equal(rejected.effect, 'NONE');
  assert.equal(bridge.getPendingOperations().items.length, 32);
  await delay(50);
  assert.equal(bridge.getPendingOperations().items.length, 32);
});

test('child chết sau forward: UNKNOWN giữ metadata, không báo rollback hoặc lưu thành công', async (t) => {
  const bridge = fixture(t, 'die');
  await login(bridge);
  const result = await bridge.request('answer.save', answer);
  assert.equal(result.ok, false);
  assert.equal(result.effect, 'UNKNOWN');
  await waitFor(() => bridge.status.bridge === 'CLOSED');
  assert.equal(bridge.getPendingOperations().items[0].status, 'UNKNOWN');
  const rejected = await bridge.request('answer.save', answer);
  assert.equal(rejected.effect, 'NONE');
});

test('sai correlation hoặc response chứa token đóng bridge, không relay body', async (t) => {
  for (const mode of ['bad-correlation', 'token']) {
    const bridge = fixture(t, mode);
    await login(bridge);
    const result = await bridge.request('answer.save', answer);
    assert.equal(result.error.code, 'LOCAL_BRIDGE_PROTOCOL_ERROR');
    assert.equal(result.effect, 'UNKNOWN');
    assert.equal(result.body, null);
    assert.doesNotMatch(JSON.stringify(result), /resume_token|secret/);
  }
});

test('stdout lỗi trước flush: request còn trong main là NONE; không dò bỏ dòng log', async (t) => {
  let result;
  let bridge;
  bridge = fixture(t, 'malformed', { onChanged: () => {
    if (result === undefined && bridge.status.bridge === 'READY') {
      result = bridge.request('auth.register', { ...credentials, display_name: 'test' });
    }
  } });
  await waitFor(() => result !== undefined);
  const reply = await result;
  assert.equal(reply.effect, 'NONE');
  assert.equal(reply.error.code, 'LOCAL_BRIDGE_PROTOCOL_ERROR');
  assert.doesNotMatch(JSON.stringify(reply), /password should/);
});

test('logout intent chặn save ngay; completion user cũ không vào user mới', async (t) => {
  const bridge = fixture(t, 'switch-user');
  await login(bridge);
  const old = bridge.request('answer.save', answer);
  await tick();
  const logout = bridge.request('auth.logout', {});
  const rejected = await bridge.request('answer.save', answer);
  assert.equal(rejected.error.code, 'LOCAL_AUTH_REQUIRED');
  assert.equal((await logout).ok, true);
  const result = await old;
  assert.equal(result.effect, 'UNKNOWN');
  assert.equal(result.body, null);
  assert.equal(Object.hasOwn(result, 'selected_option'), false);
  assert.equal(Object.hasOwn(result, 'resource_id'), false);
  assert.equal(bridge.status.user.user_id, '2');
  assert.deepEqual(bridge.getPendingOperations(), { items: [] });
});

test('snapshot local.status không tạo vòng status notification vô hạn', async (t) => {
  let notifications = 0;
  const bridge = fixture(t, 'normal', { onChanged: (kind) => {
    if (kind === 'status') {
      notifications++;
    }
  } });
  await login(bridge);
  await bridge.request('local.status', {});
  const before = notifications;
  for (let i = 0; i < 3; i++) {
    await bridge.request('local.status', {});
  }
  assert.equal(notifications, before);
});

test('status/LOGIN đã xếp hàng trước logout không mở lại quyền lưu', async (t) => {
  const bridge = fixture(t, 'logout-race');
  await login(bridge);
  const snapshot = bridge.request('local.status', {});
  const logout = bridge.request('auth.logout', {});
  await snapshot;
  assert.equal(bridge.status.auth, 'PENDING');
  const save = await bridge.request('answer.save', answer);
  assert.equal(save.error.code, 'LOCAL_AUTH_REQUIRED');
  assert.equal((await logout).ok, true);
  await waitFor(() => bridge.status.user === null);
});

test('logout khi main đầy vẫn khóa thao tác mới và dừng phiên local', async (t) => {
  const bridge = fixture(t, 'hold');
  await login(bridge);
  const saves = Array.from({ length: 32 }, (_, index) => bridge.request('answer.save', { ...answer, position: index + 1 }));
  const logout = await bridge.request('auth.logout', {});
  assert.equal(logout.ok, false);
  assert.equal(logout.effect, 'NONE');
  assert.notEqual(bridge.status.auth, 'AUTHENTICATED');
  await bridge.shutdown();
  await Promise.all(saves);
});

test('terminal login ACK vẫn nhận đúng request nhưng không hủy logout intent', async (t) => {
  const bridge = fixture(t, 'login-logout-race');
  await waitFor(() => bridge.status.transport === 'CONNECTED');
  const pendingLogin = bridge.request('auth.login', credentials);
  const pendingLogout = bridge.request('auth.logout', {});
  assert.equal((await pendingLogin).ok, true);
  assert.equal(bridge.status.auth, 'PENDING');
  assert.equal(bridge.status.user, null);
  assert.equal((await bridge.request('answer.save', answer)).error.code, 'LOCAL_AUTH_REQUIRED');
  assert.equal((await pendingLogout).ok, true);
  await waitFor(() => bridge.status.auth === 'UNAUTHENTICATED');
});

test('shutdown vẫn đọc ACK cuối khi child đóng stdin trước stdout', async (t) => {
  const bridge = fixture(t, 'close-input-first');
  await login(bridge);
  const saved = bridge.request('answer.save', answer);
  await tick();
  const closed = bridge.shutdown();
  assert.equal((await saved).effect, 'APPLIED');
  assert.equal(await closed, true);
  assert.equal(bridge.exited, true);
});

test('shutdown drain đủ burst vượt budget 16 frame trước EOF', async (t) => {
  const bridge = fixture(t, 'shutdown-burst');
  await login(bridge);
  const saves = Array.from({ length: 17 }, (_, index) => bridge.request('answer.save', { ...answer, position: index + 1 }));
  const closing = bridge.shutdown();
  const results = await Promise.all(saves);
  assert.equal(results.filter((reply) => reply.effect === 'APPLIED').length, 17);
  assert.equal(await closing, true);
  assert.deepEqual(bridge.getPendingOperations(), { items: [] });
});

test('API main từ chối sender/frame/URL sai và payload không thuộc hàm, trước khi forward', async (t) => {
  const bridge = fixture(t);
  await waitFor(() => bridge.status.transport === 'CONNECTED');
  const handlers = new Map();
  const frame = { url: 'file:///app/index.html' };
  const contents = { mainFrame: frame };
  const event = { sender: contents, senderFrame: frame };
  const dispose = bindDesktopIpc({ handle: (name, fn) => handlers.set(name, fn), removeHandler: (name) => handlers.delete(name) },
    bridge, () => ({ contents, url: frame.url }));
  assert.equal(handlers.has('exam:send'), false);
  for (const bad of [{ ...event, sender: {} }, { ...event, senderFrame: null }, { ...event, senderFrame: { url: frame.url } }]) {
    assert.throws(() => handlers.get(CHANNELS.login)(bad, credentials), /Invalid desktop request/);
  }
  assert.throws(() => handlers.get(CHANNELS.connect)(event, { host: 'evil', token: 'secret' }));
  assert.throws(() => handlers.get(CHANNELS.login)(event, { ...credentials, resume_token: 'secret' }));
  assert.equal((await handlers.get(CHANNELS.login)(event, credentials)).ok, true);
  assert.equal((await handlers.get(CHANNELS.status)(event)).user.username, credentials.username);
  dispose();
  assert.equal(handlers.size, 0);
});

test('ready sai version và spawn lỗi dọn child, không tự restart', async (t) => {
  const wrong = fixture(t, 'bad-ready');
  await waitFor(() => wrong.status.bridge === 'CLOSED');
  assert.equal(wrong.failed, true);
  const missing = fixture(t, 'normal', { executable: '/no-such-exam-client' });
  await waitFor(() => missing.status.bridge === 'CLOSED');
  assert.equal(missing.failed, true);
});

test('ready quá 5 giây và child bỏ qua graceful/TERM đều có giới hạn', { timeout: 12000 }, async (t) => {
  const waiting = fixture(t, 'no-ready');
  await waitFor(() => waiting.status.bridge === 'CLOSED', 6500);
  const hanging = fixture(t, 'hang-shutdown');
  await waitFor(() => hanging.status.transport === 'CONNECTED');
  const start = Date.now();
  assert.equal(await hanging.shutdown(), false);
  assert.ok(Date.now() - start < 4500);
  assert.equal(hanging.exited, true);
});

test('tích hợp binary C thật: hello/auth/save/đọc ngân hàng/logout/dừng sạch', async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), 'exam-desktop-'));
  const peer = await createExamPeer({ role: 'ADMIN' });
  t.after(async () => {
    await peer.close();
    await rm(directory, { recursive: true, force: true });
  });
  const effective = { ...config, server_port: peer.port };
  const configPath = resolve(directory, 'client.json');
  await writeFile(configPath, JSON.stringify(effective));
  let binary = fileURLToPath(new URL('../../../build/dev/bin/exam-client', import.meta.url));
  if (process.env.EXAM_CLIENT_BINARY) {
    binary = process.env.EXAM_CLIENT_BINARY;
  }
  const diagnostics = [];
  const bridge = new ClientBridge({ executable: binary, args: ['--config', configPath], config: effective,
    onChanged: () => {}, onDiagnostic: (line) => diagnostics.push(JSON.parse(line)) });
  t.after(() => bridge.shutdown());
  await login(bridge);
  assert.equal(bridge.status.server_instance_id, 'b'.repeat(32));
  const requestAttempt = { attempt_id: answer.attempt_id };
  const view = await bridge.request('attempt.get', requestAttempt);
  assert.equal(view.effect, 'NONE');
  assert.deepEqual(view.body?.attempt, { ...requestAttempt, room_id: '1', total_count: 1, remaining_ms: 50000, writable: true,
    state: 'OPEN', finalized_at: null, finalize_reason: null, result_available: false });
  const page = await bridge.request('attempt.items', { ...requestAttempt, after_position: 0 });
  assert.equal(page.body?.items[0].prompt, 'Câu hỏi thử');
  assert.equal(page.body?.next_after_position, null);
  const saved = await bridge.request('answer.save', answer);
  assert.equal(saved.body.revision, 1);
  assert.equal(saved.body.attempt_id, answer.attempt_id);
  assert.doesNotMatch(JSON.stringify(saved) + JSON.stringify(bridge.status), /resume_token|cccccccc/);
  const filter = { topic_id: '2', difficulty: 'MEDIUM', active: false, after_id: null };
  assert.deepEqual((await bridge.request('catalog.list', { after_id: null })).body.items,
    [{ topic_id: '2', name: 'Mạng máy tính', available: { easy: 0, medium: 1, hard: 0 } }]);
  assert.deepEqual((await bridge.request('admin.question.list', filter)).body.items,
    [{ question_id: '10', topic_id: '2', prompt: 'TCP truyền dữ liệu theo mô hình nào?',
      difficulty: 'MEDIUM', active: false, options: { A: 'A', B: 'B', C: 'C', D: 'D' }, correct_option: 'A', version: 1 }]);
  assert.equal((await bridge.request('auth.logout', {})).body.logged_out, true);
  await waitFor(() => bridge.status.user === null);
  assert.equal((await bridge.request('admin.question.list', filter)).error.code, 'LOCAL_AUTH_REQUIRED');
  await waitFor(() => diagnostics.some((row) => row.event === 'response_received' && row.type === 'auth.logout'));
  assert.ok(diagnostics.some((row) => row.event === 'request_queued' && row.type === 'auth.login'));
  assert.ok(diagnostics.some((row) => row.event === 'response_received' && row.type === 'auth.login' && row.ok));
  assert.doesNotMatch(JSON.stringify(diagnostics), /resume_token|cccccccc|correct_option|Câu hỏi thử/);
  assert.equal(await bridge.shutdown(), true);
});

test('mất ACK khi ghi ngân hàng giữ operation ID, chặn ghi mới đến khi đọc được biên nhận', async (t) => {
  const bridge = fixture(t, 'bank-lost-ack');
  await login(bridge);
  const update = { topic_id: '2', expected_version: 1, name: 'Mạng', active: false };
  const unknown = await bridge.request('admin.topic.update', update);
  assert.equal(unknown.effect, 'UNKNOWN');
  assert.match(unknown.operation_id, /^[0-9a-f]{32}$/);
  assert.equal(bridge.getPendingOperations().items[0].resource_id, '2');
  assert.equal((await bridge.request('admin.topic.update', update)).error.code, 'LOCAL_OPERATION_PENDING');
  const lookup = { operation_id: unknown.operation_id };
  assert.equal((await bridge.request('operation.get', lookup, 'exam')).error.code, 'INVALID_ARGUMENT');
  const found = await bridge.request('operation.get', lookup, 'bank');
  assert.deepEqual(found.body, { found: true, receipt: { type: 'admin.topic.update', body: { topic_id: '2', version: 2 } } });
  assert.deepEqual(bridge.getPendingOperations().items, []);
});

test('nộp bài bị chặn khi còn save, mất ACK giữ ID để tra receipt', async (t) => {
  const bridge = fixture(t, 'submit-lost-ack');
  await login(bridge);
  const body = { attempt_id: answer.attempt_id };
  const saving = bridge.request('answer.save', answer);
  assert.equal((await bridge.request('attempt.submit', body)).error.code, 'LOCAL_OPERATION_PENDING');
  assert.equal((await saving).ok, true);
  const lost = await bridge.request('attempt.submit', body);
  assert.equal(lost.effect, 'UNKNOWN');
  assert.equal((await bridge.request('attempt.submit', body)).error.code, 'LOCAL_OPERATION_PENDING');
  const pending = bridge.getPendingOperations().items[0];
  assert.equal(pending.operation_id, lost.operation_id);
  const lookup = await bridge.request('operation.get', { operation_id: pending.operation_id });
  assert.deepEqual(lookup.body, { found: true, receipt: { type: 'attempt.submit',
    body: { ...body, state: 'FINALIZED', finalized_at: 1, finalize_reason: 'EARLY_SUBMIT' } } });
  assert.deepEqual(bridge.getPendingOperations().items, []);
});

test('chưa tìm thấy receipt của save không mở khóa submit', async (t) => {
  const bridge = fixture(t, 'unknown');
  await login(bridge);
  const saved = await bridge.request('answer.save', answer);
  assert.equal(saved.effect, 'UNKNOWN');
  const lookup = await bridge.request('operation.get', { operation_id: saved.operation_id });
  assert.deepEqual(lookup.body, { found: false, receipt: null });
  assert.equal(bridge.getPendingOperations().items[0].operation_id, saved.operation_id);
  assert.equal((await bridge.request('answer.save', { ...answer, selected_option: 'C' })).error.code, 'LOCAL_OPERATION_PENDING');
  const submit = await bridge.request('attempt.submit', { attempt_id: answer.attempt_id });
  assert.equal(submit.error.code, 'LOCAL_OPERATION_PENDING');
});

test('retry bị từ chối trước khi xét receipt vẫn giữ UNKNOWN và body cũ', async (t) => {
  const bridge = fixture(t, 'retry-auth-required');
  await login(bridge);
  const first = await bridge.request('answer.save', answer);
  const lookup = { operation_id: first.operation_id };
  const denied = await bridge.retryExam(lookup);
  assert.equal(denied.error.code, 'AUTH_REQUIRED');
  assert.equal(bridge.getPendingOperations().items[0].operation_id, first.operation_id);
  assert.equal(bridge.getPendingOperations().items[0].status, 'UNKNOWN');
  const saved = await bridge.retryExam(lookup);
  assert.equal(saved.ok, true);
  assert.equal(saved.operation_id, first.operation_id);
  assert.notEqual(saved.request_id, first.request_id);
  assert.deepEqual(bridge.getPendingOperations().items, []);
});

test('client C mất TCP sau submit, nối lại cùng user để đối soát đúng operation', async (t) => {
  const directory = await mkdtemp(resolve(tmpdir(), 'exam-submit-'));
  const peer = await createExamPeer({ dropSubmitAck: true });
  t.after(async () => {
    await peer.close();
    await rm(directory, { recursive: true, force: true });
  });
  const effective = { ...config, server_port: peer.port };
  const configPath = resolve(directory, 'client.json');
  await writeFile(configPath, JSON.stringify(effective));
  const binary = process.env.EXAM_CLIENT_BINARY ?? fileURLToPath(new URL('../../../build/dev/bin/exam-client', import.meta.url));
  const bridge = new ClientBridge({ executable: binary, args: ['--config', configPath], config: effective, onChanged: () => {} });
  t.after(() => bridge.shutdown());
  await login(bridge);
  const lost = await bridge.request('attempt.submit', { attempt_id: answer.attempt_id });
  assert.equal(lost.effect, 'UNKNOWN');
  await waitFor(() => bridge.status.transport !== 'CONNECTED');
  await bridge.refreshStatus();
  assert.deepEqual(bridge.getPendingOperations().items, []);
  if (bridge.status.transport === 'DISCONNECTED') {
    assert.equal((await bridge.connect()).ok, true);
    await login(bridge);
  } else {
    // SCRUM-53 tự resume; cùng test vẫn chạy với binary main chưa có auto-reconnect.
    await waitFor(() => bridge.status.auth === 'AUTHENTICATED');
  }
  assert.equal(bridge.getPendingOperations().items[0].operation_id, lost.operation_id);
  const recovered = await bridge.request('operation.get', { operation_id: lost.operation_id });
  assert.equal(recovered.body?.receipt?.body.attempt_id, answer.attempt_id);
  assert.deepEqual(bridge.getPendingOperations().items, []);
  assert.equal(peer.connections, 2);
});

test('state.get chỉ qua API có tên, cần auth và giữ effect NONE/ID int64', async (t) => {
  const bridge = fixture(t);
  await waitFor(() => bridge.status.transport === 'CONNECTED');
  assert.equal((await bridge.request('state.get', {})).error.code, 'LOCAL_AUTH_REQUIRED');
  await login(bridge);
  const handlers = new Map();
  const contents = { mainFrame: { url: 'file:///exam/index.html' } };
  bindDesktopIpc({ handle: (name, handler) => handlers.set(name, handler), removeHandler() {} }, bridge,
    () => ({ contents, url: contents.mainFrame.url }));
  const event = { sender: contents, senderFrame: contents.mainFrame };
  assert.throws(() => handlers.get(CHANNELS.currentState)(event, { user_id: '2' }));
  const state = await handlers.get(CHANNELS.currentState)(event);
  assert.equal(state.effect, 'NONE');
  assert.equal(state.operation_id, null);
  assert.equal(state.body.user.user_id, '9223372036854775807');
  assert.deepEqual(state.body.activity, { kind: 'NONE', room_id: null, attempt_id: null });
  assert.equal(bridge.getPendingOperations().items.length, 0);
});

test('state.get đang bay trước logout không lộ snapshot user cũ', async (t) => {
  const bridge = fixture(t, 'hold-state');
  await login(bridge);
  const state = bridge.request('state.get', {});
  await delay(20);
  assert.equal((await bridge.request('auth.logout', {})).ok, true);
  const stale = await state;
  assert.equal(stale.ok, false);
  assert.equal(stale.body, null);
  assert.equal(stale.effect, 'NONE');
});

test('DTO state.get chặn khóa lạ/token, activity sai và effect sai', async () => {
  const { publicReply } = await import('../.test-output/apps/desktop/src/main/client-dto.js');
  const base = { kind: 'response', request_id: 'a'.repeat(32), operation_id: null, type: 'state.get',
    ok: true, effect: 'NONE', replayed: false, error: null, body: {
      user: { user_id: '9223372036854775807', username: 'student_a', display_name: 'Quân', role: 'USER' },
      activity: { kind: 'NONE', room_id: null, attempt_id: null }, server_time_ms: 10,
    } };
  assert.equal(publicReply(base).effect, 'NONE');
  for (const activity of [
    { kind: 'ROOM', room_id: '9223372036854775807', attempt_id: null },
    { kind: 'ROOM', room_id: '1', attempt_id: '2' },
    { kind: 'PRACTICE', room_id: null, attempt_id: '2' },
  ]) {
    assert.deepEqual(publicReply({ ...base, body: { ...base.body, activity } }).body.activity, activity);
  }
  for (const activity of [
    { kind: 'NONE', room_id: '1', attempt_id: null },
    { kind: 'ROOM', room_id: null, attempt_id: null },
    { kind: 'PRACTICE', room_id: '1', attempt_id: '2' },
    { kind: 'PRACTICE', room_id: null, attempt_id: null },
  ]) {
    assert.throws(() => publicReply({ ...base, body: { ...base.body, activity } }));
  }
  assert.throws(() => publicReply({ ...base, effect: 'APPLIED' }));
  assert.throws(() => publicReply({ ...base, body: { ...base.body, resume_token: 'secret' } }));
  assert.throws(() => publicReply({ ...base, body: { ...base.body, user: { ...base.body.user, password: 'secret' } } }));
  assert.throws(() => publicReply({ ...base, body: { ...base.body, server_time_ms: -1 } }));
});


const roomDraft = { name: 'Phòng thử', config: { topic_id: null, easy_count: 1, medium_count: 0, hard_count: 0, duration_seconds: 60 } };

test('room W: cần auth, main cấp operation ID và giữ metadata UNKNOWN qua reload', async (t) => {
  const bridge = fixture(t, 'unknown-room-write');
  await waitFor(() => bridge.status.transport === 'CONNECTED');
  assert.equal((await bridge.request('room.create', roomDraft)).error.code, 'LOCAL_AUTH_REQUIRED');
  await login(bridge);
  const reply = await bridge.request('room.end', { room_id: '9223372036854775807' });
  assert.equal(reply.effect, 'UNKNOWN');
  assert.match(reply.operation_id, /^[0-9a-f]{32}$/);
  assert.deepEqual(bridge.getPendingOperations().items.map((item) => ({ type: item.type, resource: item.resource_id, status: item.status })),
    [{ type: 'room.end', resource: '9223372036854775807', status: 'UNKNOWN' }]);
  await delay(50);
  assert.equal(bridge.getPendingOperations().items.length, 1);
});

test('room read/write hoàn tất sau logout không đưa body tài khoản cũ về renderer', async (t) => {
  for (const [mode, type, body] of [['hold-room-write', 'room.create', roomDraft], ['hold-room-view', 'room.get', { room_id: '1' }]]) {
    const bridge = fixture(t, mode);
    await login(bridge);
    const pending = bridge.request(type, body);
    await tick();
    assert.equal((await bridge.request('auth.logout', {})).ok, true);
    const reply = await pending;
    assert.equal(reply.ok, false);
    assert.equal(reply.body, null);
    assert.deepEqual(bridge.getPendingOperations(), { items: [] });
  }
});

test('receipt phòng: đúng scope/type/resource mới gỡ UNKNOWN; create nhận ID do server cấp', async (t) => {
  for (const type of ['room.create', 'room.end']) {
    const bridge = fixture(t, 'unknown-room-write');
    await login(bridge);
    let body = { room_id: '9223372036854775807' };
    if (type === 'room.create') {
      body = roomDraft;
    }
    const lost = await bridge.request(type, body);
    for (const scope of ['exam', 'bank', 'practice']) {
      assert.equal((await bridge.request('operation.get', { operation_id: lost.operation_id }, scope)).error.code, 'INVALID_ARGUMENT');
    }
    const reply = await bridge.request('operation.get', { operation_id: lost.operation_id }, 'room');
    assert.equal(reply.ok, true);
    assert.equal(reply.body.receipt.type, type);
    assert.deepEqual(bridge.getPendingOperations(), { items: [] });
  }
});

test('receipt phòng chưa có giữ UNKNOWN; type/phòng sai dừng bridge, không chấp nhận receipt khác', async (t) => {
  for (const mode of ['room-receipt-missing', 'room-receipt-wrong-room', 'room-receipt-wrong-type']) {
    const bridge = fixture(t, mode);
    await login(bridge);
    const lost = await bridge.request('room.end', { room_id: '9223372036854775807' });
    const reply = await bridge.request('operation.get', { operation_id: lost.operation_id }, 'room');
    if (mode === 'room-receipt-missing') {
      assert.equal(reply.body.found, false);
      assert.equal(bridge.getPendingOperations().items[0].status, 'UNKNOWN');
      assert.equal(bridge.status.bridge, 'READY');
    } else {
      assert.equal(reply.ok, false);
      assert.equal(reply.body, null);
      assert.equal(bridge.status.bridge, 'CLOSED');
    }
  }
});

test('receipt phòng hoàn tất sau logout không đưa dữ liệu phiên cũ về renderer', async (t) => {
  const bridge = fixture(t, 'room-receipt-hold');
  await login(bridge);
  const lost = await bridge.request('room.create', roomDraft);
  const receipt = bridge.request('operation.get', { operation_id: lost.operation_id }, 'room');
  await tick();
  await bridge.request('auth.logout', {});
  const reply = await receipt;
  assert.equal(reply.ok, false);
  assert.equal(reply.body, null);
  assert.deepEqual(bridge.getPendingOperations(), { items: [] });
});


test('reconnect cùng user/instance giữ UNKNOWN, đọc status chung và không tạo thêm child', async (t) => {
  const bridge = fixture(t, 'recovery');
  await login(bridge);
  const pid = bridge.child.pid;
  const lost = await bridge.request('answer.save', answer);
  assert.equal(lost.effect, 'UNKNOWN');
  await waitFor(() => bridge.status.transport === 'RECONNECTING');
  assert.equal(bridge.status.user, null);
  assert.deepEqual(bridge.getPendingOperations().items, []);
  assert.equal((await bridge.request('answer.save', answer)).effect, 'NONE');
  await Promise.all([bridge.refreshStatus(), bridge.refreshStatus()]);
  await waitFor(() => bridge.status.auth === 'AUTHENTICATED');
  assert.equal(bridge.child.pid, pid);
  const items = bridge.getPendingOperations().items;
  assert.equal(items.length, 1);
  assert.equal(items[0].operation_id, lost.operation_id);
  assert.equal(items[0].status, 'UNKNOWN');
  assert.equal(items[0].server_instance_id, 'a'.repeat(32));
  await delay(40);
  assert.deepEqual(bridge.getPendingOperations().items, items);
});

test('instance mới tách UNKNOWN và snapshot cũ dù cùng user/resource ID', async (t) => {
  for (const mode of ['instance-recovery', 'status-instance-recovery']) {
    const bridge = fixture(t, mode);
    await login(bridge);
    let oldState;
    if (mode === 'instance-recovery') {
      oldState = bridge.request('state.get', {});
      await tick();
    }
    const lost = await bridge.request('answer.save', answer);
    assert.equal(lost.effect, 'UNKNOWN');
    await waitFor(() => bridge.status.server_instance_id === 'd'.repeat(32));
    if (oldState) {
      const reply = await oldState;
      assert.equal(reply.ok, false);
      assert.equal(reply.body, null);
    }
    assert.deepEqual(bridge.getPendingOperations().items, []);
    await login(bridge);
    assert.equal((await bridge.request('operation.get', { operation_id: lost.operation_id })).error.code, 'INVALID_ARGUMENT');
    await bridge.shutdown();
  }
});

test('logout trong reconnect chặn RESUME cũ, không lộ UNKNOWN sang user kế tiếp', async (t) => {
  const bridge = fixture(t, 'recovery-logout');
  await login(bridge);
  assert.equal((await bridge.request('answer.save', answer)).effect, 'UNKNOWN');
  await waitFor(() => bridge.status.transport === 'RECONNECTING');
  const logout = bridge.request('auth.logout', {});
  assert.equal(bridge.status.user, null);
  assert.equal((await bridge.request('answer.save', answer)).error.code, 'LOCAL_AUTH_REQUIRED');
  const result = await logout;
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'LOCAL_NOT_CONNECTED');
  await waitFor(() => bridge.status.auth === 'UNAUTHENTICATED');
  assert.deepEqual(bridge.getPendingOperations().items, []);
  assert.equal((await bridge.connect()).ok, true);
  assert.equal((await bridge.request('auth.login', { ...credentials, username: 'student_b' })).ok, true);
  await waitFor(() => bridge.status.user?.user_id === '2');
  assert.deepEqual(bridge.getPendingOperations().items, []);
});


test('pending đổi trong lúc đọc state: snapshot cũ không được mở sửa, lượt đọc mới vẫn chạy', async (t) => {
  const bridge = fixture(t, 'state-pending-race');
  await login(bridge);
  const reading = bridge.request('state.get', {});
  await tick();
  assert.equal((await bridge.request('answer.save', answer)).ok, true);
  const old = await reading;
  assert.equal(old.ok, false);
  assert.equal(old.error.code, 'LOCAL_OPERATION_PENDING');
  assert.equal(old.body, null);
  assert.equal((await bridge.request('state.get', {})).ok, true);
});
