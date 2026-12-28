/** @file Điều phối danh sách phòng, cấu hình, phòng chờ và lệnh của thành viên/chủ phòng. */

import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { Available, CurrentState, RoomPage, Reply, RoomConfig, RoomState, RoomSummary, RoomView, Topic } from '../../shared/desktop-api';
import { RoomLobby } from './room-lobby';
import { CreateRoom } from './directory-create';
import { Exam } from './exam';
import { Results } from './results';
import { Breadcrumbs } from './breadcrumbs';
import { roomDuration as duration } from './room-time';
import { useNotice } from './use-notice';
import './rooms.css';
import { RoomDirectory } from './room-directory';
import type { Filter } from './directory-parts';

const ROOM_PAGE_SIZE = 6;
const DIFFICULTIES = [
  { level: 'easy', label: 'Dễ' },
  { level: 'medium', label: 'Trung bình' },
  { level: 'hard', label: 'Khó' },
];
const labels: Record<RoomState, string> = { WAITING: 'Chờ bắt đầu', RUNNING: 'Đang thi', ENDED: 'Đã kết thúc', CANCELLED: 'Đã hủy' };
type Confirmation = 'start' | 'leave' | 'cancel' | 'end';

type RoomAction = 'create' | 'configure' | 'join' | 'leave' | 'start' | 'cancel' | 'end';
interface DirectorySnapshot {
  page: RoomPage;
  filter: Filter;
  number: number;
  offset: number;
  receivedAt: number;
}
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

/**
 * @brief Xác nhận thao tác phòng bằng dialog native; khóa đóng khi đang chờ ACK.
 * @param props Nội dung thao tác và callback của Rooms; không gửi API trực tiếp.
 * @return Dialog dùng focus/Tab/Escape của trình duyệt, không tạo modal framework.
 */
