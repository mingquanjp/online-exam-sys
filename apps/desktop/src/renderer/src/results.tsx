/** @file Hiển thị trạng thái sau nộp và kết quả khi API công bố dữ liệu. */
import { AccountControls } from './account-shell';

import { useContext, useEffect, useState } from 'react';
import type { PublishedResult, RoomResults, RoomView } from '../../shared/desktop-api';
import { ResultShell } from './result-shell';
import { Icon } from './room-icon';
import { ResultDetails } from './result-details';
import type { BreadcrumbLink } from './breadcrumbs';
import { ResultHistoryList, resultReasons as reasons, resultDates as dates, resultDecimals as decimals } from './result-history';
import { roomDuration } from './room-time';

/** @brief Chuẩn hóa tên để tìm không dấu trong bảng điểm đã công bố. @param value Tên hoặc tài khoản hiển thị. @return Chuỗi dùng để so khớp cục bộ. */
function normalizeName(value: string) {
  return value.toLocaleLowerCase('vi').normalize('NFD').replace(/\p{M}/gu, '').replaceAll('đ', 'd');
}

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

  return <ResultShell title="Trạng thái bài thi" onHome={onHome} section="rooms" parents={[{ label: room.name, onClick: onBack }]}>
    <header className="l-hero results-heading">
      <div><h1>Trạng thái bài thi</h1><div className="l-flex l-meta">
        <span id="submission-room-name">{room.name}</span><span>{topicName}</span>
        <span>{questionCount} câu hỏi · {roomDuration(duration_seconds * 1000)}</span>
      </div></div><span role="status">{publicationStatus}</span>
    </header>
    <div className="paper">
      <section className="l-box rwait">
        <Icon name="checkCircle"/>
        <h2 id="submission-title">Bạn đã nộp bài thành công!</h2>
        <p>Bài làm đã khóa. Bạn không thể sửa đáp án nữa.</p>
        {finalizedAt != null && <p>Nộp lúc <b>{submissionTime.format(finalizedAt)}</b></p>}
        <p role="status">{publicationNote}</p>
        <div className="ra submission-footer">
          <button className="vbtn" onClick={onHome}>Về danh sách phòng</button>
          <button className="vbtn navy" onClick={onBack}>Về phòng thi</button>
        </div>
      </section>
      <aside className="l-box rwaitside submission-room">
        <div className="submission-clock">Thời gian phòng còn<br/>
          <strong>{connected ? roomDuration(remaining).padStart(5, '0') : '—'}</strong>
        </div>
        {room.deadline_at !== null && <div className="rline">Kết thúc lúc <b>{submissionTime.format(room.deadline_at)}</b></div>}
        <div className="rline">Phòng #{room.room_id} <b>{roomStatus}</b></div>
        {onRefresh && <button className="vbtn" disabled={!connected} onClick={onRefresh}>
          <Icon name="refresh"/>Làm mới trạng thái</button>}
      </aside>
    </div>
  </ResultShell>;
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
  const userId = useContext(AccountControls)?.user?.user_id;
  const [data, setData] = useState<PublishedResult | RoomResults | null>(null);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [query, setQuery] = useState('');
  const [history, setHistory] = useState(false);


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
  const search = normalizeName(query.trim());
  const shown = board?.items.filter(({ user }) =>
    normalizeName(`${user.display_name} @${user.username}`).includes(search));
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

  let section: 'history' | 'rooms' | 'practice' = 'practice';
  if (!historyEnabled) {
    section = 'history';
  } else if (room !== null) {
    section = 'rooms';
  }
  const name = room?.room.name ?? (personal?.kind === 'EXAM' ? 'Phòng #' + personal.room_id : 'Luyện tập cá nhân');
  return <ResultShell title={title} onHome={onHome} parents={breadcrumbParents} section={section}>
    <header className="l-hero results-heading">
      <div><h1 id="results-title" aria-live="polite">{title}</h1>
        {(personal || board) && <div className="l-flex l-meta">
          <span>{name}</span><span className="status WAITING"><b/>Đã công bố</span>
          {personal && <span>{personal.score.total_count} câu hỏi</span>}
        </div>}
      </div>
      <div className="ra results-actions">
        <button className="vbtn refresh" aria-label="Làm mới trạng thái" title="Làm mới trạng thái" disabled={!connected}
          onClick={() => { onRefresh?.(); setRevision(value => value + 1); }}><Icon name="refresh"/></button>
        {personal && historyEnabled && <button className="vbtn" onClick={() => setHistory(true)}>
          <Icon name="history"/>Lịch sử cá nhân</button>}
        {personal && onBoard && <button className="vbtn blue" onClick={onBoard}>Bảng kết quả phòng</button>}
        {onPersonal && <button className="vbtn blue" onClick={onPersonal}>Kết quả của tôi</button>}
      </div>
    </header>
    {!connected && <p role="status">Mất kết nối. Kết quả sẽ được đọc lại khi kết nối phục hồi.</p>}
    {connected && error && <p role="status">{error}</p>}
    {connected && !personal && !board && !error && <p role="status">Đang đọc kết quả…</p>}
    {personal && <ResultDetails key={personal.attempt_id} result={personal}/>}
    {board && room && <section className="l-box results-board">
      <div className="rline rtools"><h2>{board.items.length} thành viên có kết quả công bố</h2>
        <input type="search" aria-label="Tìm thành viên" placeholder="Tìm tên hoặc tài khoản…"
          value={query} onChange={event => setQuery(event.target.value)}/>
      </div>
      <div className="rtable results-table" tabIndex={0} role="region" aria-label="Bảng điểm thành viên">
          <table><thead><tr><th scope="col">Thành viên</th><th scope="col">Đúng / tổng</th><th scope="col">Điểm / 10</th>
            <th scope="col">Thời điểm chốt</th><th scope="col">Lý do chốt</th></tr></thead>
            <tbody>{shown?.map(({ user, result }) => <tr key={user.user_id} className={user.user_id === userId ? 'mine' : undefined}>
              <td><b>{user.display_name}</b><small>@{user.username}</small></td>
              <td>{result.score.correct_count} / {result.score.total_count}</td>
              <td><strong>{decimals.format(Number(result.score.score_text))}</strong></td>
              <td>{dates.format(result.finalized_at)}</td><td>{reasons[result.finalize_reason]}</td>
            </tr>)}</tbody>
          </table>

        {shown?.length === 0 && <p>Không có thành viên phù hợp.</p>}
      </div>
    </section>}
  </ResultShell>;
}

/**
 * @brief Xem chi tiết bằng màn điểm hiện có và giữ trang lịch sử khi quay lại.
 * @param props Callback về thẳng danh sách phòng từ danh sách hoặc chi tiết lịch sử.
 */
export function ResultsHistory({ onHome }: { onHome(): void }) {
  const [selected, setSelected] = useState<string | null>(null);
  return <>
    <ResultHistoryList hidden={selected !== null} onHome={onHome} onSelect={setSelected} />
    {selected !== null && <Results key={selected} room={null} attemptId={selected} released connected
      remaining={0} historyEnabled={false} onHome={onHome} parents={[{ label: 'Lịch sử cá nhân', onClick: () => setSelected(null) }]}
      onBack={() => setSelected(null)} />}
  </>;
}
