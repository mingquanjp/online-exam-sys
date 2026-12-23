/** @file Đọc đề, theo dõi lựa chọn đang lưu và điều phối nộp, đồng bộ bài sau gián đoạn. */

import { useEffect, useRef, useState } from 'react';
import { Breadcrumbs, type BreadcrumbLink } from './breadcrumbs';
import type { AttemptItem, AttemptView, Choice, PendingOperation, RoomView, SavedAnswer } from '../../shared/desktop-api';
import { Results } from './results';
import { useNotice } from './use-notice';
import './exam.css';

const choices = ['A', 'B', 'C', 'D'] as const;
const difficulties = { EASY: 'Dễ', MEDIUM: 'Trung bình', HARD: 'Khó' };
type Draft = { choice: Choice; state: 'saving' | 'unknown' | 'rejected' };
type SubmitPhase = 'idle' | 'waiting' | 'sending' | 'save-blocked' | 'unknown' | 'submitted' | 'rejected';

/** @brief Dialog S-021. Dialog native giữ focus trong phần xác nhận. */
function SubmitDialog({ saved, unresolved, blank, total, timedOut, room, onCancel, onConfirm }: {
  saved: number; unresolved: number; blank: number; total: number; timedOut: boolean; room: boolean;
  onCancel: () => void; onConfirm: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  return <dialog className="submit-dialog" ref={dialog} onCancel={onCancel} aria-labelledby="submit-title" aria-describedby="submit-description">
    <div className="submit-body">
      <button type="button" className="secondary submit-close" aria-label="Đóng xác nhận" onClick={onCancel}>×</button>
      <h2 id="submit-title">Nộp bài của tôi?</h2>
      <p id="submit-description">
        Bạn chỉ kết thúc bài làm của mình. {room && 'Phòng thi vẫn tiếp tục. '}
        Sau khi xác nhận, ứng dụng chờ lưu các lựa chọn đang gửi rồi mới nộp bài.
      </p>
      <div className="submit-counts">
        <div><strong>{saved}/{total}</strong><span>Có lựa chọn đã lưu</span></div>
        <div><strong>{unresolved}</strong><span>Lựa chọn cần xác nhận</span></div>
        <div><strong>{blank}</strong><span>Chưa chọn</span></div>
      </div>
      <p>Một câu đã lưu có thể đang chờ xác nhận lựa chọn mới. Câu bỏ trống tính sai.</p>
      {room && <p className="submit-info">Điểm chỉ được công bố khi phòng kết thúc, kể cả khi tất cả đã nộp.</p>}
      {timedOut && <p role="status">Đã hết thời gian. Máy chủ chốt các đáp án đã lưu.</p>}
    </div>
    <div className="dialog-actions submit-actions">
      <button className="secondary" autoFocus onClick={onCancel}>Làm tiếp</button>
      <button className="primary" disabled={timedOut} onClick={onConfirm}>Xác nhận nộp bài của tôi</button>
    </div>
  </dialog>;
}

/** @brief Đọc snapshot và các trang đề theo cursor của máy chủ. */
async function readExam(attemptId: string, active: () => boolean) {
  const request = { attempt_id: attemptId };
  const result = await window.desktop.getAttempt(request);
  if (!result.ok || result.body?.attempt.attempt_id !== attemptId || !active()) {
    if (result.error?.code === 'LOCAL_OPERATION_PENDING') {
      return null;
    }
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

type ExamProps = {
  attemptId: string; onBack: () => void; onHome?: () => void; connected?: boolean; backLabel?: string;
  publication?: { room: RoomView; topicName: string; remaining: number; onRefresh: () => void; onBoard?: () => void };
};

/**
 * @brief Đóng lượt đọc/sửa cũ khi mất kết nối; mở lại bài từ snapshot sau khi nối lại.
 * @param props Bài hiện hành, trạng thái kết nối và thông tin phòng do màn cha cấp.
 */
export function Exam({ connected = true, backLabel = 'Về danh sách phòng', onHome, ...props }: ExamProps) {
  if (!connected) {
    const parents: BreadcrumbLink[] = [];
    if (props.publication) {
      parents.push({ label: `Phòng #${props.publication.room.room.room_id}`, onClick: props.onBack });
    }
    return <section className="account-card">
      <Breadcrumbs onHome={onHome ?? props.onBack} parents={parents} current="Bài làm của bạn" />
      <p role="status">Mất kết nối. Đang chờ đồng bộ lại bài làm.</p>
    </section>;
  }
  return <ExamSession key={props.attemptId} {...props} onHome={onHome ?? props.onBack} backLabel={backLabel} />;
}

/**
 * @brief Hiển thị dữ liệu server và ý định riêng cho một bài trong phiên hiện hành.
 * @param props ID bài và điều hướng được giữ trong một lượt kết nối.
 */
function ExamSession({ attemptId, onBack, onHome = onBack, backLabel, publication }: ExamProps) {
  const [exam, setExam] = useState<(AttemptView & { items: AttemptItem[]; deadline: number }) | null>(null);
  const [reload, setReload] = useState(0);
  const [syncNotice, setSyncNotice] = useNotice();
  const [error, setError] = useState(false);
  const [position, setPosition] = useState(1);
  const content = useRef<HTMLDivElement>(null);
  const [showList, setShowList] = useState(false);
  const [clock, setClock] = useState(performance.now());
  const [saved, setSaved] = useState(new Map<number, SavedAnswer>());
  const savedNow = useRef(new Map<number, SavedAnswer>());
  const [drafts, setDrafts] = useState(new Map<number, Draft>());
  const desired = useRef(new Map<number, Choice>());
  const flight = useRef(new Set<number>());
  const generation = useRef(0);
  const [retryable, setRetryable] = useState<PendingOperation[]>([]);
  const [retrying, setRetrying] = useState(false);
  const [retryNotice, setRetryNotice] = useState('');
  const [showSubmit, setShowSubmit] = useState(false);
  const [submitPhase, setSubmitPhase] = useState<SubmitPhase>('idle');
  const submitLocked = useRef(false);
  const unknownWithoutId = useRef(false);
  const showingResults = publication !== undefined && (publication.room.room.state === 'ENDED' ||
    exam?.attempt.state === 'FINALIZED' || submitPhase === 'submitted');

  useEffect(() => {
    // Đổi câu phải đọc từ đầu, không giữ vị trí cuộn ở đáp án cuối của câu trước.
    content.current?.scrollTo(0, 0);
  }, [position]);

  useEffect(() => {
    const version = ++generation.current;
    const current = () => generation.current === version;
    let watchedPending: string | null = null;
    const api = window.desktop;
    const unsubscribePending = api.onPendingChanged(() => {
      if (current() && watchedPending !== null) {
        void api.getPendingOperations().then(({ items }) => {
          if (current() && watchedPending !== null &&
              watchedPending !== JSON.stringify(examOperations(items, attemptId))) {
            watchedPending = null;
            refresh();
          }
        }).catch(() => {});
      }
    });
    const unsubscribeDomain = api.onDomainChanged((event) => {
      if (current() && event.type === 'attempt.changed' && event.body.attempt_id === attemptId) {
        refresh();
      }
    });

    /** @brief So receipt trước rồi đọc snapshot mới, lặp lại nếu pending đổi trong lượt đọc. */
    async function sync(): Promise<void> {
      // Mỗi lượt sync dùng một generation để callback cũ không ghi lên bài mới.
      while (current()) {
        const { items } = await api.getPendingOperations();
        if (!current()) {
          return;
        }
        // Bước 1: Tra receipt cho thao tác mất ACK trước khi tải lại bài.
        const pending = examOperations(items, attemptId);
        const unresolved: PendingOperation[] = [];
        const withoutReceipt: PendingOperation[] = [];
        for (const item of pending) {
          if (!current()) {
            return;
          }
          if (item.status === 'UNKNOWN' && item.operation_id !== null) {
            const reply = await api.getExamReceipt({ operation_id: item.operation_id });
            if (reply.ok && reply.body?.found) {
              continue;
            }
            if (reply.ok && reply.body?.found === false) {
              withoutReceipt.push(item);
            }
          }
          unresolved.push(item);
        }
        if (!current()) {
          return;
        }
        // Bước 2: Lấy snapshot sau đối soát, rồi đọc lại sổ pending. Nếu sổ đổi
        // giữa hai lượt đọc thì lấy lại cả hai để tránh ghép hai thời điểm.
        const view = await readExam(attemptId, current);
        if (view === null) {
          continue;
        }
        if (!current()) {
          return;
        }
        const expectedPending = JSON.stringify(unresolved);
        if (unresolved.some((item) => item.status === 'PENDING')) {
          watchedPending = expectedPending;
        }
        const latest = await api.getPendingOperations();
        if (!current()) {
          return;
        }
        if (expectedPending !== JSON.stringify(examOperations(latest.items, attemptId))) {
          watchedPending = null;
          continue;
        }
        // Bước 3: Ghép dữ liệu đã lưu với lựa chọn còn UNKNOWN. Chỉ gợi ý retry
        // khi revision vẫn khớp, hoặc khi nộp mà đã hết save chưa xác nhận.
        const pendingSaves = unresolved.filter((item) => item.type === 'answer.save');
        const open = view.attempt.state === 'OPEN';
        const savedRows = new Map(view.answers.map((answer) => [answer.position, answer]));
        const checks = new Map<number, Draft>();
        for (const item of pendingSaves) {
          if (open && item.position !== null && choices.includes(item.selected_option as Choice)) {
            checks.set(item.position, { choice: item.selected_option as Choice, state: 'unknown' });
          }
        }
        let candidates: PendingOperation[] = [];
        if (view.attempt.writable) {
          candidates = withoutReceipt.filter((item) => {
            if (item.type === 'attempt.submit') {
              return pendingSaves.length === 0;
            }
            return item.position !== null && item.base_revision === (savedRows.get(item.position)?.revision ?? 0);
          });
        }
        savedNow.current = savedRows;
        setSaved(savedRows);
        setDrafts(checks);
        setRetryable(candidates);
        setClock(performance.now());
        setExam(view);
        if (reload > 0 && view.attempt.writable) {
          setSyncNotice({ text: 'Đã đồng bộ từ máy chủ. Hãy kiểm tra các lựa chọn trước khi nộp.', autoDismiss: true });
        }
        if (view.attempt.finalize_reason === 'EARLY_SUBMIT') {
          submitLocked.current = true;
          setSubmitPhase('submitted');
        } else if (open && (unknownWithoutId.current || unresolved.some((item) => item.type === 'attempt.submit'))) {
          submitLocked.current = true;
          setSubmitPhase('unknown');
        } else {
          submitLocked.current = false;
          setSubmitPhase('idle');
        }
        return;
      }
    }

    void sync().catch(() => {
      if (current()) {
        setError(true);
      }
    });
    return () => {
      generation.current++;
      unsubscribePending();
      unsubscribeDomain();
    };
  }, [attemptId, reload, setSyncNotice]);

  useEffect(() => {
    if (exam === null || showingResults) {
      return;
    }
    const timer = window.setInterval(() => setClock(performance.now()), 250);
    return () => window.clearInterval(timer);
  }, [exam, showingResults]);

  useEffect(() => {
    if (submitPhase !== 'waiting' || exam === null || flight.current.size > 0) {
      return;
    }
    if (performance.now() >= exam.deadline || drafts.size > 0) {
      setSubmitPhase('save-blocked');
      return;
    }
    // Các save đã nhận ACK, gồm cả lựa chọn được xếp sau ACK cũ. Main kiểm lại registry trước khi gửi.
    const version = generation.current;
    setSubmitPhase('sending');
    void window.desktop.submitAttempt({ attempt_id: attemptId }).then((reply) => {
      if (generation.current !== version) {
        return;
      }
      if (reply.ok && reply.body?.attempt_id === attemptId) {
        const finalized = reply.body;
        setExam((current) => {
          if (current === null) {
            return null;
          }
          return { ...current, attempt: { ...current.attempt, ...finalized, writable: false, result_available: current.attempt.room_id === null } };
        });
        setSubmitPhase('submitted');
      } else if (reply.effect === 'UNKNOWN' || reply.ok) {
        unknownWithoutId.current = reply.operation_id === null;
        setSubmitPhase('unknown');
      } else if (reply.error?.code === 'LOCAL_OPERATION_PENDING') {
        setSubmitPhase('save-blocked');
      } else {
        setSubmitPhase('rejected');
      }
    }).catch(() => {
      if (generation.current === version) {
        unknownWithoutId.current = true;
        setSubmitPhase('unknown');
      }
    });
  }, [attemptId, drafts, exam, submitPhase]);

  /** @brief Gửi từng revision. Click nhanh chỉ đổi ý định chờ, ACK cũ cập nhật đúng lựa chọn đã gửi. */
  async function choose(at: number, choice: Choice): Promise<void> {
    if (retrying || submitLocked.current || exam === null || !exam.attempt.writable || performance.now() >= exam.deadline ||
        drafts.get(at)?.state === 'unknown' || drafts.get(at)?.state === 'rejected') {
      return;
    }
    // Mỗi câu có một lượt lưu đang bay. Click mới thay ý định, còn ACK phải
    // được áp cho đúng lựa chọn đã gửi để lấy revision của lần kế tiếp.
    desired.current.set(at, choice);
    setDrafts((rows) => new Map(rows).set(at, { choice, state: 'saving' }));
    if (flight.current.has(at)) {
      return;
    }
    const version = generation.current;
    flight.current.add(at);
    let previous = savedNow.current.get(at);
    let next = choice;
    let failed: Draft | null = null;
    try {
      while (next !== previous?.selected_option) {
        if (generation.current !== version) {
          return;
        }
        if (performance.now() >= exam.deadline) {
          failed = { choice: next, state: 'rejected' };
          break;
        }
        const reply = await window.desktop.saveAnswer({
          attempt_id: attemptId, position: at, selected_option: next, expected_revision: previous?.revision ?? 0,
        });
        if (generation.current !== version) {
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
      if (generation.current === version) {
        flight.current.delete(at);
        desired.current.delete(at);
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
    generation.current++;
    flight.current.clear();
    desired.current.clear();
    setExam(null);
    setShowSubmit(false);
    setRetryable([]);
    setRetrying(false);
    setError(false);
    setSyncNotice(null);
    setReload((value) => value + 1);
  }

  /**
   * @brief Xác nhận lại ý định cũ. Main giữ operation ID và body, UI chỉ đọc lại kết quả mới.
   * @param item Thao tác chưa có biên nhận, đã được đối chiếu với snapshot.
   */
  async function retry(item: PendingOperation): Promise<void> {
    if (retrying || exam === null || !exam.attempt.writable || performance.now() >= exam.deadline ||
        item.operation_id === null || !retryable.includes(item) || flight.current.size !== 0) {
      return;
    }
    const version = generation.current;
    setRetrying(true);
    setRetryNotice('');
    try {
      const reply = await window.desktop.retryExam({ operation_id: item.operation_id });
      if (version === generation.current && !reply.ok) {
        setRetryNotice('Chưa xác nhận được thao tác. Hãy kiểm tra trạng thái đã lưu.');
      }
    } catch {
      if (version === generation.current) {
        setRetryNotice('Chưa xác nhận được thao tác. Hãy kiểm tra kết nối.');
      }
    } finally {
      if (version === generation.current) {
        refresh();
      }
    }
  }

  /** @brief Khóa lựa chọn mới ngay khi xác nhận, giữ các save đang chạy đến khi có kết quả. */
  function confirmSubmit(): void {
    if (retrying || submitLocked.current || exam === null || !exam.attempt.writable || performance.now() >= exam.deadline) {
      return;
    }
    submitLocked.current = true;
    setShowSubmit(false);
    setSubmitPhase('waiting');
  }

  if (!publication && exam?.attempt.room_id === null && exam.attempt.state === 'FINALIZED' && exam.attempt.result_available) {
    return <Results room={null} attemptId={attemptId} released connected remaining={0}
      onBack={onBack} onHome={onHome} onRefresh={refresh} />;
  }
  if (publication && showingResults) {
    return <Results room={publication.room} topicName={publication.topicName} attemptId={attemptId} connected
      released={publication.room.room.state === 'ENDED' || exam?.attempt.result_available === true}
      remaining={publication.remaining} finalizedAt={exam?.attempt.finalized_at}
      onRefresh={publication.onRefresh} onBack={onBack} onHome={onHome} onBoard={publication.onBoard} />;
  }
  const breadcrumbParents: BreadcrumbLink[] = [];
  if (publication) {
    breadcrumbParents.push({ label: `Phòng #${publication.room.room.room_id}`, onClick: onBack });
  }
  if (exam === null) {
    return <section className="account-card">
      <Breadcrumbs onHome={onHome} parents={breadcrumbParents} current="Bài làm của bạn" />
      {error ? <><p role="alert">Chưa tải được bài làm. Hãy đồng bộ lại.</p>
        <button className="primary" onClick={refresh}>Đồng bộ lại</button></> : <p role="status">Đang tải bài làm…</p>}
    </section>;
  }
  const item = exam.items[position - 1];
  const draft = drafts.get(position);
  const confirmed = saved.get(position);
  const selected = draft?.state === 'saving' ? draft.choice : confirmed?.selected_option;
  const seconds = Math.max(0, Math.ceil((exam.deadline - clock) / 1000));
  const time = `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
  const locked = retrying || !exam.attempt.writable || seconds === 0 || submitPhase !== 'idle';
  const saving = [...drafts.values()].some((row) => row.state === 'saving');
  const submitting = submitPhase === 'waiting' || submitPhase === 'sending';
  const blank = exam.attempt.total_count - new Set([...saved.keys(), ...drafts.keys()]).size;
  let submitStatus = '';
  if (submitPhase === 'waiting') {
    submitStatus = 'Đang chờ máy chủ xác nhận lưu các lựa chọn…';
  } else if (submitPhase === 'sending') {
    submitStatus = 'Đang nộp bài…';
  } else if (submitPhase === 'unknown') {
    submitStatus = 'Chưa xác nhận được kết quả nộp. Chọn Đồng bộ lại để kiểm tra thao tác đã gửi.';
  } else if (submitPhase === 'save-blocked') {
    submitStatus = 'Chưa gửi lệnh nộp bài. Hãy đồng bộ và kiểm tra các đáp án đã lưu.';
  } else if (submitPhase === 'rejected') {
    submitStatus = 'Máy chủ chưa xác nhận nộp bài. Hãy đồng bộ trạng thái.';
  } else if (submitPhase === 'submitted') {
    submitStatus = 'Đã nộp bài.';
    if (exam.attempt.room_id !== null && !exam.attempt.result_available) {
      submitStatus += ' Điểm được công bố sau khi phòng kết thúc.';
    }
  } else if (exam.attempt.state === 'FINALIZED') {
    submitStatus = 'Máy chủ đã chốt bài theo các đáp án đã lưu.';
  } else if (syncNotice) {
    submitStatus = syncNotice.text;
  }
  let status = 'Chưa chọn đáp án';
  if (draft?.state === 'saving') {
    status = `Đang lưu · ${draft.choice}`;
  } else if (draft?.state === 'unknown') {
    status = 'Chưa xác nhận lưu lựa chọn ' + draft.choice + '.';
    if (confirmed) {
      status += ' Máy chủ đã lưu · ' + confirmed.selected_option;
    }
  } else if (draft?.state === 'rejected') {
    status = 'Máy chủ chưa lưu lựa chọn mới. Đồng bộ trước khi chọn lại.';
  } else if (confirmed) {
    status = `Đã lưu · ${confirmed.selected_option}`;
  }

  return <section className="exam-page" aria-label="Làm bài">
    <header className="exam-heading">
      <div><Breadcrumbs onHome={onHome} current="Bài làm của bạn" disabled={retrying || saving || submitting}
        parents={breadcrumbParents} />
        {publication && <p className="exam-room-name">{publication.room.room.name}</p>}
        <h1>Bài làm của bạn</h1></div>
      <div className="exam-clock"><small>Thời gian còn lại</small><strong>{time}</strong></div>
    </header>
    <div className="exam-content" ref={content}>
      {retryNotice && <p className="notice" role="status">{retryNotice}</p>}
      {retryable.length > 0 && seconds > 0 && <section className="notice" aria-label="Thao tác chưa xác nhận">
        {retryable.map((item) => {
          let label = 'Xác nhận gửi lại lệnh nộp';
          if (item.type === 'answer.save') {
            label = 'Xác nhận lưu lại câu ' + item.position + ' · ' + item.selected_option;
          }
          return <button key={item.request_id} className="secondary" disabled={retrying || saving || submitting}
            onClick={() => void retry(item)}>{label}</button>;
        })}
      </section>}
      {submitStatus && <p className="notice" role="status">{submitStatus}</p>}
      {seconds === 0 && exam.attempt.state === 'OPEN' && submitPhase !== 'submitted' &&
        <p className="notice" role="status">Đã hết thời gian. Đồng bộ lại để kiểm tra trạng thái chốt bài.</p>}
      <div className="exam-layout">
        <section className="exam-card" aria-labelledby="exam-prompt">
          <header><div><strong>Câu {position} / {exam.attempt.total_count}</strong><small>{item.topic_name} · {difficulties[item.difficulty]}</small></div>
            <p className="exam-status" data-state={draft?.state ?? (confirmed ? 'saved' : '')} role="status">{status}</p></header>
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
      {(drafts.size > 0 || seconds === 0 || submitPhase === 'save-blocked' || submitPhase === 'unknown' || submitPhase === 'rejected') &&
        <button className="secondary" disabled={retrying || saving || submitting} onClick={refresh}>Đồng bộ lại</button>}
      <button className="secondary exam-back" disabled={retrying || saving || submitting} onClick={onBack}>{backLabel}</button>
      <button className="primary" disabled={locked} onClick={() => setShowSubmit(true)}>Nộp bài của tôi</button>
    </nav>
    {showSubmit && <SubmitDialog saved={saved.size} unresolved={drafts.size} blank={blank} total={exam.attempt.total_count}
      timedOut={seconds === 0} room={exam.attempt.room_id !== null} onCancel={() => setShowSubmit(false)} onConfirm={confirmSubmit} />}
  </section>;
}

/**
 * @brief Lấy pending bài thi hiện tại; ID phòng có thể trùng ID bài.
 * @param items Registry public của phiên hiện hành.
 * @param attemptId Bài mà màn hình đang đọc.
 * @returns Các lệnh lưu/nộp cùng ID bài.
 */
function examOperations(items: PendingOperation[], attemptId: string): PendingOperation[] {
  return items.filter((item) => item.resource_id === attemptId &&
    (item.type === 'answer.save' || item.type === 'attempt.submit'));
}
