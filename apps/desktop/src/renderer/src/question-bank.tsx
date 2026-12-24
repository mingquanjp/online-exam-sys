/** @file Luồng admin đọc, lọc, phân trang và chỉnh sửa dữ liệu ngân hàng. */

import { useEffect, useRef, useState } from 'react';
import type { AdminTopic, DesktopAPI, Difficulty, Page, PendingOperation, QuestionDraft, QuestionFilter, QuestionListItem, Reply } from '../../shared/desktop-api';
import { BankEditorForm, difficultyLabels, type BankEditor } from './bank-editor';
import { useNotice } from './use-notice';
import { Breadcrumbs, type BreadcrumbLink } from './breadcrumbs';
import './question-bank.css';
import { QuestionCsvImport } from './question-csv-import';
import type { CsvImportController } from './use-csv-import';

type Filters = Pick<QuestionFilter, 'topic_id' | 'difficulty' | 'active'>;
const allFilters: Filters = { topic_id: null, difficulty: null, active: null };
const BANK_PAGE_SIZE = 20;
const fieldLabels: Record<string, string> = { name: 'Tên chủ đề', topic_id: 'Chủ đề', difficulty: 'Độ khó',
  prompt: 'Nội dung câu hỏi', 'options.A': 'Phương án A', 'options.B': 'Phương án B', 'options.C': 'Phương án C',
  'options.D': 'Phương án D', correct_option: 'Đáp án đúng', active: 'Trạng thái' };

/**
 * @brief Hiển thị ngân hàng và form quản trị sau khi App xác nhận phiên ADMIN.
 * @param api Các API theo tên cố định qua preload Electron.
 * @param csvImport Đợt nhập CSV do App giữ qua reconnect; không thay sổ pending của main.
 * @returns Danh sách/form ngân hàng với điều hướng nội bộ và recovery hiện có.
 */
