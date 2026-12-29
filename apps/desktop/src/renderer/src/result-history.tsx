/** @file Điều phối trang lịch sử và chọn bài để xem chi tiết. */

import { useEffect, useRef, useState } from 'react';
import type { Page, PublishedResult } from '../../shared/desktop-api';
import { ResultShell } from './result-shell';
import { Icon } from './room-icon';

const chartDate = new Intl.DateTimeFormat('vi-VN', { day: '2-digit', month: '2-digit' });
const rowDate = new Intl.DateTimeFormat('vi-VN', { dateStyle: 'short' });
const rowTime = new Intl.DateTimeFormat('vi-VN', { timeStyle: 'medium' });

export const resultReasons = { EARLY_SUBMIT: 'Nộp sớm', TIME_EXPIRED: 'Hết thời gian', HOST_END: 'Chủ phòng kết thúc' };
export const resultDates = new Intl.DateTimeFormat('vi-VN', { dateStyle: 'short', timeStyle: 'medium' });
export const resultDecimals = new Intl.NumberFormat('vi-VN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const HISTORY_PAGE_SIZE = 6;

/**
 * @brief Phân trang kết quả đã công bố bằng cursor và vẽ điểm từ đúng trang đang xem.
 * @param props Callback về danh sách phòng hoặc vào chi tiết của một bài.
 * @return Danh sách và biểu đồ của trang hiện tại cùng các nút chuyển trang.
 */
export function ResultHistoryList({ onHome, onSelect, hidden }: { hidden: boolean; onHome(): void; onSelect(id: string): void }) {
  const [page, setPage] = useState<Page<PublishedResult> | null>(null);
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const after = cursors[cursors.length - 1];
  const historyStart = useRef<HTMLDivElement>(null);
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
      window.scrollTo({ top: 0, behavior: 'instant' });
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

  const [highlight, setHighlight] = useState<string | null>(null);
  const returnTo = useRef<string | null>(null);
  useEffect(() => {
    if (!hidden && returnTo.current) {
      document.getElementById('history-' + returnTo.current)?.focus();
      returnTo.current = null;
    }
  }, [hidden]);
  if (hidden) {
    return null;
  }

  /** @brief Lưu lượt đang mở để khôi phục focus khi quay lại lịch sử. @param id Mã bài đã công bố. */
  function select(id: string) {
    returnTo.current = id;
    setHighlight(null);
    onSelect(id);
  }
  /** @brief Liên kết cột biểu đồ và dòng cùng mã bài bằng hover/focus. @param id Mã bài trên trang hiện tại. @return Callback tương tác chỉ ở UI. */
  function highlightProps(id: string) {
    return {
      onMouseEnter: () => setHighlight(id), onMouseLeave: () => setHighlight(null),
      onFocus: () => setHighlight(id), onBlur: () => setHighlight(null),
      onClick: () => select(id),
    };
  }
  const average = items.reduce((sum, item) => sum + Number(item.score.score_text), 0) / (items.length || 1);
  return <ResultShell section="history" title="Lịch sử cá nhân" onHome={onHome} start={historyStart}>
    <header className="l-hero hhead results-heading">
      <h1 id="history-title">Lịch sử cá nhân</h1>
      {!error && <button className="vbtn" disabled={loading} aria-label="Làm mới lịch sử" onClick={() => {
        setCursors([null]);
        setPage(null);
        scrollAfterPage.current = false;
        setRefresh(value => value + 1);
      }}><Icon name="refresh"/><span>Làm mới lịch sử</span></button>}
    </header>
    {items.length > 0 && <section className="l-box hist hgraph">
      <div className="havg"><h2>Điểm trung bình</h2><b>{resultDecimals.format(average)} <small>/ 10</small></b>
        <span>{items.length} lượt trên trang này</span></div>
      <div className="htrend">
        <div className="hcaption"><h2 id="history-chart-title">Điểm theo lượt</h2>
          <div className="hlegend"><span className="test"><i/>Thi phòng</span><span className="train"><i/>Luyện tập</span></div>
        </div>
        <div className="hbars history-bars" role="group" aria-label="Điểm trên trang này từ cũ đến mới">
          {[10, 5, 0].map(v => <div key={v} className="hgrid" style={{ bottom: v * 10 + '%' }}><small>{v}</small></div>)}
          {[...items].reverse().map(item => {
            const score = resultDecimals.format(Number(item.score.score_text));
            const kind = item.kind === 'EXAM' ? 'test' : 'train';
            const label = (item.kind === 'EXAM' ? 'Phòng #' + item.room_id : 'Luyện tập') + ' · ' +
              resultDates.format(item.finalized_at) + ' · ' + score + ' điểm';
            return <button key={item.attempt_id} title={label} aria-label={label}
              className={kind + (highlight === item.attempt_id ? ' linked' : '')} {...highlightProps(item.attempt_id)}>
              <span style={{ height: Number(item.score.score_text) * 10 + '%' }}><b>{score}</b></span>
              <em>{chartDate.format(item.finalized_at)}</em>
            </button>;
          })}
        </div>
      </div>
    </section>}
    {loading && <p role="status">Đang đọc lịch sử…</p>}
    {error && <p role="alert">{error} <button className="vbtn" onClick={() => {
      setError('');
      setRefresh(value => value + 1);
    }}>Thử lại lịch sử</button></p>}
    <section className="l-box hist">
      <div className="htools"><h2>Kết quả đã công bố</h2><span>Mới nhất trước</span></div>
      <div className="hrow hcols"><span>Bài làm</span><span>Thời điểm chốt</span><span className="reason">Lý do chốt</span>
        <span>Câu đúng</span><span>Điểm / 10</span><span/></div>
      {!loading && !error && !items.length && <p className="hempty">Chưa có kết quả đã công bố.</p>}
      <ul className="history-list">{items.map(item => {
        const exam = item.kind === 'EXAM';
        return <li key={item.attempt_id}>
          <button aria-label={'Xem kết quả #' + item.attempt_id} aria-labelledby={'history-info-' + item.attempt_id}
            id={'history-' + item.attempt_id} {...highlightProps(item.attempt_id)}
            className={'hrow ' + (exam ? 'test' : 'train') + (highlight === item.attempt_id ? ' linked' : '')}>
            <span hidden id={'history-info-' + item.attempt_id}>
              Xem kết quả {exam ? 'phòng ' + item.room_id : 'luyện tập'}, {rowDate.format(item.finalized_at)}
              {' ' + rowTime.format(item.finalized_at)}, {item.score.correct_count} trên {item.score.total_count} câu đúng,
              {' ' + resultDecimals.format(Number(item.score.score_text))} điểm. {resultReasons[item.finalize_reason]}
            </span>
            <span className="hkind"><i><Icon name={exam ? 'rooms' : 'pencil'}/></i>{exam ? 'Phòng #' + item.room_id : 'Luyện tập'}</span>
            <time dateTime={new Date(item.finalized_at).toISOString()}>{rowDate.format(item.finalized_at)}
              <small>{rowTime.format(item.finalized_at)}</small></time>
            <span className="reason">{resultReasons[item.finalize_reason]}</span>
            <span className="hn">{item.score.correct_count} / {item.score.total_count}</span>
            <b className="hscore">{resultDecimals.format(Number(item.score.score_text))}</b>
            <span className="hopen"><span>Xem kết quả</span><Icon name="next"/></span>
          </button>
        </li>;
      })}</ul>
      <nav className="history-pagination hpages" aria-label="Phân trang lịch sử cá nhân">
        <button className="vbtn" disabled={loading || cursors.length === 1} onClick={() => changePage('previous')}>
          <Icon name="prev"/>Trang trước</button>
        <span aria-live="polite"><b aria-current="page">Trang {cursors.length}</b><small> · {pageDetails}</small></span>
        <button className="vbtn" disabled={loading || !page?.has_more} onClick={() => changePage('next')}>
          Trang tiếp<Icon name="next"/></button>
      </nav>
    </section>
  </ResultShell>;
}
