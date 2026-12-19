// Hai Electron renderer thật → preload/main → client C → TCP → server C → Node/SQLite thử.
const { app, BrowserWindow, ipcMain } = require('electron');
const { mkdtempSync, writeFileSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const { spawn } = require('node:child_process');
const { createServer, createConnection } = require('node:net');
const assert = require('node:assert/strict');
const directory = mkdtempSync(resolve(tmpdir(), 'exam-room-ui-'));
app.setPath('userData', directory);
app.on('window-all-closed', () => {});
const root = resolve(__dirname, '../../..');
const node = process.argv[2];
const clients = [];
let server;
let removeIpc;
let step = 'startup';
let failed = true;
let assertions = 0;

/** @brief Giới hạn chờ theo checkpoint; chỉ log tên ca, không log payload/credentials. */
async function waitFor(predicate, timeout = 12000) {
  const end = Date.now() + timeout;
  while (!await predicate()) {
    assert.ok(Date.now() < end, `Timeout: ${step}`);
    await new Promise((done) => setTimeout(done, 25));
  }
}
/** @brief Đọc độc lập nội dung sau thao tác, chỉ trong cửa sổ test đã chọn. */
async function has(client, text) {
  return client.window.webContents.executeJavaScript(`document.body.textContent.includes(${JSON.stringify(text)})`);
}
/** @brief Nhập bằng setter native để React nhận input/select đúng như form thật. */
async function fill(client, values) {
  await client.window.webContents.executeJavaScript(`(() => {
    for (const [name, value] of Object.entries(${JSON.stringify(values)})) {
      const input = document.querySelector('[name="' + name + '"]');
      let prototype = HTMLInputElement.prototype;
      if (input.tagName === 'SELECT') {
        prototype = HTMLSelectElement.prototype;
      }
      Object.getOwnPropertyDescriptor(prototype, 'value').set.call(input, value);
      input.dispatchEvent(new Event('input', {bubbles:true}));
      input.dispatchEvent(new Event('change', {bubbles:true}));
    }
  })()`);
}
/** @brief Nút theo nhãn hoặc thẻ phòng để tránh bấm nhầm hàng khi phân trang. */
async function click(client, text, selector = 'body') {
  await waitFor(() => client.window.webContents.executeJavaScript(`(() => {
    const button = [...document.querySelector(${JSON.stringify(selector)}).querySelectorAll('button')]
      .find(x => (x.getAttribute('aria-label') || x.textContent).trim() === ${JSON.stringify(text)});
    return Boolean(button && !button.disabled);
  })()`));
  await client.window.webContents.executeJavaScript(`(() => {
    const button = [...document.querySelector(${JSON.stringify(selector)}).querySelectorAll('button')]
      .find(x => (x.getAttribute('aria-label') || x.textContent).trim() === ${JSON.stringify(text)});
    button.click();
  })()`);
}
/** @brief Đợi child đóng trước dọn DB, không tác động server/operator khác. */
async function stop(child) {
  if (!child || child.exitCode !== null) {
    return;
  }
  const closed = new Promise((done) => child.once('close', done));
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
  await closed;
  clearTimeout(timer);
}
/** @brief Seed F bằng launcher offline trên DB tạm trước listen. */
async function startServer() {
  const port = await new Promise((done) => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1', () => {
      const port = probe.address().port;
      probe.close(() => done(port));
    });
  });
  const configPath = resolve(directory, 'server.json');
  writeFileSync(configPath, JSON.stringify({ bind_host: '127.0.0.1', port,
    database_path: resolve(directory, 'exam.sqlite3'), log_directory: resolve(directory, 'log'),
    node_executable: node, business_entry_path: resolve(root, 'apps/business/dist/main.js') }));
  const binary = resolve(root, 'build/dev/bin/exam-server');
  const code = await new Promise((done) => {
    const seed = spawn(binary, ['--seed', 'F', '--config', configPath], { stdio: ['pipe', 'ignore', 'ignore'] });
    seed.once('error', () => done(1));
    seed.once('exit', done);
    seed.stdin.end('fixture-admin-pass\nfixture-student-pass\n');
  });
  assert.equal(code, 0);
  server = spawn(binary, ['--config', configPath], { stdio: ['ignore', 'ignore', 'ignore'] });
  await waitFor(() => new Promise((done) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    socket.once('connect', () => { socket.destroy(); done(true); });
    socket.once('error', () => done(false));
  }));
  return port;
}
/** @brief Kiểm snapshot DOM bằng một lần đọc riêng và đếm checkpoint đã đạt. */
async function checkpoint(client, text) {
  await waitFor(() => has(client, text));
  assertions++;
}