export function QuestionBank({ api, csvImport }: { api: DesktopAPI; csvImport: CsvImportController }) {
  const [request, setRequest] = useState({ filters: allFilters, cursors: [null] as (string | null)[], scrollTop: 0 as number | null });
  const query = request.filters;
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const [page, setPage] = useState<Page<QuestionListItem> | null>(null);
  const [topics, setTopics] = useState<AdminTopic[]>([]);
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [topicError, setTopicError] = useState(false);
  const [showTopics, setShowTopics] = useState(false);
  const [topicStatus, setTopicStatus] = useState('');
  const [topicLimit, setTopicLimit] = useState(20);
  const [editor, setEditor] = useState<BankEditor | null>(null);
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [notice, setNotice] = useNotice();
  const [saveError, setSaveError] = useState('');
  const [pending, setPending] = useState<PendingOperation | null>(null);
  const revision = useRef(0);
  const list = useRef<HTMLElement>(null);
  const savedScroll = useRef<number | null>(0);

  useEffect(() => {
    let active = true;
    /** @brief Đọc các trang chủ đề để dùng chung cho bộ lọc, danh sách và form. */
    async function loadTopics(): Promise<void> {
      const rows: AdminTopic[] = [];
      let cursor: string | null = null;
      try {
        do {
          const reply = await api.listAdminTopics({ active: null, after_id: cursor });
          if (!active) {
            return;
          }
          if (!reply.ok || reply.body === null || (cursor !== null && reply.body.next_after === cursor)) {
            setTopicError(true);
            return;
          }
          rows.push(...reply.body.items);
          cursor = reply.body.next_after;
        } while (cursor !== null);
        setTopics(rows);
        setTopicError(false);
      } catch {
        if (active) {
          setTopicError(true);
        }
      }
    }
    void loadTopics();
    return () => { active = false; };
  }, [api, refresh]);

  useEffect(() => {
    const currentRevision = ++revision.current;
    /** @brief Ghép các frame ngắn thành một trang; chỉ công bố bảng và cursor sau khi đọc đủ. */
    async function loadPage(): Promise<void> {
      const target = [...request.cursors];
      // Sau khi sửa bộ lọc/trạng thái, trang cuối có thể rỗng: lùi về trang còn dữ liệu.
      while (target.length > 0) {
        const items: QuestionListItem[] = [];
        let after = target[target.length - 1];
        let hasMore = true;
        while (items.length < BANK_PAGE_SIZE && hasMore) {
          const limit = BANK_PAGE_SIZE - items.length;
          const reply = await api.listAdminQuestions({ ...request.filters, after_id: after, limit });
          if (currentRevision !== revision.current) {
            return;
          }
          if (reply.error?.code === 'FORBIDDEN' || reply.error?.code === 'AUTH_REQUIRED' ||
              reply.error?.code === 'LOCAL_AUTH_REQUIRED') {
            setPage(null);
            setError('Chỉ quản trị viên đang đăng nhập mới xem được ngân hàng.');
            return;
          }
          const result = reply.body;
          // DTO đã kiểm thứ tự/cursor trong từng frame; ở đây chỉ kiểm tiến độ giữa các frame.
          if (!reply.ok || result === null || result.items.length > limit ||
              (after !== null && result.items.length > 0 && BigInt(result.items[0].question_id) <= BigInt(after))) {
            throw new Error('Bank page unavailable');
          }
          items.push(...result.items);
          hasMore = result.has_more;
          after = result.next_after;
        }
        if (items.length === 0 && target.length > 1) {
          target.pop();
          continue;
        }
        savedScroll.current = request.scrollTop;
        setPage({ items, has_more: hasMore, next_after: after });
        setCursors(target);
        return;
      }
    }
    void loadPage().catch(() => {
      if (currentRevision === revision.current) {
        setError('Chưa tải được ngân hàng câu hỏi. Hãy thử lại.');
      }
    }).finally(() => {
      if (currentRevision === revision.current) {
        setBusy(false);
      }
    });
    return () => { revision.current++; };
  }, [api, request]);

  useEffect(() => {
    if (editor === null && !showTopics) {
      if (savedScroll.current === null) {
        list.current?.scrollIntoView({ block: 'start' });
      } else {
        window.scrollTo({ top: savedScroll.current });
      }
    } else {
      window.scrollTo({ top: 0 });
    }
  }, [page, editor, showTopics]);

  useEffect(() => {
    let active = true;
    /** @brief Đọc lại pending quản trị khi kết nối phục hồi hoặc registry thay đổi. */
    function refreshPending(): void {
      void api.getPendingOperations().then(({ items }) => {
        if (active) {
          setPending(items.find((item) => item.operation_id !== null && item.type.startsWith('admin.')) ?? null);
        }
      }).catch(() => {});
    }
    const unsubscribe = api.onPendingChanged(refreshPending);
    refreshPending();
    return () => {
      active = false;
      unsubscribe();
    };
  }, [api]);

  /**
   * @brief Đọc trang đích; giữ trang cũ nếu tải lỗi, bỏ trang cũ khi đổi bộ lọc.
   * @param filters Bộ lọc dùng chung với API hiện có.
   * @param target Lịch sử cursor đến trang cần đọc; mặc định về trang đầu.
   * @param scrollTop Vị trí cuộn trang cần giữ; null để đưa về đầu danh sách khi chuyển trang.
   */
  function read(filters: Filters, target: (string | null)[] = [null], scrollTop: number | null = null): void {
    revision.current++;
    setBusy(true);
    setError('');
    if (filters.topic_id !== query.topic_id || filters.difficulty !== query.difficulty || filters.active !== query.active) {
      setPage(null);
      setCursors([null]);
    }
    setRequest({ filters, cursors: target, scrollTop });
  }

  /**
   * @brief Chuyển trước/tiếp theo cursor đã xác nhận; không gửi lặp khi đang tải.
   * @param direction Hướng chuyển từ trang đang hiển thị.
   */
  function changePage(direction: 'previous' | 'next'): void {
    if (busy || page === null) {
      return;
    }
    if (direction === 'previous' && cursors.length > 1) {
      read(query, cursors.slice(0, -1));
    } else if (direction === 'next' && page.has_more && page.next_after !== null) {
      read(query, [...cursors, page.next_after]);
    }
  }

  /** @brief Tải lại trang đầu và danh sách chủ đề sau khi quản trị viên yêu cầu. */
  function reload(): void {
    read(query);
    setRefresh((value) => value + 1);
  }

  /**
   * @brief Mở/đóng form, giữ vị trí danh sách và bỏ thông báo của form trước.
   * @param next Form cần mở; null để quay lại danh sách hiện tại.
   */
  function openEditor(next: BankEditor | null): void {
    if (saving) {
      return;
    }
    if (list.current !== null) {
      savedScroll.current = window.scrollY;
    }
    setEditor(next);
    setConflict(false);
    setSaveError('');
    setNotice(null);
  }

  /**
   * @brief Đọc đúng bản mới sau xung đột. Người dùng mở lại bản hiện hành và tự nhập lại thay đổi.
   * @note Mỗi danh sách trả ID tăng dần. Cursor ngay trước ID cần đọc tránh quét cả kho.
   */
  async function loadLatest(): Promise<void> {
    if (editor === null || editor.item === null || saving) {
      return;
    }
    setSaving(true);
    try {
      if (editor.kind === 'topic' && editor.item !== null) {
        const id = editor.item.topic_id;
        const reply = await api.listAdminTopics({ active: null, after_id: precedingId(id), limit: 1 });
        const current = reply.body?.items[0];
        if (!reply.ok || current?.topic_id !== id) {
          setSaveError('Không tải được bản hiện tại của chủ đề. Hãy thử lại.');
          return;
        }
        setEditor({ kind: 'topic', item: current });
      } else if (editor.kind === 'question' && editor.item !== null) {
        const id = editor.item.question_id;
        const reply = await api.listAdminQuestions({ ...allFilters, after_id: precedingId(id), limit: 1 });
        const current = reply.body?.items[0];
        if (!reply.ok || current?.question_id !== id) {
          setSaveError('Không tải được bản hiện tại của câu hỏi. Hãy thử lại.');
          return;
        }
        setEditor({ kind: 'question', item: current });
      }
      setConflict(false);
      setSaveError('');
      setNotice({ text: 'Đã tải bản mới. Kiểm tra nội dung, nhập lại thay đổi cần giữ rồi bấm Lưu.', autoDismiss: true });
    } catch {
      setSaveError('Không tải được bản hiện tại. Hãy thử lại.');
    } finally {
      setSaving(false);
    }
  }

  /** @brief Gửi một mutation qua bridge. Chỉ đóng form khi nhận kết quả đã ghi. */
  async function save(send: () => Promise<Reply>): Promise<void> {
    if (saving || conflict || pending !== null) {
      return;
    }
    setSaving(true);
    setSaveError('');
    setNotice(null);
    try {
      const reply = await send();
      if (reply.ok && reply.effect === 'APPLIED') {
        setEditor(null);
        setNotice({ text: 'Đã lưu thay đổi.', autoDismiss: true });
        read(query, cursors, savedScroll.current);
        setRefresh((value) => value + 1);
      } else if (reply.effect === 'UNKNOWN') {
        setSaveError('Chưa rõ kết quả lưu. Kiểm tra biên nhận trước khi gửi thao tác mới.');
      } else if (reply.error?.code === 'VERSION_CONFLICT') {
        setConflict(true);
        setSaveError('Dữ liệu đã được sửa. Tải bản mới sẽ thay phần đang nhập. Kiểm tra lại trước khi lưu.');
      } else {
        setSaveError(bankSaveError(reply.error));
      }
    } catch {
      setSaveError('Không gửi được yêu cầu lưu. Kiểm tra dữ liệu và kết nối.');
    } finally {
      setSaving(false);
    }
  }

  /** @brief Đọc biên nhận của thao tác đang chờ mà không gửi lại mutation. */
  async function checkReceipt(): Promise<void> {
    if (pending?.status !== 'UNKNOWN' || pending.operation_id === null || saving) {
      return;
    }
    setSaving(true);
    setSaveError('');
    try {
      const reply = await api.getBankReceipt({ operation_id: pending.operation_id });
      if (reply.ok && reply.body?.found) {
        setEditor(null);
        setConflict(false);
        setNotice({ text: 'Máy chủ xác nhận đã lưu thay đổi.', autoDismiss: true });
        reload();
      } else {
        setSaveError('Chưa xác nhận được kết quả lưu. Hãy kiểm tra lại biên nhận và dữ liệu trên máy chủ.');
      }
    } catch {
      setSaveError('Chưa đọc được biên nhận. Hãy thử lại sau khi kết nối.');
    } finally {
      setSaving(false);
    }
  }

  const filtered = query.topic_id !== null || query.difficulty !== null || query.active !== null;
  const rows = page?.items ?? [];
  const firstRow = (cursors.length - 1) * BANK_PAGE_SIZE + 1;
  const listedTopics = topics.filter((topic) => topicStatus === '' || String(topic.active) === topicStatus);
  const names = new Map(topics.map(({ topic_id, name }) => [topic_id, name]));
  const breadcrumbParents: BreadcrumbLink[] = [];
  let breadcrumbCurrent = 'Ngân hàng câu hỏi';
  if (showTopics || editor !== null) {
    breadcrumbCurrent = 'Chủ đề';
  }
  if (editor !== null) {
    let target = 'câu hỏi';
    let action = 'Thêm';
    if (editor.kind === 'topic') {
      target = 'chủ đề';
      breadcrumbParents.push({ label: 'Chủ đề', onClick: () => openEditor(null) });
    }
    if (editor.item !== null) {
      action = 'Sửa';
    }
    breadcrumbCurrent = `${action} ${target}`;
  }

  if (csvImport.state !== null) {
    return <section className="bank">
      <QuestionCsvImport controller={csvImport} topics={topics} onClose={() => {
        csvImport.reset();
        reload();
      }} />
    </section>;
  }

  return (
    <section className="bank" aria-labelledby="bank-title">
      <header className="bank-heading">
        {(showTopics || editor !== null) && <Breadcrumbs homeLabel="Ngân hàng câu hỏi" onHome={() => {
          openEditor(null);
          setShowTopics(false);
        }} parents={breadcrumbParents} current={breadcrumbCurrent} disabled={saving} />}
        <h1 id="bank-title">Ngân hàng câu hỏi</h1>
        <p>Tra cứu nội dung và nguồn câu hỏi cho các bài thi.</p>
      </header>
      <div className="bank-notice">
        <span className="bank-notice-icon" aria-hidden="true">▤</span>
        <div><strong>Giữ nguyên đề đã phát</strong><p>Thay đổi ngân hàng chỉ áp dụng cho lần sinh đề tiếp theo. Đề đã phát và điểm đã chấm giữ nguyên.</p></div>
      </div>

      {notice && <p role="status">{notice.text}</p>}
      {saveError && <p className="bank-topic-error" role="alert">{saveError}</p>}
      {pending?.status === 'UNKNOWN' && <div className="bank-actions">
        <p role="status">Có thao tác quản trị chưa xác nhận.</p>
        <button className="bank-button" disabled={saving} onClick={() => void checkReceipt()}>Kiểm tra biên nhận</button>
      </div>}
      {editor !== null && <>
        {conflict && <button className="bank-button" disabled={saving}
          onClick={() => void loadLatest()}>Tải bản mới</button>}
        <BankEditorForm key={editor.item?.version ?? 'new'} editor={editor} topics={topics}
          locked={saving || conflict || pending !== null} onCancel={() => openEditor(null)}
          onSaveTopic={(name, active) => {
            if (editor.kind !== 'topic') {
              return;
            }
            const current = editor.item;
            if (current === null) {
              void save(() => api.createTopic({ name }));
            } else {
              void save(() => api.updateTopic({ topic_id: current.topic_id, expected_version: current.version, name, active }));
            }
          }}
          onSaveQuestion={(draft: QuestionDraft) => {
            if (editor.kind !== 'question') {
              return;
            }
            const current = editor.item;
            if (current === null) {
              void save(() => api.createQuestion(draft));
            } else {
              void save(() => api.updateQuestion({ ...draft, question_id: current.question_id, expected_version: current.version }));
            }
          }} />
      </>}
      {editor === null && showTopics && <section className="bank-panel bank-editor" aria-labelledby="topics-title">
        <div className="bank-controls-heading"><h2 id="topics-title">Danh sách chủ đề</h2>
          <div className="bank-actions">
            <button className="bank-button primary" disabled={pending !== null}
              onClick={() => openEditor({ kind: 'topic', item: null })}>Thêm chủ đề</button>
          </div>
        </div>
        <label>Trạng thái chủ đề<select value={topicStatus} onChange={(event) => {
          setTopicStatus(event.target.value);
          setTopicLimit(20);
        }}>
          <option value="">Tất cả trạng thái</option><option value="true">Đang dùng</option><option value="false">Ngừng dùng</option>
        </select></label>
        {topicError && <div role="alert">Chưa tải được chủ đề. <button className="bank-button" onClick={reload}>Thử lại</button></div>}
        {!topicError && listedTopics.length === 0 && <p>Chưa có chủ đề phù hợp.</p>}
        <ul className="bank-topic-list">{listedTopics.slice(0, topicLimit).map((item) => <li key={item.topic_id}>
          <div><strong>{item.name}</strong><p>{item.active ? 'Đang dùng' : 'Ngừng dùng'}</p></div>
          <button className="bank-button" disabled={pending !== null} aria-label={'Sửa chủ đề ' + item.name}
            onClick={() => openEditor({ kind: 'topic', item })}>Sửa</button>
        </li>)}</ul>
        {listedTopics.length > topicLimit && <button className="bank-button"
          onClick={() => setTopicLimit(topicLimit + 20)}>Xem thêm</button>}
      </section>}
      {editor === null && !showTopics && <section ref={list} className="bank-panel" aria-labelledby="question-list-title">
        <div className="bank-controls">
          <div className="bank-controls-heading">
            <div><h2 id="question-list-title">Danh sách câu hỏi</h2><p>Lọc nội dung theo chủ đề, độ khó và trạng thái sử dụng.</p></div>
            <div className="bank-actions">
              <button className="bank-button" disabled={busy} onClick={() => {
                savedScroll.current = window.scrollY;
                setShowTopics(true);
              }}>Quản lý chủ đề</button>
              <button className="bank-button" disabled={busy || pending !== null || topicError || topics.length === 0}
                onClick={csvImport.open}>Nhập CSV</button>
              <button className="bank-button primary" disabled={busy || pending !== null || topics.length === 0}
                onClick={() => openEditor({ kind: 'question', item: null })}>Thêm câu hỏi</button>
              <button type="button" className="bank-button bank-refresh" aria-label="Làm mới" onClick={reload} disabled={busy}><span aria-hidden="true">↻</span> Làm mới</button>
            </div>
          </div>
          <div className="bank-filters">
            <label>Chủ đề
              <select name="bank_topic" value={query.topic_id ?? ''} onChange={(event) => read({ ...query, topic_id: event.target.value || null })}>
                <option value="">Tất cả chủ đề</option>
                {topics.map((topic) => <option key={topic.topic_id} value={topic.topic_id}>{topic.name}</option>)}
              </select>
            </label>
            <label>Độ khó
              <select name="bank_difficulty" value={query.difficulty ?? ''} onChange={(event) => read({ ...query, difficulty: (event.target.value || null) as Difficulty | null })}>
                <option value="">Tất cả độ khó</option>
                {Object.entries(difficultyLabels).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
              </select>
            </label>
            <label>Trạng thái
              <select name="bank_active" value={String(query.active ?? '')} onChange={(event) => {
                const value = event.target.value;
                let active: boolean | null = null;
                if (value !== '') {
                  active = value === 'true';
                }
                read({ ...query, active });
              }}>
                <option value="">Tất cả trạng thái</option>
                <option value="true">Cho phép sử dụng</option>
                <option value="false">Tạm ngừng sử dụng</option>
              </select>
            </label>
            <button type="button" className="bank-button bank-clear" disabled={!filtered} onClick={() => read(allFilters)}>Xóa bộ lọc</button>
          </div>
          {topicError && <p className="bank-topic-error" role="status">Chưa tải được danh sách chủ đề. Chọn Làm mới để thử lại.</p>}
        </div>

        <div className="bank-list" aria-busy={busy}>
          {rows.length > 0 && <table className="bank-table" aria-label="Danh sách câu hỏi" role="table">
            <thead role="rowgroup"><tr role="row"><th scope="col">Nội dung câu hỏi</th><th scope="col">Chủ đề</th><th scope="col">Độ khó</th><th scope="col">Trạng thái</th><th scope="col">Thao tác</th></tr></thead>
            <tbody role="rowgroup">{rows.map((item) => (
              <tr key={item.question_id} role="row">
                <td role="cell" className="bank-question"><span className="bank-question-icon" aria-hidden="true">▤</span><div><span className="bank-id">#{item.question_id.padStart(3, '0')}</span><p>{item.prompt}</p></div></td>
                <td role="cell" className="bank-topic"><span aria-hidden="true" />{names.get(item.topic_id) ?? `Chủ đề #${item.topic_id}`}</td>
                <td role="cell" className="bank-difficulty"><span className={`bank-chip ${item.difficulty.toLowerCase()}`}>{difficultyLabels[item.difficulty]}</span></td>
                <td role="cell" className="bank-activity"><span className={`bank-chip ${item.active ? 'active' : 'inactive'}`}>{item.active ? 'Cho phép sử dụng' : 'Tạm ngừng sử dụng'}</span></td>
                <td role="cell"><button className="bank-button" disabled={busy || pending !== null}
                  aria-label={'Sửa câu hỏi ' + item.question_id} onClick={() => openEditor({ kind: 'question', item })}>Sửa</button></td>
              </tr>
            ))}</tbody>
          </table>}
          {busy && rows.length === 0 && <p className="bank-message" role="status">Đang tải câu hỏi…</p>}
          {!busy && !error && rows.length === 0 && <p className="bank-message">{filtered ? 'Không có câu hỏi khớp bộ lọc.' : 'Chưa có câu hỏi.'}</p>}
        </div>
        {error && <div className="bank-message" role="alert"><p>{error}</p><button type="button" className="bank-button" disabled={busy}
          onClick={() => read(query, request.cursors, request.scrollTop)}>Thử lại</button></div>}
        <div className="bank-pagination">
          <p role="status" aria-live="polite" aria-atomic="true">
            {busy && <span>Đang tải… · </span>}
            {page !== null && rows.length > 0 && <span>Đang xem {firstRow}–{firstRow + rows.length - 1} · </span>}
            {page !== null && rows.length === 0 && <span>0 câu · </span>}
            Tối đa {BANK_PAGE_SIZE} câu/trang
          </p>
          <nav className="list-pagination" aria-label="Phân trang ngân hàng câu hỏi">
            <button type="button" className="bank-button" disabled={busy || page === null || cursors.length === 1} onClick={() => changePage('previous')}>Trang trước</button>
            <span aria-current="page">Trang {cursors.length}</span>
            <button type="button" className="bank-button" disabled={busy || !page?.has_more} onClick={() => changePage('next')}>Trang tiếp</button>
          </nav>
        </div>
      </section>}
    </section>
  );
}

/** @brief Đặt cursor trước ID cần đọc, vẫn giữ chính xác ID SQLite 64 bit. */
function precedingId(id: string): string | null {
  if (id === '1') {
    return null;
  }
  return String(BigInt(id) - 1n);
}

/** @brief Giải thích lỗi lưu bằng trường đã được main lọc. */
function bankSaveError(error: Reply['error']): string {
  if (error?.code === 'INVALID_ARGUMENT') {
    const field = error.details.field;
    if (field === 'name') {
      return 'Tên chủ đề đã tồn tại hoặc không hợp lệ (tối đa 100 byte UTF-8).';
    }
    if (typeof field === 'string' && Object.hasOwn(fieldLabels, field)) {
      return fieldLabels[field] + ' không hợp lệ. Kiểm tra nội dung và trạng thái chủ đề.';
    }
    return 'Dữ liệu không hợp lệ. Kiểm tra các trường trong form.';
  }
  if (error?.code === 'NOT_FOUND') {
    return 'Chủ đề hoặc câu hỏi không còn tồn tại. Hãy tải lại danh sách.';
  }
  if (error?.code === 'FORBIDDEN' || error?.code === 'LOCAL_AUTH_REQUIRED') {
    return 'Cần phiên Admin hiện hành để lưu thay đổi.';
  }
  if (error?.code === 'LOCAL_OPERATION_PENDING') {
    return 'Hãy kiểm tra thao tác trước đó trước khi lưu tiếp.';
  }
  return 'Chưa lưu được thay đổi. Kiểm tra kết nối rồi thử lại.';
}
