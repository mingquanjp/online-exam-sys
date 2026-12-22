const assert = require('node:assert/strict');

/**
 * @brief Kiểm kết quả thật bảy câu, rồi fixture đọc 7/30/100 câu để đo layout và lỗi phân trang.
 * @param context Client/helper UI thuộc suite, chỉ dùng DB thử do suite tạo và tự dọn.
 * @note Bộ dài và fault chỉ thay phản hồi đọc ở bridge test; không sửa server, DB hay API sản phẩm.
 */
async function checkPersonalResults({ member, click, fill, waitFor, checkResponsive }) {
  const window = member.window;
  const request = member.bridge.request.bind(member.bridge);
  const started = await request('practice.start', {
    config: { topic_id: null, easy_count: 4, medium_count: 3, hard_count: 0, duration_seconds: 60 },
  });
  assert.equal(started.ok, true);
  const id = started.body.attempt.attempt_id;
  for (const position of [1, 2]) {
    const saved = await request('answer.save', { attempt_id: id, position, selected_option: 'B', expected_revision: 0 });
    assert.equal(saved.ok, true);
  }
  assert.equal((await request('attempt.submit', { attempt_id: id })).ok, true);
  const published = await request('result.get', { attempt_id: id });
  assert.equal(published.ok, true);
  const sourceQuestions = [];
  const sourceGraded = [];
  let after = 0;
  do {
    const reply = await request('attempt.items', { attempt_id: id, after_position: after });
    assert.equal(reply.ok, true);
    sourceQuestions.push(...reply.body.items);
    const graded = await request('result.items', { attempt_id: id, after_position: after, limit: reply.body.items.length });
    assert.equal(graded.ok, true);
    sourceGraded.push(...graded.body.items);
    after = reply.body.next_after_position;
  } while (after !== null);
  assert.equal(sourceQuestions.length, 7);

  let fixture = null;
  let shortPages = false;
  let fault = null;
  let release = null;
  const reads = [];
  member.bridge.request = async (type, body) => {
    if (!['attempt.items', 'result.items'].includes(type) || body.attempt_id !== id) {
      if (fixture && type === 'result.get' && body.attempt_id === id) {
        return { ...published, body: { result: fixture.result } };
      }
      return request(type, body);
    }
    reads.push({ type, ...body });
    if (fixture === null) {
      return request(type, body);
    }
    const limit = body.limit ?? 5;
    let count = limit;
    if (shortPages && type === 'attempt.items') {
      count = Math.min(2, limit);
    }
    let items = fixture.questions;
    if (type === 'result.items') {
      items = fixture.graded;
    }
    items = items.slice(body.after_position, body.after_position + count);
    const more = body.after_position + items.length < fixture.questions.length;
    let cursor = null;
    if (more) {
      cursor = body.after_position + items.length;
    }
    let reply = { ...published, type, body: { attempt_id: id, items, has_more: more, next_after_position: cursor } };
    if (type === 'result.items' && (fault === 'failure' || (fault === 'partial' && body.after_position === 2))) {
      fault = null;
      return { ...reply, ok: false, effect: 'NONE', body: null,
        error: { code: 'BUSY', message: 'fixture', retry_after_ms: null, details: {} } };
    }
    if (fault === 'mismatch' && type === 'result.items') {
      fault = null;
      reply.body = { ...reply.body, items: items.map(item => ({ ...item, position: item.position + 1 })) };
    }
    if (fault === 'empty' && type === 'attempt.items') {
      fault = null;
      reply.body = { ...reply.body, items: [] };
    }
    if (fault === 'hold' && type === 'attempt.items') {
      fault = null;
      return new Promise((done) => {
        release = () => {
          release = null;
          done(reply);
        };
      });
    }
    return reply;
  };

  /** @brief Đọc DOM độc lập sau thao tác; không suy đạt từ lời gọi API thành công. @return Snapshot phần xem lại. */
  async function snapshot() {
    return window.webContents.executeJavaScript(`(() => {
      const section = document.querySelector('.result-details');
      return {
        ready: section?.getAttribute('aria-busy') === 'false' && !section.querySelector('[role=alert]'),
        positions: [...document.querySelectorAll('.result-detail-item')].map(row => Number(row.id.replace('result-question-', ''))),
        current: section?.querySelector('.result-pagination [aria-current=page]')?.textContent,
        jump: section?.querySelector('select')?.value,
        error: Boolean(section?.querySelector('[role=alert]')),
        focus: document.activeElement.id,
        focusVisible: document.activeElement.getBoundingClientRect().top >= 0 &&
          document.activeElement.getBoundingClientRect().top < innerHeight,
        states: [...document.querySelectorAll('.result-question-status')].map(item => item.textContent),
        labels: [...document.querySelectorAll('.result-option-status')].map(item => ({text:item.textContent, height:item.getBoundingClientRect().height})),
        summary: document.querySelector('[data-testid=personal-score]')?.textContent,
        previous: section?.querySelector('.result-pagination button:first-child')?.disabled,
        next: section?.querySelector('.result-pagination button:last-child')?.disabled,
      };
    })()`);
  }

  /** @brief Đợi trang hoàn chỉnh rồi đối chiếu dải câu, không chấp nhận trang cũ dưới nhãn mới. @param page Trang. @param total Tổng câu. */
  async function expectPage(page, total) {
    const start = (page - 1) * 5;
    const positions = Array.from({ length: Math.min(5, total - start) }, (_, index) => start + index + 1);
    await waitFor(async () => {
      const view = await snapshot();
      return view.ready && view.current === String(page) && view.positions.join() === positions.join();
    });
    const view = await snapshot();
    assert.equal(view.previous, page === 1);
    assert.equal(view.next, page === Math.ceil(total / 5));
    assert.ok(view.labels.every(label => label.height > 1), 'answer labels must be visible');
  }

  /** @brief Mở cùng kết quả từ lịch sử để remount scope chi tiết, giữ đường dẫn thật của app. */
  async function openResult() {
    await waitFor(() => window.webContents.executeJavaScript('document.querySelector(".history-list button") !== null'));
    await click(member, 'Xem kết quả #' + id, '.history-list');
    await waitFor(async () => Boolean((await snapshot()).summary));
    await click(member, 'Xem lại từng câu', '.results-review');
  }

  /** @brief Dựng bộ câu dài giả từ schema câu công khai, không đọc bank hoặc DB thật. @param total Tổng câu giả. */
  function setFixture(total) {
    const questions = [];
    const graded = [];
    const choices = ['A', 'B', 'C', 'D'];
    for (let index = 0; index < total; index++) {
      const position = index + 1;
      const question = { ...sourceQuestions[index % 7], position };
      const original = sourceGraded[index % 7];
      let correctOption = original.correct_option ?? original.selected_option;
      if (index % 5 === 2) {
        question.prompt = 'Một chương trình cần xử lý danh sách nhưng phải giữ nguyên dữ liệu ban đầu để đối chiếu ở bước sau. '.repeat(5) + '\nvalues = [1, 2, 3, 4]\nresult = [value * 2 for value in values if value % 2 == 0]\nGiá trị của result là gì?';
        question.options = { A: '[2, 4]', B: '[1, 2, 3, 4]', C: '[4, 8]', D: 'Chương trình phát sinh lỗi.' };
        correctOption = 'C';
      }
      if (index % 5 === 4) {
        question.prompt = 'Phương án nào giúp giữ nguyên danh sách đầu vào khi cần đối chiếu dữ liệu qua nhiều bước xử lý?';
        question.options = { A: 'Luôn sửa trực tiếp danh sách đầu vào.',
          B: 'Tạo danh sách mới từ dữ liệu đầu vào và giữ lại bản gốc để đối chiếu. ' + 'Mỗi bước xử lý sử dụng kết quả mới mà không ghi đè dữ liệu nguồn. '.repeat(3),
          C: 'Xóa danh sách đầu vào sau bước xử lý đầu tiên.', D: 'Dùng cùng một tham chiếu và sửa danh sách thông qua tham chiếu đó.' };
        correctOption = 'B';
      }
      questions.push(question);
      const detail = { position, selected_option: correctOption, is_correct: true };
      if (index % 3 === 1) {
        detail.is_correct = false;
        detail.selected_option = choices.find(choice => choice !== correctOption);
        detail.correct_option = correctOption;
      } else if (index % 3 === 2) {
        detail.is_correct = false;
        detail.selected_option = null;
        detail.correct_option = correctOption;
      }
      graded.push(detail);
    }
    const correct = graded.filter(item => item.is_correct).length;
    fixture = { questions, graded, result: { ...published.body.result,
      score: { correct_count: correct, total_count: total, score_text: (correct / total * 10).toFixed(2) } } };
  }

  try {
    await click(member, 'Lịch sử cá nhân', '.account-navigation');
    await openResult();
    await expectPage(1, 7);
    await click(member, 'Trang tiếp', '.result-pagination');
    await expectPage(2, 7);
    assert.equal((await snapshot()).focus, 'result-detail-title');
    assert.equal((await snapshot()).summary.trim(), published.body.result.score.score_text.replace('.', ',') + ' / 10');
    await click(member, 'Lịch sử cá nhân', '.results-page:has([data-testid=personal-score]) .breadcrumbs');
    console.log('PASS personal results: seven real published questions, server score, previous/next and review focus.');

    for (const total of [7, 30, 100]) {
      setFixture(total);
      await openResult();
      await expectPage(1, total);
      const view = await snapshot();
      assert.deepEqual(view.states.slice(0, 3), ['✓ Đúng', '✕ Sai', '— Bỏ trống']);
      assert.ok(view.labels.some(label => label.text.includes('Bạn chọn · Sai')));
      assert.ok(view.labels.some(label => label.text.includes('Đáp án đúng')));
      await checkResponsive(window, 'personal-results-' + total, ['.results-summary', '#result-detail-title', '.result-jump select', '.result-pagination button:last-child']);
      await fill(member, { result_question: total });
      await expectPage(Math.ceil(total / 5), total);
      assert.equal((await snapshot()).focus, 'result-question-' + total);
      assert.equal((await snapshot()).focusVisible, true);
      assert.equal((await snapshot()).jump, String(total));
      await click(member, 'Trang 1', '.result-pagination');
      await expectPage(1, total);
      // Cùng trang vẫn nhảy được đến đúng câu, không đọc lại mạng.
      const beforeJump = reads.length;
      await fill(member, { result_question: 3 });
      assert.equal((await snapshot()).focus, 'result-question-3');
      assert.equal((await snapshot()).focusVisible, true);
      assert.equal((await snapshot()).jump, '3');
      assert.equal(reads.length, beforeJump);
      const seen = [];
      for (let page = 1; page <= Math.ceil(total / 5); page++) {
        await expectPage(page, total);
        seen.push(...(await snapshot()).positions);
        if (page < Math.ceil(total / 5)) {
          await click(member, 'Trang tiếp', '.result-pagination');
        }
      }
      assert.deepEqual(seen, Array.from({ length: total }, (_, index) => index + 1));
      await click(member, 'Lịch sử cá nhân', '.results-page:has([data-testid=personal-score]) .breadcrumbs');
    }
    console.log('PASS personal results fixtures: 7/30/100, every position once, direct jumps, long content and visible right/wrong/blank labels at five window sizes.');

    setFixture(1);
    await openResult();
    await waitFor(async () => (await snapshot()).ready);
    assert.deepEqual((await snapshot()).positions, [1]);
    assert.equal(await window.webContents.executeJavaScript('document.querySelector(".result-pagination")'), null);
    await click(member, 'Lịch sử cá nhân', '.results-page:has([data-testid=personal-score]) .breadcrumbs');
    setFixture(7);
    shortPages = true;
    reads.length = 0;
    await openResult();
    await expectPage(1, 7);
    assert.deepEqual(reads.filter(row => row.type === 'attempt.items').map(row => [row.after_position, row.limit]), [[0, 5], [2, 3], [4, 1]]);
    assert.deepEqual(reads.filter(row => row.type === 'result.items').map(row => [row.after_position, row.limit]), [[0, 2], [2, 2], [4, 1]]);
    shortPages = false;
    for (const failure of ['failure', 'mismatch', 'empty']) {
      fault = failure;
      await click(member, 'Trang tiếp', '.result-pagination');
      await waitFor(async () => (await snapshot()).error);
      assert.deepEqual((await snapshot()).positions, []);
      await click(member, 'Thử lại chi tiết', '.result-details');
      await expectPage(2, 7);
      await click(member, 'Trang trước', '.result-pagination');
      await expectPage(1, 7);
    }
    shortPages = true;
    await click(member, 'Trang tiếp', '.result-pagination');
    await expectPage(2, 7);
    fault = 'partial';
    await click(member, 'Trang trước', '.result-pagination');
    await waitFor(async () => (await snapshot()).error);
    assert.deepEqual((await snapshot()).positions, [], 'a later chunk failure must not expose an incomplete logical page');
    await click(member, 'Thử lại chi tiết', '.result-details');
    await expectPage(1, 7);
    shortPages = false;
    fault = 'hold';
    await click(member, 'Trang tiếp', '.result-pagination');
    await waitFor(() => release !== null);
    const held = await window.webContents.executeJavaScript(`({rows:document.querySelectorAll('.result-detail-item').length, disabled:[...document.querySelectorAll('.result-pagination button,.result-details select')].every(button=>button.disabled)})`);
    assert.equal(held.rows, 0);
    assert.equal(held.disabled, true);
    await click(member, 'Lịch sử cá nhân', '.results-page:has([data-testid=personal-score]) .breadcrumbs');
    const beforeRelease = reads.length;
    release();
    // Đọc độc lập ở lượt event sau khi phản hồi cũ đã có cơ hội về renderer.
    await new Promise(done => setTimeout(done, 100));
    assert.equal(await window.webContents.executeJavaScript('document.querySelector(".result-details")'), null);
    assert.equal(reads.length, beforeRelease, 'unmounted review must not start the paired result request');
    console.log('PASS personal results faults: short transport pages, retry, mismatched/empty pages, no stale rows while loading and late reply ignored after leaving.');
  } finally {
    member.bridge.request = request;
  }
}

module.exports = { checkPersonalResults };
