/** @file Hiển thị trạng thái sau nộp và kết quả khi API công bố dữ liệu. */

import { useEffect, useState } from 'react';
import type { PublishedResult, RoomResults, RoomView } from '../../shared/desktop-api';
import submissionArt from './assets/submission-confirmed.png';
import roomArt from './assets/submission-room.png';
import './results.css';

import { ResultDetails } from './result-details';
import { Breadcrumbs, type BreadcrumbLink } from './breadcrumbs';
import { ResultHistoryList, resultReasons as reasons, resultDates as dates, resultDecimals as decimals } from './result-history';
import { roomDuration } from './room-time';

const submissionTime = new Intl.DateTimeFormat('vi-VN', { timeStyle: 'medium', hourCycle: 'h23' });

type SubmissionWaitingProps = {
  room: RoomView;
  topicName: string;
  connected: boolean;
  remaining: number;
  finalizedAt?: number | null;
  onBack: () => void;
  onHome: () => void;
  onRefresh?: () => void;
};

/**
 * @brief Hiển thị bài đã chốt trong lúc chờ máy chủ công bố kết quả.
 * @param props Snapshot phòng, thời điểm nộp và các thao tác điều hướng hoặc đọc lại phòng.
 */
function SubmissionWaiting({ room: { room }, topicName, connected, remaining, finalizedAt, onBack, onHome, onRefresh }: SubmissionWaitingProps) {
  let roomStatus = 'Đang thi';
  let publicationStatus = 'Chờ công bố';
  let publicationNote = 'Kết quả sẽ tự hiện khi phòng kết thúc.';
  if (!connected) {
    roomStatus = 'Mất kết nối';
    publicationNote = 'Kết quả sẽ được kiểm tra lại khi kết nối phục hồi.';
  } else if (remaining <= 0) {
    roomStatus = 'Đang xác nhận kết thúc';
    publicationStatus = 'Đang xác nhận';
    publicationNote = 'Đã đến hạn thi. Đang chờ máy chủ xác nhận kết thúc phòng.';
  }
  const { easy_count, medium_count, hard_count, duration_seconds } = room.config;
  const questionCount = easy_count + medium_count + hard_count;

  return <section className="results-page submission-page" aria-labelledby="results-title">
    <header className="results-heading">
      <div className="page-heading">
        <Breadcrumbs onHome={onHome} parents={[{ label: room.name, onClick: onBack }]} current="Trạng thái bài thi" />
        <h1 id="results-title">Trạng thái bài thi</h1>
        <p>Theo dõi bài đã nộp và thời điểm công bố kết quả.</p>
      </div>
      <span className="submission-status" role="status">{publicationStatus}</span>
    </header>

    <div className="submission-grid">
      <div className="submission-column">
        <article className="results-hero results-submission" aria-labelledby="submission-title">
          <div>
            <span className="results-tag"><span aria-hidden="true">✓ </span>Đã nộp bài</span>
            <h2 id="submission-title">Bạn đã nộp bài thành công!</h2>
            <p>Bài làm đã khóa. Bạn không thể sửa đáp án nữa.</p>
            {finalizedAt != null && <p className="results-submission-meta">Nộp lúc <strong>{submissionTime.format(finalizedAt)}</strong></p>}
          </div>
          <img src={submissionArt} alt="" width="528" height="339" />
        </article>

        <section className="results-card" aria-labelledby="submission-steps-title">
          <h2 id="submission-steps-title">Tiến trình buổi thi</h2>
          <ol className="submission-steps">
            <li><span aria-hidden="true">✓</span>Đã nộp bài</li>
            <li aria-current="step"><span aria-hidden="true">2</span>Chờ phòng kết thúc</li>
            <li><span aria-hidden="true">3</span>Công bố kết quả</li>
          </ol>
          <div className="submission-explanation" role="status">
            <strong>Vì sao chưa có điểm?</strong>
            <p>{publicationNote}</p>
          </div>
        </section>
      </div>

      <div className="submission-column">
        <section className="results-card submission-room" aria-labelledby="submission-room-name">
          <p className="submission-room-label">Phòng thi của bạn</p>
          <div className="submission-room-cover">
            <img src={roomArt} alt="" width="720" height="252" />
            <strong>{topicName}</strong>
          </div>
          <h2 id="submission-room-name">{room.name}</h2>
          <p className="submission-room-state" role="status">{roomStatus}</p>
          <dl className="submission-room-facts">
            <div><dt>Số câu hỏi</dt><dd>{questionCount} câu</dd></div>
            <div><dt>Thời lượng</dt><dd>{roomDuration(duration_seconds * 1000)}</dd></div>
          </dl>
          <div className="submission-clock">
            <span>Thời gian phòng còn</span>
            {connected && <strong>{roomDuration(remaining).padStart(5, '0')}</strong>}
            {!connected && <strong aria-label="Chưa đồng bộ">—</strong>}
            {room.deadline_at !== null && <small>Kết thúc lúc {submissionTime.format(room.deadline_at)}</small>}
          </div>
          {onRefresh && <button className="secondary" type="button" onClick={onRefresh} disabled={!connected}>Làm mới trạng thái</button>}
        </section>

        <aside className="submission-note">
          <strong>Trong thời gian chờ</strong>
          <p>Khi phòng kết thúc, bạn có thể bắt đầu hoạt động mới.</p>
        </aside>
      </div>
    </div>

    <footer className="submission-footer">
      <button className="secondary" type="button" onClick={onHome}>Về danh sách phòng</button>
      <button className="primary" type="button" onClick={onBack}>Về phòng thi</button>
    </footer>
  </section>;
}

