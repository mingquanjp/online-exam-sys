/** @file Điều phối danh sách phòng, cấu hình, phòng chờ và lệnh của thành viên/chủ phòng. */

import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { Available, CurrentState, Page, Reply, RoomConfig, RoomDraft, RoomState, RoomSummary, RoomView, Topic } from '../../shared/desktop-api';
import roomArt from './assets/submission-room.png';
import { Exam } from './exam';
import { Results } from './results';
import { Breadcrumbs } from './breadcrumbs';
import { roomDuration as duration } from './room-time';
import { useNotice } from './use-notice';
import './rooms.css';

const ROOM_PAGE_SIZE = 6;
const DIFFICULTIES = [
  { level: 'easy', label: 'Dễ' },
  { level: 'medium', label: 'Trung bình' },
  { level: 'hard', label: 'Khó' },
];
const DURATION_PRESETS = [5, 10, 15, 20, 30, 60];

const labels: Record<RoomState, string> = { WAITING: 'Chờ bắt đầu', RUNNING: 'Đang thi', ENDED: 'Đã kết thúc', CANCELLED: 'Đã hủy' };
const deadlineTime = new Intl.DateTimeFormat('vi-VN', { timeStyle: 'medium', hourCycle: 'h23' });

/**
 * @brief Hiển thị tên phòng và đồng hồ từ snapshot phòng đang chờ hoặc đang thi.
 * @param props Snapshot phòng và thời gian còn lại tính từ lần đọc máy chủ.
 */
function ActiveRoomHeader({ room, remaining }: { room: RoomSummary; remaining: number }) {
  let durationMs = room.config.duration_seconds * 1000;
  let clockLabel = 'Thời gian thi còn lại';
  let deadlineLabel = 'Hạn thi chung';
  let deadline = room.deadline_at;
  let expiredLabel = 'Đang chờ xác nhận kết thúc';
  if (room.state === 'WAITING') {
    durationMs = room.waiting_expires_at - room.created_at;
    clockLabel = 'Thời gian chờ còn lại';
    deadlineLabel = 'Hết hạn chờ lúc';
    deadline = room.waiting_expires_at;
    expiredLabel = 'Đang chờ xác nhận hết hạn';
  }
  const clockPercent = Math.min(100, (remaining / durationMs) * 100);
  return <div className="room-panel lobby-hero">
    <img src={roomArt} alt="" width="720" height="252" />
    <div className="lobby-hero-title">
      <div className="lobby-title">
        <span className="room-badge" data-state={room.state}>{labels[room.state]}</span>
        <span className="muted">Phòng #{room.room_id}</span>
      </div>
      <h1>{room.name}</h1>
    </div>
    <div className="lobby-clock" data-urgent={remaining <= 60000}>
      <span className="lobby-clock-ring" aria-hidden="true"
        style={{ background: `conic-gradient(var(--room-clock-color) ${clockPercent}%, var(--line) 0)` }}>◷</span>
      <div>
        <span>{clockLabel}</span>
        <strong className="room-countdown">{duration(remaining).padStart(5, '0')}</strong>
        {remaining === 0 && <small role="status">{expiredLabel}</small>}
        {remaining > 0 && deadline !== null && <small>{deadlineLabel} {deadlineTime.format(deadline)}</small>}
      </div>
    </div>
  </div>;
}

type RoomAction = 'create' | 'configure' | 'join' | 'leave' | 'start' | 'cancel' | 'end';
const successMessages: Record<RoomAction, string> = {
  create: 'Đã tạo phòng.', configure: 'Đã lưu cấu hình phòng.', join: 'Đã tham gia phòng.',
  leave: 'Đã rời phòng.', start: 'Đã bắt đầu thi.', cancel: 'Đã hủy phòng.', end: 'Đã kết thúc phòng thi.',
};
const cancellationReasons = {
  HOST_CANCEL: 'Chủ phòng đã hủy phòng này.',
  WAIT_TIMEOUT: 'Phòng tự hủy vì đã hết 30 phút chờ.',
};

/** @brief Thông báo theo mã cố định; không hiển thị message hoặc dữ liệu thô của peer. */
function roomError(reply: Pick<Reply, 'effect' | 'error'>): string {
  if (reply.effect === 'UNKNOWN') {
    return 'Chưa xác nhận kết quả thao tác. Hãy đồng bộ để kiểm tra; ứng dụng không tự gửi lại.';
  }
  const messages: Record<string, string> = {
    INSUFFICIENT_QUESTIONS: 'Ngân hàng không đủ câu hỏi theo cấu hình. Hãy kiểm tra số câu khả dụng.',
    VERSION_CONFLICT: 'Cấu hình đã thay đổi. Hãy đồng bộ và xem lại trước khi xác nhận.',
    ACTIVE_ACTIVITY: 'Bạn đang có một hoạt động khác. Hãy trở về hoạt động hiện tại.',
    ROOM_FULL: 'Phòng đã đủ 50 thành viên.', ROOM_NOT_WAITING: 'Phòng không còn chờ; không thể tham gia hoặc thay đổi cấu hình.',
    ROOM_NOT_RUNNING: 'Phòng chưa ở trạng thái đang thi.', ROOM_CANCELLED: 'Phòng đã hủy.',
    ROOM_WAIT_EXPIRED: 'Phòng đã hết hạn chờ. Đang chờ máy chủ xác nhận hủy.',
    FORBIDDEN: 'Bạn không có quyền thực hiện thao tác này.', OWNER_CANNOT_LEAVE: 'Chủ phòng không thể rời; hãy dùng Hủy phòng khi còn chờ.',
    INVALID_ARGUMENT: 'Thông tin không hợp lệ. Kiểm tra tên, số câu và thời lượng.',
    NOT_FOUND: 'Không tìm thấy phòng.', BUSY: 'Máy chủ đang bận. Hãy thử đồng bộ lại.',
    RESOURCE_LIMIT: 'Máy chủ đang giới hạn tài nguyên. Hãy thử lại sau.',
  };
  return messages[reply.error?.code ?? ''] ?? 'Yêu cầu chưa hoàn tất. Kiểm tra kết nối và đồng bộ lại.';
}

/** @brief Input number rỗng vẫn cho sửa tiếp, không truyền NaN vào thuộc tính value của React. */
function numberInput(value: number): number | '' {
  if (Number.isFinite(value)) {
    return value;
  }
  return '';
}

/**
 * @brief Một luồng đọc phòng: event throttle 1s, polling 5s ±1s, chỉ một request đang bay.
 * @note Cleanup bỏ callback cũ; giữ component này khi mở Exam để không reset draft vì roster refresh.
 */
