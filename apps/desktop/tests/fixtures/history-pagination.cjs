/** @file Dựng nguồn kết quả nhiều trang để kiểm vị trí, nút chuyển trang và thao tác quay lại. */

const assert = require('node:assert/strict');

/**
 * @brief Kiểm phân trang lịch sử qua Electron/C/TCP/Node/SQLite trên DB tạm của suite.
 * @param context Client và helper UI sẵn có; tạo/chốt bài bằng API public, không sửa DB trực tiếp.
 * @note BUSY, giữ phản hồi và trang ngắn là fault fixture; kết quả gốc vẫn do server thật trả.
 */
async function checkHistoryPagination({ member, click, waitFor, checkResponsive }) {
  const window = member.window;
  const results = [];
  const reads = [];
  const request = member.bridge.request.bind(member.bridge);
  let failNext = false;
  let holdNext = false;
  let shortNext = false;
  let release = null;
  member.bridge.request = async (type, body) => {
    if (type !== 'history.list') {
      return request(type, body);
    }
    reads.push({ ...body });
    const reply = await request(type, body);
    assert.equal(reply.ok, true, 'real history.list must succeed before injecting a fault');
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
      return { ...reply, body: { items, has_more: true, next_after: items.at(-1).attempt_id } };
    }
    return reply;
  };

  /** @brief Tạo lượt đã công bố bằng API chuẩn; lưu điểm server để đối chiếu biểu đồ. */
  async function addResult() {
    const started = await request('practice.start', {
      config: { topic_id: null, easy_count: 1, medium_count: 0, hard_count: 0, duration_seconds: 60 },
    });
    assert.equal(started.ok, true);
    const id = started.body.attempt.attempt_id;
    if (results.length % 2 === 0) {
      const saved = await request('answer.save', { attempt_id: id, position: 1, selected_option: 'A', expected_revision: 0 });
      assert.equal(saved.ok, true);
    }
    assert.equal((await request('attempt.submit', { attempt_id: id })).ok, true);
    const reply = await request('result.get', { attempt_id: id });
    assert.equal(reply.ok, true);
    results.unshift(reply.body.result);
  }

  /**
   * @brief Đọc DOM độc lập để kiểm trang, hàng dữ liệu, biểu đồ và trạng thái nút.
   * @return Snapshot UI trong cửa sổ test ẩn.
   */
  async function snapshot() {
    return window.webContents.executeJavaScript(`(() => {
      const nav = document.querySelector('.history-pagination');
      return {
        ids: [...document.querySelectorAll('.history-list li button')].map(button => button.getAttribute('aria-label').replace('Xem kết quả #', '')),
        bars: [...document.querySelectorAll('.history-bars button b')].map(span => span.textContent),
        summary: document.querySelector('.havg span')?.textContent,
        current: nav?.querySelector('[aria-current=page]').textContent,
        previousDisabled: nav?.querySelector('button:first-child').disabled,
        nextDisabled: nav?.querySelector('button:last-child').disabled,
        loading: document.body.textContent.includes('Đang đọc lịch sử…'),
        error: Boolean(document.querySelector('.results-page > [role=alert]')),
        navCount: document.querySelectorAll('.history-pagination').length,
        refreshCount: [...document.querySelectorAll('.results-heading button')]
          .filter(button => button.textContent === 'Làm mới lịch sử').length,
      };
    })()`);
  }

  /**
   * @brief Đối chiếu thứ tự lượt giảm dần, điểm biểu đồ tăng dần và biên nút của trang đã tải.
   * @param number Trang mong đợi.
   * @param expected Các kết quả thật do API công bố.
   * @param hasMore Server còn trang sau hay không.
   */
  async function expectPage(number, expected, hasMore) {
    await waitFor(async () => {
      const view = await snapshot();
      return !view.loading && !view.error && view.current === `Trang ${number}` &&
        JSON.stringify(view.ids) === JSON.stringify(expected.map(result => result.attempt_id)) &&
        view.previousDisabled === (number === 1) && view.nextDisabled === !hasMore;
    });
    const view = await snapshot();
    assert.equal(view.refreshCount, 1, 'one history refresh action when the page is available');
    assert.equal(view.navCount, 1, 'one pagination control at the bottom');
    assert.deepEqual(view.ids, expected.map(result => result.attempt_id));
    const decimals = new Intl.NumberFormat('vi-VN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    assert.deepEqual(view.bars, [...expected].reverse().map(result => decimals.format(Number(result.score.score_text))));
    if (expected.length > 0) {
      assert.ok(view.summary.includes(`${expected.length} lượt trên trang này`));
    }
    assert.equal(view.previousDisabled, number === 1, 'previous state: ' + JSON.stringify({number, view}));
    assert.equal(view.nextDisabled, !hasMore, 'next state: ' + JSON.stringify({number, hasMore, view}));
  }

  try {
    await click(member, 'Lịch sử cá nhân');
    await expectPage(1, [], false);
    for (let index = 0; index < 6; index++) {
      await addResult();
    }
    await click(member, 'Làm mới lịch sử');
    await expectPage(1, results.slice(0, 6), false);
    assert.deepEqual(reads.at(-1), { after_id: null, limit: 6 });
    await addResult();
    await click(member, 'Làm mới lịch sử');
    await expectPage(1, results.slice(0, 6), true);
    await click(member, 'Trang tiếp', '.history-pagination');
    await expectPage(2, results.slice(6), false);
    assert.equal(reads.at(-1).after_id, results[5].attempt_id);
    console.log('PASS history pagination: 0/6/7 results, server cursor and chart limited to the current page.');

    for (let index = 0; index < 6; index++) {
      await addResult();
    }
    await click(member, 'Làm mới lịch sử');
    await expectPage(1, results.slice(0, 6), true);
    await checkResponsive(window, 'history-pagination', ['.history-list', '.history-pagination button:first-child', '.history-pagination button:last-child']);
    const before = reads.length;
    await window.webContents.executeJavaScript(`(() => {
      scrollTo(0, document.documentElement.scrollHeight);
      const button = document.querySelector('.history-pagination button:last-child');
      button.click();
      button.click();
    })()`);
    await expectPage(2, results.slice(6, 12), true);
    assert.equal(reads.length, before + 1, 'double click must not skip a cursor or duplicate a read');
    const top = await window.webContents.executeJavaScript(`({ top: document.querySelector('#published').getBoundingClientRect().top,
      padding: parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop) || 0 })`);
    assert.ok(Math.abs(top.top - top.padding) <= 1, 'new page scrolls to its heading ' + JSON.stringify(top));
    const selected = results[7];
    // Electron ẩn không bảo đảm phát focusin khi cửa sổ không active ở macOS.
    // Phát sự kiện DOM để kiểm liên kết biểu đồ/dòng, không đưa cửa sổ ra trước.
    await window.webContents.executeJavaScript(`document.querySelector('.history-bars button')
      .dispatchEvent(new FocusEvent('focusin', { bubbles: true }))`);
    await waitFor(() => window.webContents.executeJavaScript(`document.querySelectorAll('.history-list .linked').length === 1`));
    await click(member, 'Xem kết quả #' + selected.attempt_id, '.history-list');
    await waitFor(() => window.webContents.executeJavaScript('document.querySelector("[data-testid=personal-score]") !== null'));
    await click(member, 'Lịch sử cá nhân', '.results-page:has([data-testid=personal-score]) .breadcrumbs');
    await expectPage(2, results.slice(6, 12), true);
    await waitFor(() => window.webContents.executeJavaScript(`document.activeElement.id === 'history-${selected.attempt_id}'`));
    await click(member, 'Trang tiếp', '.history-pagination');
    await expectPage(3, results.slice(12), false);
    await click(member, 'Trang trước', '.history-pagination');
    await expectPage(2, results.slice(6, 12), true);
    await click(member, 'Làm mới lịch sử');
    await expectPage(1, results.slice(0, 6), true);
    console.log('PASS history pagination: three pages, double click, scroll, detail/back keeps page 2, refresh returns to page 1.');

    failNext = true;
    await click(member, 'Trang tiếp', '.history-pagination');
    await waitFor(async () => (await snapshot()).error);
    let view = await snapshot();
    assert.equal(view.refreshCount, 0, 'failed history uses retry with its cursor instead of a reset action');
    await checkResponsive(window, 'history-page-error', ['.results-page > [role=alert] button']);
    assert.deepEqual(view.ids, [], 'failed page must not display old results under a new page number');
    assert.deepEqual(view.bars, [], 'failed page must not keep the old chart');
    assert.equal(view.previousDisabled, false);
    assert.equal(view.nextDisabled, true);
    await click(member, 'Thử lại lịch sử');
    await expectPage(2, results.slice(6, 12), true);
    assert.equal(reads.at(-1).after_id, results[5].attempt_id);
    await click(member, 'Trang trước', '.history-pagination');
    await expectPage(1, results.slice(0, 6), true);

    holdNext = true;
    await click(member, 'Trang tiếp', '.history-pagination');
    await waitFor(() => release !== null);
    view = await snapshot();
    assert.ok(view.loading && view.previousDisabled && view.nextDisabled);
    await click(member, 'Phòng thi', '.breadcrumbs');
    await waitFor(() => window.webContents.executeJavaScript('document.querySelector("#examdesk[data-screen=directory] #filters") !== null'));
    await click(member, 'Lịch sử cá nhân', '.account-navigation');
    await expectPage(1, results.slice(0, 6), true);
    release();
    release = null;
    await request('state.get', {});
    await window.webContents.executeJavaScript('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))');
    await expectPage(1, results.slice(0, 6), true);
    console.log('PASS history pagination faults: BUSY/retry keeps cursor, locked loading controls and late reply after leaving cannot overwrite a new view.');

    shortNext = true;
    await click(member, 'Làm mới lịch sử');
    await expectPage(1, results.slice(0, 2), true);
    await click(member, 'Trang tiếp', '.history-pagination');
    await expectPage(2, results.slice(2, 8), true);
    assert.equal(reads.at(-1).after_id, results[1].attempt_id, 'short page uses the returned cursor');
    assert.ok(reads.every(body => body.limit === 6));
    console.log('PASS history pagination short-page fixture: has_more enables next regardless of row count.');
  } finally {
    release?.();
    member.bridge.request = request;
  }
}

module.exports = { checkHistoryPagination };
