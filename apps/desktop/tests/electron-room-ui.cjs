// Hai Electron renderer thật → preload/main → client C → TCP → server C → Node/SQLite thử.
const { app, BrowserWindow, ipcMain } = require('electron');
const { mkdtempSync, writeFileSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const { spawn } = require('node:child_process');
const { createServer, createConnection } = require('node:net');
const assert = require('node:assert/strict');
const { checkResponsive } = require('./fixtures/responsive.cjs');
const directory = mkdtempSync(resolve(tmpdir(), 'exam-room-ui-'));
app.setPath('userData', directory);
app.on('window-all-closed', () => {});
const root = resolve(__dirname, '../../..');
const node = process.argv[2];
const clients = [];
let server;
let relay;
let hostRelay;
const practiceCase = process.env.EXAM_PRACTICE_UI === '1';
const deadlineCase = process.env.EXAM_RECOVERY_DEADLINE === '1';
const runningRoomCase = process.env.EXAM_RUNNING_ROOM_UI === '1';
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
  const submissionsOnWire = [];
  const practiceStarts = [];
  const savesOnWire = [];
  const roomWritesOnWire = [];
  const { createTcpRelay } = await import('./fixtures/tcp-relay.mjs');
  relay = await createTcpRelay(port, (row) => {
    if (row.kind === 'request' && row.operation_id !== null && row.type.startsWith('room.')) {
      roomWritesOnWire.push(row);
    }
    if (row.kind === 'request' && row.type === 'attempt.submit') {
      submissionsOnWire.push(row);
    } else if (row.kind === 'request' && row.type === 'practice.start') {
      practiceStarts.push(row);
    }
  });
  // Chia các lần reconnect giữa hai phiên để tuân theo quota auth 5 lần/phút theo username.
  hostRelay = await createTcpRelay(port, (row) => {
    if (row.kind === 'request' && row.operation_id !== null && row.type.startsWith('room.')) {
      roomWritesOnWire.push(row);
    }
    if (row.kind === 'request' && row.type === 'answer.save') {
      savesOnWire.push(row);
    }
  });
  for (let index = 0; index < 2; index++) {
    const config = { server_host: '127.0.0.1', server_port: index === 0 ? hostRelay.port : relay.port, connect_timeout_ms: 5000,
      request_timeout_ms: 5000, max_payload_bytes: 65536, ipc_tx_max_bytes: 262144 };
    const configPath = resolve(directory, `client-${index}.json`);
    writeFileSync(configPath, JSON.stringify(config));
    const window = new BrowserWindow({ width: 1120, height: 760, show: process.argv.includes('--ozone-platform=headless'),
      webPreferences: { backgroundThrottling: false, preload: resolve(__dirname, '../out/preload/index.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false } });
    const client = { window, bridge: null, failStart: false, waitingExpired: false, unknownCreate: false, pendingFixture: null, holdSave: false, releaseSave: null, rejectState: false,
      dropDomain: false, resultPending: false, holdCancel: false, releaseCancel: null, unknownCancel: false,
      cancelReason: undefined, practiceStartGate: null };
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
    bridge.request = (type, body, receiptScope) => {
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
      if (type === 'room.cancel' && client.holdCancel) {
        client.holdCancel = false;
        // Giữ trước gửi và sau ACK để kiểm busy khi event đã công bố CANCELLED.
        return new Promise((done, reject) => {
          client.releaseCancel = () => {
            client.releaseCancel = null;
            void request(type, body).then((reply) => {
              client.releaseCancel = () => done(reply);
            }, reject);
          };
        });
      }
      if (type === 'practice.start' && client.practiceStartGate) {
        return client.practiceStartGate.then(() => request(type, body, receiptScope));
      }
      const result = request(type, body, receiptScope);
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
      if (type === 'room.get' && client.cancelReason !== undefined) {
        return result.then((reply) => {
          if (reply.ok && reply.body.room.state === 'CANCELLED') {
            return { ...reply, body: { ...reply.body, room: { ...reply.body.room, cancel_reason: client.cancelReason } } };
          }
          return reply;
        });
      }
      if ((type === 'room.create' && client.unknownCreate) || (type === 'room.cancel' && client.unknownCancel)) {
        client.unknownCreate = false;
        client.unknownCancel = false;
        return result.then((reply) => {
          assert.equal(reply.ok, true);
          let resourceId = null;
          if (type === 'room.cancel') {
            resourceId = body.room_id;
          }
          client.pendingFixture = { request_id: reply.request_id, operation_id: reply.operation_id,
            type, server_instance_id: bridge.status.server_instance_id, resource_id: resourceId,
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
    if (process.env.EXAM_ROOM_RECOVERY_UI === '1') {
      // Dùng USER seed riêng để lượt register không chiếm quota resume của ca mất ACK.
      await fill(client, { username: `seed_user_0${index + 1}`, password: 'fixture-student-pass' });
      await click(client, 'Đăng nhập');
      await checkpoint(client, 'Chưa có phòng thi');
      continue;
    }
    await click(client, 'Tạo tài khoản');
    let displayName = `UI Người ${index} ${'Q'.repeat(75)}`;
    if (runningRoomCase) {
      displayName = ['Minh An', 'Bình'][index];
    }
    await fill(client, { display_name: displayName, username: `room_ui_${index}`, password: 'fixture-room-pass' });
    await click(client, 'Tạo tài khoản');
    await checkpoint(client, 'Tài khoản đã được tạo');
    await fill(client, { password: 'fixture-room-pass' });
    await click(client, 'Đăng nhập');
    await checkpoint(client, 'Chưa có phòng thi');
  }
  if (process.env.EXAM_ROOM_RECOVERY_UI === '1') {
    const { checkRoomRecovery } = require('./fixtures/room-recovery.cjs');
    await checkRoomRecovery({ host, member, hostRelay, relay, roomWritesOnWire, click, fill, waitFor,
      has, checkpoint, checkResponsive, setStep: (value) => { step = value; } });
    failed = false;
    return;
  }
  if (process.env.EXAM_ROOM_PAGINATION === '1') {
    step = 'room pagination';
    const { checkRoomPagination } = require('./fixtures/room-pagination.cjs');
    await checkRoomPagination({ host, member, click, fill, waitFor, checkResponsive });
    step = 'room dialog preserves filtered card geometry';
    const directoryWindow = member.window;
    directoryWindow.setContentSize(1366, 768);
    await directoryWindow.webContents.executeJavaScript(`document.querySelector('[data-filter=CANCELLED]').click()`);
    await waitFor(() => directoryWindow.webContents.executeJavaScript(
      'document.querySelector(".room-grid")?.getAttribute("aria-busy") === "false" && document.querySelectorAll(".room-card").length >= 3'));
    const geometry = () => directoryWindow.webContents.executeJavaScript(`Array.from(document.querySelectorAll('.room-card')).slice(0,3).map(card => {
      const rect = card.getBoundingClientRect();
      return {left:rect.left,width:rect.width};
    })`);
    const originalCards = await geometry();
    for (let index = 0; index < 3; index++) {
      await directoryWindow.webContents.executeJavaScript(`document.querySelectorAll('.room-card h2 button')[${index}].click()`);
      await waitFor(() => directoryWindow.webContents.executeJavaScript('document.querySelector("#modal")?.open === true'));
      const cards = await geometry();
      for (let column = 0; column < cards.length; column++) {
        assert.ok(Math.abs(cards[column].left - originalCards[column].left) <= 1 &&
          Math.abs(cards[column].width - originalCards[column].width) <= 1, 'opening a dialog must not shrink or move room cards');
      }
      await click(member, 'Đóng hộp thoại', '#modal');
      await waitFor(() => directoryWindow.webContents.executeJavaScript('document.querySelector("#modal") === null'));
    }
    console.log('PASS room dialogs: three filtered rooms keep card width and horizontal position');
    failed = false;
    return;
  }
  if (process.env.EXAM_HISTORY_PAGINATION === '1') {
    step = 'history pagination';
    const { checkHistoryPagination } = require('./fixtures/history-pagination.cjs');
    await checkHistoryPagination({ member, click, waitFor, checkResponsive });
    failed = false;
    return;
  }
  if (process.env.EXAM_PERSONAL_RESULTS_UI === '1') {
    step = 'personal results pagination and layout';
    const { checkPersonalResults } = require('./fixtures/personal-results.cjs');
    await checkPersonalResults({ member, click, fill, waitFor, checkResponsive });
    failed = false;
    return;
  }
  if (process.env.EXAM_CANCELLATION_UI === '1') {
    const { checkCancellationFeedback } = require('./fixtures/cancellation-feedback.cjs');
    await checkCancellationFeedback({ host, click, fill, waitFor, has, checkpoint, requests, checkResponsive,
      channels: CHANNELS, setStep: (value) => { step = value; } });
    failed = false;
    return;
  }
  if (practiceCase) {
    async function configurePractice() {
      await checkpoint(member, 'câu có sẵn');
      await fill(member, { count_0: 1, count_1: 0, count_2: 0 });
      await click(member, 'Tùy chỉnh');
      await fill(member, { practice_minutes: 1, practice_seconds: 0 });
      await click(member, 'Áp dụng', '#pop');
      await checkpoint(member, '60 giây');
    }
    step = 'SCRUM-56 mất ACK start và lấy lại bài luyện qua reconnect';
    const config = { topic_id: null, easy_count: 1, medium_count: 0, hard_count: 0, duration_seconds: 60 };
    const room = await host.bridge.request('room.create', { name: 'Phòng kiểm activity', config });
    assert.equal(room.ok, true);
    const blocked = await host.bridge.request('practice.start', { config });
    assert.equal(blocked.error.code, 'ACTIVE_ACTIVITY');

    await click(member, 'Luyện tập cá nhân');
    await checkpoint(member, 'Bài luyện tập của bạn');
    await checkpoint(member, 'câu có sẵn');
    await checkResponsive(member.window, 'practice-setup', ['.pform', '.ptime .pchoice', '#count-0', '#practice-start button']);
    await click(member, '10 phút');
    await checkpoint(member, '50 giây');
    await click(member, 'Giảm số câu Dễ');
    await checkpoint(member, '54,5 giây');
    await click(member, 'Tăng số câu Dễ');
    await checkpoint(member, '50 giây');
    await fill(member, { count_0: 100 });
    await checkpoint(member, 'Tổng số câu vượt quá 100');
    assert.ok(await member.window.webContents.executeJavaScript('document.querySelector("#practice-start button").disabled'));
    await click(member, 'Tùy chỉnh');
    await fill(member, { practice_minutes: 120, practice_seconds: 1 });
    await click(member, 'Áp dụng', '#pop');
    await checkpoint(member, 'tổng không quá 120 phút');
    await checkResponsive(member.window, 'practice-duration', ['.pclock input', '#pop .blue']);
    await click(member, 'Hủy', '#pop');
    await configurePractice();
    // Giữ lệnh ở IPC để renderer kịp hiển thị trạng thái chờ trước khi relay cắt TCP.
    let releasePracticeStart;
    member.practiceStartGate = new Promise((resolve) => {
      releasePracticeStart = resolve;
    });
    relay.dropRequest('practice.start');
    await click(member, 'Bắt đầu luyện tập');
    await waitFor(() => member.window.webContents.executeJavaScript(`
      document.querySelector(".breadcrumbs button")?.disabled === true &&
      document.querySelector("#practice-start button")?.disabled === true
    `));
    member.practiceStartGate = null;
    releasePracticeStart();
    await checkpoint(member, 'Xác nhận gửi lại lượt luyện tập');
    await checkResponsive(member.window, 'practice-start-unconfirmed', ['.account-summary-actions button']);
    const startsBeforeCheck = practiceStarts.length;
    await click(member, 'Kiểm tra trạng thái', '.account-summary-actions');
    await checkpoint(member, 'Xác nhận gửi lại lượt luyện tập');
    assert.equal(practiceStarts.length, startsBeforeCheck, 'checking activity must not resend practice.start');
    const dropped = practiceStarts.at(-1);
    relay.hold('practice.start');
    await click(member, 'Xác nhận gửi lại lượt luyện tập');
    await waitFor(() => relay.hasHeldReply);
    const retried = practiceStarts.at(-1);
    assert.equal(practiceStarts.length, 2);
    assert.equal(retried.operation_id, dropped.operation_id);
    assert.notEqual(retried.request_id, dropped.request_id);
    assert.deepEqual(retried.body, dropped.body);
    relay.disconnect();
    await checkpoint(member, 'Bạn đang có lượt luyện tập');
    const current = await member.bridge.request('state.get', {});
    const id = current.body.activity.attempt_id;
    assert.equal(current.body.activity.room_id, null);
    assert.equal((await member.bridge.request('room.join', { room_id: room.body.room_id })).error.code, 'ACTIVE_ACTIVITY');
    assert.equal(requests.filter((row) => row.index === 1 && row.type === 'practice.start').length, 1);
    await click(member, 'Mở bài làm', '.account-summary');
    await checkpoint(member, 'Câu 1 / 1');
    const item = await member.bridge.request('attempt.items', { attempt_id: id, after_position: 0 });
    assert.doesNotMatch(JSON.stringify(item.body), /correct_option/);

    step = 'SCRUM-56 lưu/nộp dùng engine hiện có, lấy điểm ngay và giải phóng activity';
    relay.hold('answer.save');
    await member.window.webContents.executeJavaScript('document.querySelector("input[name=exam-choice][value=A]").click(); true');
    await waitFor(() => relay.hasHeldReply);
    relay.disconnect();
    await checkpoint(member, 'Bạn đang có lượt luyện tập');
    const afterReconnect = await member.bridge.request('state.get', {});
    assert.equal(afterReconnect.body.activity.attempt_id, id);
    await click(member, 'Mở bài làm', '.account-summary');
    await checkpoint(member, 'Đã lưu · A');
    await click(member, 'Nộp bài của tôi');
    await click(member, 'Xác nhận nộp bài của tôi', 'dialog');
    await checkpoint(member, 'Kết quả cá nhân');
    const result = await member.bridge.request('result.get', { attempt_id: id });
    assert.equal(result.body.result.kind, 'PRACTICE');
    assert.equal(result.body.result.finalize_reason, 'EARLY_SUBMIT');
    assert.equal((await member.bridge.request('state.get', {})).body.activity.kind, 'NONE');
    await click(member, 'Phòng thi', '.breadcrumbs');
    await checkpoint(member, 'Bài làm gần đây');
    await checkResponsive(member.window, 'practice-recent-activity', ['#notice .practice-activity button']);
    await click(member, 'Kiểm tra bài đã gửi', '#notice .practice-activity');
    await waitFor(() => member.window.webContents.executeJavaScript(
      'document.querySelector(".results-page [data-testid=personal-score]") !== null'));
    await click(member, 'Phòng thi', '.results-page .breadcrumbs');

    step = 'SCRUM-56 lượt luyện mới hết 60 giây và công bố trên UI';
    await click(member, 'Luyện tập cá nhân');
    await configurePractice();
    await click(member, 'Bắt đầu luyện tập');
    await checkpoint(member, 'Câu 1 / 1');
    const next = await member.bridge.request('state.get', {});
    const nextId = next.body.activity.attempt_id;
    assert.notEqual(nextId, id);
    await waitFor(() => has(member, 'Kết quả cá nhân'), 70000);
    const expired = await member.bridge.request('result.get', { attempt_id: nextId });
    assert.equal(expired.body.result.finalize_reason, 'TIME_EXPIRED');
    assert.equal((await member.bridge.request('state.get', {})).body.activity.kind, 'NONE');
    step = 'SCRUM-57 lịch sử luyện tập trả trang theo ID và điểm từ server';
    const history = await member.bridge.request('history.list', { after_id: null, limit: 1 });
    assert.deepEqual(history.body.items, [expired.body.result]);
    assert.equal(history.body.next_after, nextId);
    const older = await member.bridge.request('history.list', { after_id: nextId, limit: 1 });
    assert.deepEqual(older.body.items, [result.body.result]);
    assert.equal(older.body.next_after, null);
    assert.deepEqual((await member.bridge.request('history.list', { after_id: id, limit: 1 })).body.items, []);
    await click(member, 'Phòng thi', '.results-page .breadcrumbs');
    await click(member, 'Lịch sử cá nhân');
    await checkpoint(member, '2 lượt trên trang này');
    await checkResponsive(member.window, 'practice-history', ['.history-list', '.history-list button']);
    await click(member, 'Xem kết quả #' + id, '.history-list');
    // Tên mục giờ luôn có trên header; phải đợi dữ liệu điểm trong vùng kết quả.
    await waitFor(() => member.window.webContents.executeJavaScript(
      'document.querySelector(".results-page [data-testid=personal-score]") !== null'));
    await checkpoint(member, 'Luyện tập cá nhân');
    step = 'SCRUM-57 mở chi tiết bài luyện từ lịch sử';
    await waitFor(() => member.window.webContents.executeJavaScript(
      'document.querySelector(".result-option-status")?.textContent.includes("Bạn chọn") === true'));
    await checkResponsive(member.window, 'practice-history-detail', ['.breadcrumbs', '[data-testid=personal-score]']);
    await click(member, 'Lịch sử cá nhân', '.results-page:has([data-testid="personal-score"]) .breadcrumbs');
    await checkpoint(member, '2 lượt trên trang này');
    await click(member, 'Xem kết quả #' + id, '.history-list');
    await waitFor(() => member.window.webContents.executeJavaScript('document.querySelector("[data-testid=personal-score]") !== null'));
    await click(member, 'Phòng thi', '.results-page:has([data-testid="personal-score"]) .breadcrumbs');
    await waitFor(() => member.window.webContents.executeJavaScript("Boolean(document.querySelector('#examdesk[data-screen=directory] #filters'))"));
    assert.equal(await member.window.webContents.executeJavaScript('document.querySelector("#results-title, #history-title")'), null);
    console.log('PASS SCRUM-57 practice history through real TCP: cursor, displayed chart count, selected attempt and detail.');
    console.log('PASS SCRUM-56: practice start retry and start/save ACK loss and reconnect, activity exclusion, early submit and real 60-second expiry through Electron/C/TCP/Node/SQLite.');
    failed = false;
    return;
  }
  step = 'catalog and room create';
  await click(host, 'Tạo phòng');
  await checkpoint(host, 'câu có sẵn');
  await waitFor(() => host.window.webContents.executeJavaScript(`document.querySelectorAll('#room-topic option').length > 1`));
  const topicId = await host.window.webContents.executeJavaScript(`document.querySelector('#room-topic option:nth-child(2)').value`);
  assert.deepEqual(await host.window.webContents.executeJavaScript(
    `[...document.querySelectorAll('.difficulty-grid input')].map(input => [input.value, input.placeholder])`,
  ), [['8', '0'], ['8', '0'], ['4', '0']]);
  await fill(host, { count_0: '', count_1: '', count_2: '' });
  await host.window.webContents.executeJavaScript("document.querySelector('.extra-options').open=true");
  let durationMinutes = 1;
  if (runningRoomCase) {
    durationMinutes = 5;
  }
  await fill(host, { room_name: 'Lớp lập trình mạng ' + 'Q'.repeat(60), topic_id: topicId });
  await click(host, '15 phút', '.room-duration-presets');
  assert.equal(await host.window.webContents.executeJavaScript('document.querySelector("#room-minutes").value'), '15');
  assert.equal(await host.window.webContents.executeJavaScript(`document.querySelector('[type="submit"]').disabled`), true);
  await click(host, 'Tăng số câu dễ', '.difficulty-grid');
  await click(host, 'Tăng số câu dễ', '.difficulty-grid');
  assert.equal(await host.window.webContents.executeJavaScript('document.querySelector("#count-0").value'), '2');
  await click(host, 'Giảm số câu dễ', '.difficulty-grid');
  assert.equal(await host.window.webContents.executeJavaScript('document.querySelector("#count-0").value'), '1');
  await fill(host, { count_0: '' });
  assert.equal(await host.window.webContents.executeJavaScript(`document.querySelector('[type="submit"]').disabled`), true);
  await fill(host, { count_0: 2, duration_minutes: 120, duration_extra_seconds: 1 });
  assert.equal(await host.window.webContents.executeJavaScript(`document.querySelector('[type="submit"]').disabled`), true);
  await fill(host, { duration_minutes: durationMinutes, duration_extra_seconds: 0 });
  assert.equal(await host.window.webContents.executeJavaScript('document.querySelector(".recap strong")?.textContent.startsWith("2 câu hỏi")'), true);
  await checkResponsive(host.window, 'room-setup',
    ['#room-topic', '#room-minutes', '.room-duration-presets button', '.room-setup-actions .secondary', 'button[type="submit"]']);
  // Bấm hai lần trong cùng lượt React vẫn chỉ được gửi một mutation.
  const creates = requests.filter((item) => item.type === 'room.create').length;
  await host.window.webContents.executeJavaScript(`document.querySelector('[type="submit"]').click(); document.querySelector('[type="submit"]')?.click()`);
  await checkpoint(host, 'Thời gian chờ còn lại');
  await checkpoint(host, 'TCP và framing');
  step = 'room ACK notice is shown in the lobby';
  await checkpoint(host, 'Đã tạo phòng.');
  step = 'room ACK notice expires without leaving the lobby';
  await waitFor(async () => !await has(host, 'Đã tạo phòng.'));
  assert.equal(await has(host, 'Thời gian chờ còn lại'), true);
  assert.equal(requests.filter((item) => item.type === 'room.create').length, creates + 1);
  const state = await host.bridge.request('state.get', {});
  const roomId = state.body.activity.room_id;
  assert.ok(roomId);
  const createdConfig = (await host.bridge.request('room.get', { room_id: roomId })).body.room.config;
  assert.equal(createdConfig.topic_id, topicId);
  assert.equal(createdConfig.duration_seconds, durationMinutes * 60);
  assert.deepEqual([createdConfig.easy_count, createdConfig.medium_count, createdConfig.hard_count], [2, 0, 0]);
  if (process.env.EXAM_LOBBY_UI === '1') {
    await checkResponsive(host.window, 'room-lobby-owner-alone', ['.l-reload', '.l-action .primary', '.l-action .l-danger']);
  }
  await click(member, 'Làm mới danh sách');
  await checkpoint(member, 'Lớp lập trình mạng');
  await checkResponsive(member.window, 'room-list', ['.room-card-body button', '.room-toolbar']);
  await click(member, 'Tham gia');
  await click(member, 'Tham gia phòng', '#modal');
  await checkpoint(member, 'Thành viên · 2/50');
  await checkpoint(host, 'Thành viên · 2/50');
  await checkResponsive(host.window, 'room-lobby', ['#roster', '.l-action']);
  assert.equal(await member.window.webContents.executeJavaScript(`[...document.querySelectorAll('button')].some(x=>x.textContent==='Bắt đầu thi')`), false);
  assert.equal(await host.window.webContents.executeJavaScript(`[...document.querySelectorAll('button')].some(x=>x.textContent==='Rời phòng')`), false);
  if (process.env.EXAM_LOBBY_UI === '1') {
    step = 'waiting-room layout by role and dense roster presentation';
    assert.equal(await has(member, 'Đang chờ chủ phòng bắt đầu.'), true);
    assert.equal(await has(host, 'Phòng tự hủy khi hết thời gian chờ.'), true);
    assert.equal(await has(host, 'Thời lượng làm bài'), true);
    assert.equal(await host.window.webContents.executeJavaScript(
      "[...document.querySelectorAll('.l-action button')].some(button => button.textContent === 'Rời phòng')"), false);
    assert.equal(await member.window.webContents.executeJavaScript('document.querySelector(".l-edit")'), null);
    assert.equal(await host.window.webContents.executeJavaScript(
      'document.querySelector("#lobby [aria-current=page]")?.textContent'), 'Phòng chờ');
    assert.equal(await host.window.webContents.executeJavaScript('document.querySelector("#lobby h1").textContent'),
      'Lớp lập trình mạng ' + 'Q'.repeat(60));
    await checkResponsive(member.window, 'room-lobby-member', ['.l-time', '.l-action button']);
    // Tìm cục bộ không thay sĩ số và không làm mất thành viên ngoài kết quả.
    await fill(host, { member_search: '@room_ui_1' });
    await waitFor(() => host.window.webContents.executeJavaScript(
      "document.querySelectorAll('#roster .l-member').length === 1 && document.querySelector('#roster').textContent.includes('@room_ui_1')"));
    await checkpoint(host, 'Thành viên · 2/50');
    await fill(host, { member_search: 'nguoi' });
    await waitFor(() => host.window.webContents.executeJavaScript("document.querySelectorAll('#roster .l-member').length === 2"));
    await fill(host, { member_search: 'khong-co-thanh-vien-nay' });
    await checkpoint(host, 'Không tìm thấy thành viên');
    await checkpoint(host, 'Thành viên · 2/50');
    await click(host, 'Xóa tìm kiếm', '#roster');
    await waitFor(() => host.window.webContents.executeJavaScript("document.querySelectorAll('#roster .l-member').length === 2"));
    // Chỉ thay DOM để duyệt bố cục 1/6/50 người; API vẫn có hai thành viên thật.
    for (const count of [1, 6, 50]) {
      for (const longNames of [false, true]) {
        await host.window.webContents.executeJavaScript(`(() => {
          document.querySelector('#lobby h1').textContent = 'Phòng ôn tập TCP';
          const roster = document.querySelector('#roster');
          const template = roster.firstElementChild.cloneNode(true);
          roster.replaceChildren();
          for (let index = 0; index < ${count}; index++) {
            const tile = template.cloneNode(true);
            let name = 'Thành viên ' + (index + 1);
            if (${longNames}) {
              name = 'Thành viên ' + 'Tên dài '.repeat(10) + (index + 1);
            }
            tile.querySelector('strong').textContent = name;
            tile.querySelector('small').textContent = '@member' + (index + 1);
            if (index > 0) {
              tile.querySelector('.l-host')?.remove();
              for (const label of tile.querySelectorAll('.l-you')) {
                if (label.textContent.includes('Bạn')) {
                  label.remove();
                }
              }
            }
            roster.append(tile);
          }
          document.querySelector('#room-members-title').textContent = 'Thành viên · ${count}/50';
          // Giữ chú thích ảnh fixture khớp số tile đang dựng; không thay snapshot/API.
          document.querySelector('.l-foot > span').innerHTML = '<i class="l-dot"></i>${count} đã kết nối';
        })()`);
        let nameKind = 'normal';
        if (longNames) {
          nameKind = 'long';
        }
        await checkResponsive(host.window, `room-lobby-${count}-${nameKind}`,
          ['#roster .l-member:last-child', '.l-edit', '.l-action .primary', '.l-action .l-danger']);
      }
    }
    console.log('PASS waiting-room UI: owner/member actions, single refresh, countdown context and responsive 1/6/50-member grids with normal/long names; member counts above two are presentation fixtures.');
    failed = false;
    return;
  }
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
  step = 'leave confirmation does not send a command before consent';
  const leaveCount = requests.filter(item => item.type === 'room.leave').length;
  await click(member, 'Rời phòng');
  assert.equal(requests.filter(item => item.type === 'room.leave').length, leaveCount);
  await click(member, 'Quay lại', 'dialog');
  assert.equal((await member.bridge.request('state.get', {})).body.activity.room_id, roomId);
  step = 'leave and rejoin';
  await click(member, 'Rời phòng');
  await click(member, 'Rời phòng', 'dialog');
  await waitFor(() => member.window.webContents.executeJavaScript("Boolean(document.querySelector('#examdesk[data-screen=directory] #filters'))"));
  await checkpoint(host, 'Thành viên · 1/50');
  await click(member, 'Tham gia');
  await click(member, 'Tham gia phòng', '#modal');
  await checkpoint(host, 'Thành viên · 2/50');
  step = 'edit keeps version and reports real version conflict';
  await click(host, 'Sửa cấu hình');
  assert.deepEqual(await host.window.webContents.executeJavaScript(
    `[...document.querySelectorAll('.difficulty-grid input')].map(input => input.value)`,
  ), ['2', '', '']);
  await fill(host, { room_name: 'Bản nháp của chủ', count_0: 3 });
  const before = await host.bridge.request('room.get', { room_id: roomId });
  const renamed = await host.bridge.request('room.configure', { name: 'Cấu hình mới từ phiên hiện tại', config: before.body.room.config,
    room_id: roomId, expected_config_version: before.body.room.config_version });
  assert.equal(renamed.ok, true);
  await new Promise((done) => setTimeout(done, 1300));
  await click(host, 'Lưu cấu hình');
  await checkpoint(host, 'Cấu hình đã thay đổi');
  assert.equal((await host.bridge.request('room.get', { room_id: roomId })).body.room.name, 'Cấu hình mới từ phiên hiện tại');
  await checkResponsive(host.window, 'room-edit', ['#room-form .dialog-x', '#room-name', '#room-form [type=submit]']);
  await click(host, 'Đóng hộp thoại', '#room-form');
  await checkpoint(host, 'Cấu hình mới từ phiên hiện tại');
  await click(host, 'Sửa cấu hình');
  await fill(host, { room_name: 'Bản nháp chưa lưu' });
  step = 'closing the room editor returns home without changing server configuration';
  await click(host, 'Quay lại', '.room-setup-actions');
  await click(host, 'Phòng thi', '#lobby nav');
  await waitFor(() => host.window.webContents.executeJavaScript("Boolean(document.querySelector('#notice [aria-label=\"Về phòng hiện tại\"]'))"));
  assert.equal((await host.bridge.request('room.get', { room_id: roomId })).body.room.name, 'Cấu hình mới từ phiên hiện tại');
  assert.equal((await host.bridge.request('state.get', {})).body.activity.room_id, roomId);
  await click(host, 'Về phòng hiện tại');
  await click(host, 'Sửa cấu hình');
  await fill(host, { room_name: 'Lớp lập trình mạng', count_0: 3 });
  if (!deadlineCase) {
    await fill(host, { duration_extra_seconds: 7 });
  }
  await click(host, 'Lưu cấu hình');
  for (const client of [member, host]) {
    await waitFor(() => client.window.webContents.executeJavaScript(
      "document.querySelector('.l-labels .k0 b')?.textContent === '3'"));
  }
  if (!deadlineCase) {
    const editedConfig = (await host.bridge.request('room.get', { room_id: roomId })).body.room.config;
    assert.equal(editedConfig.duration_seconds, durationMinutes * 60 + 7);
    await click(host, 'Sửa cấu hình');
    assert.equal(await host.window.webContents.executeJavaScript('document.querySelector("#room-seconds").value'), '7');
    await click(host, 'Quay lại', '.room-setup-actions');
  }
  if (!deadlineCase && !runningRoomCase) {
    step = 'start confirmation keeps the configuration version that the host reviewed';
    const startCount = requests.filter(item => item.type === 'room.start').length;
    await click(host, 'Bắt đầu thi');
    assert.equal(requests.filter(item => item.type === 'room.start').length, startCount);
    await click(host, 'Quay lại', 'dialog');
    assert.equal((await host.bridge.request('room.get', { room_id: roomId })).body.room.state, 'WAITING');
    await click(host, 'Bắt đầu thi');
    const beforeConfirm = (await host.bridge.request('room.get', { room_id: roomId })).body.room;
    const changed = await host.bridge.request('room.configure', {
      room_id: roomId, name: 'Cấu hình đổi khi đang xác nhận', config: beforeConfirm.config,
      expected_config_version: beforeConfirm.config_version,
    });
    assert.equal(changed.ok, true);
    await click(host, 'Bắt đầu thi', 'dialog');
    await checkpoint(host, 'Cấu hình đã thay đổi');
    const afterConfirm = (await host.bridge.request('room.get', { room_id: roomId })).body.room;
    assert.equal(afterConfirm.state, 'WAITING');
    assert.equal(afterConfirm.config_version, beforeConfirm.config_version + 1);
    // Người dùng phải đọc snapshot mới sau conflict rồi mới xác nhận lại.
    await click(host, 'Làm mới phòng');
    await waitFor(() => host.window.webContents.executeJavaScript(
      "document.querySelector('#lobby h1')?.textContent === 'Cấu hình đổi khi đang xác nhận'"));
    await click(host, 'Sửa cấu hình');
    await fill(host, { room_name: beforeConfirm.name });
    await click(host, 'Lưu cấu hình');
    await waitFor(() => host.window.webContents.executeJavaScript(
      `document.querySelector('#lobby h1')?.textContent === ${JSON.stringify(beforeConfirm.name)}`));
  }
  step = 'UI error fixture: insufficient bank does not claim start success';
  host.failStart = true;
  await click(host, 'Bắt đầu thi');
  await click(host, 'Bắt đầu thi', 'dialog');
  await checkpoint(host, 'Ngân hàng không đủ câu hỏi');
  assert.equal((await host.bridge.request('room.get', { room_id: roomId })).body.room.state, 'WAITING');
  step = 'real start -> own attempts -> exam; roster refresh keeps Exam';
  await click(host, 'Bắt đầu thi');
  await click(host, 'Bắt đầu thi', 'dialog');
  await checkpoint(host, 'Câu 1 / 3');
  await checkpoint(member, 'Câu 1 / 3');
  await checkResponsive(host.window, 'exam', ['.exam-clock', '.exam-room-name', '#exam-prompt', '.exam-nav .primary', '.exam-choice:last-child input']);
  const a = await host.bridge.request('room.get', { room_id: roomId });
  const b = await member.bridge.request('room.get', { room_id: roomId });
  assert.notEqual(a.body.my_attempt_id, b.body.my_attempt_id);
  if (runningRoomCase) {
    step = 'S-006 running room: roster, timer, configuration and role-specific actions';
    for (const client of [host, member]) {
      await click(client, 'Về phòng thi');
      await checkpoint(client, 'Thời gian thi còn lại');
      await checkpoint(client, 'Phân bố câu hỏi');
    }
    assert.equal(await has(member, 'Kết thúc phòng cho mọi người'), false);
    assert.equal(await has(host, 'Sửa cấu hình'), false);
    await checkResponsive(host.window, 'room-running-owner',
      ['.l-time', '.l-action .l-danger', '.l-action .primary']);
    await click(member, 'Mở bài của tôi', '.l-action');
    await checkpoint(member, 'Câu 1 / 3');
    await click(host, 'Kết thúc phòng cho mọi người', '.l-action');
    await checkpoint(host, 'Kết thúc phòng thi?');
    await click(host, 'Quay lại', 'dialog');
    assert.equal((await host.bridge.request('room.get', { room_id: roomId })).body.room.state, 'RUNNING');
    await click(host, 'Kết thúc phòng cho mọi người', '.l-action');
    await click(host, 'Xác nhận', 'dialog');
    await checkpoint(member, 'Kết quả cá nhân');
    assert.equal((await host.bridge.request('room.get', { room_id: roomId })).body.room.state, 'ENDED');
    console.log('PASS S-006 running-room UI: five window sizes, candidate navigation, host confirmation and server publication over TCP loopback.');
    failed = false;
    return;
  }
  step = 'back navigation stays locked while answer ACK is pending';
  host.holdSave = true;
  host.window.focus();
  host.window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'A' });
  host.window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'A' });
  await waitFor(() => host.releaseSave !== null);
  const backButtons = await host.window.webContents.executeJavaScript(`[...document.querySelectorAll('button')]
    .filter(x=>x.textContent.trim()==='Về phòng thi').map(x=>x.disabled)`);
  assert.deepEqual(backButtons, [true], 'no second back button may bypass saving guard');
  assert.deepEqual(await host.window.webContents.executeJavaScript(
    '[...document.querySelectorAll(".exam-heading .breadcrumbs button")].map(button => button.disabled)'),
  [true, true], 'home and room breadcrumbs must share the save guard');
  // Header vẫn mounted nhưng bị ẩn khi làm bài; chỉ nút hiện và dùng được mới là lối điều hướng.
  assert.equal(await host.window.webContents.executeJavaScript(
    `[...document.querySelectorAll('button')].some(button => button.textContent.trim() === 'Lịch sử cá nhân' &&
      !button.disabled && button.getClientRects().length > 0)`), false, 'history must not bypass the in-flight save guard');
  host.releaseSave();
  host.holdSave = false;
  await checkpoint(host, 'Đã lưu · A');
  await checkResponsive(host.window, 'exam-saved', ['.exam-status[data-state="saved"]', '.exam-choice:last-child input', '.exam-nav .primary']);
  step = 'V12: bỏ qua câu đã lưu, không gửi thêm đáp án khi điều hướng';
  const beforeJump = savesOnWire.length;
  await click(host, 'Câu tiếp theo');
  await click(host, 'Câu tiếp theo');
  await checkpoint(host, 'Câu 3 / 3');
  await click(host, 'Tới câu chưa chọn');
  await checkpoint(host, 'Câu 2 / 3');
  await click(host, 'Câu trước');
  await checkpoint(host, 'Đã lưu · A');
  assert.equal(savesOnWire.length, beforeJump);
  step = 'presentation: switching question resets only content scroll, preserving saved choice';
  const examSize = host.window.getContentSize();
  host.window.setContentSize(760, 520);
  await host.window.webContents.executeJavaScript('new Promise(done => requestAnimationFrame(done))');
  await click(host, 'Danh sách câu và nộp bài', '.qnav');
  assert.equal(await host.window.webContents.executeJavaScript(
    'document.activeElement.matches(".tiles12 [aria-current=step]")'), true);
  await waitFor(() => host.window.webContents.executeJavaScript(`(() => {
    const content = document.querySelector('.exam-content').getBoundingClientRect();
    const list = document.querySelector('.exam-list').getBoundingClientRect();
    return list.top >= content.top && list.bottom <= content.bottom + 1;
  })()`));
  await host.window.webContents.executeJavaScript('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))');
  writeFileSync(resolve(tmpdir(), 'exam-responsive-exam-question-list-760.png'),
    (await host.window.webContents.capturePage()).toPNG());
  assert.ok(await host.window.webContents.executeJavaScript(`(() => {
    const content = document.querySelector('.exam-content');
    content.scrollTop = content.scrollHeight;
    return content.scrollTop > 0;
  })()`), 'short viewport must exercise actual question scrolling');
  await click(host, 'Câu tiếp theo');
  await checkpoint(host, 'Câu 2 / 3');
  await waitFor(() => host.window.webContents.executeJavaScript('document.querySelector(".exam-content").scrollTop === 0'));
  await click(host, 'Câu trước');
  await checkpoint(host, 'Câu 1 / 3');
  await checkpoint(host, 'Đã lưu · A');
  assert.equal(await host.window.webContents.executeJavaScript('document.querySelector("input[name=exam-choice]:checked").value'), 'A');
  host.window.setContentSize(...examSize);
  step = 'SCRUM-54 reload lấy snapshot mới, callback cũ không làm lùi lựa chọn';
  host.releaseSave = null;
  host.holdSave = true;
  await host.window.webContents.executeJavaScript('document.querySelector("input[name=exam-choice][value=B]").click(); true');
  await waitFor(() => host.releaseSave !== null);
  const oldAck = host.releaseSave;
  host.holdSave = false;
  const hostReloaded = new Promise((done) => host.window.webContents.once('did-finish-load', done));
  host.window.webContents.reload();
  await hostReloaded;
  await checkpoint(host, 'Đã lưu · B');
  await host.window.webContents.executeJavaScript('document.querySelector("input[name=exam-choice][value=C]").click(); true');
  await checkpoint(host, 'Đã lưu · C');
  oldAck();
  const latest = await host.bridge.request('attempt.get', { attempt_id: a.body.my_attempt_id });
  assert.equal(latest.body.answers[0].revision, 3);
  assert.equal(await host.window.webContents.executeJavaScript('document.querySelector("input[name=exam-choice]:checked").value'), 'C');
  step = 'exam sync notice expires while saved answer stays visible';
  host.window.webContents.send(CHANNELS.domainChanged, { type: 'attempt.changed', body: { attempt_id: a.body.my_attempt_id } });
  await checkpoint(host, 'Đã đồng bộ từ máy chủ.');
  await host.window.webContents.executeJavaScript(`window.__examMarker = document.querySelector('.exam-page'); true`);
  await new Promise((done) => setTimeout(done, 6300));
  assert.equal(await has(host, 'Đã đồng bộ từ máy chủ.'), false);
  assert.equal(await has(host, 'Đã lưu · C'), true);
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
  step = 'SCRUM-54 mất ACK sau commit, nối lại và thấy revision đã lưu';
  const savesBeforeFault = savesOnWire.length;
  hostRelay.hold('answer.save');
  await host.window.webContents.executeJavaScript('document.querySelector("input[name=exam-choice][value=A]").click(); true');
  await waitFor(() => hostRelay.hasHeldReply);
  hostRelay.disconnect();
  await checkpoint(host, 'Đã lưu · A');
  const restored = await host.bridge.request('attempt.get', { attempt_id: a.body.my_attempt_id });
  assert.equal(restored.body.attempt.writable, true);
  assert.ok(restored.body.attempt.remaining_ms > 0);
  assert.deepEqual(restored.body.answers.map(({ position, selected_option, revision }) => [position, selected_option, revision]),
    [[1, 'A', 4]]);
  assert.equal(savesOnWire.length, savesBeforeFault + 1, 'receipt recovery must not send another save');

  step = 'SCRUM-54 rớt request, hiển thị lựa chọn server và xác nhận gửi cùng op/body';
  hostRelay.dropRequest('answer.save');
  await host.window.webContents.executeJavaScript('document.querySelector("input[name=exam-choice][value=B]").click(); true');
  await checkpoint(host, 'Xác nhận lưu lại câu 1 · B');
  assert.equal(await host.window.webContents.executeJavaScript('document.querySelector("input[name=exam-choice]:checked").value'), 'A');
  const dropped = savesOnWire.at(-1);
  assert.equal(dropped.body.expected_revision, 4);
  const beforeRetry = savesOnWire.length;
  await click(host, 'Xác nhận lưu lại câu 1 · B');
  await checkpoint(host, 'Đã lưu · B');
  const retried = savesOnWire.at(-1);
  assert.equal(savesOnWire.length, beforeRetry + 1);
  assert.equal(retried.operation_id, dropped.operation_id);
  assert.notEqual(retried.request_id, dropped.request_id);
  assert.deepEqual(retried.body, dropped.body);
  const afterRetry = await host.bridge.request('attempt.get', { attempt_id: a.body.my_attempt_id });
  assert.equal(afterRetry.body.answers[0].revision, 5);

  step = 'merged submit UI: cancel confirmation, then submit only member attempt';
  await member.window.webContents.executeJavaScript('document.querySelector("input[name=exam-choice][value=B]").click(); true');
  await checkpoint(member, 'Đã lưu · B');
  const submissions = () => requests.filter((request) => request.index === 1 && request.type === 'attempt.submit').length;
  await click(member, 'Nộp bài của tôi');
  await checkpoint(member, 'Nộp bài của tôi?');
  await checkResponsive(member.window, 'submit-dialog', ['dialog[open]', '.submit-actions .primary']);
  member.window.focus();
  member.window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
  member.window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
  await waitFor(() => member.window.webContents.executeJavaScript('!document.querySelector("dialog[open]")'));
  assert.equal(submissions(), 0, 'Escape must not submit');
  await click(member, 'Nộp bài của tôi');
  await click(member, 'Làm tiếp', 'dialog');
  assert.equal(submissions(), 0, 'closing submit dialog must not submit');
  await click(member, 'Nộp bài của tôi');
  step = 'SCRUM-54 rớt request nộp và kiểm nút xác nhận gửi lại';
  relay.dropRequest('attempt.submit');
  await click(member, 'Xác nhận nộp bài của tôi', 'dialog');
  await waitFor(() => submissionsOnWire.length > 0);
  step = 'SCRUM-54 hiện nút gửi lại sau khi mất request nộp';
  await checkpoint(member, 'Xác nhận gửi lại lệnh nộp');
  const firstSubmit = submissionsOnWire.at(-1);
  step = 'SCRUM-54 gửi lại submit cùng op, đợi ACK từ server';
  relay.hold('attempt.submit');
  await click(member, 'Xác nhận gửi lại lệnh nộp');
  await waitFor(() => relay.hasHeldReply);
  const secondSubmit = submissionsOnWire.at(-1);
  assert.equal(secondSubmit.operation_id, firstSubmit.operation_id);
  assert.deepEqual(secondSubmit.body, firstSubmit.body);
  assert.notEqual(secondSubmit.request_id, firstSubmit.request_id);
  step = 'SCRUM-54 mất ACK nộp và hiển thị kết quả đã chốt';
  // FINALIZED có thể cập nhật DOM trước khi ACK bị mất. Đợi màn offline trước khi cho nối lại.
  relay.disconnect(true);
  await waitFor(() => member.bridge.status.transport !== 'CONNECTED');
  await checkpoint(member, 'Đang kết nối máy chủ…');
  relay.resume();
  await waitFor(() => member.bridge.status.transport === 'CONNECTED' && member.bridge.status.auth === 'AUTHENTICATED');
  await checkpoint(member, 'Bạn đã nộp bài thành công!');
  assert.equal(submissionsOnWire.length, 2);
  assert.equal(submissions(), 1);
  const submitted = await member.bridge.request('attempt.get', { attempt_id: b.body.my_attempt_id });
  assert.equal(submitted.ok, true, submitted.error?.code);
  assert.equal(submitted.body.attempt.state, 'FINALIZED');
  assert.equal(submitted.body.attempt.finalize_reason, 'EARLY_SUBMIT');
  assert.equal(submitted.body.attempt.result_available, false, 'early submission must not reveal results');
  assert.equal(submitted.body.attempt.writable, false);
  assert.equal((await member.bridge.request('state.get', {})).body.activity.kind, 'ROOM');
  const runningRoom = (await host.bridge.request('room.get', { room_id: roomId })).body.room;
  assert.equal(runningRoom.state, 'RUNNING');
  assert.equal(await member.window.webContents.executeJavaScript('document.querySelector("#submission-room-name")?.textContent'), runningRoom.name);
  assert.equal(await has(member, 'Bạn đang tham gia phòng thi #'), false);
  assert.equal(await has(member, 'Kết quả sẽ tự hiện khi phòng kết thúc.'), true);
  assert.equal(await member.window.webContents.executeJavaScript('document.querySelector(".results-heading [role=status]")?.textContent'), 'Chờ công bố');
  assert.match(await member.window.webContents.executeJavaScript('document.querySelector(".submission-clock strong")?.textContent'), /^\d{2}:\d{2}$/);
  await checkResponsive(member.window, 'submission-wait', ['#submission-title', '#submission-room-name', '.submission-room > button', '.submission-footer .navy']);
  assert.equal(await member.window.webContents.executeJavaScript(`document.querySelector('.exam-page fieldset')`), null);
  assert.equal(requests.some((row) => row.index === 1 && row.type === 'result.get'), false);
  await click(member, 'Về danh sách phòng', '.submission-footer');
  await waitFor(() => member.window.webContents.executeJavaScript("Boolean(document.querySelector('#notice [aria-label=\"Về phòng hiện tại\"]'))"));
  assert.equal((await member.bridge.request('state.get', {})).body.activity.kind, 'ROOM');
  assert.equal(requests.some((row) => row.index === 1 && row.type === 'result.get'), false);
  await click(member, 'Về phòng hiện tại');
  await checkpoint(member, 'Thời gian thi còn');
  await click(member, 'Mở bài của tôi');
  await checkpoint(member, 'Bạn đã nộp bài thành công!');
  if (deadlineCase) {
    step = 'SCRUM-54 máy chủ chốt đủ 60 giây khi host offline';
    hostRelay.hold('answer.save');
    await host.window.webContents.executeJavaScript('document.querySelector("input[name=exam-choice][value=A]").click(); true');
    await waitFor(() => hostRelay.hasHeldReply);
    hostRelay.disconnect(true);
    await waitFor(() => host.bridge.status.transport !== 'CONNECTED');
    await waitFor(async () => (await member.bridge.request('room.get', { room_id: roomId })).body?.room.state === 'ENDED', 70000);

    step = 'SCRUM-54 host reconnect sau hạn với bài đã chốt';
    hostRelay.resume();
    await waitFor(() => host.bridge.status.transport === 'CONNECTED' && host.bridge.status.auth === 'AUTHENTICATED');
    const expired = await host.bridge.request('attempt.get', { attempt_id: a.body.my_attempt_id });
    assert.equal(expired.body.attempt.writable, false);
    assert.equal(expired.body.attempt.remaining_ms, 0);
    assert.equal(expired.body.attempt.finalize_reason, 'TIME_EXPIRED');
    assert.deepEqual(expired.body.answers.map(({ position, selected_option, revision }) => [position, selected_option, revision]),
      [[1, 'A', 6]]);
    await waitFor(() => host.window.webContents.executeJavaScript(
      'document.querySelector(".account-page, .results-page") !== null && ' +
      'document.querySelector(".exam-page fieldset:not([disabled])") === null && ' +
      '!document.body.textContent.includes("Xác nhận lưu lại")'));
    const result = await host.bridge.request('result.get', { attempt_id: a.body.my_attempt_id });
    assert.equal(result.body.result.finalize_reason, 'TIME_EXPIRED');
    console.log('PASS SCRUM-54 deadline: server finalized while Electron/C was offline, reconnect restored the final answer and did not reopen editing.');
    failed = false;
    return;
  }
  step = 'SCRUM-57 chưa công bố, history và chi tiết đều giữ quyền';
  const memberAttempt = { attempt_id: b.body.my_attempt_id, after_position: 0 };
  assert.equal((await member.bridge.request('result.items', memberAttempt)).error.code, 'RESULTS_NOT_RELEASED');
  assert.equal((await host.bridge.request('result.items', memberAttempt)).error.code, 'NOT_FOUND');
  assert.deepEqual((await member.bridge.request('history.list', { after_id: null })).body.items, []);
  step = 'host end confirmation and publication state';
  await click(member, 'Về phòng thi', '.submission-footer');
  await checkpoint(member, 'Thời gian thi còn');
  assert.equal(await has(member, 'Xem lại bài làm'), false);
  // Bỏ event trên máy thành viên để kiểm polling dự phòng. Lượt đọc điểm đầu giả lập lỗi chốt.
  member.dropDomain = true;
  member.resultPending = true;
  await click(host, 'Về phòng thi');
  await click(host, 'Kết thúc phòng cho mọi người');
  await checkpoint(host, 'Kết thúc phòng thi?');
  await click(host, 'Quay lại', 'dialog');
  assert.equal((await host.bridge.request('room.get', { room_id: roomId })).body.room.state, 'RUNNING');
  await click(host, 'Kết thúc phòng cho mọi người');
  await click(host, 'Xác nhận', 'dialog');
  await checkpoint(host, 'Kết quả cá nhân');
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
  step = 'SCRUM-57 công bố chi tiết chính chủ và mở lại bài thi từ lịch sử';
  const details = await member.bridge.request('result.items', { ...memberAttempt, limit: 1 });
  assert.equal(details.body.next_after_position, 1);
  const answered = details.body.items[0];
  assert.equal(answered.position, 1);
  assert.equal(answered.selected_option, 'B');
  if (answered.is_correct) {
    assert.equal(Object.hasOwn(answered, 'correct_option'), false);
  } else {
    assert.ok(['A', 'C', 'D'].includes(answered.correct_option));
  }
  const blank = await member.bridge.request('result.items', { ...memberAttempt, after_position: 1, limit: 1 });
  assert.ok(blank.ok);
  assert.equal(blank.body.items[0].selected_option, null);
  assert.ok(['A', 'B', 'C', 'D'].includes(blank.body.items[0].correct_option));
  assert.equal((await host.bridge.request('result.items', memberAttempt)).error.code, 'NOT_FOUND');
  await checkpoint(member, 'Xem lại bài làm');
  await waitFor(() => member.window.webContents.executeJavaScript('document.querySelector(".result-option-status") !== null'));
  await checkResponsive(member.window, 'result-detail', ['#result-detail-title', '.results-actions']);
  const readColors = () => member.window.webContents.executeJavaScript(`Array.from(
    document.querySelectorAll('.result-detail-item'), (row) => Array.from(
      row.querySelectorAll('li[data-result]'), (option) => ({
        choice: option.textContent.trim()[0], state: option.dataset.result,
        color: getComputedStyle(option).color,
        labelVisible: option.querySelector('.result-option-status').offsetHeight > 1 &&
          getComputedStyle(option.querySelector('.result-option-status')).clipPath === 'none',
      }),
    ),
  )[0]`);
  const answeredColors = await readColors();
  await click(member, 'Câu tiếp', '.qnav');
  await checkpoint(member, 'Bỏ trống');
  const blankColors = await readColors();
  assert.deepEqual(blankColors, [
    { choice: blank.body.items[0].correct_option, state: 'correct', color: 'rgb(5, 116, 87)', labelVisible: true },
  ]);
  const selectedColor = answeredColors.find(({ choice }) => choice === 'B');
  if (answered.is_correct) {
    assert.deepEqual(answeredColors, [
      { choice: 'B', state: 'correct', color: 'rgb(5, 116, 87)', labelVisible: true },
    ]);
  } else {
    assert.equal(answeredColors.length, 2);
    assert.deepEqual(selectedColor, { choice: 'B', state: 'incorrect', color: 'rgb(189, 56, 64)', labelVisible: true });
    assert.deepEqual(answeredColors.find(({ state }) => state === 'correct'), {
      choice: answered.correct_option, state: 'correct', color: 'rgb(5, 116, 87)', labelVisible: true,
    });
  }
  await click(member, 'Lịch sử cá nhân', '.results-page');
  await checkpoint(member, '1 lượt trên trang này');
  await checkResponsive(member.window, 'history', ['.history-bars', '.history-list button']);
  await click(member, 'Xem kết quả #' + b.body.my_attempt_id, '.history-list');
  await waitFor(() => member.window.webContents.executeJavaScript('document.querySelector("[data-testid=personal-score]") !== null'));
  await click(member, 'Lịch sử cá nhân', '.results-page:has([data-testid="personal-score"]) .breadcrumbs');
  await checkpoint(member, '1 lượt trên trang này');
  await click(member, 'Xem kết quả #' + b.body.my_attempt_id, '.history-list');
  await waitFor(() => member.window.webContents.executeJavaScript('document.querySelector("[data-testid=personal-score]") !== null'));
  step = 'breadcrumb skips nested result/history and returns directly to directory';
  await click(member, 'Phòng thi', '.results-page:has([data-testid="personal-score"]) .breadcrumbs');
  await waitFor(() => member.window.webContents.executeJavaScript("Boolean(document.querySelector('#examdesk[data-screen=directory] #filters'))"));
  assert.equal(await member.window.webContents.executeJavaScript('document.querySelector("#results-title, #history-title")'), null);
  assert.equal((await member.bridge.request('state.get', {})).body.activity.kind, 'NONE');
  await click(host, 'Bảng kết quả phòng');
  await checkpoint(host, '2 thành viên có kết quả công bố');
  await checkpoint(host, 'Chủ phòng kết thúc');
  await checkpoint(host, 'Nộp sớm');
  assert.equal(await host.window.webContents.executeJavaScript(`document.querySelectorAll('.results-table tbody tr').length`), 2);
  await checkResponsive(host.window, 'results-board', ['.results-table', '.rtools input']);
  host.window.setContentSize(760, 520);
  await host.window.webContents.executeJavaScript(`new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))`);
  assert.equal(await host.window.webContents.executeJavaScript(`document.documentElement.scrollWidth <= innerWidth`), true);
  host.window.setContentSize(1120, 760);
  await click(host, 'Phòng #' + roomId, '.breadcrumbs');
  assert.equal((await member.bridge.request('state.get', {})).body.activity.kind, 'NONE');
  step = 'cancel second waiting room';
  await click(host, 'Phòng thi', '.breadcrumbs');
  await click(host, 'Tạo phòng');
  await fill(host, { room_name: 'Phòng để hủy', count_0: 1, count_1: 0, count_2: 0 });
  await click(host, 'Tạo phòng', '.room-setup-actions');
  await checkpoint(host, 'Thời gian chờ còn lại');
  step = 'UI expiry fixture: remaining zero disables controls without claiming CANCELLED';
  host.waitingExpired = true;
  await click(host, 'Làm mới phòng');
  await waitFor(() => host.window.webContents.executeJavaScript(`document.querySelector('.l-time [role=timer]')?.textContent === '00:00'`));
  const expiredControls = await host.window.webContents.executeJavaScript(`[...document.querySelectorAll('button')]
    .filter(x => ['Bắt đầu thi','Sửa cấu hình','Hủy phòng'].includes(x.textContent.trim())).map(x=>x.disabled)`);
  assert.deepEqual(expiredControls, [true, true, true]);
  assert.equal(await host.window.webContents.executeJavaScript('document.querySelector(".room-cancelled") !== null'), false);
  host.waitingExpired = false;
  await click(host, 'Làm mới phòng');
  host.rejectState = true;
  await click(host, 'Hủy phòng');
  await click(host, 'Hủy phòng', 'dialog');
  await checkpoint(host, 'Không có bài làm hoặc điểm được tạo.');
  await checkpoint(host, 'Đã hủy phòng. Chưa cập nhật được hoạt động.');
  assert.equal(await host.window.webContents.executeJavaScript('document.querySelector(".room-feedback.warning")?.getAttribute("role")'), 'alert');
  assert.equal(await has(host, 'Có thao tác phòng đang chờ hoặc chưa rõ kết quả.'), false,
    'read failure after an APPLIED ACK must not invent an UNKNOWN write');
  await new Promise((done) => setTimeout(done, 6300));
  assert.equal(await has(host, 'Đã hủy phòng. Chưa cập nhật được hoạt động.'), true);
  host.rejectState = false;
  await click(host, 'Làm mới phòng');
  assert.equal((await host.bridge.request('state.get', {})).body.activity.kind, 'NONE');
  await checkResponsive(host.window, 'room-cancelled-read-warning', ['.room-feedback', '.room-cancelled button']);

  step = 'UNKNOWN create: committed response lost, no duplicate mutation on sync/reload';
  await click(host, 'Phòng thi', '.breadcrumbs');
  await host.window.webContents.executeJavaScript("document.querySelector('[data-filter=ENDED]').click()");
  await checkpoint(host, 'Lớp lập trình mạng');
  assert.equal(await host.window.webContents.executeJavaScript(`document.querySelectorAll('.room-card').length`), 1);
  await click(host, 'Tạo phòng');
  await fill(host, { room_name: 'Phòng chưa rõ ACK', count_0: 1, count_1: 0, count_2: 0 });
  host.unknownCreate = true;
  const createCount = requests.filter((item) => item.type === 'room.create').length;
  await click(host, 'Tạo phòng', '.room-setup-actions');
  await checkpoint(host, 'Chưa xác nhận kết quả thao tác.');
  assert.equal(await host.window.webContents.executeJavaScript(`document.querySelector('[type="submit"]').disabled || document.querySelector('fieldset').disabled`), true);
  const reloadUnknown = new Promise((done) => host.window.webContents.once('did-finish-load', done));
  host.window.webContents.reload();
  await reloadUnknown;
  await checkpoint(host, 'Phòng chưa rõ ACK');
  await checkpoint(host, 'Có thao tác phòng đang chờ hoặc chưa rõ kết quả.');
  await click(host, 'Làm mới phòng');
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
  console.log('PASS SCRUM-54: TCP ACK loss after save/submit commit, retry with original operation ID/body and reload with late save callback.');
  console.log('PASS UI fixtures: bank failure, event storm, expired waiting snapshot, activity read failure after ACK and lost create ACK/reload; these do not replace server fault/LAN/load/30-min timer tests.');
  failed = false;
}).catch(async (error) => {
  console.error(`FAIL room UI at ${step}: ${error.name}: ${error.message}`);
  for (const [index, client] of clients.entries()) {
    if (!client.window.isDestroyed()) {
      const { auth, transport } = client.bridge.status;
      const pending = client.bridge.getPendingOperations().items.map(({ type, status }) => ({ type, status }));
      const ui = await client.window.webContents.executeJavaScript(`({
        exam: !!document.querySelector('.exam-page'),
        submitNotice: document.querySelector('.exam-page .notice')?.textContent ?? '',
        buttons: Array.from(document.querySelectorAll('.exam-page button')).map(x=>[x.textContent.trim(),x.disabled])
      })`);
      console.error(JSON.stringify({ index, auth, transport, pending, ui }));
      writeFileSync(resolve(tmpdir(), `exam-scrum43-failure-${index}.png`), (await client.window.webContents.capturePage()).toPNG());
    }
  }
}).finally(async () => {
  for (const client of clients) {
    client.window.destroy();
    await client.bridge.shutdown();
  }
  removeIpc?.();
  await relay?.close();
  await hostRelay?.close();
  await stop(server);
  rmSync(directory, { recursive: true, force: true });
  app.exit(Number(failed));
});
// Các chế độ bố cục chụp nhiều cỡ dữ liệu/cửa sổ; timeout từng checkpoint vẫn 12 giây.
let suiteTimeout = 145000;
if (process.env.EXAM_LOBBY_UI === '1' || process.env.EXAM_PERSONAL_RESULTS_UI === '1') {
  suiteTimeout = 240000;
}
setTimeout(() => {
  console.error(`FAIL room UI: suite watchdog ${suiteTimeout / 1000}s at ${step}`);
  app.exit(1);
}, suiteTimeout).unref();