function useRoom(roomId: string | null, connected: boolean, changed: number) {
  const [snapshot, setSnapshot] = useState<{ view: RoomView; received: number } | null>(null);
  const [error, setError] = useState('');
  const refreshNow = useRef<() => void>(() => {});
  useEffect(() => {
    setError('');
    if (roomId === null || !connected) {
      return;
    }
    let disposed = false;
    let timer = 0;
    let lastRead = -Infinity;
    let inFlight = false;
    let requested = false;
    let ownAttempt: string | null = null;
    const api = window.desktop;
    /** @brief Dùng chung một timer cho polling và lần đọc lại do event yêu cầu. */
    function schedule(delay: number): void {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void refresh(), delay);
    }
    /** @brief Chỉ snapshot server hoàn chỉnh mới thay view; lỗi đọc giữ thông báo cần đồng bộ. */
    async function refresh(): Promise<void> {
      if (disposed) {
        return;
      }
      if (inFlight) {
        requested = true;
        return;
      }
      const wait = 1000 - (performance.now() - lastRead);
      if (wait > 0) {
        schedule(wait);
        return;
      }
      inFlight = true;
      requested = false;
      lastRead = performance.now();
      try {
        const reply = await api.getRoom({ room_id: roomId! });
        if (!disposed) {
          if (reply.ok && reply.body?.room.room_id === roomId) {
            ownAttempt = reply.body.my_attempt_id;
            setSnapshot({ view: reply.body, received: performance.now() });
            setError('');
          } else {
            setError(roomError(reply));
          }
        }
      } catch {
        if (!disposed) {
          setError('Chưa đọc được phòng. Hãy kiểm tra kết nối và đồng bộ lại.');
        }
      } finally {
        inFlight = false;
        if (!disposed) {
          let delay = 4000 + Math.random() * 2000;
          if (requested) {
            delay = Math.max(0, 1000 - (performance.now() - lastRead));
          }
          schedule(delay);
        }
      }
    }
    // Event báo dữ liệu có thể đã đổi. Đọc lại phòng để lấy roster, trạng thái và mốc giờ mới.
    const unsubscribe = api.onDomainChanged((event) => {
      if ((event.type === 'room.changed' && event.body.room_id === roomId) ||
          (event.type === 'attempt.changed' && ownAttempt !== null && event.body.attempt_id === ownAttempt)) {
        void refresh();
      }
    });
    refreshNow.current = () => void refresh();
    void refresh();
    return () => {
      disposed = true;
      refreshNow.current = () => {};
      unsubscribe();
      window.clearTimeout(timer);
    };
  }, [roomId, connected]);
  useEffect(() => {
    if (changed !== 0) {
      refreshNow.current();
    }
  }, [changed]);
  return { snapshot, error };
}

/** @brief Dialog native dùng focus/Tab/Escape của trình duyệt; không tự dựng modal framework. */
function ConfirmRoom({ action, roomName, busy, disabled, onCancel, onConfirm }: {
  action: 'cancel' | 'end'; roomName: string; busy: boolean; disabled: boolean; onCancel: () => void; onConfirm: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  let title = `Hủy phòng “${roomName}”?`;
  let description = 'Phòng sẽ không thể mở lại. Các thành viên có thể tham gia phòng khác; không tạo bài làm hoặc điểm.';
  let cancelLabel = 'Giữ phòng';
  let confirmLabel = 'Hủy phòng';
  let confirmClass = 'primary danger';
  if (action === 'end') {
    title = 'Kết thúc phòng thi?';
    description = 'Máy chủ sẽ chốt bài của tất cả thành viên và công bố kết quả. Không thể tiếp tục sửa đáp án.';
    cancelLabel = 'Quay lại';
    confirmLabel = 'Xác nhận';
    confirmClass = 'primary';
  }
  useEffect(() => {
    dialog.current?.showModal();
    return () => dialog.current?.close();
  }, []);
  return <dialog ref={dialog} onCancel={(event) => {
    if (busy) {
      event.preventDefault();
    } else {
      onCancel();
    }
  }} aria-labelledby="room-confirm-title" aria-describedby="room-confirm-description">
    <h2 id="room-confirm-title">{title}</h2><p id="room-confirm-description">{description}</p>
    <div className="dialog-actions"><button className="secondary" disabled={busy} onClick={onCancel}>{cancelLabel}</button>
      <button className={confirmClass} disabled={disabled} onClick={onConfirm}>{confirmLabel}</button></div>
  </dialog>;
}

/** @brief Một catalog dùng chung cho nhãn phòng và form, đọc phân trang qua API hiện có. */
function useCatalog(connected: boolean) {
  const [topics, setTopics] = useState<Topic[]>([]);
  const [all, setAll] = useState<Available | null>(null);
  const [catalogError, setCatalogError] = useState('');
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!connected) {
      return;
    }
    let disposed = false;
    setAll(null);
    setCatalogError('');
    /** @brief Đọc toàn bộ trang chủ đề; tổng kho dùng all_available của server, không cộng trang. */
    async function readCatalog(): Promise<void> {
      const rows: Topic[] = [];
      let cursor: string | null = null;
      do {
        const reply = await window.desktop.listCatalog({ after_id: cursor });
        if (disposed) {
          return;
        }
        if (!reply.ok || reply.body === null) {
          throw new Error('Catalog unavailable');
        }
        const page = reply.body;
        if (page.has_more && (page.next_after === null || (cursor !== null && BigInt(page.next_after) <= BigInt(cursor)))) {
          throw new Error('Catalog cursor does not advance');
        }
        rows.push(...page.items);
        cursor = page.next_after;
        if (!page.has_more) {
          setTopics(rows);
          setAll(page.all_available);
          return;
        }
      } while (!disposed);
    }
    void readCatalog().catch(() => {
      if (!disposed) {
        setCatalogError('Chưa tải được ngân hàng khả dụng. Hãy tải lại.');
      }
    });
    return () => { disposed = true; };
  }, [connected, revision]);
  return { topics, all, catalogError, reload: () => setRevision((value) => value + 1) };
}

/**
 * @brief Hiển thị phân bố các mức độ khó từ cấu hình phòng hoặc bản nháp.
 * @param props Số câu dễ, trung bình và khó theo thứ tự.
 */
