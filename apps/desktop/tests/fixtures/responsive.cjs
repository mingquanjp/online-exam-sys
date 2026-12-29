/** @file Kiểm phần tử chính có còn sử dụng được ở các kích thước viewport trong bộ UI test. */

const assert = require('node:assert/strict');
const { writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const sizes = [[760, 520, 2], [1024, 768, 3], [1366, 768, 3], [1440, 900, 3], [1920, 1080, 3]];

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
        const historyRows = [...document.querySelectorAll('.history-list > li')].filter(visible).map(row => {
          const bounds = element => {
            const rect = element.getBoundingClientRect();
            return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
          };
          return { meta: bounds(row.querySelector('.hkind')),
            metrics: [...row.querySelectorAll('.hn, .hscore')].map(bounds),
            button: bounds(row.querySelector('.hopen')) };
        });
        const breadcrumbs = [...document.querySelectorAll('.breadcrumbs')].filter(visible).map(nav => {
          const rect = nav.getBoundingClientRect();
          const title = nav.closest('header')?.querySelector('h1');
          const titleRect = title?.getBoundingClientRect();
          return { admin: Boolean(nav.closest(".bank")), labels: [...nav.querySelectorAll('button')].map(button => button.textContent.trim()),
            current: [...nav.querySelectorAll('[aria-current="page"]')].map(element => element.textContent.trim()),
            label: nav.getAttribute('aria-label'), left: rect.left, bottom: rect.bottom,
            titleLeft: titleRect?.left, titleTop: titleRect?.top,
            heights: [...nav.querySelectorAll('button')].map(button => button.getBoundingClientRect().height) };
        });
        const account = document.querySelector('.account-header');
        const page = document.querySelector('#examdesk .desk-main') ?? document.querySelector('.account-shell > .account-page');
        let pageBounds = null;
        if (page) {
          const rect = page.getBoundingClientRect();
          const style = getComputedStyle(page);
          const left = rect.left + parseFloat(style.paddingLeft);
          const right = rect.right - parseFloat(style.paddingRight);
          pageBounds = { left, right, width: right - left };
        }
        let accountLayout = null;
        if (account && visible(account)) {
          const sidebar = document.querySelector('.account-sidebar');
          const navigation = sidebar.querySelector('.account-navigation');
          const sidebarRect = sidebar.getBoundingClientRect();
          const brand = account.querySelector('.brand').getBoundingClientRect();
          const actions = account.querySelector('.account-actions').getBoundingClientRect();
          const empty = document.querySelector('.activity[data-kind="NONE"]:not(:has(button))');
          const tools = document.querySelector('.room-directory-toolbar');
          const summary = document.querySelector('.account-summary');
          accountLayout = {
            connectionButtons: account.querySelectorAll('.account-connection button').length,
            role: account.dataset.role,
            navigationLabels: [...navigation.querySelectorAll('button')].map(button => button.getAttribute('aria-label')),
            currentLabels: [...navigation.querySelectorAll('[aria-current="page"]')].map(button => button.getAttribute('aria-label')),
            labelled: [...sidebar.querySelectorAll('button')].every(button => button.getAttribute('aria-label')?.length > 0),
            compact: !visible(navigation.querySelector('button span')),
            hasLogout: Boolean(sidebar.querySelector('.account-logout')),
            sidebarTop: sidebarRect.top, sidebarRight: sidebarRect.right,
            brandRight: brand.right, actionsLeft: actions.left,
            headerBottom: account.getBoundingClientRect().bottom,
            summaryTop: summary?.getBoundingClientRect().top ?? null,
            emptyVisible: empty && visible(empty),
            legacyCard: Boolean(document.querySelector('.account-card.account-summary')),
            roomActionsGrouped: !tools?.querySelector('select[name="room_state"]') ||
              Boolean(tools.querySelector('.room-toolbar-actions .primary')),
          };
        }
        const exam = document.querySelector('.exam-page');
        const setup = document.querySelector('.room-studio[data-room-setup="true"]');
        let setupLayout = null;
        if (setup && visible(setup)) {
          setupLayout = {
            fields: setup.querySelector('.room-setup-fields').getBoundingClientRect().toJSON(),
            preview: setup.querySelector('.room-setup-preview').getBoundingClientRect().toJSON(),
            actions: setup.querySelector('.room-setup-actions').getBoundingClientRect().toJSON(),
          };
        }
        const resultSummary = document.querySelector('.results-summary');
        let resultLayout = null;
        if (resultSummary && visible(resultSummary)) {
          const bounds = element => element?.getBoundingClientRect().toJSON();
          const question = document.querySelector('.result-details');
          resultLayout = {
            summary: bounds(question), account: pageBounds,
            scoreLabel: bounds(resultSummary.querySelector('.gauge')),
            countLabel: bounds(resultSummary.querySelector('.rstats')),
            questionColumns: question && getComputedStyle(question).gridTemplateColumns.split(' ').length,
            questionCount: document.querySelectorAll('.result-detail-item').length,
            labelsVisible: [...document.querySelectorAll('.result-option-status')].every(label =>
              label.getBoundingClientRect().height > 1 && getComputedStyle(label).clipPath === 'none'),
          };
        }
        const activeRoom = document.querySelector('#lobby');
        let roomView = null;
        if (activeRoom) {
          const roster = activeRoom.querySelector('#roster');
          const bounds = selector => activeRoom.querySelector(selector).getBoundingClientRect().toJSON();
          roomView = {
            members: bounds('.l-box:first-child'), config: bounds('.l-box:last-child'),
            header: bounds('.l-hero'), controls: bounds('.l-action'),
            refreshCount: activeRoom.querySelectorAll('[aria-label="Làm mới phòng"]').length,
            columns: getComputedStyle(roster).gridTemplateColumns.split(' ').length,
            overflow: roster.scrollWidth > roster.clientWidth + 1,
            dense: roster.children.length >= 50,
            scrollable: roster.scrollHeight > roster.clientHeight && getComputedStyle(roster).overflowY === 'auto',
          };
        }
        const lobby = document.querySelector('.lobby-layout');
        let lobbyLayout = null;
        if (lobby && visible(lobby)) {
          const roster = lobby.querySelector('.roster');
          lobbyLayout = {
            active: lobby.dataset.active === 'true',
            footer: lobby.closest('.rooms-workspace').querySelector('.lobby-controls')?.getBoundingClientRect().toJSON(),
            info: lobby.querySelector('.room-panel').getBoundingClientRect().toJSON(),
            members: lobby.querySelector('.room-members').getBoundingClientRect().toJSON(),
            tiles: [...roster.children].map(tile => tile.getBoundingClientRect().toJSON()),
            rosterHeight: roster.clientHeight, rosterScrollHeight: roster.scrollHeight,
            workspace: document.querySelector('.rooms-workspace').getBoundingClientRect().toJSON(),
            account: pageBounds,
            headingBottom: document.querySelector('.room-heading').getBoundingClientRect().bottom,
            refreshInHeading: Boolean(document.querySelector('.room-heading > button')),
            refreshCount: [...document.querySelectorAll('.rooms-workspace button')].filter(button => button.textContent === 'Làm mới phòng').length };
        }
        let examLayout = null;
        if (exam) {
          const heading = exam.querySelector('.exam-heading').getBoundingClientRect();
          const content = exam.querySelector('.exam-content').getBoundingClientRect();
          const nav = exam.querySelector('.exam-nav').getBoundingClientRect();
          const question = exam.querySelector('.task').getBoundingClientRect();
          const list = exam.querySelector('.exam-list').getBoundingClientRect();
          examLayout = {
            headingTop: heading.top, headingBottom: heading.bottom,
            contentTop: content.top, contentBottom: content.bottom,
            navTop: nav.top, navBottom: nav.bottom,
            question: question.toJSON(), list: list.toJSON(),
            current: exam.querySelectorAll('.tiles12 [aria-current=step]').length,
            sidebar: visible(exam.querySelector('.side')),
            pageHeight: document.documentElement.scrollHeight,
            accountVisible: [...document.querySelectorAll('.account-header, .account-sidebar, .account-summary')].some(visible),
            statusInQuestion: Boolean(exam.querySelector('.exam-card > header .exam-status')),
          };
        }
        let roomColumns = null;
        const grid = document.querySelector('.room-grid');
        if (grid?.querySelector('.room-card')) {
          // Sáu bản sao chỉ để đo CSS khi DB test mới có một phòng; không gắn handler.
          const probe = grid.cloneNode(false);
          probe.style.cssText = 'position:fixed;visibility:hidden;top:0;left:0;width:' + grid.getBoundingClientRect().width + 'px';
          for (let index = 0; index < 6; index++) {
            probe.append(grid.firstElementChild.cloneNode(true));
          }
          grid.parentElement.append(probe);
          roomColumns = getComputedStyle(probe).gridTemplateColumns.split(' ').length;
          probe.remove();
        }
        return { width: innerWidth, height: innerHeight, scrollWidth: document.documentElement.scrollWidth,
          contentWidth: pageBounds?.width ?? innerWidth, overflow, historyRows, breadcrumbs, modalOpen: Boolean(document.querySelector("dialog[open]")), roomColumns, roomView, lobbyLayout, examLayout, accountLayout, resultLayout, setupLayout, artVisible: Boolean(auth && visible(auth)) };
      })()`);
      const context = `${name} ${width}x${height}`;
      if (layout.resultLayout !== null) {
        const result = layout.resultLayout;
        if (result.account) {
          assert.ok(Math.abs(result.account.left - result.summary.left) <= 1, `${context}: result shares account left gutter`);
          assert.ok(Math.abs(result.account.right - result.summary.right) <= 1, `${context}: result shares account right gutter`);
        }
        assert.ok(Math.abs(result.scoreLabel.top + result.scoreLabel.height / 2 - result.countLabel.top - result.countLabel.height / 2) <= 1, `${context}: score and legend are vertically centered`);
        assert.ok(result.questionCount <= 1, `${context}: review must not append older pages`);
        assert.equal(result.labelsVisible, true, `${context}: answer states need visible text`);
        if (result.questionColumns) {
          let expectedColumns = 2;
          if (width <= 800) {
            expectedColumns = 1;
          }
          assert.equal(result.questionColumns, expectedColumns, `${context}: question layout adapts to available width`);
        }
      }
      assert.equal(layout.width, width, `${context}: actual viewport width`);
      assert.equal(layout.height, height, `${context}: actual viewport height`);
      assert.ok(layout.scrollWidth <= width + 1, `${context}: page overflows horizontally`);
      assert.deepEqual(layout.overflow, [], `${context}: controls/text outside page`);
      if (layout.setupLayout !== null) {
        const { fields, preview, actions } = layout.setupLayout;
        if (layout.contentWidth > 780) {
          assert.ok(fields.right <= preview.left + 1 && Math.abs(fields.top - preview.top) <= 1, `${context}: room preview shares the form row`);
        } else {
          assert.ok(fields.bottom <= preview.top + 1, `${context}: room preview follows the compact form`);
        }
        assert.ok(actions.bottom <= height + 1 && actions.bottom > 0, `${context}: room form actions stay in the viewport`);
      }
      if (layout.roomView) {
        const { members, config, header, controls, refreshCount, columns, overflow, dense, scrollable } = layout.roomView;
        assert.equal(refreshCount, 1, context);
        assert.ok(header.bottom <= members.top && header.bottom <= config.top, context);
        if (width > 760) {
          assert.ok(members.right <= config.left + 1, context);
        } else {
          assert.ok(members.bottom <= config.top + 1, context);
        }
        if (width <= 760 || height <= 640) {
          assert.ok(controls.top >= header.bottom - 1 && controls.bottom <= members.top && controls.bottom <= height,
            context + ': compact room actions between clock and roster');
        } else {
          assert.ok(controls.bottom <= config.bottom && controls.left >= config.left && controls.right <= config.right, context);
        }
        assert.equal(overflow, false, context);
        if (dense) {
          assert.ok(scrollable, context);
        }
        if (width > 920) {
          assert.ok(columns >= 2, context);
        }
      }
      if (layout.lobbyLayout !== null) {
        const lobby = layout.lobbyLayout;
        const { info, members } = lobby;
        assert.equal(lobby.refreshInHeading, true, `${context}: room refresh belongs to the heading`);
        assert.equal(lobby.refreshCount, 1, `${context}: one room refresh action`);
        assert.ok(lobby.headingBottom <= info.top, `${context}: heading overlaps room information`);
        if (lobby.active) {
          if (layout.contentWidth > 620) {
            assert.ok(members.right <= info.left + 1, `${context}: roster and exam configuration share a row`);
          } else {
            assert.ok(members.bottom <= info.top + 1, `${context}: configuration follows roster at compact widths`);
          }
          assert.ok(lobby.footer.bottom <= height + 1, `${context}: room actions end at ${lobby.footer.bottom}px`);
        } else {
          assert.ok(info.bottom <= members.top, `${context}: roster follows the shared overview`);
        }
        assert.ok(Math.abs(lobby.workspace.left - lobby.account.left) <= 1 &&
          Math.abs(lobby.workspace.right - lobby.account.right) <= 1,
        `${context}: room uses the main content gutters`);
        assert.ok(lobby.rosterScrollHeight <= lobby.rosterHeight + 1,
          `${context}: roster uses page scrolling instead of a nested scrollbar`);
        assert.ok(lobby.tiles.every(tile => tile.left >= members.left && tile.right <= members.right + 1 &&
          (lobby.active || tile.width <= 380)), `${context}: member tiles fit inside the shared grid`);
        if (lobby.tiles.length > 1 && (!lobby.active || layout.contentWidth > 900)) {
          assert.ok(lobby.tiles[1].left > lobby.tiles[0].left && lobby.tiles[1].top === lobby.tiles[0].top,
            `${context}: roster uses available desktop width for multiple columns`);
        }
      }
      if (name === 'practice-history') {
        assert.equal(layout.historyRows.length, 2, `${context}: compare rows with different end reasons`);
      }
      for (const row of layout.historyRows) {
        assert.equal(row.metrics.length, 2, `${context}: correct count and score have separate columns`);
        const first = layout.historyRows[0];
        for (let index = 0; index < 2; index++) {
          assert.ok(Math.abs(row.metrics[index].left - first.metrics[index].left) <= 1 &&
            Math.abs(row.metrics[index].right - first.metrics[index].right) <= 1,
          `${context}: metric column must align between rows`);
        }
        assert.ok(row.metrics[0].right <= row.metrics[1].left, `${context}: metric columns overlap`);
        assert.ok(Math.abs(row.button.left - first.button.left) <= 1, `${context}: action column must align`);
        if (width > 600) {
          assert.ok(row.meta.right <= row.metrics[0].left && row.metrics[1].right <= row.button.left,
            `${context}: desktop history columns overlap`);
        } else {
          assert.ok(row.meta.bottom <= row.metrics[0].top, `${context}: narrow history metadata needs its own row`);
        }
      }
      for (const breadcrumb of layout.breadcrumbs) {
        assert.equal(breadcrumb.label, 'Đường dẫn trang', `${context}: named navigation landmark`);
        let homeLabel = 'Phòng thi';
        if (breadcrumb.admin || layout.accountLayout?.role === "ADMIN") {
          homeLabel = 'Ngân hàng câu hỏi';
        }
        assert.equal(breadcrumb.labels[0], homeLabel, `${context}: direct home shortcut follows the role`);
        assert.equal(breadcrumb.current.length, 1, `${context}: one current page per breadcrumb`);
        assert.ok(breadcrumb.current[0].length > 0, `${context}: current page has a name`);
        assert.ok(breadcrumb.labels.length <= 3, `${context}: no browsing-history chain`);
        assert.ok(breadcrumb.heights.every(height => height >= 36), `${context}: breadcrumb targets stay reachable`);
        if (breadcrumb.titleLeft !== undefined) {
          assert.ok(Math.abs(breadcrumb.left - breadcrumb.titleLeft) <= 1, `${context}: breadcrumb aligns with title`);
          assert.ok(breadcrumb.bottom <= breadcrumb.titleTop + 1, `${context}: breadcrumb stays above title`);
        }
      }
      if (layout.accountLayout !== null) {
        const account = layout.accountLayout;
        assert.equal(account.connectionButtons, 0, `${context}: connection status must not duplicate page refresh controls`);
        if (account.role === 'ADMIN') {
          assert.deepEqual(account.navigationLabels, ['Ngân hàng câu hỏi'], `${context}: admin sidebar only exposes the bank`);
          assert.deepEqual(account.currentLabels, ['Ngân hàng câu hỏi'], `${context}: bank is the current admin section`);
        } else {
          assert.deepEqual(account.navigationLabels, ['Phòng thi', 'Luyện tập cá nhân', 'Lịch sử cá nhân'],
            `${context}: primary navigation must stay consistent`);
          assert.equal(account.currentLabels.length, 1, `${context}: exactly one current section`);
        }
        if (name === 'practice-setup' || name === 'practice-navigation') {
          assert.deepEqual(account.currentLabels, ['Luyện tập cá nhân'], `${context}: practice section must be current`);
        }
        if (name === 'history-empty') {
          assert.deepEqual(account.currentLabels, ['Lịch sử cá nhân'], `${context}: history section must be current`);
        }
        assert.ok(account.brandRight <= account.actionsLeft + 1, `${context}: account overlaps the brand`);
        assert.equal(account.legacyCard, false, `${context}: account must not occupy a dashboard card`);
        assert.equal(account.roomActionsGrouped, true, `${context}: room actions belong together`);
        if (account.summaryTop !== null) {
          assert.ok(account.headerBottom <= account.summaryTop + 1, `${context}: header overlaps activity`);
        }
        if (account.emptyVisible !== null) {
          assert.equal(account.emptyVisible, false, `${context}: idle activity must not occupy a card`);
        }
        assert.ok(account.labelled && account.hasLogout, `${context}: sidebar controls retain accessible names`);
        assert.equal(account.compact, width <= 1050, `${context}: sidebar labels collapse on compact windows`);
        assert.ok(account.sidebarTop >= account.headerBottom - 1 && account.sidebarRight < width / 2,
          `${context}: sidebar sits below the header at the left edge`);
      }
      if (layout.examLayout !== null) {
        const exam = layout.examLayout;
        assert.equal(exam.accountVisible, false, `${context}: account must not displace exam`);
        assert.ok(exam.headingTop >= 0 && exam.headingBottom <= exam.contentTop + 1, `${context}: timer above scroll area`);
        assert.ok(exam.contentBottom <= height + 1 && exam.contentBottom > exam.contentTop, `${context}: usable scroll area`);
        assert.ok(exam.list.top <= exam.navTop && exam.navBottom <= exam.list.bottom + 1, `${context}: submit in question list`);
        assert.equal(exam.current, 1, `${context}: one current question`);
        assert.equal(exam.sidebar, true, `${context}: Examdesk sidebar visible`);
        if (width > 900) {
          assert.ok(exam.question.right <= exam.list.left && Math.abs(exam.question.top - exam.list.top) <= 1,
            `${context}: list aligned beside question`);
        } else {
          assert.ok(exam.question.bottom <= exam.list.top, `${context}: list below question`);
        }
        assert.ok(exam.pageHeight <= height + 1, `${context}: exam has an extra page scrollbar`);
        assert.equal(exam.statusInQuestion, true, `${context}: save status belongs to current question`);
      }
      if (layout.roomColumns !== null) {
        assert.equal(layout.roomColumns, columns, `${context}: six-card CSS fixture columns`);
      }
      if (name.startsWith('auth-')) {
        assert.equal(layout.artVisible, width > 760, `${context}: illustration breakpoint`);
      }
      const reachableSelectors = [...selectors];
      if (layout.examLayout && !layout.modalOpen) {
        reachableSelectors.push('.qnav .blue', '.nextblank', '.tiles12 [aria-current=step]');
      }
      // Dialog native khóa trang nền; chỉ hit-test breadcrumb khi không có modal.
      if (layout.breadcrumbs.length > 0 && !layout.modalOpen) {
        const linkCount = Math.max(...layout.breadcrumbs.map(breadcrumb => breadcrumb.labels.length));
        for (let index = 1; index <= linkCount; index++) {
          reachableSelectors.push('.breadcrumbs li:nth-child(' + index + ') button');
        }
      }
      for (const selector of reachableSelectors) {
        const reachable = await window.webContents.executeJavaScript(`(async () => {
          const element = [...document.querySelectorAll(${JSON.stringify(selector)})].find(item => item.getClientRects().length > 0);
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
        document.querySelector('#roster')?.scrollTo(0, 0);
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
