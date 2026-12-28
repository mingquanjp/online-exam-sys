/** @file Kiểm biểu hiện của renderer sau hủy phòng và việc quay lại danh sách. */

const assert = require('node:assert/strict');

/**
 * @brief Kiểm lời phản hồi hủy qua client/server thật trên DB thử của suite.
 * @param context Helper và cửa sổ thử sẵn có; không dùng DB/profile của người dùng.
 * @note Giữ phản hồi, UNKNOWN và lý do timeout/null là fault/presentation fixture.
 */
async function checkCancellationFeedback({ host, click, fill, waitFor, has, checkpoint, requests, checkResponsive, channels, setStep }) {
  setStep('cancel dialog names the room; keeping it sends no cancellation');
  await checkpoint(host, 'Chọn phòng bên dưới hoặc bắt đầu luyện tập.');
  await click(host, 'Tạo phòng');
  const cancelName = 'Phòng kiểm thông báo hủy với tên dài';
  await fill(host, { room_name: cancelName, count_0: 1, count_1: 0, count_2: 0 });
  await click(host, 'Tạo phòng', '.room-setup-actions');
  await checkpoint(host, 'Thời gian chờ còn lại');
  const cancelRoomId = (await host.bridge.request('state.get', {})).body.activity.room_id;
  const cancelsBefore = requests.filter((item) => item.type === 'room.cancel').length;
  await click(host, 'Hủy phòng');
  await checkpoint(host, `Hủy phòng “${cancelName}”?`);
  await checkResponsive(host.window, 'cancel-room-dialog', ['dialog[open] .secondary', 'dialog[open] .danger']);
  await click(host, 'Giữ phòng', 'dialog');
  assert.equal(requests.filter((item) => item.type === 'room.cancel').length, cancelsBefore);
  assert.equal((await host.bridge.request('room.get', { room_id: cancelRoomId })).body.room.state, 'WAITING');

  setStep('cancel stays pending until ACK; success expires but cancelled state remains');
  await click(host, 'Hủy phòng');
  host.holdCancel = true;
  await click(host, 'Hủy phòng', 'dialog');
  await waitFor(() => host.releaseCancel !== null);
  assert.deepEqual(await host.window.webContents.executeJavaScript('[...document.querySelectorAll("dialog button")].map(button => button.disabled)'), [true, true]);
  assert.equal(await host.window.webContents.executeJavaScript('document.querySelector(".room-feedback.success") !== null'), false);
  assert.equal((await host.bridge.request('room.get', { room_id: cancelRoomId })).body.room.state, 'WAITING');
  host.releaseCancel();
  await waitFor(() => host.releaseCancel !== null);
  await waitFor(() => host.window.webContents.executeJavaScript('document.querySelector(".room-cancelled button")?.disabled === true'));
  assert.equal(await host.window.webContents.executeJavaScript('document.querySelector(".breadcrumbs button")?.disabled'), true);
  assert.equal(await host.window.webContents.executeJavaScript('document.querySelector(".room-feedback.success") !== null'), false);
  host.releaseCancel();
  host.releaseCancel = null;
  await checkpoint(host, 'Đã hủy phòng.');
  await checkpoint(host, 'Chủ phòng đã hủy phòng này.');
  assert.equal(await host.window.webContents.executeJavaScript('document.querySelector(".room-feedback.success")?.getAttribute("role")'), 'status');
  assert.equal(await host.window.webContents.executeJavaScript('document.querySelector(".room-intro") !== null'), false);
  assert.equal(await has(host, 'HOST_CANCEL'), false);
  // Phản hồi tự ẩn sau 6 giây; trạng thái và lối đi tiếp phải còn qua mọi viewport.
  await checkResponsive(host.window, 'room-cancelled-success', ['.room-cancelled button']);
  await waitFor(async () => !await has(host, 'Đã hủy phòng.'));
  assert.equal(await has(host, 'Chủ phòng đã hủy phòng này.'), true);

  setStep('cancel reason presentation fixtures: timeout and missing reason');
  host.cancelReason = 'WAIT_TIMEOUT';
  await click(host, 'Làm mới phòng');
  await checkpoint(host, 'Phòng tự hủy vì đã hết 30 phút chờ.');
  assert.equal(await has(host, 'WAIT_TIMEOUT'), false);
  host.cancelReason = null;
  await click(host, 'Làm mới phòng');
  await waitFor(async () => !await has(host, 'Phòng tự hủy vì đã hết 30 phút chờ.'));
  assert.equal(await has(host, 'Không có bài làm hoặc điểm được tạo.'), true);
  host.cancelReason = undefined;
  await click(host, 'Làm mới phòng');
  await checkpoint(host, 'Chủ phòng đã hủy phòng này.');

  setStep('UNKNOWN cancellation remains a warning and sync never repeats it');
  await click(host, 'Về danh sách phòng', '.room-cancelled');
  await click(host, 'Tạo phòng');
  await fill(host, { room_name: 'Phòng hủy chưa xác nhận', count_0: 1, count_1: 0, count_2: 0 });
  await click(host, 'Tạo phòng', '.room-setup-actions');
  await checkpoint(host, 'Thời gian chờ còn lại');
  host.unknownCancel = true;
  await click(host, 'Hủy phòng');
  const beforeUnknownCancel = requests.filter((item) => item.type === 'room.cancel').length;
  await click(host, 'Hủy phòng', 'dialog');
  await checkpoint(host, 'Chưa xác nhận được việc hủy phòng.');
  assert.equal(await host.window.webContents.executeJavaScript('document.querySelector(".room-feedback.success") !== null'), false);
  await checkResponsive(host.window, 'room-cancel-unknown', ['.room-feedback.warning', '.room-heading > button']);
  await new Promise((done) => setTimeout(done, 6300));
  assert.equal(await has(host, 'Chưa xác nhận được việc hủy phòng.'), true);
  await click(host, 'Làm mới phòng');
  assert.equal(requests.filter((item) => item.type === 'room.cancel').length, beforeUnknownCancel + 1);
  host.pendingFixture = null;
  host.window.webContents.send(channels.pendingChanged);
  await waitFor(async () => !await has(host, 'Có thao tác phòng đang chờ hoặc chưa rõ kết quả.'));
  console.log('PASS cancellation UI: keep/pending/ACK, event before ACK keeps navigation locked, persistent cancelled state, direct directory and UNKNOWN without resend; timeout/null reasons are presentation fixtures.');
}

module.exports = { checkCancellationFeedback };