/**
 * @brief Hiển thị S-008 khi bài đã chốt, sau công bố chuyển sang S-011 hoặc S-012.
 * @param room Snapshot phòng hiện tại, null khi mở bài độc lập từ lịch sử hoặc luyện tập.
 * @param topicName Tên chủ đề đã phân bổ cho phòng, dùng trên màn chờ công bố.
 * @param attemptId Bài của chính người dùng; null khi mở bảng điểm chủ phòng.
 * @param released Kết quả có thể đọc theo AttemptMeta hoặc trạng thái ENDED đã xác nhận.
 * @param connected Trạng thái kết nối của phiên hiện tại.
 * @param remaining Thời gian phòng còn lại hiển thị, không dùng để quyết định công bố.
 * @param finalizedAt Thời điểm nộp theo ACK hoặc snapshot bài đã chốt.
 * @param onBack Quay lại phòng để xem trạng thái hoặc điều khiển.
 * @param onHome Về thẳng danh sách phòng, không nộp bài hoặc rời hoạt động.
 * @param onRefresh Yêu cầu màn phòng đọc lại snapshot.
 * @param onPersonal Mở điểm cá nhân từ bảng điểm phòng.
 * @param onBoard Mở bảng điểm phòng từ điểm cá nhân; chỉ truyền cho chủ phòng.
 * @param historyEnabled Có lối mở lịch sử; tắt khi người dùng đã vào kết quả từ lịch sử.
 * @param parents Các cấp cha khi xem kết quả từ lịch sử; mặc định dùng phòng hiện tại.
 */
