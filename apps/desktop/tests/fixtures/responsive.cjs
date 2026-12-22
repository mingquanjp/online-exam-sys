const assert = require('node:assert/strict');
const { writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const sizes = [[760, 520, 1], [1024, 768, 2], [1366, 768, 3], [1440, 900, 3], [1920, 1080, 3]];

/**
 * @brief Đổi kích thước cửa sổ test thật, kiểm tràn ngang và khả năng tiếp cận nút.
 * @param window Cửa sổ Electron ẩn do suite sở hữu, không phải app người dùng.
 * @param name Tên checkpoint dùng cho ảnh tạm; dữ liệu trong ảnh chỉ là fixture.
 * @param selectors Các vùng/nút bắt buộc hiện và không bị lớp khác che khi cuộn tới.
 * @note Khôi phục kích thước/cuộn sau kiểm; không click hoặc gọi API nghiệp vụ.
 */
async function checkResponsive(window, name, selectors = []) {
  const originalSize = window.getContentSize();
  const scrollY = await window.webContents.executeJavaScript('scrollY');
  const examScroll = await window.webContents.executeJavaScript('document.querySelector(".exam-content")?.scrollTop ?? 0');
  const throttling = window.webContents.getBackgroundThrottling();
  // Chỉ cửa sổ test ẩn: chờ frame layout mà không bị Chromium giảm nhịp nền.
  window.webContents.setBackgroundThrottling(false);
  try {
    for (const [width, height, columns] of sizes) {
      window.setContentSize(width, height);
      await window.webContents.executeJavaScript('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))');
      const layout = await window.webContents.executeJavaScript(`(() => {
        const visible = element => element.getClientRects().length > 0;
        const overflow = [...document.querySelectorAll('button, input, select, textarea, h1, h2, .notice')]
          .filter(visible).filter(element => {
            let parent = element.parentElement;
            while (parent && parent !== document.body) {
              if (['auto', 'scroll'].includes(getComputedStyle(parent).overflowX)) {
                return false;
              }
              parent = parent.parentElement;
            }
            const rect = element.getBoundingClientRect();
            return rect.left < -1 || rect.right > innerWidth + 1;
          }).map(element => element.tagName + '#' + element.id + '.' + element.className);
        const auth = document.querySelector('.auth-art');
        const exam = document.querySelector('.exam-page');
        let examLayout = null;
        if (exam) {
          const heading = exam.querySelector('.exam-heading').getBoundingClientRect();
          const content = exam.querySelector('.exam-content').getBoundingClientRect();
          const nav = exam.querySelector('.exam-nav').getBoundingClientRect();
          examLayout = {
            headingTop: heading.top, headingBottom: heading.bottom,
            contentTop: content.top, contentBottom: content.bottom,
            navTop: nav.top, navBottom: nav.bottom,
            pageHeight: document.documentElement.scrollHeight,
            accountVisible: [...document.querySelectorAll('.account-header, .account-summary, .exam-room-tools')].some(visible),
            statusInQuestion: Boolean(exam.querySelector('.exam-card > header .exam-status')),
          };
        }
        let roomColumns = null;
        const grid = document.querySelector('.room-grid');
        if (grid?.firstElementChild) {
          // Sáu bản sao chỉ để đo CSS khi DB test mới có một phòng; không gắn handler.
          const probe = grid.cloneNode(false);
          probe.style.cssText = 'position:fixed;visibility:hidden;top:0;left:0;width:' + grid.getBoundingClientRect().width + 'px';
          for (let index = 0; index < 6; index++) {
            probe.append(grid.firstElementChild.cloneNode(true));
          }
          document.body.append(probe);
          roomColumns = getComputedStyle(probe).gridTemplateColumns.split(' ').length;
          probe.remove();
        }
        return { width: innerWidth, height: innerHeight, scrollWidth: document.documentElement.scrollWidth,
          overflow, roomColumns, examLayout, artVisible: Boolean(auth && visible(auth)) };
      })()`);
      const context = `${name} ${width}x${height}`;
      assert.equal(layout.width, width, `${context}: actual viewport width`);
      assert.equal(layout.height, height, `${context}: actual viewport height`);
      assert.ok(layout.scrollWidth <= width + 1, `${context}: page overflows horizontally`);
      assert.deepEqual(layout.overflow, [], `${context}: controls/text outside page`);
      if (layout.examLayout !== null) {
        const exam = layout.examLayout;
        assert.equal(exam.accountVisible, false, `${context}: account must not displace exam`);
        assert.ok(Math.abs(exam.headingTop) <= 1, `${context}: exam starts at viewport top`);
        assert.ok(exam.headingBottom <= exam.contentTop + 1, `${context}: header overlaps content`);
        assert.ok(exam.contentBottom <= exam.navTop + 1, `${context}: navigation overlaps content`);
        assert.ok(Math.abs(exam.navBottom - height) <= 1, `${context}: navigation stays in viewport`);
        assert.ok(exam.pageHeight <= height + 1, `${context}: exam has an extra page scrollbar`);
        assert.equal(exam.statusInQuestion, true, `${context}: save status belongs to current question`);
      }
      if (layout.roomColumns !== null) {
        assert.equal(layout.roomColumns, columns, `${context}: six-card CSS fixture columns`);
      }
      if (name.startsWith('auth-')) {
        assert.equal(layout.artVisible, width > 900, `${context}: illustration breakpoint`);
      }
      for (const selector of selectors) {
        const reachable = await window.webContents.executeJavaScript(`(async () => {
          const element = document.querySelector(${JSON.stringify(selector)});
          if (!element || !element.getClientRects().length) {
            return false;
          }
          element.scrollIntoView({block: 'center', inline: 'nearest'});
          await new Promise(done => requestAnimationFrame(done));
          const rect = element.getBoundingClientRect();
          const x = Math.max(0, Math.min(innerWidth - 1, rect.left + rect.width / 2));
          const y = Math.max(0, Math.min(innerHeight - 1, rect.top + rect.height / 2));
          const target = document.elementFromPoint(x, y);
          return rect.width > 0 && rect.height > 0 && rect.top < innerHeight && rect.bottom > 0 &&
            target !== null && element.contains(target);
        })()`);
        assert.ok(reachable, `${context}: ${selector} unreachable`);
      }
      await window.webContents.executeJavaScript(`scrollTo(0, 0);
        document.querySelector('.exam-content')?.scrollTo(0, 0);
        new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))`);
      writeFileSync(join(tmpdir(), `exam-responsive-${name}-${width}.png`), (await window.webContents.capturePage()).toPNG());
    }
    console.log(`PASS responsive ${name}: ${sizes.map(([w, h]) => `${w}x${h}`).join(', ')}`);
  } finally {
    window.setContentSize(...originalSize);
    await window.webContents.executeJavaScript('new Promise(done => requestAnimationFrame(done))');
    await window.webContents.executeJavaScript(`scrollTo(0, ${scrollY})`);
    await window.webContents.executeJavaScript(`document.querySelector('.exam-content')?.scrollTo(0, ${examScroll})`);
    window.webContents.setBackgroundThrottling(throttling);
  }
}

module.exports = { checkResponsive };
