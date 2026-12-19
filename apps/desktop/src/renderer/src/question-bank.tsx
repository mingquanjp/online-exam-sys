import { useEffect, useRef, useState } from 'react';
import type { DesktopAPI, Topic, Difficulty, Page, QuestionFilter, QuestionListItem } from '../../shared/desktop-api';
import './question-bank.css';

type Filters = Pick<QuestionFilter, 'topic_id' | 'difficulty' | 'active'>;
const allFilters: Filters = { topic_id: null, difficulty: null, active: null };
const difficultyLabels: Record<Difficulty, string> = { EASY: 'Dễ', MEDIUM: 'Trung bình', HARD: 'Khó' };

/**
 * @brief Hiển thị ngân hàng chỉ đọc sau khi App xác nhận phiên ADMIN.
 * @param api Hai lệnh đọc qua preload Electron, dùng cursor trả từ server.
 */
export function QuestionBank({ api }: { api: DesktopAPI }) {
  const [query, setQuery] = useState<QuestionFilter>({ ...allFilters, after_id: null });
  const [page, setPage] = useState<Page<QuestionListItem> | null>(null);
  const [topics, setTopics] = useState<Topic[]>([]);
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [topicError, setTopicError] = useState(false);
  const revision = useRef(0);
  const scroll = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let active = true;
    /** @brief Đọc hết các trang chủ đề active để bộ lọc dùng tên thay cho ID. */
    async function loadTopics(): Promise<void> {
      const rows: Topic[] = [];
      let cursor: string | null = null;
      try {
        do {
          const reply = await api.listCatalog({ after_id: cursor });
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
    const request = ++revision.current;
    void api.listAdminQuestions(query).then((reply) => {
      if (request !== revision.current) {
        return;
      }
      const result = reply.body;
      if (!reply.ok || result === null || (query.after_id !== null && result.next_after === query.after_id)) {
        if (reply.error?.code === 'FORBIDDEN' || reply.error?.code === 'AUTH_REQUIRED' ||
            reply.error?.code === 'LOCAL_AUTH_REQUIRED') {
          setPage(null);
          setError('Chỉ quản trị viên đang đăng nhập mới xem được ngân hàng.');
        } else {
          setError('Chưa tải được ngân hàng câu hỏi. Hãy thử lại.');
        }
        return;
      }
      setPage((previous) => {
        if (query.after_id === null || previous === null) {
          return result;
        }
        return { ...result, items: [...previous.items, ...result.items] };
      });
    }).catch(() => {
      if (request === revision.current) {
        setError('Chưa tải được ngân hàng câu hỏi. Hãy thử lại.');
      }
    }).finally(() => {
      if (request === revision.current) {
        setBusy(false);
      }
    });
    return () => { revision.current++; };
  }, [api, query]);

  /** @brief Đổi truy vấn, bỏ response cũ và cuộn về đầu khi đổi bộ lọc. */
  function read(filters: Filters, cursor: string | null = null): void {
    revision.current++;
    setBusy(true);
    setError('');
    if (cursor === null) {
      setPage(null);
      scroll.current?.scrollTo({ top: 0 });
    }
    setQuery({ ...filters, after_id: cursor });
  }

  /** @brief Tải lại trang đầu và danh sách chủ đề sau khi quản trị viên yêu cầu. */
  function reload(): void {
    read(query);
    setRefresh((value) => value + 1);
  }

  const filtered = query.topic_id !== null || query.difficulty !== null || query.active !== null;
  const rows = page?.items ?? [];
  const names = new Map(topics.map(({ topic_id, name }) => [topic_id, name]));

  return (
    <section className="bank" id="main" aria-labelledby="bank-title">
      <header className="bank-heading">
        <p>Quản trị nội dung</p>
        <h1 id="bank-title">Ngân hàng câu hỏi</h1>
        <p>Tra cứu nội dung và nguồn câu hỏi cho các bài thi.</p>
      </header>
      <div className="bank-notice">
        <span className="bank-notice-icon" aria-hidden="true">▤</span>
        <div><strong>Giữ nguyên đề đã phát</strong><p>Thay đổi ngân hàng chỉ áp dụng cho lần sinh đề tiếp theo. Đề đã phát và điểm đã chấm giữ nguyên.</p></div>
      </div>

      <section className="bank-panel" aria-labelledby="question-list-title">
        <div className="bank-controls">
          <div className="bank-controls-heading">
            <div><h2 id="question-list-title">Danh sách câu hỏi</h2><p>Lọc nội dung theo chủ đề, độ khó và trạng thái sử dụng.</p></div>
            <button type="button" className="bank-button bank-refresh" onClick={reload} disabled={busy}><span aria-hidden="true">↻</span> Làm mới</button>
          </div>
          <div className="bank-filters">
            <label>Chủ đề
              <select value={query.topic_id ?? ''} onChange={(event) => read({ ...query, topic_id: event.target.value || null })}>
                <option value="">Tất cả chủ đề</option>
                {topics.map((topic) => <option key={topic.topic_id} value={topic.topic_id}>{topic.name}</option>)}
              </select>
            </label>
            <label>Độ khó
              <select value={query.difficulty ?? ''} onChange={(event) => read({ ...query, difficulty: (event.target.value || null) as Difficulty | null })}>
                <option value="">Tất cả độ khó</option>
                {Object.entries(difficultyLabels).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
              </select>
            </label>
            <label>Trạng thái
              <select value={String(query.active ?? '')} onChange={(event) => {
                const value = event.target.value;
                let active: boolean | null = null;
                if (value !== '') {
                  active = value === 'true';
                }
                read({ ...query, active });
              }}>
                <option value="">Tất cả trạng thái</option>
                <option value="true">Đang dùng</option>
                <option value="false">Ngừng dùng</option>
              </select>
            </label>
            <button type="button" className="bank-button bank-clear" disabled={!filtered} onClick={() => read(allFilters)}>Xóa bộ lọc</button>
          </div>
          {topicError && <p className="bank-topic-error" role="status">Chưa tải được danh sách chủ đề. Chọn Làm mới để thử lại.</p>}
        </div>

        <div className="bank-counter" aria-live="polite"><span><strong>{rows.length} câu</strong> đã tải</span><span>Theo mã</span></div>
        <div ref={scroll} className="bank-scroll" aria-busy={busy}>
          {rows.length > 0 && <table className="bank-table" aria-label="Danh sách câu hỏi" role="table">
            <thead role="rowgroup"><tr role="row"><th scope="col">Nội dung câu hỏi</th><th scope="col">Chủ đề</th><th scope="col">Độ khó</th><th scope="col">Trạng thái</th></tr></thead>
            <tbody role="rowgroup">{rows.map((item) => (
              <tr key={item.question_id} role="row">
                <td role="cell" className="bank-question"><span className="bank-question-icon" aria-hidden="true">▤</span><div><span className="bank-id">#{item.question_id.padStart(3, '0')}</span><p>{item.prompt}</p></div></td>
                <td role="cell" className="bank-topic"><span aria-hidden="true" />{names.get(item.topic_id) ?? `Chủ đề #${item.topic_id}`}</td>
                <td role="cell" className="bank-difficulty"><span className={`bank-chip ${item.difficulty.toLowerCase()}`}>{difficultyLabels[item.difficulty]}</span></td>
                <td role="cell" className="bank-activity"><span className={`bank-chip ${item.active ? 'active' : 'inactive'}`}>{item.active ? 'Đang dùng' : 'Ngừng dùng'}</span></td>
              </tr>
            ))}</tbody>
          </table>}
          {busy && rows.length === 0 && <p className="bank-message" role="status">Đang tải câu hỏi…</p>}
          {error && <div className="bank-message" role="alert"><p>{error}</p><button type="button" className="bank-button" onClick={() => read(query, query.after_id)}>Thử lại</button></div>}
          {!busy && !error && rows.length === 0 && <p className="bank-message">{filtered ? 'Không có câu hỏi khớp bộ lọc.' : 'Chưa có câu hỏi.'}</p>}
        </div>
        {page?.has_more && <div className="bank-pagination">
          <span>Đã tải {rows.length} câu</span>
          <button type="button" className="bank-button" disabled={busy} onClick={() => read(query, page.next_after)}>{busy ? 'Đang tải…' : 'Xem thêm'}</button>
        </div>}
      </section>
    </section>
  );
}
