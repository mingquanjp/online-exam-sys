const assert = require('node:assert/strict');

/**
 * @brief Kiểm kết quả thật bảy câu, rồi fixture đọc 7/30/100 câu để đo layout và lỗi phân trang.
 * @param context Client/helper UI thuộc suite, chỉ dùng DB thử do suite tạo và tự dọn.
 * @note Bộ dài và fault chỉ thay phản hồi đọc ở bridge test; không sửa server, DB hay API sản phẩm.
 */
async function checkPersonalResults({ member, click, waitFor, checkResponsive }) {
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
    if (shortPages) {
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
    if (fault === 'cursor' && type === 'result.items') {
      fault = null;
      reply.body = { ...reply.body, next_after_position: 999 };
    }
    if (fault === 'attempt' && type === 'attempt.items') {
      fault = null;
      reply.body = { ...reply.body, attempt_id: '999999' };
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

  const js = expression => window.webContents.executeJavaScript(expression);
  async function expectQuestion(position, total) {
    await waitFor(() => js(`document.querySelector('.result-detail-item')?.id === 'result-question-${position}'`));
    assert.equal(await js('document.querySelectorAll(".tiles12 button").length'), total);
    assert.equal(await js('document.querySelector(".tiles12 [aria-current=step]").textContent'), String(position));
    assert.equal(await js('document.querySelector(".qnav button:first-child").disabled'), position === 1);
    assert.equal(await js('document.querySelector(".qnav button:last-child").disabled'), position === total);
    assert.equal(await js('document.querySelectorAll(".result-detail-item").length'), 1);
  }
  async function openResult() {
    await waitFor(() => js('document.querySelector(".history-list button") !== null'));
    await click(member, 'Xem kết quả #' + id, '.history-list');
  }
  const back = () => click(member, 'Lịch sử cá nhân', '.results-page .breadcrumbs');
  const jump = position => js(`document.querySelector('.tiles12 button:nth-child(${position})').click()`);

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
    await expectQuestion(1, 7);
    await click(member, 'Câu tiếp', '.qnav');
    await expectQuestion(2, 7);
    assert.equal(await js('document.activeElement.classList.contains("rtask")'), true);
    await js(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))`);
    await expectQuestion(3, 7);
    await js(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))`);
    await expectQuestion(2, 7);
    await js(`document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))`);
    await expectQuestion(2, 7);
    assert.equal(await js('document.querySelector("[data-testid=personal-score]").textContent.trim()'),
      published.body.result.score.score_text.replace('.', ',') + ' / 10');
    await back();
    console.log('PASS personal results: server score and keyboard focus.');
    for (const total of [7, 30, 100]) {
      setFixture(total);
      await openResult();
      await expectQuestion(1, total);
      assert.equal(await js('document.querySelector(".result-question-status").textContent'), 'Đúng');
      const beforeJump = reads.length;
      await click(member, 'Xem câu sai tiếp theo', '.rmap');
      await expectQuestion(2, total);
      assert.equal(await js('document.querySelector(".result-question-status").textContent'), 'Sai');
      assert.deepEqual(await js('[...document.querySelectorAll(".result-option-status")].map(el => el.textContent).sort()'),
        ['Bạn chọn · Sai', 'Đáp án đúng'].sort());
      await jump(3);
      await expectQuestion(3, total);
      assert.equal(await js('document.querySelector(".result-question-status").textContent'), 'Bỏ trống');
      assert.equal(reads.length, beforeJump);
      await checkResponsive(window, 'personal-results-' + total, ['.results-summary', '#result-detail-title', '.qnav button:last-child']);
      await jump(total);
      await expectQuestion(total, total);
      assert.equal(await js('document.activeElement.classList.contains("rtask")'), true);
      for (let pos = 1; pos <= total; pos++) {
        await jump(pos);
        await expectQuestion(pos, total);
        assert.equal(await js('document.querySelector("#result-detail-title").textContent'), fixture.questions[pos - 1].prompt);
      }
      assert.ok(reads.every(read => read.limit >= 1 && read.limit <= 5));
      await back();
    }
    console.log('PASS V13: all positions, states, long prompts, 7/30/100 questions and bounded requests.');
    for (const wrongCount of [0, 1]) {
      setFixture(7);
      fixture.graded = fixture.graded.map((row, index) => {
        const correct = row.correct_option ?? row.selected_option;
        if (wrongCount === 1 && index === 1) {
          return { position: row.position, is_correct: false, correct_option: correct,
            selected_option: ['A', 'B', 'C', 'D'].find(choice => choice !== correct) };
        }
        return { position: row.position, selected_option: correct, is_correct: true };
      });
      fixture.result.score = { correct_count: 7 - wrongCount, total_count: 7,
        score_text: ((7 - wrongCount) / 7 * 10).toFixed(2) };
      await openResult();
      await expectQuestion(1, 7);
      assert.equal(await js('document.querySelectorAll(".rmap .sendArea button").length'), wrongCount);
      if (wrongCount === 1) {
        await click(member, 'Xem câu sai tiếp theo', '.rmap');
        await expectQuestion(2, 7);
        assert.equal(await js('document.querySelectorAll(".rmap .sendArea button").length'), 0,
          'the only wrong question must not offer a jump back to itself');
        await jump(1);
        await expectQuestion(1, 7);
        assert.equal(await js('document.querySelectorAll(".rmap .sendArea button").length'), 1);
      }
      await back();
    }
    console.log('PASS wrong-question shortcut: no wrong answers, one wrong answer and no self-loop');
    setFixture(7);
    shortPages = true;
    for (const failure of ['failure', 'mismatch', 'empty', 'partial', 'cursor', 'attempt']) {
      fault = failure;
      await openResult();
      await waitFor(() => js('Boolean(document.querySelector(".result-details [role=alert]"))'));
      assert.equal(await js('document.querySelectorAll(".result-detail-item").length'), 0);
      await click(member, 'Thử lại chi tiết', '.result-details');
      await expectQuestion(1, 7);
      await jump(7);
      await expectQuestion(7, 7);
      await back();
    }
    await openResult();
    await expectQuestion(1, 7);
    fault = 'hold';
    await jump(7);
    await waitFor(() => release !== null);
    assert.equal(await js('document.querySelectorAll(".result-detail-item").length'), 0);
    await back();
    await waitFor(() => js('Boolean(document.querySelector(".history-list"))'));
    const beforeRelease = reads.length;
    release();
    await new Promise(done => setTimeout(done, 100));
    assert.equal(await js('document.querySelector(".result-details")'), null);
    assert.equal(reads.length, beforeRelease);
    console.log('PASS V13: short pages, invalid cursors, retry, stale responses.');
  } finally {
    member.bridge.request = request;
  }
}
module.exports = { checkPersonalResults };