function ConfirmRoom({ action, roomName, busy, disabled, onCancel, onConfirm }: {
  action: Confirmation; roomName: string; busy: boolean; disabled: boolean; onCancel: () => void; onConfirm: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  let title = `Hủy phòng “${roomName}”?`;
  let description = 'Phòng sẽ không thể mở lại. Các thành viên có thể tham gia phòng khác; không tạo bài làm hoặc điểm.';
  let cancelLabel = 'Giữ phòng';
  let confirmLabel = 'Hủy phòng';
  let confirmClass = 'primary danger';
  if (action === 'start') {
    title = 'Bắt đầu thi?';
    description = 'Mọi thành viên sẽ nhận đề, kể cả người đang mất kết nối. Bạn không thể sửa cấu hình sau khi bắt đầu.';
    cancelLabel = 'Quay lại';
    confirmLabel = 'Bắt đầu thi';
    confirmClass = 'primary';
  } else if (action === 'leave') {
    title = 'Rời phòng thi?';
    description = 'Chỗ của bạn sẽ được nhường cho người khác. Bạn có thể tham gia lại nếu phòng còn chỗ.';
    cancelLabel = 'Quay lại';
    confirmLabel = 'Rời phòng';
  } else if (action === 'end') {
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
  return <dialog className="l-confirm" ref={dialog} onCancel={(event) => {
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

/** @brief Giữ nguyên luồng luyện tập độc lập với bảng sửa phòng. */
function RoomForm({ busy, message, submit, back, catalog }: {
  busy: boolean; message: string; submit: (config: RoomConfig) => Promise<void>;
  back: () => void; catalog: ReturnType<typeof useCatalog>;
}) {
  const { topics, all, catalogError, reload } = catalog;
  const [topic, setTopic] = useState('');
  const [countInputs, setCountInputs] = useState<(number | '')[]>(['', '', '']);
  const [practiceSeconds, setPracticeSeconds] = useState(900);
  const seconds = practiceSeconds;
  const validDuration = Number.isInteger(seconds) && seconds >= 60 && seconds <= 7200;
  let selectedTopic: Topic | undefined;
  if (topic !== '') {
    selectedTopic = topics.find((item) => item.topic_id === topic);
  }
  let available = all;
  if (topic !== '') {
    available = selectedTopic?.available ?? null;
  }
  const counts = countInputs.map(Number);
  const total = counts.reduce((sum, count) => sum + count, 0);
  const amount = [available?.easy ?? 0, available?.medium ?? 0, available?.hard ?? 0];
  const valid =
    total >= 1 && total <= 100 && counts.every((count, index) => Number.isInteger(count) && count >= 0 && count <= amount[index]) &&
    validDuration && available !== null && all !== null;
  const title = 'Cấu hình luyện tập';
  const submitLabel = 'Bắt đầu luyện tập';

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
    if (!valid || busy) {
      return;
    }
    let topicId: string | null = null;
    if (topic !== '') {
      topicId = topic;
    }
    await submit({ topic_id: topicId, easy_count: counts[0], medium_count: counts[1],
      hard_count: counts[2], duration_seconds: seconds });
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
          <input id={`count-${index}`} name={`count_${index}`} type="number" min="0" max={max}
            placeholder="0" value={countInputs[index]} aria-invalid={invalidCount} aria-describedby={`available-${level}`}
            onChange={(event) => setCount(index, numberInput(event.currentTarget.valueAsNumber))} />
        </div>
        <small id={`available-${level}`}>Có sẵn: {amount[index]} câu</small>
      </div>;
    })}
  </div>;
  return <section className="room-studio" data-room-setup={false}>
    <header className="page-heading">
      <Breadcrumbs onHome={back} current={title} disabled={busy} />
      <h1>{title}</h1>
    </header>
    <p className="muted">Chọn nguồn câu hỏi và phân bổ độ khó.</p>
    {message && <p role="alert" className="notice error">{message}</p>}
    {catalogError && <p role="alert">{catalogError} <button className="link" onClick={reload}>Tải lại ngân hàng</button></p>}
    <button type="button" className="link" disabled={busy} onClick={reload}>Cập nhật ngân hàng</button>
    {all === null && !catalogError && <p role="status">Đang tải chủ đề và số câu khả dụng…</p>}
    <form onSubmit={(event) => void save(event)}>
      <fieldset disabled={busy}>
        {topicField}
        <h2>Phân bổ câu hỏi</h2>{difficultyFields}
        <div className="field"><label htmlFor="room-duration">Thời lượng (giây)</label>
          <input id="room-duration" name="duration_seconds" type="number" required min="60" max="7200" value={numberInput(practiceSeconds)}
            onChange={(event) => setPracticeSeconds(event.currentTarget.valueAsNumber)} />
          <small>Từ 60 đến 7.200 giây. Ví dụ 900 giây = 15 phút.</small></div>
        <div className="config-summary"><strong>Tổng {total} câu</strong><span>Thời gian {duration(seconds * 1000)}</span></div>
        <button className="primary" type="submit" disabled={!valid}>{submitLabel}</button>
      </fieldset>
    </form>
  </section>;
}

/** @brief Dùng lại bước cấu hình đề và catalog cho luyện tập cá nhân. */
export function PracticeSetup({ busy, message, onStart, onBack }: {
  busy: boolean; message: string; onStart: (config: RoomConfig) => Promise<void>; onBack: () => void;
}) {
  const catalog = useCatalog(true);
  return <RoomForm busy={busy} message={message} catalog={catalog} submit={onStart} back={onBack} />;
}

/** @brief Phòng UI chỉ dùng API public; dữ liệu bền, quyền và hạn vẫn do server quyết định. */
export function Rooms({ userId, connected, activity, onState }: {
  userId: string; connected: boolean; activity: CurrentState['activity']; onState: (state: CurrentState) => void;
}) {
  const [screen, setScreen] = useState<'directory' | 'edit' | 'lobby' | 'exam' | 'board'>(() => {
    if (activity.kind === 'ROOM') {
      return 'lobby';
    }
    return 'directory';
  });
  const catalog = useCatalog(connected);
  const [editing, setEditing] = useState<RoomSummary | null>(null);
  const [roomId, setRoomId] = useState(activity.room_id);
  const [directory, setDirectory] = useState<DirectorySnapshot | null>(null);
  const [listLoading, setListLoading] = useState(connected);
  const [filter, setFilter] = useState<Filter>('ALL');
  const [query, setQuery] = useState('');
  // Chỉ lưu cursor đã đi qua; mỗi trang vẫn đọc lại từ API, không giữ bản sao danh sách.
  const [cursors, setCursors] = useState<{ id: string | null; offset: number }[]>([{ id: null, offset: 0 }]);
  const { id: after, offset } = cursors[cursors.length - 1];
  const pageNo = cursors.length;
  const page = directory?.page ?? null;
  const scrollAfterPage = useRef(false);
  const [version, setVersion] = useState(0);
  const [message, setMessage] = useNotice();
  const [listError, setListError] = useState('');
  const [busy, setBusy] = useState(false);
  const writing = useRef(false);
  const alive = useRef(true);
  const [unresolved, setUnresolved] = useState(false);
  const [needsRecoverySync, setNeedsRecoverySync] = useState(false);
  const [confirm, setConfirm] = useState<{ action: Confirmation; version: number } | null>(null);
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
    setListLoading(true);
    setListError('');
    let state: RoomState | null = null;
    if (filter !== 'ALL' && filter !== 'OPEN') {
      state = filter;
    }
    const timer = window.setTimeout(() => {
      void window.desktop.listRooms({ state, after_id: after, limit: ROOM_PAGE_SIZE,
        directory: { query, open_only: filter === 'OPEN' } }).then((reply) => {
        if (disposed) {
          return;
        }
        // Thay cả danh sách và thông tin phân trang cùng lúc khi server phản hồi.
        if (reply.ok && reply.body?.directory) {
          setDirectory({ page: reply.body, filter, number: pageNo, offset, receivedAt: performance.now() });
        } else {
          setDirectory(null);
          if (reply.ok && reply.body !== null) {
            setListError('Cần cập nhật máy chủ để sử dụng danh sách phòng V10.');
          } else {
            setListError(roomError(reply));
          }
        }
      }).catch(() => {
        if (!disposed) {
          setDirectory(null);
          setListError('Chưa tải được danh sách phòng. Hãy thử lại.');
        }
      }).finally(() => {
        if (!disposed) {
          setListLoading(false);
        }
      });
    }, query ? 180 : 0);
    return () => {
      window.clearTimeout(timer);
      disposed = true;
    };
  }, [screen, connected, filter, query, after, offset, pageNo, version]);

  useEffect(() => {
    if (page !== null && scrollAfterPage.current) {
      // Đợi React dựng thẻ phòng mới để cuộn không bị giới hạn bởi trang đang tải rỗng.
      window.scrollTo({ top: 0, behavior: 'instant' });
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
      setConfirm(null);
      setEditing(null);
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
        setCursors([{ id: null, offset: 0 }]);
        setListLoading(true);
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
      setCursors([...cursors, { id: page.next_after, offset: offset + page.items.length }]);
    }
    setListLoading(true);
    setListError('');
    scrollAfterPage.current = true;
  }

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
  let breadcrumbCurrent = 'Chi tiết phòng';
  const refreshLabel = 'Làm mới phòng';
  if (roomId !== null) {
    breadcrumbCurrent = `Phòng #${roomId}`;
  }
  let messageRole: 'status' | 'alert' = 'status';
  if (message?.tone === 'error' || message?.tone === 'warning') {
    messageRole = 'alert';
  }
  if (screen === 'directory') {
    return <RoomDirectory userId={userId} activity={activity} catalog={catalog} page={page}
      pageNo={directory?.number ?? pageNo} pageFilter={directory?.filter ?? filter} loading={listLoading}
      limit={ROOM_PAGE_SIZE} first={directory?.offset ?? offset} elapsed={Math.max(0, clock - (directory?.receivedAt ?? 0))}
      filter={filter} query={query}
      blocked={blocked} busy={busy} error={listError}
      feedback={<>{recoveryNotice}{message && <p role={messageRole} className="notice">{message.text}</p>}</>}
      clearMessage={() => setMessage(null)}
      change={(key, text) => {
        if (filter === key && query === text && cursors.length === 1) {
          return;
        }
        setFilter(key);
        setQuery(text);
        setCursors([{ id: null, offset: 0 }]);
        setListLoading(true);
        setListError('');
        scrollAfterPage.current = false;
      }}
      previous={() => changePage('previous')} next={() => changePage('next')}
      refresh={() => void refresh()} retry={() => setVersion(value => value + 1)}
      open={id => {
        setMessage(null);
        openRoom(id);
      }}
      join={item => {
        if (blocked || activity.kind !== 'NONE' || item.owner.user_id === userId ||
            item.state !== 'WAITING' || item.member_count >= item.capacity) {
          return;
        }
        void mutate('join', () => window.desktop.joinRoom({ room_id: item.room_id }), () => openRoom(item.room_id));
      }}
      create={draft => {
        if (!blocked && activity.kind === 'NONE') {
          void mutate('create', () => window.desktop.createRoom(draft), reply => openRoom(reply.body!.room_id as string));
        }
      }} />;
  }
  let cancellationDescription = '';
  if (view?.room.cancel_reason !== null && view?.room.cancel_reason !== undefined) {
    cancellationDescription = cancellationReasons[view.room.cancel_reason];
  }
  let pageTitle = 'Phòng thi';
  if (current && view !== null) {
    pageTitle = view.room.name;
  }
  const refreshButton =
    <button className="secondary" disabled={!connected || busy} onClick={refresh}>{refreshLabel}</button>;
  if (current && view && (view.room.state === 'WAITING' || view.room.state === 'RUNNING')) {
    const { room } = view;
    const locked = blocked || !trusted || remaining <= 0;
    const feedback = <>
      {!connected && <p className="notice" role="status">Mất kết nối. Bạn vẫn giữ chỗ trong phòng.</p>}
      {recoveryNotice}
      {message && <p role={messageRole} className={`notice room-feedback ${message.tone ?? 'warning'}`}>{message.text}</p>}
      {error && <p className="notice error" role="alert">{error}</p>}
    </>;
    let edit: RoomSummary | null = null;
    if (screen === 'edit' && host && room.state === 'WAITING') {
      edit = editing;
    }
    const action = confirm?.action;
    let canConfirm = waiting && host;
    if (action === 'end') {
      canConfirm = host && room.state === 'RUNNING';
    } else if (action === 'leave') {
      canConfirm = waiting && !host;
    }

    /**
     * @brief Gửi thao tác đã xác nhận qua mutate hiện có, giữ nguyên receipt/UNKNOWN.
     * @return Promise của thao tác, hoặc không gửi nếu phòng/phiên đang bị khóa.
     * @note Start dùng config_version lúc mở xác nhận để phát hiện cấu hình đã đổi.
     */
    function applyAction() {
      if (!confirm || locked || !canConfirm) {
        return;
      }
      const room_id = room.room_id;
      switch (confirm.action) {
        case 'start':
          return mutate('start', () => window.desktop.startRoom({ room_id, expected_config_version: confirm.version }));
        case 'leave':
          return mutate('leave', () => window.desktop.leaveRoom({ room_id }), () => {
            setRoomId(null);
            setScreen('directory');
          });
        case 'cancel':
          return mutate('cancel', () => window.desktop.cancelRoom({ room_id }));
        case 'end':
          return mutate('end', () => window.desktop.endRoom({ room_id }));
      }
    }

    return <RoomLobby key={room.room_id} view={view} userId={userId} topic={topicName} remaining={remaining}
      host={host} busy={busy} connected={connected} trusted={trusted} locked={locked}
      feedback={!edit && feedback} refresh={refresh} home={() => setScreen('directory')} exam={() => setScreen('exam')}
      request={action => setConfirm({ action, version: room.config_version })}
      edit={() => {
        setEditing(room);
        setMessage(null);
        setScreen('edit');
      }}>
      {edit && <CreateRoom editing catalog={catalog} blocked={locked || !catalog.all} busy={busy} feedback={feedback}
        saved={{
          name: edit.name, topic: edit.config.topic_id ?? '',
          minutes: String(Math.floor(edit.config.duration_seconds / 60)), seconds: String(edit.config.duration_seconds % 60),
          amounts: [edit.config.easy_count, edit.config.medium_count, edit.config.hard_count].map(count => String(count || '')),
        }}
        dismiss={() => {
          setEditing(null);
          setScreen('lobby');
        }}
        submit={draft => {
          if (!locked && waiting) {
            void mutate('configure', () => window.desktop.configureRoom({ ...draft, room_id: edit.room_id,
              expected_config_version: edit.config_version }), () => {
              setEditing(null);
              openRoom(edit.room_id);
            });
          }
        }} />}
      {action && <ConfirmRoom action={action} roomName={room.name} busy={busy} disabled={locked || !canConfirm}
        onCancel={() => setConfirm(null)} onConfirm={applyAction} />}
    </RoomLobby>;
  }
  return <section className="rooms-workspace" data-screen={screen} data-active-room={false} aria-label="Phòng thi">
    <div className="room-heading"><div className="page-heading">
      {<Breadcrumbs onHome={() => setScreen('directory')}
        current={breadcrumbCurrent} disabled={busy} />}
      <div className="lobby-title"><h1>{pageTitle}</h1>
        {current && view !== null &&
          <span className="room-badge" data-state={view.room.state}>{labels[view.room.state]}</span>}
      </div>
      {current && view !== null && <p className="lobby-meta">
        Phòng #{view.room.room_id} · Cấu hình v{view.room.config_version}
      </p>}
    </div>{refreshButton}</div>
    {!connected && <p className="notice" role="status">Mất kết nối. Không thể thao tác; mất mạng không làm bạn rời phòng.</p>}
    {recoveryNotice}
    {message && <p className={`notice room-feedback ${message.tone ?? 'warning'}`} role={messageRole}>
      {message.tone === 'success' && <span aria-hidden="true">✓ </span>}{message.text}
    </p>}
    <>
      {error && <p className="notice error" role="alert">{error}</p>}
      {!current && connected && !error && <p role="status">Đang tải phòng…</p>}
      {current && view !== null && <div className="lobby-layout" data-state={view.room.state} data-active={false}>
        <article className="room-panel">
          <div className="room-overview-heading">
            <h2>Thông tin bài thi</h2>
          </div>
          <dl className="room-metrics">
            <div><dt>Chủ đề</dt><dd>{topicName}</dd></div>
            <div><dt>Số câu hỏi</dt><dd>{view.room.config.easy_count + view.room.config.medium_count + view.room.config.hard_count} câu</dd>
              <dd className="room-metric-detail">Dễ {view.room.config.easy_count} · Trung bình {view.room.config.medium_count} · Khó {view.room.config.hard_count}</dd></div>
            <div><dt>Thời lượng làm bài</dt><dd>{duration(view.room.config.duration_seconds * 1000)}</dd></div>
          </dl>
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
            <p className="muted">Trạng thái kết nối có thể cập nhật chậm.</p>
          </div>
          <div className="roster" role="list" aria-label="Danh sách thành viên">{view.members.map((member) => <div className="member-tile" role="listitem" key={member.user.user_id}>
            <div className="member-avatar" aria-hidden="true">{member.user.display_name.slice(0, 1)}</div>
            <div><strong>{member.user.display_name}</strong><div className="member-meta"><small>@{member.user.username}</small>
              {member.is_owner && <span className="member-owner">Chủ phòng</span>}
              {member.user.user_id === userId && <small>· Bạn</small>}</div>
              <p className="member-presence" data-connected={member.connected}>{member.connected && 'Đã kết nối'}{!member.connected && 'Mất kết nối'}</p></div>
          </div>)}</div>
        </section>
      </div>}
    </>
  </section>;
}
