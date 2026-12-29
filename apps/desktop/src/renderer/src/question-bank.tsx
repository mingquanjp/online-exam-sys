/** @file Luồng admin đọc, lọc, phân trang và chỉnh sửa dữ liệu ngân hàng. */

import { useEffect, useRef, useState } from 'react';
import type { AdminTopic, DesktopAPI, Difficulty, Page, PendingOperation, QuestionDraft, QuestionFilter, QuestionListItem, Reply } from '../../shared/desktop-api';
import { BankEditorForm, type BankEditor, type BankDraft } from './bank-editor';
import { useNotice } from './use-notice';
import { BankShell, BankList, BankDialog, difficultyLabels } from './bank-parts';
import { Icon } from './room-icon';
import type { BreadcrumbLink } from './breadcrumbs';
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
export function QuestionBank({ api, csvImport, draft }: { draft: { current: BankDraft | null }; api: DesktopAPI; csvImport: CsvImportController }) {
  const [request, setRequest] = useState({ filters: allFilters, cursors: [null] as (string | null)[], scrollTop: 0 as number | null });
  const query = request.filters;
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const [page, setPage] = useState<Page<QuestionListItem> | null>(null);
  const [topics, setTopics] = useState<AdminTopic[]>([]);
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [topicError, setTopicError] = useState(false);
  const [restored, setRestored] = useState(() => draft.current);
  const [showTopics, setShowTopics] = useState(restored?.editor.kind === 'topic');
  const [pendingReady, setPendingReady] = useState(!restored);
  const [pendingFailed, setPendingFailed] = useState(false);
  const [retryPending, setRetryPending] = useState(0);
  const [topicStatus, setTopicStatus] = useState('');
  const [requestedTopicPage, setTopicPage] = useState(1);
  const [editor, setEditor] = useState<BankEditor | null>(restored?.editor ?? null);
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [notice, setNotice] = useNotice();
  const [saveError, setSaveError] = useState('');
  const [pending, setPending] = useState<PendingOperation | null>(null);
  const revision = useRef(0);
  const list = useRef<HTMLDivElement>(null);
  const [discard, setDiscard] = useState<boolean | null>(null);
  const dirty = useRef(Boolean(restored));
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
        list.current?.scrollTo(0, 0);
        window.scrollTo(0, 0);
      } else {
        if (list.current && list.current.scrollHeight > list.current.clientHeight) {
          list.current.scrollTop = savedScroll.current;
        } else {
          window.scrollTo({ top: savedScroll.current });
        }
      }
    } else {
      window.scrollTo({ top: 0 });
    }
  }, [page, editor, showTopics]);

  useEffect(() => {
    let active = true;
    let sequence = 0;
    /** @brief Đọc lại pending quản trị khi kết nối phục hồi hoặc registry thay đổi. */
    function refreshPending(): void {
      const current = ++sequence;
      void api.getPendingOperations().then(({ items }) => {
        if (active && current === sequence) {
          setPendingFailed(false);
          setPendingReady(true);
          setPending(items.find((item) => item.operation_id !== null && item.type.startsWith('admin.')) ?? null);
        }
      }).catch(() => {
        if (active && current === sequence) {
          setPendingFailed(true);
          setPendingReady(false);
        }
      });
    }
    const unsubscribe = api.onPendingChanged(refreshPending);
    refreshPending();
    return () => {
      active = false;
      unsubscribe();
    };
  }, [api, retryPending]);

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
      savedScroll.current = list.current.scrollTop || window.scrollY;
    }
    dirty.current = false;
    setRestored(null);
    draft.current = null;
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
      setRestored(null);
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
    if (!pendingReady || saving || conflict || pending !== null) {
      return;
    }
    setSaving(true);
    setSaveError('');
    setNotice(null);
    try {
      const reply = await send();
      if (reply.ok && reply.effect === 'APPLIED') {
        if (draft.current?.editor === editor) {
          draft.current = null;
        }
        setRestored(null);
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
        if (draft.current?.editor === editor) {
          draft.current = null;
        }
        setRestored(null);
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
  const topicPage = Math.min(Math.max(1, Math.ceil(listedTopics.length / BANK_PAGE_SIZE)), requestedTopicPage);
  const offset = (topicPage - 1) * BANK_PAGE_SIZE;
  const visibleTopics = listedTopics.slice(offset, offset + BANK_PAGE_SIZE);
  /** @brief Chặn rời form khi đang ghi, xác nhận trước khi bỏ nội dung đã thay đổi. */
  function navigate(toTopics: boolean) {
    if (saving) {
      return;
    }
    if (editor && dirty.current) {
      setDiscard(toTopics);
      return;
    }
    openEditor(null);
    setShowTopics(toTopics);
  }
  /** @brief Chuyển dòng sang đúng dạng bản nháp. */
  function edit(item: AdminTopic | QuestionListItem) {
    openEditor('prompt' in item ? { kind: 'question', item } : { kind: 'topic', item });
  }
  const breadcrumbParents: BreadcrumbLink[] = [];
  let breadcrumbCurrent = 'Câu hỏi';
  if (showTopics || editor !== null) {
    breadcrumbCurrent = 'Chủ đề';
  }
  if (editor !== null) {
    let target = 'câu hỏi';
    let action = 'Thêm';
    if (editor.kind === 'topic') {
      target = 'chủ đề';
      breadcrumbParents.push({ label: 'Chủ đề', onClick: () => navigate(true) });
    }
    if (editor.item !== null) {
      action = 'Sửa';
    }
    breadcrumbCurrent = `${action} ${target}`;
  }

  if (csvImport.state !== null) {
    return <QuestionCsvImport controller={csvImport} topics={topics} onClose={toTopics => {
      csvImport.reset();
      setShowTopics(toTopics);
      reload();
    }}/>;
  }

  return (
    <BankShell mode={editor ? 'writing' : ''} topics={showTopics} busy={saving} navigate={navigate}
      parents={breadcrumbParents} current={breadcrumbCurrent}>
      {discard !== null && <BankDialog title="Bỏ thay đổi?" variant="confirm" close={() => setDiscard(null)}>
        <div className="popbody">Nội dung chưa lưu sẽ bị mất.</div>
        <div className="popactions"><button className="vbtn" onClick={() => setDiscard(null)}>Ở lại</button>
          <button className="vbtn navy" onClick={() => {
            dirty.current = false;
            navigate(discard);
            setDiscard(null);
          }}>Bỏ thay đổi</button></div>
      </BankDialog>}
      {notice && <p className="balert" role="status">{notice.text}</p>}
      {saveError && <p className="bank-topic-error" role="alert">{saveError}</p>}
      {pendingFailed && <div className="balert" role="alert">
        Chưa đọc được trạng thái lưu. <button className="vbtn" onClick={() => setRetryPending(value => value + 1)}>Thử lại</button>
      </div>}
      {pending?.status === 'UNKNOWN' && <div className="bank-actions">
        <p role="status">Có thao tác quản trị chưa xác nhận.</p>
        <button className="vbtn" disabled={saving} onClick={() => void checkReceipt()}>Kiểm tra biên nhận</button>
      </div>}
      {editor !== null && <>
        {conflict && <button className="vbtn" disabled={saving}
          onClick={() => void loadLatest()}>Tải bản mới</button>}
        {restored?.editor === editor && <p className="balert" role="status">
          Đã khôi phục bản nháp trên máy này. Kiểm tra nội dung trước khi lưu.</p>}
        <BankEditorForm restored={restored?.editor === editor ? restored : undefined} key={editor.item?.version ?? 'new'} editor={editor} topics={topics}
          locked={!pendingReady || saving || conflict || pending !== null} onCancel={() => navigate(showTopics)}
          onDirty={value => {
            dirty.current = value !== null;
            draft.current = value;
          }}
          initialTopic={restored?.editor === editor ? restored.initialTopic : query.topic_id ?? ''}
          initialDifficulty={restored?.editor === editor ? restored.initialDifficulty : query.difficulty ?? 'EASY'}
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
      {!editor && <>
        <header className="l-hero">
          <h1 id="question-list-title">{showTopics ? 'Quản lý chủ đề' : 'Ngân hàng câu hỏi'}</h1>
          <div className="bank-actions bflex">
            {!showTopics && <button className="vbtn" disabled={busy || pending !== null || topicError || !topics.length}
              onClick={csvImport.open}><Icon name="upload"/>Nhập CSV</button>}
            <button className="vbtn navy" disabled={busy || pending !== null || (!showTopics && !topics.length)}
              onClick={() => openEditor(showTopics ? { kind: 'topic', item: null } : { kind: 'question', item: null })}>
              <Icon name="plus"/>{showTopics ? 'Thêm chủ đề' : 'Thêm câu hỏi'}</button>
          </div>
        </header>
        <section className="l-box bbox" aria-labelledby="question-list-title">
          <div className="bbar">
            <div className="bank-filters btools">
              {showTopics ? <>
                <label className="bselect"><select aria-label="Trạng thái chủ đề" value={topicStatus}
                  onChange={event => { setTopicStatus(event.target.value); setTopicPage(1); }}>
                  <option value="">Tất cả trạng thái</option><option value="true">Đang dùng</option>
                  <option value="false">Ngừng dùng</option>
                </select><Icon name="down"/></label>
                <button className="breset" disabled={!topicStatus} onClick={() => { setTopicStatus(''); setTopicPage(1); }}>
                  <Icon name="x"/>Xóa bộ lọc</button>
              </> : <>
            <label className="bselect"><select aria-label="Chủ đề" name="bank_topic" value={query.topic_id ?? ''} onChange={(event) => read({ ...query, topic_id: event.target.value || null })}>
                <option value="">Tất cả chủ đề</option>
                {topics.map((topic) => <option key={topic.topic_id} value={topic.topic_id}>{topic.name}</option>)}
              </select><Icon name="down"/></label>
            <label className="bselect"><select aria-label="Độ khó" name="bank_difficulty" value={query.difficulty ?? ''} onChange={(event) => read({ ...query, difficulty: (event.target.value || null) as Difficulty | null })}>
                <option value="">Tất cả độ khó</option>
                {Object.entries(difficultyLabels).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
              </select><Icon name="down"/></label>
            <label className="bselect"><select aria-label="Trạng thái" name="bank_active" value={String(query.active ?? '')} onChange={(event) => {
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
              </select><Icon name="down"/></label>
            <button type="button" className="breset" disabled={!filtered} onClick={() => read(allFilters)}><Icon name="x"/>Xóa bộ lọc</button>
              </>}
            </div>
            <button className="bico" aria-label="Làm mới" title="Làm mới" disabled={busy} onClick={reload}><Icon name="refresh"/></button>
          </div>
          {topicError && <p className="balert" role="alert">Chưa tải được chủ đề. <button onClick={reload}>Thử lại</button></p>}
          {showTopics ? <>
            <div className="bscroll" tabIndex={0} key={topicPage}>
              {visibleTopics.length ? <BankList rows={[]} topics={topics} topicList={visibleTopics} locked={pending !== null} edit={edit}
                filterTopic={id => {
                  setShowTopics(false);
                  read({ ...allFilters, topic_id: id });
                }}/>
                : <p className="bempty">Chưa có chủ đề phù hợp.</p>}
            </div>
            <div className="bpage"><span>{listedTopics.length} chủ đề</span><nav className="bflex">
              <button className="vbtn" disabled={!offset} onClick={() => setTopicPage(topicPage - 1)}>Trang trước</button>
              <b>Trang {topicPage}</b>
              <button className="vbtn" disabled={offset + BANK_PAGE_SIZE >= listedTopics.length} onClick={() => setTopicPage(topicPage + 1)}>Trang tiếp</button>
            </nav></div>
          </> : <>
        <div ref={list} className="bank-list bscroll" tabIndex={0} aria-busy={busy}>
          {rows.length > 0 && <BankList rows={rows} topics={topics} locked={busy || pending !== null} edit={edit}/>}
          {busy && rows.length === 0 && <p className="bempty" role="status">Đang tải câu hỏi…</p>}
          {!busy && !error && rows.length === 0 && <p className="bempty">{filtered ? 'Không có câu hỏi khớp bộ lọc.' : 'Chưa có câu hỏi.'}</p>}
        </div>
        {error && <div className="balert bline" role="alert"><p>{error}</p><button type="button" className="vbtn" disabled={busy}
          onClick={() => read(query, request.cursors, request.scrollTop)}>Thử lại</button></div>}
        <div className="bank-pagination bpage">
          <p role="status" aria-live="polite" aria-atomic="true">
            {busy && <span>Đang tải… · </span>}
            {page !== null && rows.length > 0 && <span>Đang xem {firstRow}–{firstRow + rows.length - 1} · </span>}
            {page !== null && rows.length === 0 && <span>0 câu · </span>}
            Tối đa {BANK_PAGE_SIZE} câu/trang
          </p>
          <nav className="bflex" aria-label="Phân trang ngân hàng câu hỏi">
            <button type="button" className="vbtn" disabled={busy || page === null || cursors.length === 1} onClick={() => changePage('previous')}>Trang trước</button>
            <span aria-current="page">Trang {cursors.length}</span>
            <button type="button" className="vbtn" disabled={busy || !page?.has_more} onClick={() => changePage('next')}>Trang tiếp</button>
          </nav>
        </div>
          </>}
        </section>
        <div className="bnote"><Icon name="info"/>Thay đổi chỉ áp dụng cho đề mới. Đề đã phát và điểm đã chấm được giữ nguyên.</div>
      </>}
    </BankShell>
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
