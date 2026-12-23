/** @file Đọc từng trang chi tiết của bài đã công bố kết quả. */

import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import type { AttemptItem, ResultItem } from '../../shared/desktop-api';

const RESULT_PAGE_SIZE = 5;
type ReviewedItem = AttemptItem & Pick<ResultItem, 'selected_option' | 'is_correct' | 'correct_option'>;

/**
 * @brief Trình bày câu đã công bố, ghi rõ lựa chọn và đáp án thay vì chỉ dùng màu.
 * @param item Câu gốc và kết quả cùng position đã được đối chiếu.
 * @return Thẻ xem lại một câu, không cho sửa đáp án.
 */
function ReviewedQuestion({ item }: { item: ReviewedItem }) {
  let status = 'incorrect';
  let statusLabel = '✕ Sai';
  let selectedLabel = 'Đã chọn ' + item.selected_option;
  if (item.selected_option === null) {
    status = 'blank';
    statusLabel = '— Bỏ trống';
    selectedLabel = 'Chưa trả lời';
  } else if (item.is_correct) {
    status = 'correct';
    statusLabel = '✓ Đúng';
  }
  let correctOption = item.correct_option;
  if (item.is_correct && item.selected_option !== null) {
    correctOption = item.selected_option;
  }

  return <article className="result-detail-item" id={`result-question-${item.position}`} tabIndex={-1}
    aria-labelledby={`result-question-title-${item.position}`}>
    <header className="result-question-heading">
      <h3 id={`result-question-title-${item.position}`}>Câu {item.position}<span>{item.topic_name}</span></h3>
      <span className="result-question-status" data-result={status}>{statusLabel}</span>
    </header>
    <div className="result-question-content">
      <p className="result-question-prompt">{item.prompt}</p>
      <div>
        <ul className="result-options">{Object.entries(item.options).map(([choice, text]) => {
          let optionStatus: 'correct' | 'incorrect' | undefined;
          let label: string | undefined;
          if (choice === correctOption) {
            optionStatus = 'correct';
            label = '✓ Đáp án đúng';
            if (choice === item.selected_option) {
              label = '✓ Bạn chọn · Đúng';
            }
          } else if (choice === item.selected_option) {
            optionStatus = 'incorrect';
            label = '✕ Bạn chọn · Sai';
          }
          return <li key={choice} data-result={optionStatus}>
            <span className="result-option-letter">{choice}</span><span>{text}</span>
            {label && <span className="result-option-status">{label}</span>}
          </li>;
        })}</ul>
        <p className="result-answer-summary">{selectedLabel} · Đáp án đúng: <strong>{correctOption}</strong></p>
      </div>
    </div>
  </article>;
}

/**
 * @brief Xem lại từng trang năm câu bằng API vị trí hiện có, chỉ ghép đề/kết quả khớp nhau.
 * @param attemptId Bài của chính chủ đã được xác nhận công bố ở màn điểm.
 * @param totalCount Tổng câu từ điểm máy chủ, dùng cho phân trang và nhảy đến câu.
 * @param children Nút ẩn chi tiết do màn kết quả sở hữu, giữ callback hiện có.
 * @return Phần chi tiết có phân trang, trạng thái đọc/lỗi và thử lại trang hiện tại.
 */
