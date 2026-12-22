// Kiểm renderer đã build qua preload/main thật; chỉ DB/profile tạm, không mở cửa sổ người dùng.
const { app, BrowserWindow, ipcMain } = require('electron');
const { mkdtempSync, writeFileSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const { spawn } = require('node:child_process');
const { createServer, createConnection } = require('node:net');
const assert = require('node:assert/strict');
const { checkResponsive } = require('./fixtures/responsive.cjs');
const directory = mkdtempSync(resolve(tmpdir(), 'exam-auth-ui-'));
app.setPath('userData', directory);
app.on('window-all-closed', () => {});
const root = resolve(__dirname, '../../..');
const mode = process.argv[3];
const recovery = process.env.EXAM_RECOVERY_TEST === '1';
const node = process.argv[2];
let activityText = 'Chọn phòng bên dưới hoặc bắt đầu luyện tập.';
let logoutText = 'Máy chủ đã xác nhận thu hồi phiên';
if (mode === 'fixture') {
  activityText = 'Phòng thử';
  logoutText = 'Chưa xác nhận thu hồi phiên trên máy chủ';
}
let window;
let bridge;
let server;
let failure = true;
let step = 'startup';
let removeIpc;
let relay;
let host;
let serverConfigPath;

/** @brief Điều kiện có thời hạn; log chỉ tên checkpoint, không in credentials/exception thô. */
async function waitFor(predicate, timeout = 10000) {
  const end = Date.now() + timeout;
  while (!await predicate()) {
    assert.ok(Date.now() < end, `Timed out at ${step}`);
    await new Promise((done) => setTimeout(done, 20));
  }
}

/** @brief Đợi đúng child test kết thúc, không chỉ gửi signal rồi xóa DB đang dùng. */
async function stop(child) {
  if (!child || child.exitCode !== null) {
    return;
  }
  const closed = new Promise((done) => child.once('close', done));
  child.kill('SIGTERM');
  const limit = setTimeout(() => child.kill('SIGKILL'), 5000);
  await closed;
  clearTimeout(limit);
}

/** @brief Seed fixture bằng CLI thật trước khi server mở; không đọc hay sửa DB operator. */
async function startServer() {
  const port = await new Promise((done) => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1', () => {
      const value = probe.address().port;
      probe.close(() => done(value));
    });
  });
  const configPath = resolve(directory, 'server.json');
  serverConfigPath = configPath;
  writeFileSync(configPath, JSON.stringify({ bind_host: '127.0.0.1', port,
    database_path: resolve(directory, 'exam.sqlite3'), log_directory: resolve(directory, 'log'),
    node_executable: node, business_entry_path: resolve(root, 'apps/business/dist/main.js') }));
  const binary = resolve(root, 'build/dev/bin/exam-server');
  const seeded = await new Promise((done) => {
    const child = spawn(binary, ['--seed', 'F', '--config', configPath], { stdio: ['pipe', 'ignore', 'ignore'] });
    child.once('error', () => done(false));
    child.once('exit', (code) => done(code === 0));
    child.stdin.end('fixture-admin-pass\nfixture-student-pass\n');
  });
  assert.equal(seeded, true);
  server = spawn(binary, ['--config', configPath], { stdio: ['ignore', 'ignore', 'ignore'] });
  await waitFor(() => new Promise((done) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    socket.on('connect', () => {
      socket.destroy();
      done(true);
    });
    socket.on('error', () => done(false));
  }));
  return port;
}

/** @brief Gửi input/change qua DOM native để React xử lý như người dùng nhập. */
async function fill(values) {
  await window.webContents.executeJavaScript(`(() => {
    for (const [name, value] of Object.entries(${JSON.stringify(values)})) {
      const input = document.querySelector('[name="' + name + '"]');
      if (!input) {
        throw new Error('Missing form field');
      }
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, value);
      input.dispatchEvent(new Event('input', {bubbles:true}));
    }
  })()`);
}

/** @brief Nút được tìm theo text trong đúng cửa sổ ẩn của test. */
async function click(text, selector = 'body') {
  await window.webContents.executeJavaScript(`(() => {
    const button = [...document.querySelector(${JSON.stringify(selector)}).querySelectorAll('button')].find(x => (x.getAttribute('aria-label') || x.textContent).trim() === ${JSON.stringify(text)});
    if (!button || button.disabled) {
      throw new Error('Missing enabled button');
    }
    button.click();
  })()`);
}

/** @brief Đợi React mở nút sau khi bridge trả trạng thái pending mới. */
async function clickBank(text) {
  await waitFor(() => window.webContents.executeJavaScript('Array.from(document.querySelectorAll("button")).some(' +
    'button => (button.getAttribute("aria-label") || button.textContent).trim() === ' + JSON.stringify(text) +
    ' && !button.disabled)'));
  await click(text);
}

