import { useEffect, useRef, useState } from 'react';
import type { AttemptItem, AttemptView, Choice, SavedAnswer } from '../../shared/desktop-api';
import './exam.css';

const choices = ['A', 'B', 'C', 'D'] as const;
const difficulties = { EASY: 'Dễ', MEDIUM: 'Trung bình', HARD: 'Khó' };
type Draft = { choice: Choice; state: 'saving' | 'unknown' | 'rejected' };

/** @brief Đọc snapshot và các trang đề theo cursor của máy chủ. */
async function readExam(attemptId: string, active: () => boolean) {
  const request = { attempt_id: attemptId };
  const result = await window.desktop.getAttempt(request);
  if (!result.ok || result.body?.attempt.attempt_id !== attemptId || !active()) {
    throw new Error('Attempt unavailable');
  }
  const { attempt, answers } = result.body;
  const deadline = performance.now() + attempt.remaining_ms;
  const items: AttemptItem[] = [];
  do {
    const page = await window.desktop.listAttemptItems({ ...request, after_position: items.length });
    if (!page.ok || page.body?.attempt_id !== attemptId || !active()) {
      throw new Error('Attempt page unavailable');
    }
    if (page.body.items.some((item, index) => item.position !== items.length + index + 1)) {
      throw new Error('Attempt positions do not match');
    }
    items.push(...page.body.items);
    if (!page.body.has_more) {
      break;
    }
    if (page.body.next_after_position !== items.length || items.length >= attempt.total_count) {
      throw new Error('Attempt cursor does not advance');
    }
  } while (active());
  if (items.length !== attempt.total_count) {
    throw new Error('Incomplete attempt');
  }
  return { attempt, answers, items, deadline };
}