app.whenReady().then(async () => {
  const port = await startServer();
  const output = resolve(__dirname, '../.test-output/apps/desktop/src');
  const { ClientBridge } = await import(pathToFileURL(resolve(output, 'main/client-bridge.js')).href);
  const { bindDesktopIpc } = await import(pathToFileURL(resolve(output, 'main/desktop-ipc.js')).href);
  const { CHANNELS } = await import(pathToFileURL(resolve(output, 'shared/desktop-api.js')).href);
  const html = resolve(__dirname, '../out/renderer/index.html');
  const url = pathToFileURL(html).href;
  const requests = [];
  for (let index = 0; index < 2; index++) {
    const config = { server_host: '127.0.0.1', server_port: port, connect_timeout_ms: 5000,
      request_timeout_ms: 5000, max_payload_bytes: 65536, ipc_tx_max_bytes: 262144 };
    const configPath = resolve(directory, `client-${index}.json`);
    writeFileSync(configPath, JSON.stringify(config));
    const window = new BrowserWindow({ width: 1120, height: 760, show: false,
      webPreferences: { preload: resolve(__dirname, '../out/preload/index.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false } });
    const client = { window, bridge: null, failStart: false, waitingExpired: false, unknownCreate: false, pendingFixture: null, holdSave: false, releaseSave: null, rejectState: false,
      dropDomain: false, resultPending: false };
    const bridge = new ClientBridge({ executable: resolve(root, 'build/dev/bin/exam-client'), args: ['--config', configPath], config,
      onChanged: (kind) => {
        if (!window.isDestroyed()) {
          let channel = CHANNELS.statusChanged;
          if (kind === 'pending') {
            channel = CHANNELS.pendingChanged;
          }
          window.webContents.send(channel);
        }
      },
      onDomainEvent: (type, body) => {
        if (!window.isDestroyed() && !client.dropDomain) {
          window.webContents.send(CHANNELS.domainChanged, { type, body });
        }
      } });
    client.bridge = bridge;
    // Theo dõi API public mà không thay hành vi server; fault UI riêng được ghi rõ ở cuối.
    const request = bridge.request.bind(bridge);
    bridge.request = (type, body) => {
      requests.push({ index, type, at: performance.now() });
      if (client.rejectState && type === 'state.get') {
        return Promise.reject(new Error('Activity read fixture failure'));
      }
      if (client.resultPending && type === 'result.get') {
        client.resultPending = false;
        return Promise.resolve({ request_id: 'a'.repeat(32), operation_id: null, type,
          ok: false, effect: 'NONE', replayed: false, body: null,
          error: { code: 'FINALIZATION_PENDING', message: 'ignored', retry_after_ms: null, details: {} } });
      }
      if (client.failStart && type === 'room.start') {
        client.failStart = false;
        return Promise.resolve({ request_id: 'a'.repeat(32), operation_id: 'b'.repeat(32), type,
          ok: false, effect: 'NONE', replayed: false, body: null,
          error: { code: 'INSUFFICIENT_QUESTIONS', message: 'ignored', retry_after_ms: null, details: { available: { easy: 0, medium: 0, hard: 0 } } } });
      }
      const result = request(type, body);
      if (type === 'answer.save' && client.holdSave) {
        return result.then((reply) => new Promise((done) => {
          client.releaseSave = () => done(reply);
        }));
      }
      if (type === 'room.get' && client.waitingExpired) {
        return result.then((reply) => {
          if (reply.ok) {
            return { ...reply, body: { ...reply.body, waiting_remaining_ms: 0, accepts_members: false } };
          }
          return reply;
        });
      }
      if (type === 'room.create' && client.unknownCreate) {
        client.unknownCreate = false;
        return result.then((reply) => {
          assert.equal(reply.ok, true);
          client.pendingFixture = { request_id: reply.request_id, operation_id: reply.operation_id,
            type, server_instance_id: bridge.status.server_instance_id, resource_id: null,
            position: null, selected_option: null, status: 'UNKNOWN' };
          return { ...reply, ok: false, effect: 'UNKNOWN', body: null,
            error: { code: 'LOCAL_TIMEOUT', message: 'ignored', retry_after_ms: null, details: {} } };
        });
      }
      return result;
    };
    const pending = bridge.getPendingOperations.bind(bridge);
    bridge.getPendingOperations = () => {
      const result = pending();
      if (client.pendingFixture !== null) {
        result.items.push({ ...client.pendingFixture });
      }
      return result;
    };
    clients.push(client);
  }
  // Mỗi WebContents giữ binding thật riêng; không dùng một global context qua await.
  const handlers = new Map();
  for (const client of clients) {
    const ipc = {
      handle(channel, handler) {
        if (!handlers.has(channel)) {
          handlers.set(channel, new Map());
          ipcMain.handle(channel, (event, input) => {
            const handle = handlers.get(channel).get(event.sender);
            assert.ok(handle, 'Unknown test window');
            return handle(event, input);
          });
        }
        handlers.get(channel).set(client.window.webContents, handler);
      },
      removeHandler(channel) { handlers.get(channel)?.delete(client.window.webContents); },
    };
    bindDesktopIpc(ipc, client.bridge, () => ({ contents: client.window.webContents, url }));
  }
  removeIpc = () => {
    for (const channel of handlers.keys()) {
      ipcMain.removeHandler(channel);
    }
  };
  const [host, member] = clients;
  for (const [index, client] of clients.entries()) {
    await client.window.loadFile(html);
    step = `register/login ${index}`;
    await checkpoint(client, 'Đã kết nối máy chủ');
    await click(client, 'Tạo tài khoản');
    await fill(client, { display_name: `UI Người ${index}`, username: `room_ui_${index}`, password: 'fixture-room-pass' });
    await click(client, 'Tạo tài khoản');
    await checkpoint(client, 'Tài khoản đã được tạo');
    await fill(client, { password: 'fixture-room-pass' });
    await click(client, 'Đăng nhập');
    await checkpoint(client, 'Chưa có phòng phù hợp.');
  }
  step = 'catalog and room create';
  await click(host, 'Tạo phòng');
  await checkpoint(host, 'Có sẵn:');
  await waitFor(() => host.window.webContents.executeJavaScript(`document.querySelectorAll('#room-topic option').length > 1`));
  const topicId = await host.window.webContents.executeJavaScript(`document.querySelector('#room-topic option:nth-child(2)').value`);
  await fill(host, { room_name: 'Lớp lập trình mạng', topic_id: topicId, count_0: '', duration_seconds: 60 });
  assert.equal(await host.window.webContents.executeJavaScript(`document.querySelector('[type="submit"]').disabled`), true);
  await fill(host, { count_0: 2 });
  // Bấm hai lần trong cùng lượt React vẫn chỉ được gửi một mutation.
  const creates = requests.filter((item) => item.type === 'room.create').length;
  await host.window.webContents.executeJavaScript(`document.querySelector('[type="submit"]').click(); document.querySelector('[type="submit"]')?.click()`);
  await checkpoint(host, 'Hạn chờ còn');
  await checkpoint(host, 'TCP và framing');
  assert.equal(requests.filter((item) => item.type === 'room.create').length, creates + 1);
  const state = await host.bridge.request('state.get', {});
  const roomId = state.body.activity.room_id;
  assert.ok(roomId);
  assert.equal((await host.bridge.request('room.get', { room_id: roomId })).body.room.config.topic_id, topicId);
  await click(member, 'Đồng bộ phòng');
  await checkpoint(member, 'Lớp lập trình mạng');
  await click(member, 'Tham gia');
  await checkpoint(member, 'Thành viên · 2/50');
  await checkpoint(host, 'Thành viên · 2/50');
  assert.equal(await member.window.webContents.executeJavaScript(`[...document.querySelectorAll('button')].some(x=>x.textContent==='Bắt đầu thi')`), false);
  assert.equal(await host.window.webContents.executeJavaScript(`[...document.querySelectorAll('button')].some(x=>x.textContent==='Rời phòng')`), false);
  writeFileSync(resolve(tmpdir(), 'exam-scrum43-lobby.png'), (await host.window.webContents.capturePage()).toPNG());
  step = 'event storm is coalesced';
  const stormAt = performance.now();
  for (let index = 0; index < 50; index++) {
    host.window.webContents.send(CHANNELS.domainChanged, { type: 'room.changed', body: { room_id: roomId, reason: 'PRESENCE' } });
  }
  await new Promise((done) => setTimeout(done, 1700));
  const reads = requests.filter((item) => item.index === 0 && item.type === 'room.get' && item.at >= stormAt);
  assert.ok(reads.length <= 2, 'event storm must not fan out queries');
  for (let index = 1; index < reads.length; index++) {
    assert.ok(reads[index].at - reads[index - 1].at >= 990, 'room reads are throttled');
  }
  step = 'logout closes TCP but preserves roster and original waiting deadline';
  const waitingUntil = (await host.bridge.request('room.get', { room_id: roomId })).body.room.waiting_expires_at;
  await click(member, 'Đăng xuất');
  await click(member, 'Xác nhận đăng xuất', 'dialog');
  await checkpoint(member, 'Máy chủ đã xác nhận thu hồi phiên');
  await checkpoint(host, 'Mất kết nối');
  assert.equal((await host.bridge.request('room.get', { room_id: roomId })).body.members.length, 2);
  await click(member, 'Kết nối lại');
  await checkpoint(member, 'Đã kết nối máy chủ');
  await fill(member, { username: 'room_ui_1', password: 'fixture-room-pass' });
  await click(member, 'Đăng nhập');
  await checkpoint(member, 'Thành viên · 2/50');
  assert.equal((await host.bridge.request('room.get', { room_id: roomId })).body.room.waiting_expires_at, waitingUntil);
  step = 'leave and rejoin';
  await click(member, 'Rời phòng');
  await checkpoint(member, 'Trạng thái');
  await checkpoint(host, 'Thành viên · 1/50');
  await click(member, 'Tham gia');
  await checkpoint(host, 'Thành viên · 2/50');
  step = 'edit keeps version and reports real version conflict';
  await click(host, 'Sửa cấu hình');
  await fill(host, { room_name: 'Bản nháp của chủ', count_0: 3 });
  const before = await host.bridge.request('room.get', { room_id: roomId });
  const renamed = await host.bridge.request('room.configure', { name: 'Cấu hình mới từ phiên hiện tại', config: before.body.room.config,
    room_id: roomId, expected_config_version: before.body.room.config_version });
  assert.equal(renamed.ok, true);
  await new Promise((done) => setTimeout(done, 1300));
  await click(host, 'Lưu cấu hình');
  await checkpoint(host, 'Cấu hình đã thay đổi');
  assert.equal((await host.bridge.request('room.get', { room_id: roomId })).body.room.name, 'Cấu hình mới từ phiên hiện tại');
  await click(host, '← Quay về phòng');
  await checkpoint(host, 'Cấu hình mới từ phiên hiện tại');
  await click(host, 'Sửa cấu hình');
  await fill(host, { room_name: 'Lớp lập trình mạng', count_0: 3 });
  await click(host, 'Lưu cấu hình');
  await checkpoint(member, '3 / 0 / 0');
  await checkpoint(host, '3 / 0 / 0');
  step = 'UI error fixture: insufficient bank does not claim start success';
  host.failStart = true;
  await click(host, 'Bắt đầu thi');
  await checkpoint(host, 'Ngân hàng không đủ câu hỏi');
  assert.equal((await host.bridge.request('room.get', { room_id: roomId })).body.room.state, 'WAITING');
  step = 'real start -> own attempts -> exam; roster refresh keeps Exam';
  await click(host, 'Bắt đầu thi');
  await checkpoint(host, 'Câu 1 / 3');
  await checkpoint(member, 'Câu 1 / 3');
  const a = await host.bridge.request('room.get', { room_id: roomId });
  const b = await member.bridge.request('room.get', { room_id: roomId });
  assert.notEqual(a.body.my_attempt_id, b.body.my_attempt_id);
  step = 'back navigation stays locked while answer ACK is pending';
  host.holdSave = true;
  await host.window.webContents.executeJavaScript(`document.querySelector('input[name="exam-choice"]').click(); true`);
  await waitFor(() => host.releaseSave !== null);
  const backButtons = await host.window.webContents.executeJavaScript(`[...document.querySelectorAll('button')]
    .filter(x=>x.textContent.trim()==='Về phòng thi').map(x=>x.disabled)`);
  assert.deepEqual(backButtons, [true], 'no second back button may bypass saving guard');
  host.releaseSave();
  host.holdSave = false;
  await checkpoint(host, 'Đã lưu · A');
  await host.window.webContents.executeJavaScript(`window.__examMarker = document.querySelector('.exam-page'); true`);
  await new Promise((done) => setTimeout(done, 6300));
  assert.equal(await host.window.webContents.executeJavaScript(`window.__examMarker === document.querySelector('.exam-page')`), true);
  await click(member, 'Về phòng thi');
  assert.equal(await member.window.webContents.executeJavaScript(`[...document.querySelectorAll('button')].some(x=>x.textContent==='Rời phòng')`), false);
  step = 'reload reopens correct own attempt';
  const pid = member.bridge.child.pid;
  // Fixture metadata: room ID trùng attempt ID không được gửi sang receipt API dành cho bài thi.
  member.pendingFixture = { request_id: 'c'.repeat(32), operation_id: 'd'.repeat(32), type: 'room.join',
    server_instance_id: member.bridge.status.server_instance_id, resource_id: b.body.my_attempt_id,
    position: null, selected_option: null, status: 'UNKNOWN' };
  const receiptReads = requests.filter((request) => request.index === 1 && request.type === 'operation.get').length;
  const loaded = new Promise((done) => member.window.webContents.once('did-finish-load', done));
  member.window.webContents.reload();
  await loaded;
  await checkpoint(member, 'Câu 1 / 3');
  assert.equal(member.bridge.child.pid, pid);
  assert.equal(requests.filter((request) => request.index === 1 && request.type === 'operation.get').length, receiptReads,
    'room operation with colliding resource ID must not enter exam receipt lookup');
  member.pendingFixture = null;
  step = 'merged submit UI: cancel confirmation, then submit only member attempt';
  const submissions = () => requests.filter((request) => request.index === 1 && request.type === 'attempt.submit').length;
  await click(member, 'Nộp bài của tôi');
  await checkpoint(member, 'Nộp bài của tôi?');
  await click(member, 'Làm tiếp', 'dialog');
  assert.equal(submissions(), 0, 'closing submit dialog must not submit');
  await click(member, 'Nộp bài của tôi');
  await click(member, 'Xác nhận nộp bài của tôi', 'dialog');
  await checkpoint(member, 'Đã nộp bài.');
  assert.equal(submissions(), 1);
  const submitted = await member.bridge.request('attempt.get', { attempt_id: b.body.my_attempt_id });
  assert.equal(submitted.body.attempt.state, 'FINALIZED');
  assert.equal(submitted.body.attempt.finalize_reason, 'EARLY_SUBMIT');
  assert.equal(submitted.body.attempt.result_available, false, 'early submission must not reveal results');
  assert.equal(submitted.body.attempt.writable, false);
  assert.equal((await member.bridge.request('state.get', {})).body.activity.kind, 'ROOM');
  assert.equal((await host.bridge.request('room.get', { room_id: roomId })).body.room.state, 'RUNNING');
  assert.equal(await member.window.webContents.executeJavaScript(`document.querySelector('.exam-page fieldset')`), null);
  assert.equal(requests.some((row) => row.index === 1 && row.type === 'result.get'), false);
  await click(member, '← Về phòng thi');
  await checkpoint(member, 'Thời gian thi còn');
  await click(member, 'Mở bài làm');
  await checkpoint(member, 'Đã nộp bài.');
  step = 'host end confirmation and publication state';
  // Bỏ event trên máy thành viên để kiểm polling dự phòng. Lượt đọc điểm đầu giả lập lỗi chốt.
  member.dropDomain = true;
  member.resultPending = true;
  await click(host, 'Về phòng thi');
  await click(host, 'Kết thúc phòng');
  await checkpoint(host, 'Kết thúc phòng thi?');
  await click(host, 'Quay lại', 'dialog');
  assert.equal((await host.bridge.request('room.get', { room_id: roomId })).body.room.state, 'RUNNING');
  await click(host, 'Kết thúc phòng');
  await click(host, 'Xác nhận', 'dialog');
  await checkpoint(host, 'Phòng đã kết thúc.');
  await checkpoint(member, 'Máy chủ chưa xác nhận công bố');
  assert.equal(await member.window.webContents.executeJavaScript(`document.querySelector('[data-testid="personal-score"]')`), null);
  await checkpoint(member, 'Kết quả cá nhân');
  member.dropDomain = false;
  const ownResult = await member.bridge.request('result.get', { attempt_id: b.body.my_attempt_id });
  assert.equal(ownResult.ok, true);
  assert.equal(await member.window.webContents.executeJavaScript(
    `document.querySelector('[data-testid="personal-score"]').textContent.trim()`),
  `${ownResult.body.result.score.score_text.replace('.', ',')} / 10`);
  assert.equal(await member.window.webContents.executeJavaScript(
    `Array.from(document.querySelectorAll('button')).some((button) => button.textContent === 'Bảng kết quả phòng')`), false);
  assert.equal((await member.bridge.request('room.results', { room_id: roomId })).error.code, 'FORBIDDEN');
  await click(host, 'Bảng kết quả phòng');
  await checkpoint(host, '2 thành viên có kết quả công bố');
  await checkpoint(host, 'Chủ phòng kết thúc');
  await checkpoint(host, 'Nộp sớm');
  assert.equal(await host.window.webContents.executeJavaScript(`document.querySelectorAll('.results-table tbody tr').length`), 2);
  host.window.setContentSize(760, 520);
  await host.window.webContents.executeJavaScript(`new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))`);
  assert.equal(await host.window.webContents.executeJavaScript(`document.documentElement.scrollWidth <= innerWidth`), true);
  host.window.setContentSize(1120, 760);
  await click(host, '← Về phòng thi');
  assert.equal((await member.bridge.request('state.get', {})).body.activity.kind, 'NONE');
  step = 'cancel second waiting room';
  await click(host, '← Danh sách phòng');
  await click(host, 'Tạo phòng');
  await fill(host, { room_name: 'Phòng để hủy', count_0: 1 });
  await click(host, 'Lưu cấu hình');
  await checkpoint(host, 'Hạn chờ còn');
  step = 'UI expiry fixture: remaining zero disables controls without claiming CANCELLED';
  host.waitingExpired = true;
  await click(host, 'Đồng bộ phòng');
  await checkpoint(host, 'Hạn chờ còn 0:00');
  const expiredControls = await host.window.webContents.executeJavaScript(`[...document.querySelectorAll('button')]
    .filter(x => ['Bắt đầu thi','Sửa cấu hình','Hủy phòng'].includes(x.textContent.trim())).map(x=>x.disabled)`);
  assert.deepEqual(expiredControls, [true, true, true]);
  assert.equal(await has(host, 'Phòng đã hủy;'), false);
  host.waitingExpired = false;
  await click(host, 'Đồng bộ phòng');
  host.rejectState = true;
  await click(host, 'Hủy phòng');
  await click(host, 'Xác nhận', 'dialog');
  await checkpoint(host, 'Phòng đã hủy; không phát sinh bài hoặc điểm.');
  await checkpoint(host, 'Chưa đồng bộ được hoạt động; hãy đọc lại.');
  assert.equal(await has(host, 'Có thao tác phòng đang chờ hoặc chưa rõ kết quả.'), false,
    'read failure after an APPLIED ACK must not invent an UNKNOWN write');
  host.rejectState = false;
  await click(host, 'Đồng bộ phòng');
  assert.equal((await host.bridge.request('state.get', {})).body.activity.kind, 'NONE');
  step = 'UNKNOWN create: committed response lost, no duplicate mutation on sync/reload';
  await click(host, '← Danh sách phòng');
  await fill(host, { room_state: 'ENDED' });
  await checkpoint(host, 'Lớp lập trình mạng');
  assert.equal(await host.window.webContents.executeJavaScript(`document.querySelectorAll('.room-card').length`), 1);
  await click(host, 'Tạo phòng');
  await fill(host, { room_name: 'Phòng chưa rõ ACK', count_0: 1 });
  host.unknownCreate = true;
  const createCount = requests.filter((item) => item.type === 'room.create').length;
  await click(host, 'Lưu cấu hình');
  await checkpoint(host, 'Chưa xác nhận kết quả thao tác.');
  assert.equal(await host.window.webContents.executeJavaScript(`document.querySelector('[type="submit"]').disabled || document.querySelector('fieldset').disabled`), true);
  const reloadUnknown = new Promise((done) => host.window.webContents.once('did-finish-load', done));
  host.window.webContents.reload();
  await reloadUnknown;
  await checkpoint(host, 'Phòng chưa rõ ACK');
  await checkpoint(host, 'Có thao tác phòng đang chờ hoặc chưa rõ kết quả.');
  await click(host, 'Đồng bộ phòng');
  assert.equal(requests.filter((item) => item.type === 'room.create').length, createCount + 1);
  assertions += 3;
  const log = readFileSync(resolve(directory, 'log/exam.log'), 'utf8');
  assert.doesNotMatch(log, /fixture-room-pass|fixture-admin-pass|fixture-student-pass/);
  for (const client of clients) {
    client.window.setContentSize(760, 520);
    await client.window.webContents.executeJavaScript(`new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))`);
    assert.equal(await client.window.webContents.executeJavaScript(`document.documentElement.scrollWidth <= innerWidth`), true);
  }
  console.log(`PASS room UI: ${assertions} checkpoints, two hidden Electron clients with real C/TCP/BP/SQLite on loopback.`);
  console.log('PASS UI fixtures: bank failure, event storm, expired waiting snapshot, activity read failure after ACK and lost create ACK/reload; these do not replace server fault/LAN/load/30-min timer tests.');
  failed = false;
}).catch(async (error) => {
  console.error(`FAIL room UI at ${step}: ${error.name}: ${error.message}`);
  for (const [index, client] of clients.entries()) {
    if (!client.window.isDestroyed()) {
      writeFileSync(resolve(tmpdir(), `exam-scrum43-failure-${index}.png`), (await client.window.webContents.capturePage()).toPNG());
    }
  }
}).finally(async () => {
  for (const client of clients) {
    client.window.destroy();
    await client.bridge.shutdown();
  }
  removeIpc?.();
  await stop(server);
  rmSync(directory, { recursive: true, force: true });
  app.exit(Number(failed));
});
setTimeout(() => app.exit(1), 100000).unref();
