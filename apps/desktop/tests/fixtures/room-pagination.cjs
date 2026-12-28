/** @file Dựng danh sách phòng nhiều trang để kiểm cursor khi đi tới và quay lại. */

const assert = require('node:assert/strict');

/**
 * @brief Kiểm phân trang trên DB thử qua Electron → C/TCP → Node/SQLite thật.
 * @param context Hai client và helper UI của suite; chỉ host tạo/hủy phòng thử.
 * @note Lỗi đọc, phản hồi giữ lại và trang ngắn là fault fixture ghi rõ; không sửa DB trực tiếp.
 */
async function checkRoomPagination({ host, member, click, fill, waitFor, checkResponsive }) {
  const window = member.window;
  const reads = [];
  const ids = [];
  let failNext = false;
  let holdNext = false;
  let shortNext = false;
  let release = null;
  const request = member.bridge.request.bind(member.bridge);
  member.bridge.request = async (type, body) => {
    if (type !== 'room.list') {
      return request(type, body);
    }
    reads.push({ ...body });
    const reply = await request(type, body);
    assert.equal(reply.ok, true, 'underlying room.list succeeds on the real server');
    if (failNext) {
      failNext = false;
      return { ...reply, ok: false, body: null, effect: 'NONE',
        error: { code: 'BUSY', message: 'fixture', retry_after_ms: null, details: {} } };
    }
    if (holdNext) {
      holdNext = false;
      return new Promise((done) => {
        release = () => done(reply);
      });
    }
    if (shortNext) {
      shortNext = false;
      const items = reply.body.items.slice(0, 2);
      return { ...reply, body: { directory: { ...reply.body.directory, remaining_ms: reply.body.directory.remaining_ms.slice(0, 2) }, items, has_more: true, next_after: items.at(-1).room_id } };
    }
    return reply;
  };

  /**
   * @brief Đọc danh sách và thanh phân trang cuối bằng snapshot DOM độc lập.
   * @return ID phòng, thông tin nút/trang và trạng thái đọc hiện đang hiển thị.
   */
  async function snapshot() {
    return window.webContents.executeJavaScript(`(() => ({
      ids: [...document.querySelectorAll('.room-card')].map(x => x.dataset.room),
      bars: [...document.querySelectorAll('.room-pagination')].map(nav => ({
        text: nav.textContent,
        current: nav.querySelector('[aria-current=page]').textContent,
        previousDisabled: nav.querySelector('button:first-child').disabled,
        nextDisabled: nav.querySelector('button:last-child').disabled,
      })),
      loading: document.body.textContent.includes('Đang tải danh sách phòng'),
      error: Boolean(document.querySelector('.rooms-workspace [role=alert]')),
      filter: document.querySelector('#filters [aria-pressed=true]').dataset.filter,
      refreshCount: [...document.querySelectorAll('.room-toolbar-actions button')]
        .filter(button => button.getAttribute('aria-label') === 'Làm mới danh sách').length,
      paginationAfterGrid: document.querySelector('.room-grid').nextElementSibling?.classList.contains('room-pagination'),
    }))()`);
  }

  /**
   * @brief Chờ trang xác định rồi đối chiếu thứ tự ID và trạng thái nút và vị trí thanh phân trang.
   * @param number Số trang theo lượt duyệt cursor.
   * @param expectedIds Các ID theo đúng thứ tự giảm dần mong đợi.
   * @param hasMore Server còn trang kế tiếp hay không.
   */
  async function expectPage(number, expectedIds, hasMore) {
    await waitFor(async () => {
      const view = await snapshot();
      return !view.loading && !view.error && view.bars.length === 1 &&
        view.bars[0].current === `Trang ${number}` && view.ids.length === expectedIds.length &&
        view.ids.every((id, index) => id === expectedIds[index]);
    });
    const view = await snapshot();
    assert.equal(view.refreshCount, 1, 'one page refresh action when the list is available');
    assert.deepEqual(view.ids, expectedIds);
    assert.equal(view.bars.length, 1, 'one pagination control only');
    assert.equal(view.paginationAfterGrid, true, 'pagination immediately follows the room grid');
    for (const bar of view.bars) {
      assert.equal(bar.current, `Trang ${number}`);
      if (expectedIds.length) {
        const range = bar.text.match(/(\d+)–(\d+) trong/);
        assert.equal(Number(range[2]) - Number(range[1]) + 1, expectedIds.length);
      }
      assert.equal(bar.previousDisabled, number === 1);
      assert.equal(bar.nextDisabled, !hasMore);
    }
  }

  /**
   * @brief Tạo/hủy bằng API public để có phòng lịch sử mà không giữ nhiều activity cùng lúc.
   * @param cancel Hủy phòng sau khi tạo; false giữ phòng cuối ở trạng thái WAITING.
   */
  async function addRoom(cancel = true) {
    const created = await host.bridge.request('room.create', { name: `Phòng phân trang ${ids.length + 1}`,
      config: { topic_id: null, easy_count: 1, medium_count: 0, hard_count: 0, duration_seconds: 60 } });
    assert.equal(created.ok, true);
    ids.unshift(created.body.room_id);
    if (cancel) {
      assert.equal((await host.bridge.request('room.cancel', { room_id: created.body.room_id })).ok, true);
    }
  }

  try {
    await expectPage(1, [], false);
    for (let index = 0; index < 6; index++) {
      await addRoom();
    }
    await click(member, 'Làm mới danh sách');
    await expectPage(1, ids.slice(0, 6), false);
    assert.deepEqual(reads.at(-1), { state: null, after_id: null, limit: 6, directory: { query: '', open_only: false } });
    console.log('PASS pagination: 0/6 rooms, no invented next page when count equals limit.');

    await addRoom();
    await click(member, 'Làm mới danh sách');
    await expectPage(1, ids.slice(0, 6), true);
    await click(member, 'Trang tiếp', '.room-pagination:last-child');
    await expectPage(2, ids.slice(6), false);
    assert.equal(reads.at(-1).after_id, ids[5]);
    await click(member, 'Trang trước', '.room-pagination');
    await expectPage(1, ids.slice(0, 6), true);
    console.log('PASS pagination: 7 rooms, cursor next and refetched previous.');

    for (let index = 0; index < 5; index++) {
      await addRoom();
    }
    await addRoom(false);
    await click(member, 'Làm mới danh sách');
    await expectPage(1, ids.slice(0, 6), true);
    await checkResponsive(window, 'pagination-six-rooms', [
      '.room-pagination button:first-child', '.room-pagination button:last-child', '.room-card-body button',
    ]);
    const beforeDouble = reads.length;
    await window.webContents.executeJavaScript(`(() => {
      scrollTo(0, document.documentElement.scrollHeight);
      const button = document.querySelector('.room-pagination button:last-child');
      button.click();
      button.click();
    })()`);
    await expectPage(2, ids.slice(6, 12), true);
    assert.equal(reads.length, beforeDouble + 1, 'same-turn clicks must not skip a page or duplicate a read');
    // Hiệu ứng cuộn chạy sau khi React đã dựng đủ thẻ của trang mới.
    const readPosition = () => window.webContents.executeJavaScript(`({ y: scrollY,
      top: document.querySelector('.rooms-workspace').getBoundingClientRect().top,
      padding: parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop) || 0 })`);
    await waitFor(async () => {
      const { top, padding } = await readPosition();
      return Math.abs(top - padding) <= 1;
    });
    const position = await readPosition();
    assert.ok(position.y >= 0 && Math.abs(position.top - position.padding) <= 1,
      'navigation respects the shared scroll padding: ' + JSON.stringify(position));
    await click(member, 'Trang tiếp', '.room-pagination');
    await expectPage(3, ids.slice(12), false);
    await click(member, 'Trang trước', '.room-pagination:last-child');
    await expectPage(2, ids.slice(6, 12), true);
    await click(member, 'Làm mới danh sách');
    await expectPage(1, ids.slice(0, 6), true);
    assert.equal(reads.at(-1).after_id, null);
    console.log('PASS pagination: 13 rooms over three pages, bottom-only pagination, double click, scroll and refresh reset.');

    await click(member, 'Trang tiếp', '.room-pagination');
    await expectPage(2, ids.slice(6, 12), true);
    await member.window.webContents.executeJavaScript("document.querySelector('[data-filter=WAITING]').click()");
    await expectPage(1, ids.slice(0, 1), false);
    assert.deepEqual(reads.at(-1), { state: 'WAITING', after_id: null, limit: 6, directory: { query: '', open_only: false } });
    await member.window.webContents.executeJavaScript("document.querySelector('[data-filter=CANCELLED]').click()");
    await expectPage(1, ids.slice(1, 7), true);
    await click(member, 'Trang tiếp', '.room-pagination');
    await expectPage(2, ids.slice(7), false);
    await member.window.webContents.executeJavaScript("document.querySelector('[data-filter=RUNNING]').click()");
    await expectPage(1, [], false);
    await member.window.webContents.executeJavaScript("document.querySelector('[data-filter=ALL]').click()");
    await expectPage(1, ids.slice(0, 6), true);
    console.log('PASS pagination: server filters reset cursor history; full final and empty filtered pages.');

    failNext = true;
    await click(member, 'Trang tiếp', '.room-pagination');
    await waitFor(async () => (await snapshot()).error);
    let view = await snapshot();
    assert.equal(view.refreshCount, 0, 'failed list uses its existing retry instead of a second refresh action');
    await checkResponsive(window, 'room-list-error', ['.rooms-workspace [role=alert]', '.rooms-workspace .room-toolbar:has([role=alert]) button']);
    assert.deepEqual(view.ids, [], 'failed read must not label old cards as the new page');
    assert.equal(view.bars[0].nextDisabled, true);
    assert.equal(view.bars[0].previousDisabled, false);
    await click(member, 'Thử lại', '.rooms-workspace');
    await expectPage(2, ids.slice(6, 12), true);
    assert.equal(reads.at(-1).after_id, ids[5], 'retry keeps the failed page cursor');
    await click(member, 'Trang trước', '.room-pagination');
    await expectPage(1, ids.slice(0, 6), true);

    failNext = true;
    await click(member, 'Trang tiếp', '.room-pagination');
    await waitFor(async () => (await snapshot()).error);
    await click(member, 'Trang trước', '.room-pagination:last-child');
    await expectPage(1, ids.slice(0, 6), true);

    holdNext = true;
    await click(member, 'Trang tiếp', '.room-pagination');
    await waitFor(() => release !== null);
    view = await snapshot();
    assert.equal(view.loading, true);
    assert.deepEqual(view.ids, ids.slice(0, 6), 'keep the last confirmed cards visible while waiting');
    assert.equal(view.bars[0].current, 'Trang 1', 'keep the label of the displayed page until the reply arrives');
    assert.ok(view.bars.every(bar => bar.previousDisabled && bar.nextDisabled));
    await member.window.webContents.executeJavaScript("document.querySelector('[data-filter=WAITING]').click()");
    await expectPage(1, ids.slice(0, 1), false);
    release();
    release = null;
    // Một yêu cầu IPC sau reply cũ và hai frame React để kiểm callback đã cleanup.
    assert.equal((await member.bridge.request('state.get', {})).ok, true);
    await window.webContents.executeJavaScript('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))');
    await expectPage(1, ids.slice(0, 1), false);
    assert.equal((await snapshot()).filter, 'WAITING');
    console.log('PASS pagination fault fixtures: BUSY/retry retains cursor; late reply cannot overwrite a new filter.');

    shortNext = true;
    await member.window.webContents.executeJavaScript("document.querySelector('[data-filter=ALL]').click()");
    await expectPage(1, ids.slice(0, 2), true);
    await click(member, 'Trang tiếp', '.room-pagination');
    await expectPage(2, ids.slice(2, 8), true);
    assert.equal(reads.at(-1).after_id, ids[1], 'short page advances using the actual returned cursor');
    console.log('PASS pagination byte-budget fixture: a short page with has_more still enables next.');
    assert.ok(reads.every(body => body.limit === 6), 'all renderer list requests explicitly use six rooms');
  } finally {
    release?.();
    member.bridge.request = request;
  }
}

module.exports = { checkRoomPagination };