/** @brief Màn S-007 dùng phiên đã xác thực, giữ lựa chọn hiện tại riêng với ACK đã commit. */
export function Exam({ attemptId, onBack, connected = true, backLabel = 'Về hoạt động' }: {
  attemptId: string; onBack: () => void; connected?: boolean; backLabel?: string;
}) {
  const [exam, setExam] = useState<(AttemptView & { items: AttemptItem[]; deadline: number }) | null>(null);
  const [reload, setReload] = useState(0);
  const [error, setError] = useState(false);
  const [position, setPosition] = useState(1);
  const [showList, setShowList] = useState(false);
  const [clock, setClock] = useState(performance.now());
  const [saved, setSaved] = useState(new Map<number, SavedAnswer>());
  const savedNow = useRef(new Map<number, SavedAnswer>());
  const [drafts, setDrafts] = useState(new Map<number, Draft>());
  const desired = useRef(new Map<number, Choice>());
  const flight = useRef(new Set<number>());
  const alive = useRef(false);

  useEffect(() => {
    alive.current = true;
    let disposed = false;
    const api = window.desktop;
    void api.getPendingOperations().then(async (pending) => {
      if (disposed) {
        return;
      }
      const view = await readExam(attemptId, () => !disposed);
      if (disposed) {
        return;
      }
      const unresolved = new Map<number, Draft>();
      for (const item of pending.items) {
        if (item.type === 'answer.save' && item.resource_id === attemptId && item.position !== null &&
            choices.includes(item.selected_option as Choice)) {
          unresolved.set(item.position, { choice: item.selected_option as Choice, state: 'unknown' });
        }
      }
      savedNow.current = new Map(view.answers.map((answer) => [answer.position, answer]));
      setSaved(savedNow.current);
      setDrafts(unresolved);
      setClock(performance.now());
      setExam(view);
    }).catch(() => {
      if (!disposed) {
        setError(true);
      }
    });
    return () => {
      disposed = true;
      alive.current = false;
    };
  }, [attemptId, reload]);

  useEffect(() => {
    if (exam === null) {
      return;
    }
    const timer = window.setInterval(() => setClock(performance.now()), 250);
    return () => window.clearInterval(timer);
  }, [exam]);

  /** @brief Gửi từng revision. Click nhanh chỉ đổi ý định chờ, ACK cũ cập nhật đúng lựa chọn đã gửi. */
  async function choose(at: number, choice: Choice): Promise<void> {
    if (!connected || exam === null || !exam.attempt.writable || performance.now() >= exam.deadline ||
        drafts.get(at)?.state === 'unknown' || drafts.get(at)?.state === 'rejected') {
      return;
    }
    desired.current.set(at, choice);
    setDrafts((rows) => new Map(rows).set(at, { choice, state: 'saving' }));
    if (flight.current.has(at)) {
      return;
    }
    flight.current.add(at);
    let previous = savedNow.current.get(at);
    let next = choice;
    let failed: Draft | null = null;
    try {
      while (next !== previous?.selected_option) {
        if (!alive.current) {
          return;
        }
        if (performance.now() >= exam.deadline) {
          failed = { choice: next, state: 'rejected' };
          break;
        }
        const reply = await window.desktop.saveAnswer({
          attempt_id: attemptId, position: at, selected_option: next, expected_revision: previous?.revision ?? 0,
        });
        if (!alive.current) {
          return;
        }
        if (!reply.ok) {
          let state: Draft['state'] = 'rejected';
          if (reply.effect === 'UNKNOWN') {
            state = 'unknown';
          }
          failed = { choice: desired.current.get(at) ?? next, state };
          break;
        }
        if (reply.body?.attempt_id !== attemptId || reply.body.position !== at || reply.body.selected_option !== next ||
            reply.body.revision !== (previous?.revision ?? 0) + 1) {
          failed = { choice: desired.current.get(at) ?? next, state: 'unknown' };
          break;
        }
        previous = reply.body;
        savedNow.current = new Map(savedNow.current).set(at, previous);
        setSaved(savedNow.current);
        next = desired.current.get(at) ?? next;
      }
    } catch {
      failed = { choice: desired.current.get(at) ?? next, state: 'unknown' };
    } finally {
      flight.current.delete(at);
      desired.current.delete(at);
      if (alive.current) {
        const outcome = failed;
        setDrafts((rows) => {
          const updated = new Map(rows);
          if (outcome) {
            updated.set(at, outcome);
          } else {
            updated.delete(at);
          }
          return updated;
        });
      }
    }
  }

  /** @brief Đọc lại bài và revision sau lỗi; registry còn UNKNOWN thì vẫn khóa câu tương ứng. */
  function refresh(): void {
    setExam(null);
    setError(false);
    setReload((value) => value + 1);
  }

  if (exam === null) {
    return <main className="account-page"><section className="account-card">
      {error ? <><p role="alert">Chưa tải được bài làm. Hãy đồng bộ lại.</p>
        <button className="primary" onClick={refresh}>Đồng bộ lại</button></> : <p role="status">Đang tải bài làm…</p>}
      {' '}<button className="secondary" onClick={onBack}>{backLabel}</button>
    </section></main>;
  }
  const item = exam.items[position - 1];
  const draft = drafts.get(position);
  const confirmed = saved.get(position);
  const selected = draft?.choice ?? confirmed?.selected_option;
  const seconds = Math.max(0, Math.ceil((exam.deadline - clock) / 1000));
  const time = `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
  const locked = !connected || !exam.attempt.writable || seconds === 0;
  const saving = [...drafts.values()].some((row) => row.state === 'saving');
  let status = 'Chưa chọn đáp án';
  if (draft?.state === 'saving') {
    status = `Đang lưu · ${draft.choice}`;
  } else if (draft?.state === 'unknown') {
    status = 'Chưa xác nhận lưu. Đồng bộ để kiểm tra lựa chọn đã lưu.';
  } else if (draft?.state === 'rejected') {
    status = 'Máy chủ chưa lưu lựa chọn mới. Đồng bộ trước khi chọn lại.';
  } else if (confirmed) {
    status = `Đã lưu · ${confirmed.selected_option}`;
  }

  return <main className="exam-page">
    <header className="exam-heading">
      <div><small>Online Exam / LAN {exam.attempt.room_id && `· Phòng #${exam.attempt.room_id}`}</small>
        <h1>Bài làm của bạn</h1></div>
      <div className="exam-clock"><small>Thời gian còn lại</small><strong>{time}</strong></div>
    </header>
    <div className="exam-content">
      <p className="exam-status" data-state={draft?.state ?? (confirmed ? 'saved' : '')} role="status">{status}</p>
      {locked && <p className="notice" role="status">Bài hiện đã khóa chỉnh sửa.</p>}
      <div className="exam-layout">
        <section className="exam-card" aria-labelledby="exam-prompt">
          <header><strong>Câu {position} / {exam.attempt.total_count}</strong><small>{item.topic_name} · {difficulties[item.difficulty]}</small></header>
          <h2 id="exam-prompt">{item.prompt}</h2>
          <fieldset disabled={locked || draft?.state === 'unknown' || draft?.state === 'rejected'}>
            <legend>Chọn một đáp án</legend>
            {choices.map((option) => <label className="exam-choice" key={option}>
              <input type="radio" name="exam-choice" value={option} checked={selected === option}
                onChange={() => void choose(position, option)} />
              <strong>{option}</strong><span>{item.options[option]}</span>
            </label>)}
          </fieldset>
        </section>
        <aside className="exam-card exam-list" data-open={showList} aria-label="Danh sách câu">
          <h2>Danh sách câu</h2>
          <p><strong>{saved.size} / {exam.attempt.total_count}</strong> câu đã lưu</p>
          <progress aria-label="Số câu đã lưu" value={saved.size} max={exam.attempt.total_count} />
          <div>{exam.items.map((question) => {
            const state = drafts.get(question.position)?.state;
            let label = `Câu ${question.position}`;
            if (state === 'saving') {
              label += ', đang lưu';
            } else if (state === 'unknown' || state === 'rejected') {
              label += ', cần đồng bộ';
            } else if (saved.has(question.position)) {
              label += ', đã lưu';
            }
            return <button className="secondary" key={question.position}
              aria-current={question.position === position ? 'step' : undefined} aria-label={label}
              data-saved={saved.has(question.position)} data-state={state}
              onClick={() => {
                setPosition(question.position);
                setShowList(false);
              }}>{question.position}</button>;
          })}</div>
        </aside>
      </div>
    </div>
    <nav className="exam-nav" aria-label="Điều hướng bài làm">
      <button className="secondary" disabled={position === 1} onClick={() => setPosition(position - 1)}>Câu trước</button>
      <button className="secondary exam-toggle" aria-expanded={showList} onClick={() => setShowList(!showList)}>Danh sách câu</button>
      <button className="secondary" disabled={position === exam.attempt.total_count}
        onClick={() => setPosition(position + 1)}>Câu tiếp theo</button>
      {drafts.size > 0 && <button className="secondary" disabled={saving} onClick={refresh}>Đồng bộ lại</button>}
      <button className="secondary exam-back" disabled={saving} onClick={onBack}>{backLabel}</button>
    </nav>
  </main>;
}