export function Results({ room, topicName = 'Tất cả chủ đề', attemptId, released, connected, remaining, finalizedAt, onBack, onHome, onRefresh, onPersonal, onBoard, historyEnabled = true, parents }: {
  room: RoomView | null; historyEnabled?: boolean; parents?: BreadcrumbLink[]; attemptId: string | null; released: boolean; connected: boolean; remaining: number;
  finalizedAt?: number | null; topicName?: string;
  onBack: () => void; onHome: () => void; onRefresh?: () => void; onPersonal?: () => void; onBoard?: () => void;
}) {
  const roomId = room?.room.room_id ?? null;
  const [data, setData] = useState<PublishedResult | RoomResults | null>(null);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [query, setQuery] = useState('');
  const [history, setHistory] = useState(false);
  const [details, setDetails] = useState(room !== null && attemptId !== null && released);

  useEffect(() => {
    setData(null);
    setError('');
    if (!released || !connected || (attemptId === null && roomId === null)) {
      return;
    }
    let disposed = false;
    let timer = 0;
    /** @brief Mỗi lượt đọc hoàn thành trước lần thử kế; lỗi quyền dừng tự thử lại. */
    async function read(): Promise<void> {
      try {
        let request;
        if (attemptId === null && roomId !== null) {
          request = window.desktop.getRoomResults({ room_id: roomId });
        } else if (attemptId !== null) {
          request = window.desktop.getResult({ attempt_id: attemptId });
        } else {
          return;
        }
        const reply = await request;
        if (disposed) {
          return;
        }
        const body = reply.body;
        if (reply.ok && body !== null) {
          if ('result' in body && body.result.attempt_id === attemptId && (roomId === null || body.result.room_id === roomId)) {
            setData(body.result);
            setError('');
            return;
          }
          if ('items' in body && attemptId === null && body.room_id === roomId) {
            setData(body);
            setError('');
            return;
          }
        }
        const code = reply.error?.code;
        if (code === 'FORBIDDEN' || code === 'NOT_FOUND' || code === 'LOCAL_AUTH_REQUIRED' || code === 'AUTH_REQUIRED') {
          setError('Phiên này không có quyền xem kết quả.');
          return;
        }
        if (code === 'RESULTS_NOT_RELEASED' || code === 'FINALIZATION_PENDING') {
          setError('Máy chủ chưa xác nhận công bố. Đang chờ cập nhật…');
        } else {
          setError('Chưa đọc được kết quả. Đang thử đồng bộ lại…');
        }
      } catch {
        if (!disposed) {
          setError('Chưa đọc được kết quả. Đang thử đồng bộ lại…');
        }
      }
      if (!disposed) {
        timer = window.setTimeout(() => void read(), 4000 + Math.random() * 2000);
      }
    }
    void read();
    return () => {
      disposed = true;
      window.clearTimeout(timer);
    };
  }, [attemptId, connected, released, revision, roomId]);

  let personal: PublishedResult | null = null;
  let board: RoomResults | null = null;
  if (connected && released && data !== null) {
    if ('score' in data && data.attempt_id === attemptId && (roomId === null || data.room_id === roomId)) {
      personal = data;
    } else if ('items' in data && attemptId === null && data.room_id === roomId) {
      board = data;
    }
  }
  const search = query.trim().toLocaleLowerCase('vi');
  const shown = board?.items.filter(({ user }) =>
    `${user.display_name} ${user.username}`.toLocaleLowerCase('vi').includes(search));
  if (!released && room !== null) {
    return <SubmissionWaiting room={room} topicName={topicName} connected={connected} remaining={remaining}
      finalizedAt={finalizedAt} onBack={onBack} onHome={onHome} onRefresh={onRefresh} />;
  }
  let title = 'Trạng thái bài thi';
  if (attemptId === null) {
    title = 'Bảng kết quả phòng';
  } else if (personal !== null) {
    title = 'Kết quả cá nhân';
  }
  let breadcrumbParents = parents ?? [];
  if (parents === undefined && room !== null) {
    breadcrumbParents = [{ label: `Phòng #${room.room.room_id}`, onClick: onBack }];
  }

  if (history) {
    return <ResultsHistory onHome={onHome} />;
  }

  const detailsToggle = <button className="link" aria-expanded={details} onClick={() => setDetails(!details)}>
    {details ? 'Ẩn chi tiết' : 'Xem lại từng câu'}
  </button>;

  return <section className="results-page" aria-labelledby="results-title">
    <header className="results-heading">
      <div className="page-heading"><Breadcrumbs onHome={onHome} parents={breadcrumbParents} current={title} /><h1 id="results-title" aria-live="polite">{title}</h1></div>
      <div className="results-actions">
        <button className="secondary" disabled={!connected} onClick={() => {
          onRefresh?.();
          setRevision((value) => value + 1);
        }}>Làm mới trạng thái</button>
        {personal && historyEnabled && <button className="secondary" onClick={() => setHistory(true)}>Lịch sử cá nhân</button>}
        {personal && onBoard && <button className="primary" onClick={onBoard}>Bảng kết quả phòng</button>}
        {onPersonal && <button className="primary" onClick={onPersonal}>Kết quả của tôi</button>}
      </div>
    </header>

    {!connected && <p className="notice" role="status">Mất kết nối. Kết quả sẽ được đọc lại khi kết nối phục hồi.</p>}
    {connected && error && <p className="notice" role="status">{error}</p>}
    {connected && released && !personal && !board && !error && <p className="notice" role="status">Đang đọc kết quả…</p>}

    {personal && <section className="results-summary" aria-label="Tổng quan kết quả">
      <div className="results-summary-score"><h2>Điểm của bạn</h2>
        <p className="results-score" data-testid="personal-score">{decimals.format(Number(personal.score.score_text))}<small> / 10</small></p>
      </div>
      <div className="results-summary-count"><h2>Số câu đúng</h2>
        <p><strong>{personal.score.correct_count} / {personal.score.total_count}</strong><small> câu</small></p>
        <progress aria-label="Số câu đúng" value={personal.score.correct_count} max={personal.score.total_count} />
      </div>
      <div className="results-summary-meta">
        <div><h2>{room?.room.name ?? (personal.kind === 'PRACTICE' ? 'Luyện tập cá nhân' : 'Thi phòng #' + personal.room_id)}</h2>
          <span className="results-tag">✓ Đã công bố</span></div>
        <dl><dt>Thời điểm chốt</dt><dd>{dates.format(personal.finalized_at)}</dd>
          <dt>Cách kết thúc</dt><dd>{reasons[personal.finalize_reason]}</dd></dl>
      </div>
    </section>}

    {personal && <div className="results-review">
      {!details && <div className="results-actions">{detailsToggle}</div>}
      {details && <ResultDetails key={personal.attempt_id} attemptId={personal.attempt_id} totalCount={personal.score.total_count}>
        {detailsToggle}
      </ResultDetails>}
    </div>}

    {board && room && <div className="results-board">
      <article className="results-hero"><span className="results-tag">✓ Đã công bố</span>
        <h2>{room.room.name}</h2><p>{board.items.length} thành viên có kết quả công bố</p>
      </article>
      <article className="results-card">
        <div className="results-heading"><h2>Kết quả thành viên</h2>
          <label>Tìm thành viên <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} /></label>
        </div>
        <div className="results-table" tabIndex={0} role="region" aria-label="Bảng điểm thành viên">
          <table><thead><tr><th scope="col">Thành viên</th><th scope="col">Đúng / tổng</th><th scope="col">Điểm / 10</th>
            <th scope="col">Thời điểm chốt</th><th scope="col">Lý do chốt</th></tr></thead>
            <tbody>{shown?.map(({ user, result }) => <tr key={user.user_id}>
              <th scope="row">{user.display_name}<small>@{user.username}</small></th>
              <td>{result.score.correct_count} / {result.score.total_count}</td>
              <td><strong>{decimals.format(Number(result.score.score_text))}</strong></td>
              <td>{dates.format(result.finalized_at)}</td><td>{reasons[result.finalize_reason]}</td>
            </tr>)}</tbody>
          </table>
        </div>
        {shown?.length === 0 && <p>Không có thành viên phù hợp.</p>}
      </article>
    </div>}
  </section>;
}


/**
 * @brief Xem chi tiết bằng màn điểm hiện có và giữ trang lịch sử khi quay lại.
 * @param props Callback về thẳng danh sách phòng từ danh sách hoặc chi tiết lịch sử.
 */
export function ResultsHistory({ onHome }: { onHome(): void }) {
  const [selected, setSelected] = useState<string | null>(null);
  return <>
    <div hidden={selected !== null}><ResultHistoryList onHome={onHome} onSelect={setSelected} /></div>
    {selected !== null && <Results key={selected} room={null} attemptId={selected} released connected
      remaining={0} historyEnabled={false} onHome={onHome} parents={[{ label: 'Lịch sử cá nhân', onClick: () => setSelected(null) }]}
      onBack={() => setSelected(null)} />}
  </>;
}
