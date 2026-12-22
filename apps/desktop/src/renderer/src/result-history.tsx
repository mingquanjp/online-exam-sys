import { useEffect, useState } from 'react';
import type { PublishedResult } from '../../shared/desktop-api';

export const resultReasons = { EARLY_SUBMIT: 'Nộp sớm', TIME_EXPIRED: 'Hết thời gian', HOST_END: 'Chủ phòng kết thúc' };
export const resultDates = new Intl.DateTimeFormat('vi-VN', { dateStyle: 'short', timeStyle: 'medium' });
export const resultDecimals = new Intl.NumberFormat('vi-VN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/**
 * @brief Liệt kê kết quả đã công bố và vẽ điểm từ chính các hàng đã tải.
 * @param props Nhãn và callback về màn gọi, hoặc vào chi tiết của một bài.
 */
export function ResultHistoryList({ onBack, onSelect, backLabel }: { onBack(): void; onSelect(id: string): void; backLabel: string }) {
  const [items, setItems] = useState<PublishedResult[]>([]);
  const [after, setAfter] = useState<string | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    let active = true;
    setBusy(true);
    setError('');
    void window.desktop.listHistory({ after_id: after }).then((reply) => {
      if (!active) {
        return;
      }
      if (!reply.ok || reply.body === null ||
          (after !== null && reply.body.items.some((item) => BigInt(item.attempt_id) >= BigInt(after)))) {
        throw new Error('History unavailable');
      }
      const page = reply.body;
      setItems((current) => after === null ? page.items : [...current, ...page.items]);
      setNext(page.next_after);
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

  return <section className="results-page" aria-labelledby="history-title">
    <header className="results-heading">
      <div className="page-heading"><button className="link page-back" onClick={onBack}>{backLabel}</button><h1 id="history-title">Lịch sử cá nhân</h1></div>
      <button className="secondary" disabled={busy} onClick={() => { setAfter(null); setRefresh(refresh + 1); }}>Làm mới lịch sử</button>
    </header>
    {items.length > 0 && <>
      <section className="results-card" aria-labelledby="history-chart-title">
        <h2 id="history-chart-title">Điểm theo lượt</h2>
        <p>Thang điểm 0–10 · {items.length} lượt đã tải, từ cũ đến mới.</p>
        <ol className="history-bars" tabIndex={0} aria-label="Điểm các lượt đã tải, từ cũ đến mới">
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
    {busy && <p role="status">Đang đọc lịch sử…</p>}
    {error && <p role="alert">{error} <button className="secondary" onClick={() => setRefresh(refresh + 1)}>Thử lại lịch sử</button></p>}
    {!busy && !error && items.length === 0 && <p>Chưa có kết quả đã công bố.</p>}
    {!busy && !error && next !== null && <button className="secondary" onClick={() => setAfter(next)}>Xem thêm lượt</button>}
  </section>;
}
