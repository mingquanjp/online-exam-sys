/** Xem lại bài đã công bố. Chỉ tải nội dung nhóm 5 câu đang xem. */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { AttemptItem, PublishedResult, ResultItem } from '../../shared/desktop-api';
import { Icon } from './room-icon';
import { resultDates, resultDecimals, resultReasons } from './result-history';

const RESULT_PAGE_SIZE = 5;
/**
 * @brief Phân loại trạng thái câu từ kết quả máy chủ, không tự chấm lại đáp án.
 * @param item Lựa chọn và kết quả đã công bố của một câu.
 * @return Nhãn CSS tương ứng đúng, sai hoặc bỏ trống.
 */
function questionState(item: ResultItem) {
  if (item.selected_option === null) {
    return 'blank13';
  }
  if (item.is_correct) {
    return 'good';
  }
  return 'bad';
}
const labels = { good: 'Đúng', bad: 'Sai', blank13: 'Bỏ trống' };
const signs = { good: 'check', bad: 'x', blank13: 'minus' } as const;

/**
 * @brief Đọc đủ dải vị trí qua API có thể trả trang ngắn, kiểm đúng bài và cursor.
 * @param request API chỉ đọc kết quả hoặc nội dung đề có sẵn trong bridge.
 * @param result Kết quả đã công bố do máy chủ trả về.
 * @param start Vị trí đã đọc trước dải cần lấy.
 * @param end Vị trí cuối cùng cần lấy, bao gồm vị trí này.
 * @param signal Hủy nhận dữ liệu cũ khi đổi bài, đổi nhóm câu hoặc rời màn hình.
 * @return Các hàng liên tiếp trong dải; ném lỗi nếu phản hồi không khớp.
 */
async function readRange<T extends { position: number }>(
  request: (args: { attempt_id: string; after_position: number; limit: number }) =>
    Promise<{ ok: boolean; body: { attempt_id: string; items: T[]; next_after_position: number | null; has_more: boolean } | null }>,
  result: PublishedResult, start: number, end: number, signal: AbortSignal,
) {
  const rows: T[] = [];
  while (start < end) {
    const limit = Math.min(RESULT_PAGE_SIZE, end - start);
    const reply = await request({ attempt_id: result.attempt_id, after_position: start, limit });
    signal.throwIfAborted();
    const data = reply.body;
    if (!reply.ok || data?.attempt_id !== result.attempt_id || !data.items.length || data.items.length > limit ||
        data.items.some((item, i) => item.position !== start + i + 1)) {
      throw new Error('Invalid result page');
    }
    start += data.items.length;
    const more = start < result.score.total_count;
    let expectedCursor: number | null = null;
    if (more) {
      expectedCursor = start;
    }
    if (data.has_more !== more || data.next_after_position !== expectedCursor) {
      throw new Error('Invalid result cursor');
    }
    rows.push(...data.items);
  }
  return rows;
}

/**
 * @brief Hiển thị từng câu và bản đồ kết quả, chỉ tải nội dung nhóm đang xem.
 * @param result Kết quả của chính chủ đã được máy chủ xác nhận công bố.
 * @return Màn xem lại chỉ đọc; điểm dùng nguyên giá trị máy chủ.
 */