function RoomDifficulty({ counts }: { counts: number[] }) {
  return <div className="room-difficulty">
    <h3>Phân bổ độ khó</h3>
    <div className="difficulty-breakdown" aria-hidden="true">
      {DIFFICULTIES.map(({ level }, index) => <span key={level} data-level={level} style={{ flexGrow: Math.max(0, counts[index]) }} />)}
    </div>
    <dl>
      {DIFFICULTIES.map(({ level, label }, index) => <div key={level} data-level={level}>
        <dt>{label}</dt><dd>{counts[index]} câu</dd>
      </div>)}
    </dl>
  </div>;
}

/** @brief Form chỉ dự báo khả dụng; server kiểm lại kho và version khi ghi/start. */
function RoomForm({ room, disabled, busy, message, submit, back, onHome, catalog, practice = false }: {
  room: RoomSummary | null; disabled: boolean; busy: boolean; message: string; practice?: boolean;
  submit: (draft: RoomDraft) => Promise<void>; back: () => void; onHome?: () => void; catalog: ReturnType<typeof useCatalog>;
}) {
  const { topics, all, catalogError, reload } = catalog;
  const [name, setName] = useState(room?.name ?? '');
  const [topic, setTopic] = useState(room?.config.topic_id ?? '');
  const [countInputs, setCountInputs] = useState<(number | '')[]>([
    room?.config.easy_count || '', room?.config.medium_count || '', room?.config.hard_count || '',
  ]);
  const initialDuration = room?.config.duration_seconds ?? 600;
  const [minutes, setMinutes] = useState<number | ''>(Math.floor(initialDuration / 60));
  const [extraSeconds, setExtraSeconds] = useState<number | ''>(initialDuration % 60);
  const [practiceSeconds, setPracticeSeconds] = useState(900);
  const minuteCount = Number(minutes);
  const secondCount = Number(extraSeconds);
  let seconds = minuteCount * 60 + secondCount;
  if (practice) {
    seconds = practiceSeconds;
  }
  const validDuration = Number.isInteger(seconds) && seconds >= 60 && seconds <= 7200 &&
    (practice || (Number.isInteger(minuteCount) && minuteCount >= 0 && Number.isInteger(secondCount) && secondCount >= 0 && secondCount <= 59));
  let selectedTopic: Topic | undefined;
  if (topic !== '') {
    selectedTopic = topics.find((item) => item.topic_id === topic);
  }
  let available = all;
  let topicLabel = 'Tất cả chủ đề';
  if (topic !== '') {
    available = selectedTopic?.available ?? null;
    topicLabel = selectedTopic?.name ?? 'Chủ đề không còn khả dụng';
  }
  const counts = countInputs.map(Number);
  const total = counts.reduce((sum, count) => sum + count, 0);
  const amount = [available?.easy ?? 0, available?.medium ?? 0, available?.hard ?? 0];
  const nameBytes = new TextEncoder().encode(name.trim()).length;
  const valid = (practice || (nameBytes >= 1 && nameBytes <= 100)) &&
    total >= 1 && total <= 100 && counts.every((count, index) => Number.isInteger(count) && count >= 0 && count <= amount[index]) &&
    validDuration && available !== null && all !== null;
  let title = 'Tạo phòng thi';
  let submitLabel = 'Tạo phòng';
  if (practice) {
    title = 'Cấu hình luyện tập';
    submitLabel = 'Bắt đầu luyện tập';
  } else if (room !== null) {
    title = 'Sửa cấu hình phòng';
    submitLabel = 'Lưu cấu hình';
  }
  let previewName = name.trim();
  if (previewName === '') {
    previewName = 'Tên phòng thi';
  }
  let durationLabel = 'Chưa có thời lượng hợp lệ';
  if (validDuration) {
    durationLabel = `${Math.floor(seconds / 60)} phút`;
    if (seconds % 60 !== 0) {
      durationLabel += ` ${seconds % 60} giây`;
    }
  }

  /** @brief Cập nhật một mức độ khó từ ô nhập hoặc nút tăng giảm. */
  function setCount(index: number, value: number | ''): void {
    setCountInputs((previous) => previous.map((current, at) => {
      if (at === index) {
        return value;
      }
      return current;
    }));
  }
  /** @brief Không báo thành công từ preview; chỉ gửi draft khi form hợp lệ và chưa có W đang bay. */
  async function save(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!valid || disabled || busy) {
      return;
    }
    let topicId: string | null = null;
    if (topic !== '') {
      topicId = topic;
    }
    await submit({ name, config: { topic_id: topicId, easy_count: counts[0], medium_count: counts[1],
      hard_count: counts[2], duration_seconds: seconds } });
  }
  const parents = [];
  if (room !== null) {
    parents.push({ label: `Phòng #${room.room_id}`, onClick: back });
  }
  const topicField = <div className="field"><label htmlFor="room-topic">Chủ đề</label>
    <select id="room-topic" name="topic_id" value={topic} onChange={(event) => setTopic(event.target.value)}>
      <option value="">Tất cả chủ đề</option>
      {topic !== '' && selectedTopic === undefined && <option value={topic}>Chủ đề không còn khả dụng #{topic}</option>}
      {topics.map((item) => <option key={item.topic_id} value={item.topic_id}>{item.name}</option>)}
    </select>
  </div>;
  const difficultyFields = <div className="difficulty-grid">
    {DIFFICULTIES.map(({ level, label }, index) => {
      const count = counts[index];
      const max = Math.min(100, amount[index]);
      const invalidCount = available !== null && (!Number.isInteger(count) || count < 0 || count > max);
      return <div className="field" data-level={level} key={level}>
        <label htmlFor={`count-${index}`}>{label}</label>
        <div className="difficulty-stepper">
          {!practice && <button type="button" aria-label={`Giảm số câu ${label.toLowerCase()}`}
            disabled={count <= 0 || !Number.isInteger(count)} onClick={() => setCount(index, count - 1)}>−</button>}
          <input id={`count-${index}`} name={`count_${index}`} type="number" min="0" max={max}
            placeholder="0" value={countInputs[index]} aria-invalid={invalidCount} aria-describedby={`available-${level}`}
            onChange={(event) => setCount(index, numberInput(event.currentTarget.valueAsNumber))} />
          {!practice && <button type="button" aria-label={`Tăng số câu ${label.toLowerCase()}`}
            disabled={total >= 100 || count >= max || invalidCount} onClick={() => setCount(index, count + 1)}>+</button>}
        </div>
        <small id={`available-${level}`}>Có sẵn: {amount[index]} câu</small>
      </div>;
    })}
  </div>;
  return <section className="room-studio" data-room-setup={!practice}>
    <header className="page-heading">
      <Breadcrumbs onHome={onHome ?? back} parents={parents} current={title} disabled={busy} />
      <h1>{title}</h1>
    </header>
    <p className="muted">Chọn nguồn câu hỏi và phân bổ độ khó.</p>
    {message && <p role="alert" className="notice error">{message}</p>}
    {catalogError && <p role="alert">{catalogError} <button className="link" onClick={reload}>Tải lại ngân hàng</button></p>}
    {practice && <button type="button" className="link" disabled={disabled || busy} onClick={reload}>Cập nhật ngân hàng</button>}
    {all === null && !catalogError && <p role="status">Đang tải chủ đề và số câu khả dụng…</p>}
    <form onSubmit={(event) => void save(event)}>
      {practice && <fieldset disabled={disabled || busy}>
        {topicField}
        <h2>Phân bổ câu hỏi</h2>{difficultyFields}
        <div className="field"><label htmlFor="room-duration">Thời lượng (giây)</label>
          <input id="room-duration" name="duration_seconds" type="number" required min="60" max="7200" value={numberInput(practiceSeconds)}
            onChange={(event) => setPracticeSeconds(event.currentTarget.valueAsNumber)} />
          <small>Từ 60 đến 7.200 giây. Ví dụ 900 giây = 15 phút.</small></div>
        <div className="config-summary"><strong>Tổng {total} câu</strong><span>Thời gian {duration(seconds * 1000)}</span></div>
        <button className="primary" type="submit" disabled={!valid}>{submitLabel}</button>
      </fieldset>}
      {!practice && <>
        <fieldset className="room-setup-grid" disabled={disabled || busy}>
          <div className="room-setup-fields">
            <section className="room-panel" aria-labelledby="room-info-heading">
              <h2 id="room-info-heading">Thông tin phòng</h2>
              <div className="field"><label htmlFor="room-name">Tên phòng</label>
                <input id="room-name" name="room_name" required value={name} onChange={(event) => setName(event.target.value)} /></div>
            </section>
            <section className="room-panel" aria-labelledby="room-content-heading">
              <h2 id="room-content-heading">Nội dung đề thi</h2>
              <div className="room-setup-topic">
                {topicField}
                <button type="button" className="secondary" onClick={reload}>Tải lại số lượng</button>
              </div>
              <div className="room-setup-count"><strong>Số câu theo độ khó</strong><span>Tổng <strong>{total}</strong> / 100 câu</span></div>
              {difficultyFields}
            </section>
            <section className="room-panel" aria-labelledby="room-duration-heading">
              <h2 id="room-duration-heading">Thời lượng làm bài</h2>
              <div className="room-duration-fields">
                <div className="field">
                  <label htmlFor="room-minutes">Phút</label>
                  <input id="room-minutes" name="duration_minutes" type="number" min="0" max="120" required value={minutes}
                    onChange={(event) => setMinutes(numberInput(event.currentTarget.valueAsNumber))} />
                </div>
                <div className="field">
                  <label htmlFor="room-seconds">Giây</label>
                  <input id="room-seconds" name="duration_extra_seconds" type="number" min="0" max="59" value={extraSeconds}
                    onChange={(event) => setExtraSeconds(numberInput(event.currentTarget.valueAsNumber))} />
                </div>
              </div>
              <div className="room-duration-presets" role="group" aria-label="Chọn nhanh thời lượng">
                {DURATION_PRESETS.map((value) => <button type="button" className="secondary" key={value}
                  aria-pressed={seconds === value * 60} onClick={() => {
                    setMinutes(value);
                    setExtraSeconds(0);
                  }}>{value} phút</button>)}
              </div>
            </section>
          </div>
          <aside className="room-setup-preview" aria-labelledby="room-preview-heading">
            <section className="room-panel">
              <h2 id="room-preview-heading">Xem trước phòng</h2>
              <div className="room-preview-cover">
                <img src={roomArt} alt="" width="720" height="252" />
                <span>{topicLabel}</span>
              </div>
              <h3>{previewName}</h3>
              <ul className="room-preview-details">
                <li>{total} câu</li><li>{durationLabel}</li><li>{room?.member_count ?? 1}/{room?.capacity ?? 50} người</li>
              </ul>
              <p>Chủ phòng <strong>{room?.owner.display_name ?? 'Bạn'}</strong></p>
            </section>
            <section className="room-panel"><RoomDifficulty counts={counts} /></section>
            <p className="room-setup-note">Phòng chờ hết hạn sau 30 phút kể từ lúc tạo. Mỗi thành viên nhận đề riêng theo cùng cấu hình.</p>
          </aside>
        </fieldset>
        <footer className="room-setup-actions">
          <strong>{total} câu · {durationLabel}</strong>
          <div className="room-actions">
            <button type="button" className="secondary" disabled={busy} onClick={back}>Quay lại</button>
            <button className="primary" type="submit" disabled={!valid || disabled || busy}>{submitLabel}</button>
          </div>
        </footer>
      </>}
    </form>
  </section>;
}

