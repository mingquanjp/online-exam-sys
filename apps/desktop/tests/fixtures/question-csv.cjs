/** @file Kiểm CSV qua Electron/preload/bridge và server thật, chỉ dùng DB tạm của suite. */
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { checkResponsive } = require('./responsive.cjs');

/**
 * @brief Nhập file mẫu qua file input thật, kiểm lỗi, byte, tiến độ và receipt mất ACK.
 * @param context Cửa sổ/relay/bridge thuộc suite; DB chỉ đọc độc lập để đối chiếu commit.
 */
async function checkCsvImport({ window, bridge, relay, clickBank, select, fill, has, waitFor, node, dbPath }) {
  const header = 'Nội dung,A,B,C,D,Đáp án đúng,Độ khó\r\n';
  /** @brief Dựng CSV tổng hợp có dấu phẩy, ngoặc kép và xuống dòng trong ô. */
  function source(count, prefix = 'CSV') {
    const rows = [];
    for (let index = 0; index < count; index++) {
      const question = prefix + ' câu ' + (index + 1) + ' ' + 'nội dung dài '.repeat(index % 4 * 25);
      rows.push('"' + question + '","A, có dấu phẩy và ""ngoặc kép""\r\nxuống dòng",B,C,D,A,Dễ');
    }
    return '\uFEFF' + header + rows.join('\r\n');
  }
  /** @brief Chỉ đọc DB fixture bằng tiến trình Node riêng, không thay pragma hoặc ghi dữ liệu. */
  function readQuestions(topicId) {
    const result = spawnSync(node, ['--input-type=module', '-e', `
      import { DatabaseSync } from 'node:sqlite';
      const db = new DatabaseSync(process.argv[1], { readOnly: true });
      const rows = db.prepare('SELECT prompt, active, option_a FROM questions WHERE topic_id = ? ORDER BY id').all(process.argv[2]);
      console.log(JSON.stringify(rows)); db.close();`, dbPath, topicId], { encoding: 'utf8' });
    assert.equal(result.status, 0, 'read-only DB verification');
    return JSON.parse(result.stdout);
  }
  /** @brief Chọn File bằng DataTransfer, không gọi API ghi để giả thao tác UI. */
  async function upload(text, name = 'cau-hoi.csv', bytes = null) {
    await window.webContents.executeJavaScript(`(() => {
      const file = new File([${bytes ? `new Uint8Array(${JSON.stringify(bytes)})` : JSON.stringify(text)}], ${JSON.stringify(name)}, {type:'text/csv'});
      const data = new DataTransfer(); data.items.add(file);
      const input = document.querySelector('.csv-file-input');
      input.files = data.files; input.dispatchEvent(new Event('change', {bubbles:true}));
    })()`);
    if (name.endsWith('.csv')) {
      await clickBank('Kiểm tra tệp');
    }
    await waitFor(async () => !await has('Đang đọc và kiểm tra file…'));
  }
  /** @brief Tạo chủ đề fixture độc lập rồi mở màn CSV từ ngân hàng. */
  async function prepare(name) {
    const topic = await window.webContents.executeJavaScript(`window.desktop.createTopic({name:${JSON.stringify(name)}})`);
    assert.equal(topic.ok, true);
    await clickBank('Làm mới');
    await clickBank('Nhập CSV');
    await waitFor(() => window.webContents.executeJavaScript('!!document.querySelector("[name=csv_topic] option[value=\\"' + topic.body.topic_id + '\\"]")'));
    await select('csv_topic', topic.body.topic_id);
    return topic.body.topic_id;
  }

  const topicId = await prepare('CSV fixture');
  assert.equal(await window.webContents.executeJavaScript('document.querySelector("[name=csv_active]").checked'), true);
  let downloadName = null;
  window.webContents.session.once('will-download', (event, item) => {
    event.preventDefault();
    downloadName = item.getFilename();
  });
  await checkResponsive(window, 'csv-choose', ['.cdrop', '.csv-config select']);
  await clickBank('Tải file mẫu');
  await waitFor(() => downloadName !== null);
  assert.equal(downloadName, 'mau-cau-hoi.csv');
  await upload(header + 'Câu lỗi?,,B,C,D,E,Khác\r\n' + 'Câu đủ,A,B,C,D,A,Dễ');
  await waitFor(() => has('1 câu cần sửa'));
  assert.equal(readQuestions(topicId).length, 0);
  assert.equal(await window.webContents.executeJavaScript('[...document.querySelectorAll("button")].find(b=>b.textContent==="Nhập 2 câu hỏi").disabled'), true);
  await clickBank('Chỉ xem câu lỗi');
  assert.equal(await window.webContents.executeJavaScript('document.querySelectorAll(".csv-table details").length'), 1);
  await checkResponsive(window, 'csv-errors', ['.csv-table summary', '.csv-config select', '.csv-submit button']);
  for (const width of [760, 800, 840, 841]) {
    window.setContentSize(width, 768);
    const aligned = await window.webContents.executeJavaScript(`(async () => {
      await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
      const status = document.querySelector('.cquestion summary .cinline').getBoundingClientRect();
      const arrow = document.querySelector('.cquestion summary > svg').getBoundingClientRect();
      return status.width >= 70 && arrow.left >= status.right && Math.abs(arrow.top - status.top) < 10;
    })()`);
    assert.ok(aligned, 'Nhãn lỗi CSV cùng hàng với mũi tên tại ' + width);
  }
  window.setContentSize(1120, 760);
  await upload('', 'sai.csv' , [0xff, 0xfe, 0x61]);
  await waitFor(() => has('Không đọc được file UTF-8'));
  await upload(header, 'sai.xlsx');
  await waitFor(() => has('Chọn file .csv UTF-8'));
  await upload(source(101));
  await waitFor(() => has('100 câu'));
  assert.equal(readQuestions(topicId).length, 0);

  for (const count of [7, 30, 100]) {
    await upload(source(count));
    await waitFor(() => has(count + ' câu hợp lệ'));
    await checkResponsive(window, 'csv-preview-' + count, ['.csv-table summary', '.csv-config select', '.csv-submit button']);
  }
  await clickBank('Trang tiếp');
  await waitFor(() => has('Trang 2/20'));
  await window.webContents.executeJavaScript('document.querySelector(".csv-table summary").click()');
  assert.equal(await window.webContents.executeJavaScript('document.querySelector(".csv-table details").open'), true);
  await select('csv_active', 'false');
  await clickBank('Nhập 100 câu hỏi');
  await waitFor(() => has('Đã nhập thành công 100 câu hỏi'), 40000);
  const imported = readQuestions(topicId);
  assert.equal(imported.length, 100);
  assert.equal(imported.every((row) => row.active === 0), true, 'checkbox maps to existing active field');
  assert.equal(imported[0].option_a, 'A, có dấu phẩy và "ngoặc kép"\nxuống dòng');
  await checkResponsive(window, 'csv-done', ['.csv-progress button', '.csv-metrics']);
  await clickBank('Xem ngân hàng câu hỏi');

  const recoveryTopic = await prepare('CSV recovery');
  await upload(source(30, 'Recovery'));
  await waitFor(() => has('30 câu hợp lệ'));
  const requestBefore = bridge.request;
  let creates = 0;
  // Chỉ giữ ACK thứ 19; toàn bộ mutation vẫn chạy qua bridge/C/server/DB thật.
  bridge.request = function (type, ...args) {
    if (type === 'admin.question.create') {
      creates++;
      if (creates === 19) {
        relay.hold(type);
      }
    }
    return requestBefore.call(this, type, ...args);
  };
  await clickBank('Nhập 30 câu hỏi');
  await waitFor(() => relay.hasHeldReply);
  const original = bridge.getPendingOperations().items.find((item) => item.type === 'admin.question.create');
  assert.ok(original);
  assert.equal(readQuestions(recoveryTopic).length, 19, 'server committed before ACK is lost');
  relay.disconnect(true);
  await waitFor(() => bridge.status.transport === 'RECONNECTING');
  await waitFor(() => has('Đăng xuất trên máy này'));
  assert.equal(readQuestions(recoveryTopic).length, 19);
  relay.resume();
  await waitFor(() => bridge.status.auth === 'AUTHENTICATED');
  await waitFor(() => has('Kiểm tra biên nhận câu đang chờ'));
  await checkResponsive(window, 'csv-unknown', ['.csv-progress button', '.csv-metrics']);
  assert.equal(readQuestions(recoveryTopic).length, 19, 'reconnect does not replay import');
  assert.equal(bridge.getPendingOperations().items.find((item) => item.operation_id === original.operation_id).status, 'UNKNOWN');
  await clickBank('Kiểm tra biên nhận câu đang chờ');
  await waitFor(() => has('Tiếp tục nhập 11 câu'));
  await clickBank('Tiếp tục nhập 11 câu');
  await waitFor(() => has('Đã nhập thành công 30 câu hỏi'), 20000);
  const recovered = readQuestions(recoveryTopic);
  assert.equal(recovered.length, 30, 'receipt advances cursor once, no duplicate');
  assert.equal(new Set(recovered.map((row) => row.prompt)).size, 30);
  assert.equal(creates, 30, 'exactly one create per question despite lost ACK');
  bridge.request = requestBefore;
  assert.equal(recovered.every((row) => row.active === 1), true);
  await clickBank('Xem ngân hàng câu hỏi');
  const notSavedTopic = await prepare('CSV no receipt');
  await upload(source(7, 'Chưa lưu'));
  await waitFor(() => has('7 câu hợp lệ'));
  relay.dropRequest('admin.question.create');
  await clickBank('Nhập 7 câu hỏi');
  await waitFor(() => bridge.status.auth === 'AUTHENTICATED');
  await waitFor(() => has('Kiểm tra biên nhận câu đang chờ'));
  await clickBank('Kiểm tra biên nhận câu đang chờ');
  await waitFor(() => has('Chưa xác nhận được kết quả.'));
  assert.equal(readQuestions(notSavedTopic).length, 0);
  assert.equal(await has('Tiếp tục nhập 7 câu'), false, 'receipt not found cannot permit a new operation ID');
  assert.equal(bridge.getPendingOperations().items.filter((item) => item.type === 'admin.question.create').length, 1);
  // Chỉ chấp nhận thao tác từ sidebar thực, không gọi click() lên nút ẩn trong AccountShell.
  await checkResponsive(window, 'csv-no-receipt', ['#examdesk .side-action', '.csv-progress button']);
  const point = await window.webContents.executeJavaScript(`(() => {
    const button = document.querySelector('#examdesk .side-action');
    const rect = button.getBoundingClientRect();
    const x = Math.floor(rect.left + rect.width / 2);
    const y = Math.floor(rect.top + rect.height / 2);
    if (button.disabled || !rect.width || !rect.height || !button.contains(document.elementFromPoint(x, y))) {
      return null;
    }
    return { x, y };
  })()`);
  assert.ok(point, 'Đăng xuất trên sidebar phải nhận được thao tác chuột');
  for (const type of ['mouseDown', 'mouseUp']) {
    window.webContents.sendInputEvent({ type, ...point, button: 'left', clickCount: 1 });
  }
  await waitFor(() => window.webContents.executeJavaScript('document.querySelector("dialog")?.open === true'));
  assert.ok(await has('1 câu chưa xác nhận, 6 câu chưa gửi'));
  await clickBank('Ở lại');
  assert.equal(readQuestions(notSavedTopic).length, 0);
  assert.ok(await has('Kiểm tra biên nhận câu đang chờ'));
  for (const type of ['mouseDown', 'mouseUp']) {
    window.webContents.sendInputEvent({ type, ...point, button: 'left', clickCount: 1 });
  }
  await clickBank('Xác nhận đăng xuất');
  await waitFor(() => has('Máy chủ đã xác nhận thu hồi phiên'));
  await clickBank('Kết nối lại');
  await waitFor(() => has('Đã kết nối máy chủ'));
  await fill({ username: 'seed_user_01', password: 'fixture-student-pass' });
  await clickBank('Đăng nhập');
  await waitFor(() => window.webContents.executeJavaScript('document.querySelector("#examdesk[data-screen=directory] .toolbar") !== null'));
  assert.equal(await window.webContents.executeJavaScript('document.querySelector(".csv-import")'), null);
  const denied = await window.webContents.executeJavaScript(`window.desktop.previewQuestionCsv({text:${JSON.stringify(header)},topic_id:'1',active:true}).then(()=>false,()=>true)`);
  assert.equal(denied, true, 'USER cannot call local CSV preview after logout');
  console.log('PASS CSV: real Electron/C/Node/SQLite, 7/30/100 previews, 100 commits, UTF-8/errors/checkbox, lost ACK at 19/30 with exactly 30 commits, missing receipt blocks replay, logout/USER isolation; five responsive widths');
}
module.exports = { checkCsvImport };