export function ResultDetails({ result }: { result: PublishedResult }) {
  const { correct_count: correct, total_count: total, score_text: score } = result.score;
  const [index, select] = useState(0);
  const [items, setItems] = useState<ResultItem[]>([]);
  const [questions, setQuestions] = useState<AttemptItem[]>([]);
  const [retry, setRetry] = useState(0);
  const [mapError, setMapError] = useState(false);
  const [pageError, setPageError] = useState(false);
  const card = useRef<HTMLElement>(null);
  const start = Math.floor(index / RESULT_PAGE_SIZE) * RESULT_PAGE_SIZE;

  useEffect(() => {
    const controller = new AbortController();
    setMapError(false);
    setItems([]);
    void readRange<ResultItem>(window.desktop.listResultItems, result, 0, total, controller.signal)
      .then(rows => {
        if (rows.filter(item => item.is_correct).length !== correct) {
          throw new Error('Invalid score');
        }
        if (!controller.signal.aborted) {
          setItems(rows);
        }
      }).catch(() => {
        if (!controller.signal.aborted) {
          setMapError(true);
        }
      });
    return () => controller.abort();
  }, [result, total, correct, retry]);

  useEffect(() => {
    const controller = new AbortController();
    setPageError(false);
    setQuestions([]);
    void readRange<AttemptItem>(window.desktop.listAttemptItems, result, start, Math.min(total, start + RESULT_PAGE_SIZE), controller.signal)
      .then(rows => {
        if (!controller.signal.aborted) {
          setQuestions(rows);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setPageError(true);
        }
      });
    return () => controller.abort();
  }, [result, start, total, retry]);

  const tiles = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const list = tiles.current;
    const current = list?.children[index];
    if (!list || !current) {
      return;
    }
    const box = list.getBoundingClientRect();
    const tile = current.getBoundingClientRect();
    if (tile.top < box.top) {
      list.scrollTop += tile.top - box.top - 6;
    } else if (tile.bottom > box.bottom) {
      list.scrollTop += tile.bottom - box.bottom + 6;
    }
  }, [index, items]);

  /** @brief Chọn câu trong phạm vi bài và đưa focus về thẻ xem lại. @param next Chỉ số câu bắt đầu từ 0. */
  function go(next: number) {
    if (next < 0 || next >= total) {
      return;
    }
    select(next);
    card.current?.focus({ preventScroll: true });
    card.current?.scrollIntoView({ block: 'nearest' });
  }
  useEffect(() => {
    /** @brief Chỉ điều hướng bằng phím khi focus nằm trong thẻ câu hỏi. @param event Sự kiện bàn phím hiện tại. */
    function key(event: KeyboardEvent) {
      if (event.altKey || event.ctrlKey || event.metaKey || !card.current?.contains(event.target as Node)) {
        return;
      }
      if (event.key === 'ArrowRight') {
        go(index + 1);
      }
      if (event.key === 'ArrowLeft') {
        go(index - 1);
      }
    }
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, [index, total]);

  const item = items[index];
  const q = questions.find(question => question.position === index + 1);
  const blank = items.filter(i => i.selected_option === null).length;
  const wrong = items.filter(i => questionState(i) === 'bad');
  const nextWrong = wrong.find(i => i.position > index + 1) ?? wrong.find(i => i.position !== index + 1);
  let answer = item?.correct_option;
  if (item?.is_correct) {
    answer = item.selected_option ?? undefined;
  }
  const error = mapError || pageError;
  let content: ReactNode;
  if (error) {
    content = <div role="alert">Chưa đọc được phần chi tiết. <button className="vbtn" onClick={() => setRetry(retry + 1)}>Thử lại chi tiết</button></div>;
  } else if (!item || !q) {
    content = <p role="status">Đang đọc chi tiết…</p>;
  } else {
    content = <div className="result-detail-item" id={'result-question-' + q.position}>
            <h2 id="result-detail-title">{q.prompt}</h2>
            <ul>{Object.entries(q.options).map(([choice, text]) => {
              const right = choice === answer;
              const mine = choice === item.selected_option;
              let label = 'Bạn chọn · Sai';
              let optionClass = '';
              let optionResult: 'correct' | 'incorrect' | undefined;
              let optionIcon: 'check' | 'x' = 'x';
              if (right) {
                label = 'Đáp án đúng';
                if (mine) {
                  label = 'Bạn chọn · Đúng';
                }
                optionClass = 'good';
                optionResult = 'correct';
                optionIcon = 'check';
              } else if (mine) {
                optionClass = 'bad';
                optionResult = 'incorrect';
              }
              return <li key={choice} className={'opt ' + optionClass} data-result={optionResult}>
                <strong>{choice}</strong><span>{text}</span>
                {(right || mine) && <div className="rlabel result-option-status"><Icon name={optionIcon}/>{label}</div>}
              </li>;
            })}</ul>
          </div>;
  }
  return <div className="paper result-details">
    <article className="l-box task rtask" tabIndex={-1} ref={card} aria-label="Xem lại bài làm">
      <div className="qbar" aria-live="polite"><div><b>Câu {index + 1}</b> / {total}</div>
        {item && <span className={'badge13 result-question-status ' + questionState(item)}>
          <Icon name={signs[questionState(item)]}/>{labels[questionState(item)]}</span>}
      </div>
      <div className="content">
        {content}
      </div>
      <div className="qnav">
        <button className="vbtn" disabled={!index} onClick={() => go(index - 1)}><Icon name="prev"/>Câu trước</button>
        <span className="rtiny">Xem lại bài làm</span>
        <button className="vbtn blue" disabled={index + 1 === total} onClick={() => go(index + 1)}>Câu tiếp<Icon name="next"/></button>
      </div>
    </article>
    <aside className="l-box rmap results-summary">
      <div className="rscore"><div className="gauge" data-testid="personal-score">
        <svg viewBox="0 0 120 120" fill="none" strokeWidth="8" aria-hidden="true">
          <circle cx="60" cy="60" r="54" stroke="#e5edfa"/>
          <circle cx="60" cy="60" r="54" stroke="var(--action)" strokeLinecap="round" pathLength="100" strokeDasharray={100 * correct / total + ' 100'}/>
        </svg><b>{resultDecimals.format(Number(score))}</b> / 10</div>
        <div className="rstats">
          <span className="good"><i/>Đúng<b>{correct}</b></span>
          <span className="bad"><i/>Sai<b>{items.length ? wrong.length : '…'}</b></span>
          <span className="blank13"><i/>Bỏ trống<b>{items.length ? blank : '…'}</b></span>
        </div>
      </div>
      <div className="rmeta"><b>{resultReasons[result.finalize_reason]}</b><span>{resultDates.format(result.finalized_at)}</span></div>
      {nextWrong && <div className="sendArea"><button className="vbtn navy" onClick={() => go(nextWrong.position - 1)}>
        Xem câu sai tiếp theo<Icon name="next"/></button></div>}
      <h2>Danh sách câu hỏi</h2>
      <div className="tiles12" ref={tiles}>{items.map((row, i) =>
        <button key={row.position} className={questionState(row)} aria-current={index === i ? 'step' : undefined}
          aria-label={'Câu ' + row.position + ' · ' + labels[questionState(row)]} onClick={() => go(i)}>{row.position}</button>)}</div>
    </aside>
  </div>;
}