/** @brief Chọn giá trị select bằng event DOM thật của form. */
async function select(name, value) {
  await window.webContents.executeJavaScript('(() => { const input = document.querySelector(\'select[name="' +
    name + '"]\'); input.value = ' + JSON.stringify(value) + '; input.dispatchEvent(new Event("change", { bubbles: true })); })()');
}

/** @brief Kiểm luồng Admin qua Electron/C/SQLite thật và không tự ghi đè version mới. */
async function checkBankForms() {
  step = 'SCRUM-55 thêm chủ đề';
  await clickBank('Quản lý chủ đề');
  await clickBank('Thêm chủ đề');
  await checkResponsive(window, 'topic-editor', ['.bank-editor input', '.bank-editor button[type="submit"]']);
  await fill({ name: 'ệ'.repeat(34) });
  await clickBank('Lưu chủ đề');
  await waitFor(() => has('tối đa 100 byte UTF-8'));
  await fill({ name: 'Chủ đề UI' });
  await clickBank('Lưu chủ đề');
  await waitFor(() => has('Đã lưu thay đổi.'));
  await waitFor(() => has('Chủ đề UI'));
  step = 'bank save notice expires while the new topic stays listed';
  await waitFor(async () => !await has('Đã lưu thay đổi.'));
  assert.equal(await has('Chủ đề UI'), true);
  const topic = await window.webContents.executeJavaScript(
    'window.desktop.listAdminTopics({active:null,after_id:null}).then(r=>r.body.items.find(x=>x.name==="Chủ đề UI"))');
  assert.equal(topic.version, 1);

  step = 'SCRUM-55 sửa chủ đề gặp version conflict';
  await clickBank('Sửa chủ đề Chủ đề UI');
  await waitFor(() => window.webContents.executeJavaScript('document.querySelector("input[name=name]") !== null'));
  await fill({ name: 'Bản nháp cũ' });
  const renamed = await window.webContents.executeJavaScript('window.desktop.updateTopic(' +
    JSON.stringify({ topic_id: topic.topic_id, name: 'Tên từ phiên khác', active: true, expected_version: 1 }) + ')');
  assert.equal(renamed.body.version, 2);
  step = 'SCRUM-55 gửi version cũ của chủ đề';
  await clickBank('Lưu chủ đề');
  await waitFor(() => has('Dữ liệu đã được sửa.'));
  assert.equal(await window.webContents.executeJavaScript('document.querySelector(".bank-editor button[type=submit]").disabled'), true);
  step = 'SCRUM-55 tải bản chủ đề mới';
  await clickBank('Tải bản mới');
  await waitFor(() => window.webContents.executeJavaScript('document.querySelector("input[name=name]").value === "Tên từ phiên khác"'));
  await fill({ name: 'Chủ đề đã sửa' });
  await clickBank('Lưu chủ đề');
  await waitFor(() => has('Chủ đề đã sửa'));
  await click('Ngân hàng câu hỏi', '.breadcrumbs');

  step = 'SCRUM-55 thêm và sửa câu hỏi';
  await clickBank('Thêm câu hỏi');
  await waitFor(() => window.webContents.executeJavaScript('document.querySelector(".bank-editor textarea") !== null'));
  await checkResponsive(window, 'question-editor', ['.bank-editor textarea', '.bank-editor button[type="submit"]']);
  assert.equal(await window.webContents.executeJavaScript('document.documentElement.scrollWidth <= innerWidth'), true);
  await select('topic_id', topic.topic_id);
  await select('active', 'true');
  await fill({ prompt: 'Câu hỏi UI', A: 'A thử', B: 'B thử', C: 'C thử', D: 'D thử' });
  await window.webContents.executeJavaScript('document.querySelector("input[name=correct_option][value=B]").click()');
  await clickBank('Lưu câu hỏi');
  await waitFor(() => has('Đã lưu thay đổi.'));
  const question = await window.webContents.executeJavaScript('window.desktop.listAdminQuestions(' +
    JSON.stringify({ topic_id: topic.topic_id, difficulty: null, active: null, after_id: null }) + ').then(r=>r.body.items[0])');
  assert.equal(question.correct_option, 'B');
  assert.equal(question.version, 1);
  await waitFor(() => has('Câu hỏi UI'));
  await clickBank('Sửa câu hỏi ' + question.question_id);
  const external = { topic_id: topic.topic_id, difficulty: question.difficulty, prompt: 'Câu đã cập nhật',
    options: question.options, correct_option: 'C', active: true, question_id: question.question_id, expected_version: 1 };
  const changed = await window.webContents.executeJavaScript('window.desktop.updateQuestion(' + JSON.stringify(external) + ')');
  assert.equal(changed.body.version, 2);
  await clickBank('Lưu câu hỏi');
  await waitFor(() => has('Dữ liệu đã được sửa.'));
  await clickBank('Tải bản mới');
  await waitFor(() => window.webContents.executeJavaScript('document.querySelector("textarea[name=prompt]").value === "Câu đã cập nhật"'));
  assert.equal(await window.webContents.executeJavaScript('document.querySelector("input[name=correct_option]:checked").value'), 'C');
  await select('active', 'false');
  await clickBank('Lưu câu hỏi');
  await waitFor(() => has('Đã lưu thay đổi.'));
  const retiredQuestion = await window.webContents.executeJavaScript('window.desktop.listAdminQuestions(' +
    JSON.stringify({ topic_id: topic.topic_id, difficulty: null, active: false, after_id: null }) + ').then(r=>r.body.items[0])');
  assert.equal(retiredQuestion.version, 3);
  assert.equal(retiredQuestion.active, false);

  step = 'SCRUM-55 ngừng dùng chủ đề';
  await clickBank('Quản lý chủ đề');
  await waitFor(() => has('Chủ đề đã sửa'));
  await clickBank('Sửa chủ đề Chủ đề đã sửa');
  await select('active', 'false');
  await clickBank('Lưu chủ đề');
  await waitFor(() => has('Đã lưu thay đổi.'));
  const inactive = await window.webContents.executeJavaScript(
    'window.desktop.listAdminTopics({active:false,after_id:null}).then(r=>r.body.items.find(x=>x.name==="Chủ đề đã sửa"))');
  assert.deepEqual(inactive, { topic_id: topic.topic_id, name: 'Chủ đề đã sửa', active: false, version: 4 });
  step = 'breadcrumb goes directly home from a nested admin editor without saving';
  await clickBank('Sửa chủ đề Chủ đề đã sửa');
  await fill({ name: 'Bản nháp không lưu' });
  await click('Phòng thi', '.breadcrumbs');
  await waitFor(() => window.webContents.executeJavaScript('document.querySelector(".room-directory-toolbar") !== null'));
  assert.equal(await window.webContents.executeJavaScript('document.querySelector(".bank")'), null);
  const unchanged = await window.webContents.executeJavaScript(
    'window.desktop.listAdminTopics({active:false,after_id:null}).then(r=>r.body.items.find(x=>x.name==="Chủ đề đã sửa"))');
  assert.deepEqual(unchanged, inactive, 'home navigation must not save the admin draft');
}

