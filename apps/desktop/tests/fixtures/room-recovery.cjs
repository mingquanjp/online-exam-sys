/** @file Mất ACK phòng thật qua relay; kiểm receipt, thao tác tiếp và không gửi lại mutation. */
const assert = require('node:assert/strict');

/**
 * @brief Kiểm bảy lệnh phòng qua Electron/C/TCP/Node/SQLite trên DB seed tạm.
 * @param context Cửa sổ ẩn, relay và helper từ suite phòng hiện có.
 * @note Relay giữ ACK sau commit rồi cắt TCP; lỗi đọc state là fixture UI riêng.
 */
async function checkRoomRecovery({ host, member, hostRelay, relay, roomWritesOnWire, click, fill, waitFor,
  has, checkpoint, checkResponsive, setStep }) {
  /**
   * @brief Gây mất đúng một ACK sau commit; đợi resume và giữ nguyên operation ID trong main.
   * @param client Cửa sổ phát lệnh.
   * @param tunnel Relay riêng của client đó.
   * @param type Lệnh cần giữ ACK.
   * @param action Thao tác qua UI thật.
   * @return Metadata UNKNOWN để so với số mutation thực gửi qua TCP.
   */
  async function loseAck(client, tunnel, type, action) {
    setStep(`lost ACK ${type}`);
    const count = roomWritesOnWire.filter((row) => row.type === type).length;
    tunnel.hold(type);
    await action();
    await waitFor(() => tunnel.hasHeldReply);
    tunnel.disconnect();
    await waitFor(() => client.bridge.getPendingOperations().items.some((item) => item.type === type && item.status === 'UNKNOWN'));
    await waitFor(() => client.bridge.status.auth === 'AUTHENTICATED' && client.bridge.status.transport === 'CONNECTED');
    const pending = client.bridge.getPendingOperations().items.find((item) => item.type === type && item.status === 'UNKNOWN');
    assert.equal(roomWritesOnWire.filter((row) => row.type === type).length, count + 1);
    return pending;
  }

  /**
   * @brief Người dùng yêu cầu đối soát, sau đó dùng lại UI; không chấp nhận việc chỉ hết thông báo.
   * @param client Cửa sổ đã reconnect.
   * @param pending Metadata của đúng thao tác đã mất ACK.
   */
  async function recover(client, pending) {
    setStep(`receipt ${pending.type}`);
    await click(client, 'Kiểm tra thao tác phòng');
    await waitFor(() => !client.bridge.getPendingOperations().items.some((item) => item.operation_id === pending.operation_id));
    await waitFor(async () => !await has(client, 'Có thao tác phòng đang chờ hoặc chưa rõ kết quả.'));
    assert.equal(roomWritesOnWire.filter((row) => row.operation_id === pending.operation_id).length, 1);
  }

  await click(host, 'Tạo phòng');
  await fill(host, { room_name: 'Phòng mất ACK', count_0: 1, count_1: 0, count_2: 0, duration_minutes: 15 });
  const created = await loseAck(host, hostRelay, 'room.create', () => click(host, 'Tạo phòng', '.room-setup-actions'));
  const reload = new Promise((done) => host.window.webContents.once('did-finish-load', done));
  host.window.webContents.reload();
  await reload;
  await checkpoint(host, 'Phòng mất ACK');
  const roomId = (await host.bridge.request('state.get', {})).body.activity.room_id;
  assert.ok(roomId);

  // Chưa có receipt không được gỡ UNKNOWN dù state đã cho thấy phòng được tạo.
  const request = host.bridge.request.bind(host.bridge);
  host.bridge.request = (type, body, scope) => {
    if (type === 'operation.get' && scope === 'room') {
      return Promise.resolve({ type, request_id: 'a'.repeat(32), operation_id: null, ok: true,
        effect: 'NONE', replayed: false, body: { found: false, receipt: null }, error: null });
    }
    return request(type, body, scope);
  };
  await click(host, 'Kiểm tra thao tác phòng');
  await checkpoint(host, 'Chưa tìm thấy biên nhận thao tác phòng.');
  assert.equal(host.bridge.getPendingOperations().items[0].operation_id, created.operation_id);
  await waitFor(() => host.window.webContents.executeJavaScript(`Array.from(document.querySelectorAll('button')).filter(x=>['Bắt đầu thi','Sửa cấu hình','Hủy phòng'].includes(x.textContent.trim())).every(x=>x.disabled)`));
  await checkResponsive(host.window, 'room-receipt-missing', ['.notice button']);
  host.bridge.request = request;

  // Receipt đã có nhưng state lỗi vẫn phải giữ khóa đồng bộ tới lần đọc thành công.
  host.rejectState = true;
  await click(host, 'Kiểm tra thao tác phòng');
  await checkpoint(host, 'Chưa đối soát hoặc đồng bộ được thao tác phòng.');
  assert.equal(host.bridge.getPendingOperations().items.some((item) => item.operation_id === created.operation_id), false);
  assert.equal(await has(host, 'Kiểm tra thao tác phòng'), true);
  host.rejectState = false;
  await recover(host, created);
  await click(host, 'Sửa cấu hình');
  await fill(host, { room_name: 'Phòng đã đồng bộ' });
  const configured = await loseAck(host, hostRelay, 'room.configure', () => click(host, 'Lưu cấu hình', '.room-setup-actions'));
  await recover(host, configured);
  await checkpoint(host, 'Phòng đã đồng bộ');
  const configVersion = (await host.bridge.request('room.get', { room_id: roomId })).body.room.config_version;
  assert.equal(configVersion, 2);

  await click(member, 'Làm mới danh sách');
  await checkpoint(member, 'Phòng đã đồng bộ');
  await click(member, 'Tham gia');
  const joined = await loseAck(member, relay, 'room.join', () => click(member, 'Tham gia phòng', '#modal'));
  await recover(member, joined);
  await checkpoint(member, 'Thành viên · 2/50');
  const left = await loseAck(member, relay, 'room.leave', async () => {
    await click(member, 'Rời phòng');
    await click(member, 'Rời phòng', 'dialog');
  });
  await recover(member, left);
  assert.equal((await member.bridge.request('state.get', {})).body.activity.kind, 'NONE');
  await click(member, 'Tham gia');
  await click(member, 'Tham gia phòng', '#modal');
  await checkpoint(member, 'Thành viên · 2/50');

  const started = await loseAck(host, hostRelay, 'room.start', async () => {
    await click(host, 'Bắt đầu thi');
    await click(host, 'Bắt đầu thi', 'dialog');
  });
  await checkpoint(host, 'Về phòng thi');
  await click(host, 'Về phòng thi');
  await recover(host, started);
  const running = (await host.bridge.request('room.get', { room_id: roomId })).body;
  assert.equal(running.room.state, 'RUNNING');
  assert.equal(running.room.config_version, configVersion);
  await click(host, 'Mở bài của tôi');
  await checkpoint(host, 'Về phòng thi');
  await click(host, 'Về phòng thi');
  const ended = await loseAck(host, hostRelay, 'room.end', async () => {
    await click(host, 'Kết thúc phòng cho mọi người');
    await click(host, 'Xác nhận', 'dialog');
  });
  // ENDED có thể tự mở kết quả; dùng refresh hiện có cũng đi qua đối soát phòng.
  await waitFor(() => host.window.webContents.executeJavaScript(`Array.from(document.querySelectorAll('button')).some(x=>['Kiểm tra thao tác phòng','Làm mới trạng thái','Làm mới phòng'].includes(x.textContent.trim()) && !x.disabled)`));
  if (await has(host, 'Kiểm tra thao tác phòng')) {
    await recover(host, ended);
  } else {
    await click(host, 'Làm mới trạng thái');
    await waitFor(() => !host.bridge.getPendingOperations().items.some((item) => item.operation_id === ended.operation_id));
  }
  const finished = (await host.bridge.request('room.get', { room_id: roomId })).body;
  assert.equal(finished.room.state, 'ENDED');
  assert.equal(finished.my_attempt_id, running.my_attempt_id);
  assert.equal((await host.bridge.request('state.get', {})).body.activity.kind, 'NONE');
  assert.equal(roomWritesOnWire.filter((row) => row.operation_id === ended.operation_id).length, 1);

  // Người còn lại tạo/hủy phòng mới; giữ quota auth sản phẩm, không nới giới hạn để test.
  await waitFor(() => member.bridge.request('state.get', {}).then((reply) => reply.body.activity.kind === 'NONE'));
  await click(member, 'Phòng thi', '.breadcrumbs');
  await click(member, 'Tạo phòng');
  await fill(member, { room_name: 'Phòng hủy mất ACK', count_0: 1, count_1: 0, count_2: 0 });
  await click(member, 'Tạo phòng', '.room-setup-actions');
  await checkpoint(member, 'Thời gian chờ còn lại');
  const cancelled = await loseAck(member, relay, 'room.cancel', async () => {
    await click(member, 'Hủy phòng');
    await click(member, 'Hủy phòng', 'dialog');
  });
  await recover(member, cancelled);
  assert.equal((await member.bridge.request('room.get', { room_id: cancelled.resource_id })).body.room.state, 'CANCELLED');
  assert.equal((await member.bridge.request('state.get', {})).body.activity.kind, 'NONE');
  await checkResponsive(member.window, 'room-receipt-recovered', ['.room-cancelled button']);
  await click(member, 'Phòng thi', '.breadcrumbs');
  await click(member, 'Tạo phòng');
  await checkpoint(member, 'Tạo phòng thi');
  console.log('PASS room receipt recovery: seven lost ACKs through real TCP; reload, missing receipt/state error, no duplicate mutation, same attempt and usable host/member controls; five responsive widths.');
}
module.exports = { checkRoomRecovery };