/** @brief Dùng lại bước cấu hình đề và catalog cho luyện tập cá nhân. */
export function PracticeSetup({ busy, message, onStart, onBack }: {
  busy: boolean; message: string; onStart: (config: RoomConfig) => Promise<void>; onBack: () => void;
}) {
  const catalog = useCatalog(true);
  return <RoomForm room={null} disabled={false} busy={busy} message={message} catalog={catalog} practice
    submit={({ config }) => onStart(config)} back={onBack} />;
}

/** @brief Phòng UI chỉ dùng API public; dữ liệu bền, quyền và hạn vẫn do server quyết định. */
export function Rooms({ userId, connected, activity, onState }: {
  userId: string; connected: boolean; activity: CurrentState['activity']; onState: (state: CurrentState) => void;
}) {
  const [screen, setScreen] = useState<'directory' | 'create' | 'edit' | 'lobby' | 'exam' | 'board'>(() => {
    if (activity.kind === 'ROOM') {
      return 'lobby';
    }
    return 'directory';
  });
  const catalog = useCatalog(connected);
  const [editing, setEditing] = useState<RoomSummary | null>(null);
  const [roomId, setRoomId] = useState(activity.room_id);
  const [page, setPage] = useState<Page<RoomSummary> | null>(null);
  const [filter, setFilter] = useState<RoomState | ''>('');
  // Chỉ lưu cursor đã đi qua; mỗi trang vẫn đọc lại từ API, không giữ bản sao danh sách.
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const after = cursors[cursors.length - 1];
  const directoryStart = useRef<HTMLElement>(null);
  const scrollAfterPage = useRef(false);
  const [version, setVersion] = useState(0);
  const [message, setMessage] = useNotice();
  const [listError, setListError] = useState('');
  const [busy, setBusy] = useState(false);
  const writing = useRef(false);
  const alive = useRef(true);
  const [unresolved, setUnresolved] = useState(false);
  const [needsRecoverySync, setNeedsRecoverySync] = useState(false);
  const [confirm, setConfirm] = useState<'cancel' | 'end' | null>(null);
  const [clock, setClock] = useState(performance.now());
  const opened = useRef<{ roomId: string; published: boolean } | null>(null);
  const { snapshot, error } = useRoom(roomId, connected, version);
  const view = snapshot?.view ?? null;
  // Phòng cũ không được hiển thị trong lượt đọc đầu tiên của phòng mới.
  const current = view?.room.room_id === roomId;
  const trusted = connected && current && error === '';

  useEffect(() => {
    alive.current = true;
    const api = window.desktop;
    let disposed = false;
    let sequence = 0;
    /** @brief Registry main sống qua reload; UNKNOWN vẫn chặn ghi, không suy snapshot là receipt. */
    function pending(): void {
      const version = ++sequence;
      void api.getPendingOperations().then((value) => {
        if (!disposed && version === sequence) {
          setUnresolved(value.items.some((item) => item.operation_id !== null && item.type.startsWith('room.') &&
            (item.status === 'UNKNOWN' || item.status === 'PENDING')));
        }
      }).catch(() => {
        if (!disposed) {
          setUnresolved(true);
        }
      });
    }
    const unsubscribe = api.onPendingChanged(pending);
    pending();
    return () => {
      disposed = true;
      alive.current = false;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (screen !== 'directory' || !connected) {
      return;
    }
    let disposed = false;
    setPage(null);
    setListError('');
    let state: RoomState | null = null;
    if (filter !== '') {
      state = filter;
    }
    void window.desktop.listRooms({ state, after_id: after, limit: ROOM_PAGE_SIZE }).then((reply) => {
      if (!disposed) {
        if (reply.ok && reply.body !== null) {
          setPage(reply.body);
        } else {
          setListError(roomError(reply));
        }
      }
    }).catch(() => {
      if (!disposed) {
        setListError('Chưa tải được danh sách phòng. Hãy thử lại.');
      }
    });
    return () => {
      disposed = true;
    };
  }, [screen, connected, filter, after, version]);

  useEffect(() => {
    if (page !== null && scrollAfterPage.current) {
      // Đợi React dựng thẻ phòng mới để cuộn không bị giới hạn bởi trang đang tải rỗng.
      directoryStart.current?.scrollIntoView({ block: 'start' });
      scrollAfterPage.current = false;
    }
  }, [page]);

  useEffect(() => {
    const timer = window.setInterval(() => setClock(performance.now()), 250);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!trusted || view === null) {
      return;
    }
    const previous = opened.current;
    if (view.room.state === 'RUNNING' && view.my_attempt_id !== null && previous?.roomId !== roomId) {
      opened.current = { roomId: view.room.room_id, published: false };
      setScreen('exam');
    } else if (view.room.state === 'ENDED' || view.room.state === 'CANCELLED') {
      // Chuyển từ sảnh sang điểm một lần để người dùng vẫn có thể quay về phòng.
      const published = view.room.state === 'ENDED' && view.my_attempt_id !== null &&
        previous !== null && previous.roomId === roomId && !previous.published;
      if (published) {
        opened.current = { roomId: view.room.room_id, published: true };
      }
      setConfirm(null);
      setScreen((old) => {
        if (published && old === 'lobby') {
          return 'exam';
        }
        if (old === 'edit' || (old === 'exam' && view.room.state === 'CANCELLED')) {
          return 'lobby';
        }
        return old;
      });
    }
  }, [trusted, view, roomId]);

  useEffect(() => {
    if (view?.room.state !== 'ENDED' && view?.room.state !== 'CANCELLED') {
      return;
    }
    void syncActivity().catch(() => {});
  }, [view?.room.state, roomId]);

  /** @brief Đọc hoạt động sau mutation hoặc đồng bộ; không xóa phòng lịch sử vừa kết thúc. */
  async function syncActivity(): Promise<void> {
    const reply = await window.desktop.getCurrentState();
    if (!reply.ok || reply.body?.user.user_id !== userId) {
      throw new Error('Current activity unavailable');
    }
    if (alive.current) {
      onState(reply.body);
      if (roomId === null && reply.body.activity.kind === 'ROOM' && reply.body.activity.room_id !== null) {
        openRoom(reply.body.activity.room_id);
      }
    }
  }

  /**
   * @brief Một mutation tại một thời điểm; chỉ ACK thành công mới đổi màn/hiển thị đã lưu.
   * @param action Chọn lời phản hồi UI, không thay lệnh, payload hoặc điều kiện gửi.
   * @param run Callback API hiện có của thao tác.
   * @param success Callback điều hướng sau ACK thành công nếu có.
   */
  async function mutate(action: RoomAction, run: () => Promise<Reply>, success?: (reply: Reply) => void): Promise<void> {
    if (writing.current || !connected || unresolved || needsRecoverySync) {
      return;
    }
    writing.current = true;
    setBusy(true);
    setMessage(null);
    let unknownText = 'Chưa xác nhận kết quả thao tác. Hãy kiểm tra kết nối và đồng bộ lại.';
    if (action === 'cancel') {
      unknownText = 'Chưa xác nhận được việc hủy phòng. Hãy làm mới phòng để kiểm tra; ứng dụng không tự gửi lại.';
    }
    try {
      const reply = await run();
      if (!alive.current) {
        return;
      }
      let feedbackText = successMessages[action];
      if (action === 'cancel' && reply.body?.cancel_reason === 'WAIT_TIMEOUT') {
        feedbackText = 'Phòng đã hết hạn chờ và được hủy.';
      }
      if (reply.ok) {
        success?.(reply);
        setMessage({ text: feedbackText, autoDismiss: true, tone: 'success' });
      } else {
        feedbackText = roomError(reply);
        let tone: 'warning' | 'error' = 'error';
        if (reply.effect === 'UNKNOWN') {
          tone = 'warning';
          if (action === 'cancel') {
            feedbackText = unknownText;
          }
          setUnresolved(true);
        }
        setMessage({ text: feedbackText, tone });
      }
      setVersion((value) => value + 1);
      // Lỗi đọc sau ACK không được biến một mutation đã xác nhận thành UNKNOWN.
      await syncActivity().catch(() => {
        if (alive.current) {
          const warning = 'Chưa cập nhật được hoạt động. Hãy làm mới để kiểm tra.';
          setMessage({ text: `${feedbackText} ${warning}`, tone: 'warning' });
        }
      });
    } catch {
      if (alive.current) {
        setUnresolved(true);
        setMessage({ text: unknownText, tone: 'warning' });
      }
    } finally {
      writing.current = false;
      if (alive.current) {
        setBusy(false);
        setConfirm(null);
      }
    }
  }

  /**
   * @brief Tra receipt phòng trước khi đồng bộ; chỉ main được gỡ UNKNOWN đã xác nhận.
   * @note Không gửi mutation hoặc suy found:false là chưa commit. Receipt chỉ dùng
   * điều hướng; activity và RoomView mới vẫn được đọc từ server.
   */
  async function refresh(): Promise<void> {
    if (writing.current || !connected) {
      return;
    }
    writing.current = true;
    setBusy(true);
    try {
      const { items } = await window.desktop.getPendingOperations();
      if (!alive.current) {
        return;
      }
      const roomOperations = items.filter((item) => item.type.startsWith('room.') && item.operation_id !== null);
      let recoveredRoom: string | null = null;
      let leftRoom = false;
      let missingReceipt = false;
      for (const operation of roomOperations) {
        if (operation.status !== 'UNKNOWN') {
          continue;
        }
        setNeedsRecoverySync(true);
        const reply = await window.desktop.getRoomReceipt({ operation_id: operation.operation_id! });
        if (!alive.current) {
          return;
        }
        if (reply.ok && reply.body?.found && reply.body.receipt !== null) {
          recoveredRoom = reply.body.receipt.body.room_id;
          leftRoom = reply.body.receipt.type === 'room.leave';
        } else {
          missingReceipt = true;
        }
      }
      // Registry đã được main đối chiếu type/resource/context; snapshot không thay receipt.
      await syncActivity();
      if (!alive.current) {
        return;
      }
      if (recoveredRoom !== null) {
        setEditing(null);
        if (leftRoom) {
          setRoomId(null);
          setScreen('directory');
        } else {
          openRoom(recoveredRoom);
        }
      }
      if (screen === 'directory') {
        setCursors([null]);
        setPage(null);
        setListError('');
        scrollAfterPage.current = false;
      }
      setVersion((value) => value + 1);
      setNeedsRecoverySync(false);
      if (missingReceipt) {
        setMessage({ text: 'Chưa tìm thấy biên nhận thao tác phòng. Vẫn giữ trạng thái chưa xác nhận; không tự gửi lại.', tone: 'warning' });
      } else if (recoveredRoom !== null) {
        setMessage({ text: 'Máy chủ đã xác nhận thao tác phòng. Đang đọc lại thông tin phòng hiện tại.', tone: 'success' });
      }
    } catch {
      if (alive.current) {
        setMessage({ text: 'Chưa đối soát hoặc đồng bộ được thao tác phòng. Kiểm tra kết nối rồi thử lại.', tone: 'warning' });
      }
    } finally {
      writing.current = false;
      if (alive.current) {
        setBusy(false);
      }
    }
  }

  /** @brief Mở phòng theo ID, giữ phản hồi thao tác khi đồng bộ lại hoạt động. */
  function openRoom(id: string): void {
    setRoomId(id);
    setScreen('lobby');
  }

  const blocked = !connected || busy || unresolved || needsRecoverySync;
  const recoveryNotice = (unresolved || needsRecoverySync) && <p className="notice" role="status">
    Có thao tác phòng đang chờ hoặc chưa rõ kết quả. Tạm khóa thao tác ghi; không tự gửi lại.{' '}
    <button className="secondary" disabled={!connected || busy} onClick={() => void refresh()}>Kiểm tra thao tác phòng</button>
  </p>;
  const listLoading = connected && page === null && listError === '';

  /**
   * @brief Đổi trang bằng cursor server; hai lần bấm cùng lượt chỉ chọn cùng một trang đích.
   * @param direction Hướng đi trong các cursor đã ghé, không tính offset từ ID phòng.
   */
  function changePage(direction: 'previous' | 'next'): void {
    if (blocked || listLoading) {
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
    setListError('');
    scrollAfterPage.current = true;
  }

  let pageDetails = 'Chưa tải được';
  if (listLoading) {
    pageDetails = 'Đang tải…';
  } else if (page !== null) {
    pageDetails = `${page.items.length} phòng`;
  }
  const pagination = <nav className="room-pagination list-pagination" aria-label="Phân trang phòng thi">
    <button className="secondary" disabled={blocked || listLoading || cursors.length === 1}
      onClick={() => changePage('previous')}>Trang trước</button>
    <span><span aria-current="page">Trang {cursors.length}</span> · {pageDetails}</span>
    <button className="secondary" disabled={blocked || listLoading || !page?.has_more}
      onClick={() => changePage('next')}>Trang tiếp</button>
  </nav>;
  const host = current && view?.room.owner.user_id === userId;
  let remaining = 0;
  if (snapshot !== null) {
    remaining = Math.max(0, (snapshot.view.waiting_remaining_ms ?? snapshot.view.remaining_ms ?? 0) - Math.max(0, clock - snapshot.received));
  }
  let topicName = 'Tất cả chủ đề';
  if (view?.room.config.topic_id !== null && view?.room.config.topic_id !== undefined) {
    topicName = catalog.topics.find((topic) => topic.topic_id === view.room.config.topic_id)?.name ?? `Chủ đề #${view.room.config.topic_id}`;
  }
  const waiting = trusted && view?.room.state === 'WAITING' && remaining > 0;

  if (screen === 'board' && host && view?.room.state === 'ENDED') {
    return <Results key={roomId} room={view} attemptId={null} released connected={connected} remaining={0}
      onHome={() => setScreen('directory')} onBack={() => setScreen('lobby')} onRefresh={refresh} onPersonal={() => setScreen('exam')} />;
  }
  if (screen === 'exam' && current && (view.room.state === 'RUNNING' || view.room.state === 'ENDED') && view.my_attempt_id) {
    if (view.room.state === 'ENDED') {
      let onBoard: (() => void) | undefined;
      if (host) {
        onBoard = () => setScreen('board');
      }
      return <Results key={view.my_attempt_id} room={view} attemptId={view.my_attempt_id} released connected={connected}
        remaining={0} onRefresh={refresh} onHome={() => setScreen('directory')} onBack={() => setScreen('lobby')} onBoard={onBoard} />;
    }
    return <Exam key={view.my_attempt_id} backLabel="Về phòng thi" connected={connected} attemptId={view.my_attempt_id}
      onHome={() => setScreen('directory')}
      publication={{ room: view, topicName, remaining, onRefresh: refresh }} onBack={() => setScreen('lobby')} />;
  }
  if (screen === 'create' || (screen === 'edit' && editing !== null)) {
    let room: RoomSummary | null = null;
    if (screen === 'edit') {
      room = editing;
    }
    return <>{recoveryNotice}<RoomForm key={screen} catalog={catalog} room={room} disabled={blocked || (room !== null && !waiting)} busy={busy} message={message?.text ?? ''}
      onHome={() => {
        setMessage(null);
        setScreen('directory');
      }}
      back={() => {
        setMessage(null);
        if (room === null) {
          setScreen('directory');
        } else {
          setScreen('lobby');
        }
      }} submit={async (draft) => {
        let action: RoomAction = 'create';
        if (room !== null) {
          action = 'configure';
        }
        await mutate(action, () => {
          if (room !== null) {
            return window.desktop.configureRoom({ ...draft, room_id: room.room_id, expected_config_version: room.config_version });
          }
          return window.desktop.createRoom(draft);
        }, (reply) => openRoom(reply.body!.room_id as string));
      }} /></>;
  }

  let breadcrumbCurrent = 'Chi tiết phòng';
  let refreshLabel = 'Làm mới phòng';
  if (screen === 'directory') {
    refreshLabel = 'Làm mới danh sách';
  }
  if (roomId !== null) {
    breadcrumbCurrent = `Phòng #${roomId}`;
  }
  let messageRole: 'status' | 'alert' = 'status';
  if (message?.tone === 'error' || message?.tone === 'warning') {
    messageRole = 'alert';
  }
  let cancellationDescription = '';
  if (view?.room.cancel_reason !== null && view?.room.cancel_reason !== undefined) {
    cancellationDescription = cancellationReasons[view.room.cancel_reason];
  }
  let pageTitle = 'Phòng thi';
  if (screen !== 'directory' && current && view !== null) {
    pageTitle = view.room.name;
  }
  const refreshButton = (screen !== 'directory' || listError === '') &&
    <button className="secondary" disabled={!connected || busy} onClick={refresh}>{refreshLabel}</button>;
  const runningRoom = screen !== 'directory' && current && view?.room.state === 'RUNNING';
  const waitingRoom = screen !== 'directory' && current && view?.room.state === 'WAITING';
  const activeLobby = runningRoom || waitingRoom;
  return <section className="rooms-workspace" data-screen={screen} data-active-room={activeLobby} aria-label="Phòng thi" ref={directoryStart}>
    <div className="room-heading"><div className="page-heading">
      {screen !== 'directory' && <Breadcrumbs onHome={() => setScreen('directory')}
        current={breadcrumbCurrent} disabled={busy} />}
      {!activeLobby && <div className="lobby-title"><h1>{pageTitle}</h1>
        {screen !== 'directory' && current && view !== null &&
          <span className="room-badge" data-state={view.room.state}>{labels[view.room.state]}</span>}
      </div>}
      {!activeLobby && screen !== 'directory' && current && view !== null && <p className="lobby-meta">
        Phòng #{view.room.room_id} · Cấu hình v{view.room.config_version}
      </p>}
      {activeLobby && view !== null && <ActiveRoomHeader room={view.room} remaining={remaining} />}
      {screen === 'directory' && activity.kind === 'NONE' && <p className="room-intro">Chọn phòng bên dưới hoặc bắt đầu luyện tập.</p>}
    </div>{screen !== 'directory' && refreshButton}</div>
    {!connected && <p className="notice" role="status">Mất kết nối. Không thể thao tác; mất mạng không làm bạn rời phòng.</p>}
    {recoveryNotice}
    {message && <p className={`notice room-feedback ${message.tone ?? 'warning'}`} role={messageRole}>
      {message.tone === 'success' && <span aria-hidden="true">✓ </span>}{message.text}
    </p>}
    {screen === 'directory' && <div className="room-toolbar room-directory-toolbar">
      {screen === 'directory' && <label>Trạng thái <select name="room_state" aria-label="Trạng thái phòng" value={filter} onChange={(event) => {
        setFilter(event.target.value as RoomState | '');
        setCursors([null]);
        setPage(null);
        setListError('');
        scrollAfterPage.current = false;
      }}><option value="">Tất cả</option>{Object.entries(labels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>}
      <div className="room-toolbar-actions">
        {refreshButton}
        {screen === 'directory' && <>
          <button className="primary" disabled={blocked || activity.kind !== 'NONE'} onClick={() => {
            setMessage(null);
            setScreen('create');
          }}>Tạo phòng</button>
          {activity.kind === 'ROOM' && activity.room_id !== null && <button className="secondary" onClick={() => {
            setMessage(null);
            openRoom(activity.room_id!);
          }}>Về phòng hiện tại</button>}
        </>}
      </div>
    </div>}
    {screen === 'directory' && <>
      {listError && <div className="room-toolbar"><p role="alert">{listError}</p>
        <button className="secondary" disabled={!connected || busy} onClick={() => {
          setPage(null);
          setListError('');
          setVersion((value) => value + 1);
        }}>Thử lại</button></div>}
      {page === null && !listError && connected && <p role="status">Đang tải danh sách phòng…</p>}
      {page?.items.length === 0 && <p>Chưa có phòng phù hợp.</p>}
      <div className="room-grid">{page?.items.map((room) => <article className="room-card" key={room.room_id}>
        <div className="room-cover"><span className="room-badge" data-state={room.state}>{labels[room.state]}</span><span>◈</span></div>
        <div className="room-card-body"><small>PHÒNG #{room.room_id}</small><h2>{room.name}</h2>
          <p>{room.config.easy_count + room.config.medium_count + room.config.hard_count} câu · {duration(room.config.duration_seconds * 1000)} · {room.member_count}/{room.capacity} người</p>
          <p className="muted">Chủ phòng: {room.owner.display_name} · @{room.owner.username}</p>
          {(activity.room_id === room.room_id || room.owner.user_id === userId) && <button className="secondary" onClick={() => {
            setMessage(null);
            openRoom(room.room_id);
          }}>Mở phòng</button>}
          {activity.room_id !== room.room_id && room.owner.user_id !== userId && <button className="primary"
            disabled={blocked || activity.kind !== 'NONE' || room.state !== 'WAITING' || room.member_count >= room.capacity}
            onClick={() => void mutate('join', () => window.desktop.joinRoom({ room_id: room.room_id }), () => openRoom(room.room_id))}>Tham gia</button>}
        </div>
      </article>)}</div>
      {pagination}
    </>}
    {screen !== 'directory' && <>
      {error && <p className="notice error" role="alert">{error}</p>}
      {!current && connected && !error && <p role="status">Đang tải phòng…</p>}
      {current && view !== null && <div className="lobby-layout" data-state={view.room.state} data-active={activeLobby}>
        <article className="room-panel">
          <div className="room-overview-heading">
            {activeLobby && <h2>Cấu hình đề</h2>}
            {!activeLobby && <h2>Thông tin bài thi</h2>}
            {host && waitingRoom && <button className="secondary" disabled={blocked || !waiting} onClick={() => {
              setEditing(view.room);
              setMessage(null);
              setScreen('edit');
            }}>Sửa cấu hình</button>}
          </div>
          <dl className="room-metrics">
            <div><dt>Chủ đề</dt><dd>{topicName}</dd></div>
            <div><dt>Số câu hỏi</dt><dd>{view.room.config.easy_count + view.room.config.medium_count + view.room.config.hard_count} câu</dd>
              {!activeLobby && <dd className="room-metric-detail">Dễ {view.room.config.easy_count} · Trung bình {view.room.config.medium_count} · Khó {view.room.config.hard_count}</dd>}</div>
            <div><dt>Thời lượng làm bài</dt><dd>{duration(view.room.config.duration_seconds * 1000)}</dd></div>
          </dl>
          {activeLobby && <RoomDifficulty
            counts={[view.room.config.easy_count, view.room.config.medium_count, view.room.config.hard_count]} />}
          {waitingRoom && <p className="lobby-wait-note">Phòng tự hủy khi hết thời gian chờ.
            {host && ' Sửa cấu hình không gia hạn thời gian chờ.'}
          </p>}
          {view.room.state === 'CANCELLED' && <section className="room-cancelled" aria-labelledby="room-cancelled-title">
            <h3 id="room-cancelled-title">Phòng đã hủy</h3>
            <p>{cancellationDescription} Không có bài làm hoặc điểm được tạo.</p>
            <button className="secondary" disabled={busy} onClick={() => setScreen('directory')}>Về danh sách phòng</button>
          </section>}
          {view.room.state === 'ENDED' && <p>Phòng đã kết thúc. Hoạt động được giải phóng sau xác nhận của máy chủ.</p>}
          {view.room.state === 'ENDED' && <div className="room-overview-footer">
            <div className="room-actions">
              {view.my_attempt_id !== null && <button className="primary"
                onClick={() => setScreen('exam')}>Kết quả của tôi</button>}
              {host && <button className="secondary"
                onClick={() => setScreen('board')}>Bảng kết quả phòng</button>}
            </div>
          </div>}
        </article>
        <section className="room-members" aria-labelledby="room-members-title">
          <div className="room-members-heading">
            <h2 id="room-members-title">Thành viên · {view.members.length}/{view.room.capacity}</h2>
            {!activeLobby && <p className="muted">Trạng thái kết nối có thể cập nhật chậm.</p>}
          </div>
          {activeLobby && <progress aria-label="Sĩ số phòng" value={view.members.length} max={view.room.capacity} />}
          <div className="roster" role="list" aria-label="Danh sách thành viên">{view.members.map((member) => <div className="member-tile" role="listitem" key={member.user.user_id}>
            <div className="member-avatar" aria-hidden="true">{member.user.display_name.slice(0, 1)}</div>
            <div><strong>{member.user.display_name}</strong><div className="member-meta"><small>@{member.user.username}</small>
              {member.is_owner && <span className="member-owner">Chủ phòng</span>}
              {member.user.user_id === userId && <small>· Bạn</small>}</div>
              <p className="member-presence" data-connected={member.connected}>{member.connected && 'Đã kết nối'}{!member.connected && 'Mất kết nối'}</p></div>
          </div>)}</div>
          {waitingRoom && <p className="lobby-roster-note">Thành viên mất kết nối vẫn giữ chỗ và được gán đề khi bắt đầu.</p>}
        </section>
        {activeLobby && view.members.length <= 6 && <section className="room-panel lobby-timeline" aria-labelledby="room-timeline-title">
          <h2 id="room-timeline-title">Tiến trình buổi thi</h2>
          <ol>
            <li aria-current={waitingRoom ? 'step' : undefined}>
              <span aria-hidden="true">{waitingRoom ? '1' : '✓'}</span>Phòng chờ
            </li>
            <li aria-current={runningRoom ? 'step' : undefined}><span aria-hidden="true">2</span>Làm bài</li>
            <li><span aria-hidden="true">3</span>Công bố</li>
          </ol>
        </section>}
      </div>}
    </>}
    {activeLobby && view !== null && <footer className="lobby-controls">
      {runningRoom && <p><strong>Bài thi đang diễn ra</strong><br />Nộp bài cá nhân trong màn làm bài.</p>}
      {waitingRoom && host && <p><strong>Điều khiển phòng</strong><br />Bắt đầu thi sẽ phát đề cho toàn bộ thành viên.</p>}
      {waitingRoom && !host && <p><strong>Đang chờ chủ phòng bắt đầu.</strong></p>}
      <div className="room-actions">
        {runningRoom && host && <button className="secondary danger" disabled={blocked || !trusted} onClick={() => setConfirm('end')}>Kết thúc phòng cho mọi người</button>}
        {runningRoom && view.my_attempt_id !== null && <button className="primary" disabled={!trusted} onClick={() => setScreen('exam')}>Mở bài của tôi</button>}
        {waitingRoom && host && <>
          <button className="secondary danger" disabled={blocked || !waiting} onClick={() => setConfirm('cancel')}>Hủy phòng</button>
          <button className="primary" disabled={blocked || !waiting} onClick={() => void mutate('start', () => window.desktop.startRoom({
            room_id: view.room.room_id, expected_config_version: view.room.config_version,
          }))}>Bắt đầu thi</button>
        </>}
        {waitingRoom && !host && <button className="secondary" disabled={blocked || !waiting}
          onClick={() => void mutate('leave', () => window.desktop.leaveRoom({ room_id: view.room.room_id }), () => {
            setRoomId(null);
            setScreen('directory');
          })}>Rời phòng</button>}
      </div>
    </footer>}
    {confirm !== null && current && view !== null && <ConfirmRoom action={confirm} roomName={view.room.name} busy={busy} disabled={blocked || !trusted || (confirm === 'cancel' && !waiting) || (confirm === 'end' && view.room.state !== 'RUNNING')} onCancel={() => setConfirm(null)}
      onConfirm={() => void mutate(confirm, () => {
        if (confirm === 'cancel') {
          return window.desktop.cancelRoom({ room_id: view.room.room_id });
        }
        return window.desktop.endRoom({ room_id: view.room.room_id });
      })} />}
  </section>;
}