/** @brief Kiểm nội dung bằng lần đọc DOM riêng, không suy PASS từ việc click thành công. */
async function has(text) {
  return window.webContents.executeJavaScript(`document.body.textContent.includes(${JSON.stringify(text)})`);
}

/** @brief Kiểm đúng tên phiên đang hiển thị trong thanh tài khoản. */
async function showsAccountName(name) {
  return window.webContents.executeJavaScript(
    `document.querySelector('.account-name')?.textContent === ${JSON.stringify(name)}`);
}

/** @brief Chờ renderer reload xong; cùng main/C tiếp tục sở hữu phiên. */
async function reload() {
  const loaded = new Promise((done) => window.webContents.once('did-finish-load', done));
  window.webContents.reload();
  await loaded;
}

/** @brief Electron + C/server/SQLite thật; relay chỉ giữ ACK/cắt TCP, mọi dữ liệu ở DB tạm. */
async function checkRecovery({ ClientBridge, executable, config }) {
  step = 'prepare real room and attempt';
  const serverPort = JSON.parse(readFileSync(serverConfigPath)).port;
  const hostConfig = { ...config, server_port: serverPort };
  const hostPath = resolve(directory, 'host.json');
  writeFileSync(hostPath, JSON.stringify(hostConfig));
  host = new ClientBridge({ executable, args: ['--config', hostPath], config: hostConfig, onChanged() {} });
  await waitFor(() => host.status.transport === 'CONNECTED');
  assert.equal((await host.request('auth.login', { username: 'seed_user_01', password: 'fixture-student-pass' })).ok, true);
  const draft = { name: 'Recovery test', config: { topic_id: null, easy_count: 1, medium_count: 0, hard_count: 0, duration_seconds: 900 } };
  const room = await host.request('room.create', draft);
  assert.equal(room.ok, true);
  const roomId = room.body.room_id;
  assert.equal((await window.webContents.executeJavaScript(`window.desktop.joinRoom({room_id:${JSON.stringify(roomId)}})`)).ok, true);
  const started = await host.request('room.start', { room_id: roomId, expected_config_version: room.body.config_version });
  assert.equal(started.ok, true);
  const state = await window.webContents.executeJavaScript('window.desktop.getCurrentState()');
  assert.equal(state.ok, true);
  const attemptId = state.body.activity.attempt_id;
  assert.ok(attemptId);
  const first = await window.webContents.executeJavaScript(`window.desktop.getAttempt({attempt_id:${JSON.stringify(attemptId)}})`);
  assert.equal(first.ok, true);
  const pid = bridge.child.pid;
  const connections = relay.connections;
  const save = { attempt_id: attemptId, position: 1, selected_option: 'B', expected_revision: 0 };
  relay.hold('answer.save');
  await window.webContents.executeJavaScript(`void window.desktop.saveAnswer(${JSON.stringify(save)}); true`);
  await waitFor(() => relay.hasHeldReply);
  const pending = bridge.getPendingOperations().items.find((item) => item.type === 'answer.save');
  assert.ok(pending);
  step = 'reload with committed save awaiting ACK';
  await reload();
  await waitFor(() => showsAccountName('Người dùng thứ hai'));
  const afterReload = await window.webContents.executeJavaScript('window.desktop.getPendingOperations()');
  assert.deepEqual(afterReload.items.find((item) => item.type === 'answer.save'), pending);
  assert.equal(bridge.child.pid, pid);
  assert.equal(relay.connections, connections);
  relay.release();
  await waitFor(() => !bridge.getPendingOperations().items.some((item) => item.type === 'answer.save'));

  step = 'lost save ACK then automatic resume';
  relay.hold('answer.save');
  await window.webContents.executeJavaScript(`void window.desktop.saveAnswer(${JSON.stringify({ ...save, selected_option: 'C', expected_revision: 1 })}); true`);
  await waitFor(() => relay.hasHeldReply);
  const lost = bridge.getPendingOperations().items.find((item) => item.type === 'answer.save');
  let resumedIntent;
  const notify = bridge.options.onChanged;
  const beforeReconnect = relay.connections;
  bridge.options.onChanged = (kind) => {
    if (relay.connections > beforeReconnect && bridge.status.auth === 'AUTHENTICATED') {
      const item = bridge.getPendingOperations().items.find((item) => item.operation_id === lost.operation_id);
      if (item) {
        resumedIntent = item;
      }
    }
    notify(kind);
  };
  relay.disconnect(true);
  await waitFor(() => bridge.status.transport === 'RECONNECTING');
  assert.equal(bridge.status.user, null);
  relay.resume();
  await waitFor(() => bridge.status.auth === 'AUTHENTICATED');
  await waitFor(() => showsAccountName('Người dùng thứ hai'));
  bridge.options.onChanged = notify;
  // Màn Exam có sẵn có thể đã tra receipt; quan sát registry ngay ở event resume trước callback UI.
  assert.equal(resumedIntent?.status, 'UNKNOWN');
  assert.equal(resumedIntent.request_id, lost.request_id);
  assert.equal(bridge.child.pid, pid);
  const view = await window.webContents.executeJavaScript(`window.desktop.getAttempt({attempt_id:${JSON.stringify(attemptId)}})`);
  assert.equal(view.body.attempt.attempt_id, first.body.attempt.attempt_id);
  assert.ok(view.body.attempt.remaining_ms <= first.body.attempt.remaining_ms);
  assert.deepEqual(view.body.answers.map(({ position, selected_option, revision }) => ({ position, selected_option, revision })),
    [{ position: 1, selected_option: 'C', revision: 2 }]);
  // Chỉ đọc receipt để dọn ý định đã được chứng minh commit; không tự retry save.
  if (bridge.getPendingOperations().items.some((item) => item.operation_id === lost.operation_id)) {
    const receipt = await window.webContents.executeJavaScript(`window.desktop.getExamReceipt({operation_id:${JSON.stringify(lost.operation_id)}})`);
    assert.equal(receipt.body.found, true);
  }
  assert.equal((await host.request('room.end', { room_id: roomId })).ok, true);

  step = 'logout offline stops reconnect';
  relay.disconnect(true);
  await waitFor(() => bridge.status.transport === 'RECONNECTING');
  await waitFor(() => has('Đăng xuất trên máy này'));
  await click('Đăng xuất trên máy này');
  await click('Xác nhận đăng xuất');
  await waitFor(() => has('Chưa xác nhận thu hồi phiên trên máy chủ'));
  await waitFor(() => bridge.status.auth === 'UNAUTHENTICATED');
  assert.equal(bridge.status.transport, 'DISCONNECTED');
  const stopped = relay.connections;
  await new Promise((done) => setTimeout(done, 1300));
  assert.equal(relay.connections, stopped);
  assert.deepEqual(bridge.getPendingOperations().items, []);
  relay.resume();
  await click('Kết nối lại');
  await waitFor(() => has('Đã kết nối máy chủ'));
  await fill({ username: 'ui_student', password: 'ui-fixture-pass' });
  await click('Đăng nhập');
  await waitFor(() => showsAccountName('Thí sinh UI'));
  assert.equal(await has('Người dùng thứ hai'), false);

  step = 'logout ACK lost has no false revoke confirmation';
  relay.hold('auth.logout');
  await click('Đăng xuất');
  await click('Xác nhận đăng xuất');
  step = 'wait real logout ACK at relay';
  await waitFor(() => relay.hasHeldReply);
  relay.disconnect();
  step = 'logout missing ACK message';
  await waitFor(() => has('Chưa xác nhận thu hồi phiên trên máy chủ'));
  assert.equal(await has('Máy chủ đã xác nhận thu hồi phiên'), false);
  step = 'logout missing ACK connection closed';
  await waitFor(() => bridge.status.transport === 'DISCONNECTED');
  assert.deepEqual(bridge.getPendingOperations().items, []);
  await click('Kết nối lại');
  await waitFor(() => has('Đã kết nối máy chủ'));
  step = 'login after lost logout ACK';
  await fill({ username: 'ui_other', password: 'ui-fixture-other' });
  await click('Đăng nhập');
  await waitFor(() => showsAccountName('Người dùng thứ hai'));

  step = 'new instance separates old UNKNOWN';
  const oldInstance = bridge.status.server_instance_id;
  relay.hold('room.create');
  await window.webContents.executeJavaScript(`void window.desktop.createRoom(${JSON.stringify(draft)}); true`);
  await waitFor(() => relay.hasHeldReply);
  relay.disconnect(true);
  await waitFor(() => bridge.status.transport === 'RECONNECTING');
  await stop(server);
  server = spawn(resolve(root, 'build/dev/bin/exam-server'), ['--config', serverConfigPath], { stdio: ['ignore', 'ignore', 'ignore'] });
  relay.resume();
  await waitFor(() => bridge.status.server_instance_id !== null && bridge.status.server_instance_id !== oldInstance);
  await waitFor(() => bridge.status.auth === 'REAUTH_REQUIRED');
  assert.deepEqual(bridge.getPendingOperations().items, []);
  // Main đã đổi instance; chờ renderer nhận status trước khi thao tác form.
  await waitFor(() => window.webContents.executeJavaScript(
    `document.querySelector('form[data-mode="login"] button[type="submit"]')?.disabled === false`
  ));
  await fill({ username: 'ui_other', password: 'ui-fixture-other' });
  await click('Đăng nhập');
  await waitFor(() => showsAccountName('Người dùng thứ hai'));
  assert.deepEqual(bridge.getPendingOperations().items.filter((item) => item.operation_id !== null), []);
  console.log('PASS recovery UI: pending reload, one child/TCP, lost save ACK/resume, offline/lost-ACK logout, user switch, instance fence');
}