export function ResultDetails({ attemptId, totalCount, children }: { attemptId: string; totalCount: number; children: ReactNode }) {
  const [rows, setRows] = useState<ReviewedItem[]>([]);
  const [page, setPage] = useState(1);
  const [selectedPosition, setSelectedPosition] = useState(1);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const section = useRef<HTMLElement>(null);
  const focusPosition = useRef<number | null>(null);
  const pageCount = Math.ceil(totalCount / RESULT_PAGE_SIZE);
  const after = (page - 1) * RESULT_PAGE_SIZE;
  const end = Math.min(after + RESULT_PAGE_SIZE, totalCount);

  /** @brief Đưa focus/cuộn đến đầu phần xem lại hoặc câu vừa chọn sau khi trang đã sẵn sàng. */
  function focusReview(): void {
    const position = focusPosition.current;
    if (position === null) {
      return;
    }
    let target = section.current?.querySelector<HTMLElement>('#result-detail-title');
    if (position > 0) {
      target = section.current?.querySelector<HTMLElement>(`#result-question-${position}`);
    }
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: 'start' });
    focusPosition.current = null;
  }

  /**
   * @brief Thay trang đang xem, xóa nội dung cũ trước khi đổi nhãn trang.
   * @param target Trang đích trong các trang được tính từ tổng câu.
   * @param position Câu cần focus; 0 là tiêu đề phần xem lại.
   */
  function navigate(target: number, position = 0): void {
    if (busy) {
      return;
    }
    focusPosition.current = position;
    let selected = position;
    if (selected === 0) {
      selected = (target - 1) * RESULT_PAGE_SIZE + 1;
    }
    setSelectedPosition(selected);
    if (target === page) {
      focusReview();
      return;
    }
    setRows([]);
    setError('');
    setBusy(true);
    setPage(target);
  }

  useEffect(() => {
    let active = true;
    setRows([]);
    setBusy(true);
    setError('');

    /** @brief Lấp đầy trang hiển thị nếu giới hạn byte khiến API trả ít hơn số câu yêu cầu. */
    async function read(): Promise<void> {
      const paired: ReviewedItem[] = [];
      let cursor = after;
      while (cursor < end) {
        const limit = end - cursor;
        const questionReply = await window.desktop.listAttemptItems({
          attempt_id: attemptId, after_position: cursor, limit,
        });
        if (!active) {
          return;
        }
        const questions = questionReply.body;
        if (!questionReply.ok || questions?.attempt_id !== attemptId || questions.items.length === 0 ||
            questions.items.length > limit ||
            questions.items.some((item, index) => item.position !== cursor + index + 1)) {
          throw new Error('Attempt page unavailable');
        }
        const lastPosition = cursor + questions.items.length;
        let expectedNext: number | null = null;
        if (lastPosition < totalCount) {
          expectedNext = lastPosition;
        }
        if (questions.next_after_position !== expectedNext) {
          throw new Error('Attempt cursor does not match page');
        }
        const resultReply = await window.desktop.listResultItems({
          attempt_id: attemptId, after_position: cursor, limit: questions.items.length,
        });
        if (!active) {
          return;
        }
        const graded = resultReply.body;
        if (!resultReply.ok || graded?.attempt_id !== attemptId || graded.items.length !== questions.items.length ||
            graded.next_after_position !== questions.next_after_position ||
            graded.items.some((item, index) => item.position !== questions.items[index].position)) {
          throw new Error('Result page does not match attempt');
        }
        paired.push(...questions.items.map((question, index) => ({ ...question, ...graded.items[index] })));
        cursor = lastPosition;
      }
      setRows(paired);
    }

    void read().catch(() => {
      if (active) {
        setError('Chưa đọc được phần chi tiết. Hãy thử lại.');
      }
    }).finally(() => {
      if (active) {
        setBusy(false);
      }
    });
    return () => { active = false; };
  }, [attemptId, after, end, totalCount, retry]);

  useEffect(() => {
    if (!busy && !error) {
      focusReview();
    }
  }, [busy, error, rows]);

  const visiblePages = Array.from({ length: pageCount }, (_, index) => index + 1).filter((number) =>
    number === 1 || number === pageCount || Math.abs(number - page) <= 1 ||
    (page <= 3 && number <= 3) || (page >= pageCount - 2 && number >= pageCount - 2));

  return <section className="result-details" ref={section} aria-labelledby="result-detail-title" aria-busy={busy}>
    <div className="result-review-toolbar">
      <div><h2 id="result-detail-title" tabIndex={-1}>Xem lại bài làm</h2>
        <p className="result-page-range" role="status" aria-live="polite" aria-atomic="true">
          Câu {after + 1}–{end} trong tổng số {totalCount} câu · Trang {page}/{pageCount}
        </p>
      </div>
      <div className="result-review-actions"><label className="result-jump">Đến câu <select name="result_question" disabled={busy} value={selectedPosition}
        onChange={(event) => {
          const position = Number(event.target.value);
          navigate(Math.ceil(position / RESULT_PAGE_SIZE), position);
        }}>
        {Array.from({ length: totalCount }, (_, index) => <option key={index + 1} value={index + 1}>Câu {index + 1}</option>)}
      </select></label>{children}</div>
    </div>
    {busy && <p role="status">Đang đọc chi tiết…</p>}
    {error && <p className="notice error" role="alert">{error} <button className="secondary" onClick={() => setRetry(retry + 1)}>Thử lại chi tiết</button></p>}
    {!busy && !error && <div className="result-question-list">{rows.map((item) => <ReviewedQuestion key={item.position} item={item} />)}</div>}
    {pageCount > 1 && <nav className="result-pagination list-pagination" aria-label="Phân trang câu hỏi">
      <button className="secondary" disabled={busy || page === 1} onClick={() => navigate(page - 1)}>Trang trước</button>
      {visiblePages.map((number, index) => {
        let current: 'page' | undefined;
        if (number === page) {
          current = 'page';
        }
        return <Fragment key={number}>
          {index > 0 && number > visiblePages[index - 1] + 1 && <span aria-hidden="true">…</span>}
          <button className="secondary result-page-number" aria-label={`Trang ${number}`} aria-current={current}
            disabled={busy} onClick={() => navigate(number)}>{number}</button>
        </Fragment>;
      })}
      <button className="secondary" disabled={busy || page === pageCount} onClick={() => navigate(page + 1)}>Trang tiếp</button>
    </nav>}
  </section>;
}
