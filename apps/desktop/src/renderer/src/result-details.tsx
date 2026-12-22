import { useEffect, useState } from 'react';
import type { AttemptItem, ResultItem } from '../../shared/desktop-api';

type ReviewedItem = AttemptItem & Pick<ResultItem, 'selected_option' | 'is_correct' | 'correct_option'>;

/**
 * @brief Ghép trang đề gốc với lựa chọn và phương án đúng được công bố cho chính chủ.
 * @param attemptId Bài đã được xác nhận công bố ở màn điểm.
 */
export function ResultDetails({ attemptId }: { attemptId: string }) {
  const [rows, setRows] = useState<ReviewedItem[]>([]);
  const [after, setAfter] = useState(0);
  const [next, setNext] = useState<number | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let active = true;
    setBusy(true);
    setError('');

    /** @brief Đọc đề trước để dùng đúng kích thước trang thực trả, kể cả khi đề bị giới hạn byte. */
    async function read(): Promise<void> {
      const questionReply = await window.desktop.listAttemptItems({ attempt_id: attemptId, after_position: after });
      if (!active) {
        return;
      }
      const questions = questionReply.body;
      if (!questionReply.ok || questions?.attempt_id !== attemptId ||
          questions.items.some((item, index) => item.position !== after + index + 1)) {
        throw new Error('Attempt page unavailable');
      }
      if (questions.items.length === 0) {
        setNext(null);
        return;
      }
      const resultReply = await window.desktop.listResultItems({
        attempt_id: attemptId, after_position: after, limit: questions.items.length,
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
      const paired = questions.items.map((question, index) => ({ ...question, ...graded.items[index] }));
      setRows((current) => [...current, ...paired]);
      setNext(graded.next_after_position);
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
  }, [attemptId, after, retry]);

  return <section className="results-card" aria-labelledby="result-detail-title">
    <h2 id="result-detail-title">Chi tiết từng câu</h2>
    {rows.map((item) => <article className="result-detail-item" key={item.position}>
      <h3>Câu {item.position} · {item.topic_name}</h3>
      <p>{item.prompt}</p>
      <ul>{Object.entries(item.options).map(([choice, text]) => {
        let status: 'correct' | 'incorrect' | undefined;
        let label: string | undefined;
        if (choice === item.correct_option || (choice === item.selected_option && item.is_correct)) {
          status = 'correct';
          label = 'Đáp án đúng';
        } else if (choice === item.selected_option) {
          status = 'incorrect';
          label = 'Đáp án đã chọn, sai';
        }
        return <li key={choice} data-result={status}>
          {choice}. {text}
          {label && <span className="result-option-status">, {label}</span>}
        </li>;
      })}</ul>
      <p>{item.selected_option === null ? 'Chưa trả lời' : 'Đã chọn ' + item.selected_option}</p>
    </article>)}
    {busy && <p role="status">Đang đọc chi tiết…</p>}
    {error && <p role="alert">{error} <button className="secondary" onClick={() => setRetry(retry + 1)}>Thử lại chi tiết</button></p>}
    {!busy && !error && next !== null &&
      <button className="secondary" onClick={() => setAfter(next)}>Xem thêm câu</button>}
  </section>;
}
