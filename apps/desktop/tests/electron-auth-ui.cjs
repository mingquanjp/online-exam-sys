// Kiểm renderer đã build qua preload/main thật; chỉ DB/profile tạm, không mở cửa sổ người dùng.
const { app, BrowserWindow, ipcMain } = require('electron');
const { mkdtempSync, writeFileSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const { spawn } = require('node:child_process');
const { createServer, createConnection } = require('node:net');
const assert = require('node:assert/strict');
const directory = mkdtempSync(resolve(tmpdir(), 'exam-auth-ui-'));
app.setPath('userData', directory);
app.on('window-all-closed', () => {});
const root = resolve(__dirname, '../../..');
const mode = process.argv[3];
const node = process.argv[2];
let activityText = 'Bạn chưa tham gia phòng thi';
let logoutText = 'Máy chủ đã xác nhận thu hồi phiên';
if (mode === 'fixture') {
  activityText = 'Bạn đang tham gia phòng thi #9223372036854775807';
  logoutText = 'Chưa xác nhận thu hồi phiên trên máy chủ';
}
let window;
let bridge;
let server;
let failure = true;
let step = 'startup';
let removeIpc;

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
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    for (const [name, value] of Object.entries(${JSON.stringify(values)})) {
      const input = document.querySelector('[name="' + name + '"]');
      if (!input) {
        throw new Error('Missing form field');
      }
      setter.call(input, value);
      input.dispatchEvent(new Event('input', {bubbles:true}));
    }
  })()`);
}

/** @brief Nút được tìm theo text trong đúng cửa sổ ẩn của test. */
async function click(text) {
  await window.webContents.executeJavaScript(`(() => {
    const button = [...document.querySelectorAll('button')].find(x => (x.getAttribute('aria-label') || x.textContent).trim() === ${JSON.stringify(text)});
    if (!button || button.disabled) {
      throw new Error('Missing enabled button');
    }
    button.click();
  })()`);
}

/** @brief Kiểm nội dung bằng lần đọc DOM riêng, không suy PASS từ việc click thành công. */
async function has(text) {
  return window.webContents.executeJavaScript(`document.body.textContent.includes(${JSON.stringify(text)})`);
}

/** @brief Chờ renderer reload xong; cùng main/C tiếp tục sở hữu phiên. */
async function reload() {
  const loaded = new Promise((done) => window.webContents.once('did-finish-load', done));
  window.webContents.reload();
  await loaded;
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
    executable = resolve(root, 'build/dev/bin/exam-client');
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
  bridge.request = (type, body) => {
    if (type === 'auth.login') {
      loginCalls++;
    } else if (type === 'auth.register') {
      registrationCalls++;
    }
    return request(type, body);
  };
  removeIpc = bindDesktopIpc(ipcMain, bridge, () => ({ contents: window.webContents, url }));
  await window.loadFile(html);
  step = 'connected login screen';
  await waitFor(() => has('Đã kết nối máy chủ'));
  await waitFor(() => window.webContents.executeJavaScript(`document.querySelector('.auth-art img')?.naturalWidth > 0`));
  assert.equal(await window.webContents.executeJavaScript(`typeof require`), 'undefined');
  const capture = resolve(tmpdir(), `exam-scrum21-${mode}-login.png`);
  writeFileSync(capture, (await window.webContents.capturePage()).toPNG());
  await click('Đăng nhập');
  await waitFor(() => has('Dùng 3–32 ký tự'));
  assert.equal(loginCalls, 0);
  step = 'register';
  await click('Tạo tài khoản');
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
    await click('Đồng bộ lại');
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
  assert.doesNotMatch(JSON.stringify(state), /resume_token|password|token_hash/);
  assert.equal(await window.webContents.executeJavaScript('localStorage.length'), 0);
  assert.equal(await window.webContents.executeJavaScript('sessionStorage.length'), 0);
  const pid = bridge.child.pid;
  step = 'authenticated renderer reload';
  await reload();
  await waitFor(() => has(activityText));
  assert.equal(bridge.child.pid, pid);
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
  if (mode === 'fixture') {
    assert.equal(await has('Máy chủ đã xác nhận thu hồi phiên'), false);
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
    await waitFor(() => has('Xin chào, Người dùng thứ hai'));
    await waitFor(() => has('Bạn chưa tham gia phòng thi'));
    assert.equal(await has('Thí sinh UI'), false);
    const log = readFileSync(resolve(directory, 'log/exam.log'), 'utf8');
    assert.doesNotMatch(log, /ui-fixture-pass|ui-fixture-other|incorrect-password/);
  }
  let coverage = 'loading/double-submit/state retry/ROOM/logout UNKNOWN fixture';
  if (mode === 'real') {
    coverage = 'C TCP/BP + Node/SQLite thật (loopback)';
  }
  console.log(`PASS auth UI ${mode}: register/login/state/reload/logout, ${coverage}, hidden 1120x760/760x520`);
  console.log(`Screenshots: ${capture}`);
  failure = false;
}).catch(async (error) => {
  console.error(`FAIL auth UI ${mode} at ${step}`);
  console.error(error.name);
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
  await stop(server);
  rmSync(directory, { recursive: true, force: true });
  app.exit(Number(failure));
});
setTimeout(() => app.exit(1), 60000).unref();
