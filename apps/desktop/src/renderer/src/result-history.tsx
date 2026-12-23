/** @file Điều phối trang lịch sử và chọn bài để xem chi tiết. */

import { useEffect, useRef, useState } from 'react';
import type { Page, PublishedResult } from '../../shared/desktop-api';
import { Breadcrumbs } from './breadcrumbs';

export const resultReasons = { EARLY_SUBMIT: 'Nộp sớm', TIME_EXPIRED: 'Hết thời gian', HOST_END: 'Chủ phòng kết thúc' };
export const resultDates = new Intl.DateTimeFormat('vi-VN', { dateStyle: 'short', timeStyle: 'medium' });
export const resultDecimals = new Intl.NumberFormat('vi-VN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const HISTORY_PAGE_SIZE = 6;

/**
 * @brief Phân trang kết quả đã công bố bằng cursor và vẽ điểm từ đúng trang đang xem.
 * @param props Callback về danh sách phòng hoặc vào chi tiết của một bài.
 * @return Danh sách và biểu đồ của trang hiện tại cùng các nút chuyển trang.
 */
export function ResultHistoryList({ onHome, onSelect }: { onHome(): void; onSelect(id: string): void }) {
  const [page, setPage] = useState<Page<PublishedResult> | null>(null);
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const after = cursors[cursors.length - 1];
  const historyStart = useRef<HTMLElement>(null);
  const scrollAfterPage = useRef(false);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    let active = true;
    setBusy(true);
    setError('');
    void window.desktop.listHistory({ after_id: after, limit: HISTORY_PAGE_SIZE }).then((reply) => {
      if (!active) {
        return;
      }
      if (!reply.ok || reply.body === null ||
          (after !== null && reply.body.items.some((item) => BigInt(item.attempt_id) >= BigInt(after)))) {
        throw new Error('History unavailable');
      }
      setPage(reply.body);
    }).catch(() => {
      if (active) {
        setError('Chưa đọc được lịch sử cá nhân.');
      }
    }).finally(() => {
      if (active) {
        setBusy(false);
      }
    });
    return () => { active = false; };
  }, [after, refresh]);

  useEffect(() => {
    if (page !== null && scrollAfterPage.current) {
      historyStart.current?.scrollIntoView({ block: 'start' });
      scrollAfterPage.current = false;
    }
  }, [page]);

  const items = page?.items ?? [];
  const loading = busy || (page === null && error === '');

  /**
   * @brief Dùng cursor server như danh sách phòng; quay lại đọc trang cũ, không cộng dồn kết quả.
   * @param direction Hướng đi trong các cursor đã ghé.
   */
  function changePage(direction: 'previous' | 'next'): void {
    if (loading) {
      return;
    }
    if (direction === 'previous') {
      if (cursors.length === 1) {
        return;
      }
      setCursors(cursors.slice(0, -1));
    } else {
      if (page === null || !page.has_more || page.next_after === null) {
        return;
      }
      setCursors([...cursors, page.next_after]);
    }
    setPage(null);
    setError('');
    scrollAfterPage.current = true;
  }

  let pageDetails = 'Chưa tải được';
  if (loading) {
    pageDetails = 'Đang tải…';
  } else if (page !== null) {
    pageDetails = `${items.length} lượt`;
  }

  return <section className="results-page" aria-labelledby="history-title" ref={historyStart}>
    <header className="results-heading">
      <div className="page-heading"><Breadcrumbs onHome={onHome} current="Lịch sử cá nhân" /><h1 id="history-title">Lịch sử cá nhân</h1></div>
      {error === '' && <button className="secondary" disabled={loading} onClick={() => {
        setCursors([null]);
        setPage(null);
        setError('');
        scrollAfterPage.current = false;
        setRefresh(refresh + 1);
      }}>Làm mới lịch sử</button>}
    </header>
    {items.length > 0 && <>
      <section className="results-card" aria-labelledby="history-chart-title">
        <h2 id="history-chart-title">Điểm theo lượt</h2>
        <p>Thang điểm 0–10 · {items.length} lượt trên trang này, từ cũ đến mới.</p>
        <ol className="history-bars" tabIndex={0} aria-label="Điểm các lượt trên trang này, từ cũ đến mới">
          {[...items].reverse().map((item) => <li key={item.attempt_id}>
            <span className="history-bar-track" aria-hidden="true"><span style={{ height: Number(item.score.score_text) * 10 + '%' }} /></span>
            <span>{resultDecimals.format(Number(item.score.score_text))}</span>
          </li>)}
        </ol>
      </section>
      <section className="results-card history-results">
        <h2>Các lượt đã công bố</h2>
        <ul className="history-list">{items.map((item) => <li key={item.attempt_id}>
          <div className="history-meta"><strong>{item.kind === 'PRACTICE' ? 'Luyện tập' : 'Thi phòng'}</strong>
            <p>{resultDates.format(item.finalized_at)} · {resultReasons[item.finalize_reason]}</p></div>
          <p className="history-metric"><span>Số câu đúng</span><strong>{item.score.correct_count}/{item.score.total_count}</strong></p>
          <p className="history-metric history-score"><span>Điểm / 10</span><strong>{resultDecimals.format(Number(item.score.score_text))}</strong></p>
          <button className="secondary" onClick={() => onSelect(item.attempt_id)}>Xem kết quả #{item.attempt_id}</button>
        </li>)}</ul>
      </section>
    </>}
    {loading && <p role="status">Đang đọc lịch sử…</p>}
    {error && <p role="alert">{error} <button className="secondary" onClick={() => {
      setError('');
      setRefresh(refresh + 1);
    }}>Thử lại lịch sử</button></p>}
    {!loading && !error && items.length === 0 && <p>Chưa có kết quả đã công bố.</p>}
    <nav className="history-pagination list-pagination" aria-label="Phân trang lịch sử cá nhân">
      <button className="secondary" disabled={loading || cursors.length === 1}
        onClick={() => changePage('previous')}>Trang trước</button>
      <span aria-live="polite"><span aria-current="page">Trang {cursors.length}</span> · {pageDetails}</span>
      <button className="secondary" disabled={loading || !page?.has_more}
        onClick={() => changePage('next')}>Trang tiếp</button>
    </nav>
  </section>;
}