app.whenReady().then(async () => {
  const output = resolve(__dirname, '../.test-output/apps/desktop/src');
  const { ClientBridge } = await import(pathToFileURL(resolve(output, 'main/client-bridge.js')).href);
  const { bindDesktopIpc } = await import(pathToFileURL(resolve(output, 'main/desktop-ipc.js')).href);
  const { CHANNELS } = await import(pathToFileURL(resolve(output, 'shared/desktop-api.js')).href);
  let port = 5550;
  let executable = node;
  let args = [resolve(__dirname, 'fixtures/client-child.mjs'), 'state-once-error'];
  if (mode === 'real') {
    step = 'seed/start actual server';
    port = await startServer();
    executable = process.env.EXAM_CLIENT_BINARY ?? resolve(root, 'build/dev/bin/exam-client');
    if (recovery) {
      const { createTcpRelay } = await import(pathToFileURL(resolve(__dirname, 'fixtures/tcp-relay.mjs')).href);
      relay = await createTcpRelay(port);
      port = relay.port;
    }
  }
  const config = { server_host: '127.0.0.1', server_port: port, connect_timeout_ms: 5000,
    request_timeout_ms: 5000, max_payload_bytes: 65536, ipc_tx_max_bytes: 262144 };
  const path = resolve(directory, 'client.json');
  writeFileSync(path, JSON.stringify(config));
  if (mode === 'real') {
    args = ['--config', path];
  }
  const html = resolve(__dirname, '../out/renderer/index.html');
  const url = pathToFileURL(html).href;
  window = new BrowserWindow({ width: 1120, height: 760, useContentSize: true, show: false,
    webPreferences: { preload: resolve(__dirname, '../out/preload/index.cjs'),
      contextIsolation: true, sandbox: true, nodeIntegration: false } });
  let loginCalls = 0;
  let registrationCalls = 0;
  bridge = new ClientBridge({ executable, args, config,
    onChanged: (kind) => {
      if (!window.isDestroyed()) {
        let channel = CHANNELS.statusChanged;
        if (kind === 'pending') {
          channel = CHANNELS.pendingChanged;
        }
        window.webContents.send(channel);
      }
    } });
  const request = bridge.request.bind(bridge);
  bridge.request = (type, body, receiptScope) => {
    if (type === 'auth.login') {
      loginCalls++;
    } else if (type === 'auth.register') {
      registrationCalls++;
    }
    return request(type, body, receiptScope);
  };
  removeIpc = bindDesktopIpc(ipcMain, bridge, () => ({ contents: window.webContents, url }));
  await window.loadFile(html);
  step = 'connected login screen';
  await waitFor(() => has('Đã kết nối máy chủ'));
  await waitFor(() => window.webContents.executeJavaScript(`document.querySelector('.auth-art img')?.naturalWidth > 0`));
  await checkResponsive(window, 'auth-login', ['#username', '#password', 'button[type="submit"]']);
  assert.equal(await window.webContents.executeJavaScript(`typeof require`), 'undefined');
  const capture = resolve(tmpdir(), `exam-scrum21-${mode}-login.png`);
  writeFileSync(capture, (await window.webContents.capturePage()).toPNG());
  await click('Đăng nhập');
  await waitFor(() => has('Dùng 3–32 ký tự'));
  assert.equal(loginCalls, 0);
  step = 'register';
  await click('Tạo tài khoản');
  await checkResponsive(window, 'auth-register', ['#display-name', '#username', '#password', 'button[type="submit"]']);
  window.setContentSize(760, 520);
  await window.webContents.executeJavaScript(`new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))`);
  const fits = await window.webContents.executeJavaScript(`({width:innerWidth, scroll:document.documentElement.scrollWidth})`);
  assert.ok(fits.scroll <= fits.width);
  assert.equal(await window.webContents.executeJavaScript(`document.querySelector('.server-status').getBoundingClientRect().bottom <= innerHeight`), true);
  writeFileSync(resolve(tmpdir(), `exam-scrum21-${mode}-register.png`), (await window.webContents.capturePage()).toPNG());
  await fill({ display_name: '  ', username: 'bad/name', password: 'short' });
  await click('Tạo tài khoản');
  await waitFor(() => has('Nhập tên hiển thị từ 1–100 byte'));
  assert.equal(registrationCalls, 0);
  assert.equal(await window.webContents.executeJavaScript(`document.activeElement.name`), 'display_name');
  await fill({ display_name: 'Thí sinh UI', username: 'ui_student', password: 'ui-fixture-pass' });
  await click('Hiện mật khẩu');
  assert.equal(await window.webContents.executeJavaScript(`document.querySelector('#password').type`), 'text');
  await click('Ẩn mật khẩu');
  await click('Tạo tài khoản');
  await waitFor(() => has('Tài khoản đã được tạo'));
  step = 'registration notice expires without clearing the login form';
  await waitFor(async () => !await has('Tài khoản đã được tạo'));
  assert.equal(bridge.status.auth, 'UNAUTHENTICATED');
  assert.equal(await window.webContents.executeJavaScript(`document.querySelector('#username').value`), 'ui_student');
  assert.equal(await window.webContents.executeJavaScript(`document.querySelector('#password').value`), '');
  if (mode === 'real') {
    step = 'duplicate register';
    await click('Tạo tài khoản');
    await fill({ display_name: 'Thí sinh UI', username: 'ui_student', password: 'ui-fixture-pass' });
    await click('Tạo tài khoản');
    await waitFor(() => has('Tên đăng nhập đã được sử dụng'));
    await click('Đăng nhập');
    step = 'wrong credentials';
    await fill({ username: 'ui_student', password: 'incorrect-password' });
    await click('Đăng nhập');
    await waitFor(() => has('Tên đăng nhập hoặc mật khẩu chưa đúng'));
  }
  step = 'login and actual state';
  await fill({ username: 'ui_student', password: 'ui-fixture-pass' });
  await window.webContents.executeJavaScript(`document.querySelector('[type="submit"]').click(); document.querySelector('[type="submit"]')?.click()`);
  if (mode === 'fixture') {
    await waitFor(() => has('Máy chủ đang xử lý'));
    await waitFor(() => has('Máy chủ đang bận'));
    const count = loginCalls;
    await checkResponsive(window, 'account-state-error', ['.account-summary-actions button']);
    await click('Kiểm tra trạng thái', '.account-summary-actions');
    await waitFor(() => has(activityText));
    assert.equal(loginCalls, count, 'sync retry must not resend credentials');
    assert.equal(loginCalls, 1, 'double submit sends only once');
  } else {
    await waitFor(() => has(activityText));
    assert.equal(loginCalls, 2, 'wrong login then one correct login');
  }
  assert.equal(await window.webContents.executeJavaScript(`document.querySelector('#password')`), null);
  const state = await window.webContents.executeJavaScript('window.desktop.getCurrentState()');
  assert.equal(state.ok, true);
  assert.equal(state.effect, 'NONE');
  if (mode === 'fixture') {
    assert.equal(state.body.activity.room_id, '9223372036854775807');
    assert.equal(await has('Bạn đang tham gia phòng thi #'), false);
  }
  assert.doesNotMatch(JSON.stringify(state), /resume_token|password|token_hash/);
  assert.equal(await window.webContents.executeJavaScript('localStorage.length'), 0);
  assert.equal(await window.webContents.executeJavaScript('sessionStorage.length'), 0);
  const pid = bridge.child.pid;
  step = 'authenticated renderer reload';
  await reload();
  await waitFor(() => has(activityText));
  assert.equal(bridge.child.pid, pid);
  await checkResponsive(window, 'account', ['.account-identity', '.account-navigation', '.account-connection .connection']);
  window.setContentSize(1120, 760);
  writeFileSync(resolve(tmpdir(), `exam-scrum21-${mode}-account.png`), (await window.webContents.capturePage()).toPNG());
  step = 'logout';
  await click('Đăng xuất');
  await waitFor(() => window.webContents.executeJavaScript(`document.querySelector('dialog')?.open === true`));
  await click('Ở lại');
  await waitFor(() => window.webContents.executeJavaScript(`document.querySelector('dialog') === null`));
  await click('Đăng xuất');
  await waitFor(() => window.webContents.executeJavaScript(`document.querySelector('dialog')?.open === true`));
  await click('Xác nhận đăng xuất');
  await waitFor(() => has(logoutText));
  await checkResponsive(window, 'auth-logout-notice', ['.notice', '.server-status']);
  if (mode === 'fixture') {
    await new Promise((done) => setTimeout(done, 6300));
    assert.equal(await has(logoutText), true);
    assert.equal(await has('Máy chủ đã xác nhận thu hồi phiên'), false);
  } else {
    step = 'confirmed logout notice expires';
    await waitFor(async () => !await has(logoutText));
  }
  assert.equal(bridge.status.auth, 'UNAUTHENTICATED');
  assert.equal(await window.webContents.executeJavaScript(`document.querySelector('#username').value`), '');
  assert.equal(await has('Thí sinh UI'), false);
  assert.equal((await bridge.getPendingOperations()).items.length, 0);
  if (mode === 'real') {
    step = 'switch user with fresh TCP';
    await waitFor(() => window.webContents.executeJavaScript(`[...document.querySelectorAll('button')].some(x=>x.textContent.trim()==='Kết nối lại' && !x.disabled)`));
    await click('Kết nối lại');
    await waitFor(() => has('Đã kết nối máy chủ'));
    await click('Tạo tài khoản');
    await fill({ display_name: 'Người dùng thứ hai', username: 'ui_other', password: 'ui-fixture-other' });
    await click('Tạo tài khoản');
    await waitFor(() => has('Tài khoản đã được tạo'));
    await fill({ password: 'ui-fixture-other' });
    await click('Đăng nhập');
    await waitFor(() => showsAccountName('Người dùng thứ hai'));
    await waitFor(() => has('Chọn phòng bên dưới hoặc bắt đầu luyện tập.'));
    assert.equal(await has('Thí sinh UI'), false);
    if (!recovery) {
      step = 'S-013 quyền USER và ADMIN qua TCP thật';
      assert.equal(await has('Ngân hàng câu hỏi'), false);
      const denied = await window.webContents.executeJavaScript(
        `window.desktop.listAdminQuestions({topic_id:null,difficulty:null,active:null,after_id:null})`);
      assert.equal(denied.error.code, 'FORBIDDEN');
      const deniedWrite = await window.webContents.executeJavaScript('window.desktop.createTopic({name:"Không được tạo"})');
      assert.equal(deniedWrite.error.code, 'FORBIDDEN');
      step = 'S-013 đăng xuất USER và kết nối lại';
      await click('Đăng xuất');
      await waitFor(() => window.webContents.executeJavaScript(`document.querySelector('dialog')?.open === true`));
      await click('Xác nhận đăng xuất');
      await waitFor(() => has(logoutText));
      await waitFor(() => window.webContents.executeJavaScript(`[...document.querySelectorAll('button')].some(x=>x.textContent.trim()==='Kết nối lại' && !x.disabled)`));
      await click('Kết nối lại');
      await waitFor(() => has('Đã kết nối máy chủ'));
      step = 'S-013 đăng nhập ADMIN và tải danh sách';
      await fill({ username: 'seed_admin', password: 'fixture-admin-pass' });
      await click('Đăng nhập');
      await waitFor(() => has('Ngân hàng câu hỏi'));
      await click('Ngân hàng câu hỏi');
      await waitFor(() => window.webContents.executeJavaScript(
        `document.querySelectorAll('.bank-table tbody tr').length === 12`));
      await checkResponsive(window, 'question-bank', ['.bank-filters select', '.bank-actions button']);
      step = 'S-013 lọc câu dễ và hiển thị ở cửa sổ nhỏ';
      await window.webContents.executeJavaScript(`(() => {
        const difficulty = document.querySelectorAll('.bank-filters select')[1];
        difficulty.value = 'EASY';
        difficulty.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await waitFor(() => window.webContents.executeJavaScript(
        `document.querySelectorAll('.bank-table tbody tr').length === 4`));
      window.setContentSize(760, 520);
      await window.webContents.executeJavaScript(`new Promise(done => requestAnimationFrame(done))`);
      assert.equal(await window.webContents.executeJavaScript('document.documentElement.scrollWidth <= innerWidth'), true);
      await checkBankForms();
      await click('Phòng thi');
      await waitFor(() => showsAccountName('Seed Admin'));
    }
    const log = readFileSync(resolve(directory, 'log/exam.log'), 'utf8');
    assert.doesNotMatch(log, /ui-fixture-pass|ui-fixture-other|incorrect-password|fixture-admin-pass/);
  }
  if (recovery) {
    step = 'header history entry and reconnect';
    await click('Lịch sử cá nhân');
    await waitFor(() => window.webContents.executeJavaScript('document.querySelector("#history-title") !== null'));
    await checkResponsive(window, 'history-empty', ['#history-title', '.results-heading button']);
    await click('Phòng thi', '.breadcrumbs');
    await waitFor(() => has('Chọn phòng bên dưới hoặc bắt đầu luyện tập.'));
    await click('Lịch sử cá nhân');
    await waitFor(() => window.webContents.executeJavaScript('document.querySelector("#history-title") !== null'));
    await click('Luyện tập cá nhân');
    await waitFor(() => has('Cấu hình luyện tập'));
    await checkResponsive(window, 'practice-navigation', ['.account-navigation', '.room-studio', 'button[type="submit"]']);
    await click('Phòng thi', '.breadcrumbs');
    await waitFor(() => has('Chọn phòng bên dưới hoặc bắt đầu luyện tập.'));
    await click('Lịch sử cá nhân');
    await waitFor(() => window.webContents.executeJavaScript('document.querySelector("#history-title") !== null'));
    relay.disconnect(true);
    await waitFor(() => bridge.status.transport === 'RECONNECTING');
    await waitFor(() => has('Đăng xuất trên máy này'));
    await checkResponsive(window, 'auth-reconnecting-history', ['.server-status', '.auth-panel button.secondary']);
    assert.equal(await window.webContents.executeJavaScript('document.querySelector("#history-title")'), null);
    relay.resume();
    await waitFor(() => bridge.status.transport === 'CONNECTED' && bridge.status.auth === 'AUTHENTICATED');
    await waitFor(() => has('Chọn phòng bên dưới hoặc bắt đầu luyện tập.'));
    await checkRecovery({ ClientBridge, executable, config });
  }
  let coverage = 'loading/double-submit/state retry/ROOM/logout UNKNOWN fixture';
  if (mode === 'real') {
    coverage = 'C TCP/BP + Node/SQLite thật (loopback), SCRUM-55 chủ đề/câu hỏi và version conflict';
  }
  console.log(`PASS auth UI ${mode}: register/login/state/reload/logout, ${coverage}, hidden 1120x760/760x520`);
  console.log(`Screenshots: ${capture}`);
  failure = false;
}).catch(async (error) => {
  console.error(`FAIL auth UI ${mode} at ${step}`);
  console.error(error.name);
  console.error(error.stack?.split('\n').filter((line) => line.trim().startsWith('at ')).slice(0, 4).join('\n'));
  if (bridge) {
    const status = bridge.status;
    console.error(JSON.stringify({ bridge: status.bridge, transport: status.transport, auth: status.auth }));
  }
  if (window && !window.isDestroyed()) {
    writeFileSync(resolve(tmpdir(), `exam-scrum21-${mode}-failure.png`), (await window.webContents.capturePage()).toPNG());
  }
}).finally(async () => {
  if (window) {
    window.destroy();
  }
  if (bridge) {
    await bridge.shutdown();
  }
  removeIpc?.();
  await host?.shutdown();
  await relay?.close();
  await stop(server);
  rmSync(directory, { recursive: true, force: true });
  app.exit(Number(failure));
});
setTimeout(() => app.exit(1), 90000).unref();
