// Electron thật, cửa sổ ẩn và profile tạm; không mở DevTools/đụng profile người dùng.
const { app, BrowserWindow, ipcMain } = require('electron');
const { mkdtempSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const assert = require('node:assert/strict');
const directory = mkdtempSync(resolve(tmpdir(), 'exam-electron-'));
app.setPath('userData', directory);
app.on('window-all-closed', () => {});
let bridge;
let window;
let other;
let peer;
let result = 1;

/** @brief Chờ trạng thái tiến trình, có hạn để lỗi smoke không treo app test. */
async function waitFor(predicate) {
  const end = Date.now() + 5000;
  while (!await predicate()) {
    assert.ok(Date.now() < end, 'Electron smoke timed out');
    await new Promise((done) => setTimeout(done, 10));
  }
}

app.whenReady().then(async () => {
  const output = resolve(__dirname, '../.test-output/apps/desktop/src');
  const { ClientBridge } = await import(pathToFileURL(resolve(output, 'main/client-bridge.js')).href);
  const { bindDesktopIpc } = await import(pathToFileURL(resolve(output, 'main/desktop-ipc.js')).href);
  const { CHANNELS } = await import(pathToFileURL(resolve(output, 'shared/desktop-api.js')).href);
  const config = { server_host: '127.0.0.1', server_port: 5550, connect_timeout_ms: 5000,
    request_timeout_ms: 5000, max_payload_bytes: 65536, ipc_tx_max_bytes: 262144 };
  // Dùng Node ngoài Electron cho child fixture; sản phẩm main chỉ spawn binary C.
  const node = process.argv[2];
  assert.ok(node, 'Pass absolute Node path');
  const native = process.argv[3] === 'native';
  let executable = node;
  let args = [resolve(__dirname, 'fixtures/client-child.mjs'), 'hold'];
  if (native) {
    const { createExamPeer } = await import(pathToFileURL(resolve(__dirname, 'fixtures/tcp-exam-peer.mjs')).href);
    peer = await createExamPeer({ holdAnswers: true });
    config.server_port = peer.port;
    const configPath = resolve(directory, 'client.json');
    writeFileSync(configPath, JSON.stringify(config));
    executable = resolve(__dirname, '../../../build/dev/bin/exam-client');
    args = ['--config', configPath];
  }
  const html = resolve(__dirname, '../out/renderer/index.html');
  const options = { show: false, webPreferences: { preload: resolve(__dirname, '../out/preload/index.cjs'),
    contextIsolation: true, sandbox: true, nodeIntegration: false } };
  window = new BrowserWindow(options);
  const url = pathToFileURL(html).href;
  let changes = 0;
  bridge = new ClientBridge({ executable, args, config,
    onChanged: (kind) => {
      changes++;
      if (!window.isDestroyed()) {
        let channel = CHANNELS.statusChanged;
        if (kind === 'pending') {
          channel = CHANNELS.pendingChanged;
        }
        window.webContents.send(channel);
      }
    },
  });
  bindDesktopIpc(ipcMain, bridge, () => ({ contents: window.webContents, url }));
  await window.loadFile(html);
  await waitFor(() => bridge.status.transport === 'CONNECTED');
  await waitFor(() => window.webContents.executeJavaScript(`document.querySelector('[role="status"]')?.textContent.includes('Đã kết nối máy chủ')`));
  const api = await window.webContents.executeJavaScript(`({ keys: Object.keys(window.desktop),
    node: typeof require, stage: window.desktop.stage, generic: typeof window.desktop.send })`);
  assert.equal(api.stage, 'bridge');
  assert.equal(api.node, 'undefined');
  assert.equal(api.generic, 'undefined');
  assert.equal(api.keys.includes('ipcRenderer'), false);
  await window.webContents.executeJavaScript(`window.desktop.login({username:'student_a',password:'fixture-password'})`);
  await window.webContents.executeJavaScript(`window.pendingChanges = 0;
    window.unsub = window.desktop.onPendingChanged(() => window.pendingChanges++);
    void window.desktop.saveAnswer({attempt_id:'1',position:1,selected_option:'B',expected_revision:0}); true`);
  await waitFor(() => bridge.getPendingOperations().items.some((item) => item.type === 'answer.save'));
  const before = await window.webContents.executeJavaScript('window.desktop.getPendingOperations()');
  const beforeAnswers = before.items.filter((item) => item.type === 'answer.save');
  assert.equal(beforeAnswers.length, 1);
  assert.equal(beforeAnswers[0].status, 'PENDING');
  await waitFor(() => changes > 0);
  assert.ok(await window.webContents.executeJavaScript('window.pendingChanges > 0'));
  assert.equal(await window.webContents.executeJavaScript('typeof window.unsub'), 'function');
  await window.webContents.executeJavaScript('window.unsub()');
  const pid = bridge.child.pid;
  await window.reload();
  await new Promise((done) => window.webContents.once('did-finish-load', done));
  const after = await window.webContents.executeJavaScript('window.desktop.getPendingOperations()');
  // Reload tạo state.get mới; chỉ đối chiếu thao tác lưu đáp án cần giữ nguyên.
  const afterAnswers = after.items.filter((item) => item.type === 'answer.save');
  assert.deepEqual(afterAnswers, beforeAnswers);
  assert.equal(bridge.child.pid, pid);
  if (native) {
    assert.equal(peer.connections, 1);
  }
  other = new BrowserWindow(options);
  await other.loadFile(html);
  assert.equal(await other.webContents.executeJavaScript(`window.desktop.getPendingOperations().then(() => false, () => true)`), true);
  assert.equal(await bridge.shutdown(), true);
  let childKind = 'child fixture';
  if (native) {
    childKind = 'binary C / one TCP';
  }
  console.log(`PASS Electron ${process.versions.electron} / Node ${process.versions.node}: renderer/preload/invoke, source guard, reload/pending, ${childKind}`);
  result = 0;
}).catch(() => {
  // Không in exception có thể mang body/credentials từ executeJavaScript.
  console.error('FAIL Electron bridge smoke');
}).finally(async () => {
  other?.destroy();
  window?.destroy();
  if (bridge) {
    await bridge.shutdown();
  }
  if (peer) {
    await peer.close();
  }
  // Giữ handler tới app.exit để invoke đã xếp hàng trước destroy vẫn bị source guard từ chối an toàn.
  rmSync(directory, { recursive: true, force: true });
  app.exit(result);
});
setTimeout(() => app.exit(1), 15000).unref();
