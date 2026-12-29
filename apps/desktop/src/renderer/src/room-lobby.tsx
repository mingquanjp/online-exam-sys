/** @file Phòng chờ và phòng đang thi. Quyền ghi và đối soát được giữ tại Rooms. */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { RoomView } from '../../shared/desktop-api';
import { RoomSidebar } from './room-directory';
import { initials, levels, Meter, states } from './directory-parts';
import { Icon } from './room-icon';
import { roomDuration } from './room-time';
import './room-lobby.css';

interface Props {
  view: RoomView; userId: string; topic: string; remaining: number;
  host: boolean; busy: boolean; connected: boolean; locked: boolean; trusted: boolean;
  home(): void; refresh(): void; edit(): void; exam(): void;
  request(action: 'start' | 'cancel' | 'leave' | 'end'): void;
  feedback: ReactNode; children: ReactNode;
}

const deadlineTime = new Intl.DateTimeFormat('vi-VN', { timeStyle: 'medium', hourCycle: 'h23' });

/**
 * @brief Chuẩn hóa chuỗi để tìm tên hoặc tài khoản trong roster đã tải.
 * @param text Từ khóa hoặc thông tin công khai của thành viên.
 * @return Chuỗi chữ thường không dấu; không thay dữ liệu gốc của máy chủ.
 */
function searchKey(text: string) {
  return text.trim().toLocaleLowerCase('vi').normalize('NFD').replace(/\p{M}/gu, '').replaceAll('đ', 'd');
}

/**
 * @brief Hiển thị thời gian từ snapshot; hết giờ vẫn chờ máy chủ xác nhận trạng thái.
 * @param props Phòng và thời gian còn lại do Rooms tính từ snapshot server.
 * @return Đồng hồ trình bày, không phát lệnh bắt đầu/kết thúc hoặc sửa deadline.
 */
function LobbyClock({ room, remaining }: { room: RoomView['room']; remaining: number }) {
  let total = room.config.duration_seconds * 1000;
  let deadline = room.deadline_at;
  let label = 'Thời gian thi còn lại';
  let end = 'Hạn thi chung';
  let expired = 'Đang chờ xác nhận kết thúc';
  if (room.state === 'WAITING') {
    total = room.waiting_expires_at - room.created_at;
    deadline = room.waiting_expires_at;
    label = 'Thời gian chờ còn lại';
    end = 'Hết hạn chờ lúc';
    expired = 'Đang chờ xác nhận hết hạn';
  }
  const percent = Math.min(100, remaining * 100 / Math.max(total, 1));
  let clockClass = 'l-time';
  if (remaining <= 60000) {
    clockClass += ' urgent';
  }
  return <div className={clockClass}>
    <div className="l-ring" aria-hidden="true">
      <svg viewBox="0 0 52 52" width="100%" height="100%" fill="none" strokeWidth="3.5">
        <circle cx="26" cy="26" r="23" stroke="#dce6f6" />
        <circle cx="26" cy="26" r="23" stroke="currentColor" pathLength="100" strokeLinecap="round"
          strokeDasharray={percent + ' 100'} />
      </svg>
      <Icon name="clock" />
    </div>
    <div>{label}<strong role="timer">{roomDuration(remaining).padStart(5, '0')}</strong>
      {remaining === 0 && <small role="status">{expired}</small>}
      {remaining > 0 && deadline !== null && <small>{end} {deadlineTime.format(deadline)}</small>}
    </div>
  </div>;
}

/**
 * @brief Trình bày phòng và lọc roster cục bộ; Rooms giữ quyền ghi và recovery.
 * @param props Snapshot, trạng thái khóa và callback của bộ điều phối Rooms.
 * @return Giao diện phòng chờ/đang thi; sĩ số luôn tính trên toàn roster.
 */
export function RoomLobby(props: Props) {
  const { view, userId, host, busy, locked, connected, trusted, home, request } = props;
  const { room, members } = view;
  const { config } = room;
  const waiting = room.state === 'WAITING';
  const [mobile, setMobile] = useState(false);
  const [query, setQuery] = useState('');
  const [compact, setCompact] = useState(() => window.matchMedia('(max-width: 760px), (max-height: 640px)').matches);
  useEffect(() => {
    const media = window.matchMedia('(max-width: 760px), (max-height: 640px)');
    const update = () => setCompact(media.matches);
    media.addEventListener('change', update);
    update();
    return () => media.removeEventListener('change', update);
  }, []);
  const [policy, setPolicy] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  const roster = useRef<HTMLDivElement>(null);
  const key = searchKey(query).replace(/^@/, '');
  const online = members.filter(member => member.connected).length;
  const shown = members.filter(({ user }) => searchKey(user.display_name + ' ' + user.username).includes(key));
  const counts = [config.easy_count, config.medium_count, config.hard_count];
  const seconds = config.duration_seconds % 60;
  let workspaceClass = 'rooms-workspace';
  if (mobile) {
    workspaceClass += ' show-side';
  }
  let pageLabel = 'Phòng đang thi';
  if (waiting) {
    pageLabel = 'Phòng chờ';
  }

  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (event.isComposing || event.ctrlKey || event.altKey || event.metaKey || document.querySelector('dialog[open]')) {
        return;
      }
      if (event.key === '/' && document.activeElement !== search.current) {
        event.preventDefault();
        search.current?.focus();
      }
      if (event.key === 'Escape') {
        setMobile(false);
        setPolicy(false);
        if (document.activeElement === search.current) {
          setQuery('');
        }
      }
    }
    document.addEventListener('keydown', shortcut);
    return () => document.removeEventListener('keydown', shortcut);
  }, []);
  useEffect(() => {
    roster.current?.scrollTo(0, 0);
  }, [query]);

  const actions = <div className="l-action">
    {waiting && host && <>
      <button className="btn l-danger" disabled={locked} onClick={() => request('cancel')}>Hủy phòng</button>
      <button className="btn primary" disabled={locked} onClick={() => request('start')}><Icon name="play" />Bắt đầu thi</button>
    </>}
    {waiting && !host && <button className="btn l-danger" disabled={locked} onClick={() => request('leave')}>
      <Icon name="exit" />Rời phòng</button>}
    {!waiting && host && <button className="btn l-danger" disabled={locked} onClick={() => request('end')}>
      Kết thúc phòng cho mọi người</button>}
    {!waiting && view.my_attempt_id !== null && <button className="btn primary" disabled={!trusted || busy}
      onClick={props.exam}><Icon name="file" />Mở bài của tôi</button>}
  </div>;

  return <section id="examdesk" data-theme="light" data-screen="lobby" aria-label="Phòng thi"
    className={workspaceClass}>
    <a className="skip" href="#roster">Tới danh sách thành viên</a>
    <RoomSidebar home={home} busy={busy} setMobile={setMobile} />
    <div id="lobby" className="wrap desk-main">
      <div className="l-top">
        <button className="mobile" onClick={() => setMobile(true)} aria-label="Mở điều hướng"><Icon name="menu" /></button>
        <nav aria-label="Đường dẫn trang" className="l-flex">
          <button className="l-flex" disabled={busy} onClick={home}><Icon name="back" />Phòng thi</button>
          <Icon name="next" /><span aria-current="page">{pageLabel}</span>
        </nav>
      </div>
      <div className="l-hero">
        <div><h1>{room.name}</h1>
          <div className="l-flex l-meta"><span>Phòng #{room.room_id}</span>
            <span className={'status ' + room.state}><b />{states[room.state]}</span>
          </div>
        </div>
        <LobbyClock room={room} remaining={props.remaining} />
      </div>
      {compact && actions}
      {props.feedback}
      <div className="l-layout">
        <section className="l-box" aria-labelledby="room-members-title">
          <div className="l-head">
            <h2 id="room-members-title">Thành viên · <span className="l-count">{members.length}/{room.capacity}</span></h2>
            <div className="l-flex">
              <label className="l-find"><Icon name="search" />
                <input ref={search} name="member_search" type="search" value={query} onChange={e => setQuery(e.target.value)}
                  placeholder="Tìm thành viên" aria-label="Tìm thành viên theo tên hoặc tài khoản" aria-keyshortcuts="/" />
              </label>
              <button className="l-reload" title="Làm mới phòng" aria-label="Làm mới phòng"
                disabled={!connected || busy} onClick={props.refresh}><Icon name="refresh" /></button>
            </div>
          </div>
          <div id="roster" ref={roster} className="l-grid" role="list" aria-label="Danh sách thành viên" tabIndex={0}>
            {shown.map(({ user, connected: present, is_owner }) => {
              const mine = user.user_id === userId;
              let status = 'Mất kết nối';
              let dotClass = 'l-dot off';
              if (present) {
                status = 'Đã kết nối';
                dotClass = 'l-dot';
              }
              let avatarClass = 'l-ava';
              if (mine) {
                avatarClass += ' mine';
              }
              return <div key={user.user_id} role="listitem" className="l-member">
                <span className={avatarClass} data-tone={Number(user.user_id.slice(-2)) % 6}>
                  {initials(user.display_name)}
                  <span className={dotClass} title={status}><span className="sr">{status}</span></span>
                </span>
                <div className="l-id">
                  <div><strong title={user.display_name}>{user.display_name}</strong>{mine && <span className="l-you">Bạn</span>}</div>
                  <div><small title={'@' + user.username}>@{user.username}</small>
                    {is_owner && <span className="l-host"><Icon name="crown" />Chủ phòng</span>}
                  </div>
                </div>
              </div>;
            })}
            {shown.length === 0 && <div className="l-empty" role="status">Không tìm thấy thành viên
              <button className="btn detail" onClick={() => {
                setQuery('');
                search.current?.focus();
              }}>Xóa tìm kiếm</button>
            </div>}
            {waiting && members.length === 1 && !key && <div className="l-empty"><Icon name="users" />Đang chờ thành viên tham gia…</div>}
          </div>
          <div className="l-foot">
            <span><i className="l-dot" />{online} đã kết nối</span>
            <span><i className="l-dot off" />{members.length - online} mất kết nối</span>
            <button aria-expanded={policy} onClick={() => setPolicy(!policy)}><Icon name="info" />Quy định giữ chỗ</button>
            {policy && <p>Thành viên mất kết nối vẫn giữ chỗ và được gán đề khi bắt đầu. Đồng hồ thi vẫn tiếp tục chạy.</p>}
          </div>
        </section>
        <section className="l-box" aria-label="Cấu hình đề">
          <div className="l-head"><h2>Cấu hình đề</h2>
            {host && waiting && <button className="l-edit" disabled={locked} onClick={props.edit}><Icon name="pencil" />Sửa cấu hình</button>}
          </div>
          <div className="l-info">
            <div className="l-line"><span><Icon name="book" />Chủ đề</span><b>{props.topic}</b></div>
            <div className="l-line"><span><Icon name="file" />Số câu hỏi</span><b>{counts[0]+counts[1]+counts[2]} câu</b></div>
            <div className="l-line"><span><Icon name="clock" />Thời lượng làm bài</span>
              <b>{Math.floor(config.duration_seconds / 60)} phút{seconds > 0 && ' ' + seconds + ' giây'}</b></div>
            <h3>Phân bố câu hỏi</h3><Meter counts={counts} />
            <div className="l-labels">{levels.map((level, i) =>
              <span key={level} className={'k' + i}>{level} <b>{counts[i]}</b></span>)}</div>
          </div>
          <footer className="l-bottom">
            {waiting && !host && <div className="l-flex l-wait"><Icon name="hour" />Đang chờ chủ phòng bắt đầu.</div>}
            {!waiting && <div className="l-flex l-wait"><Icon name="checkCircle" />Bài thi đang diễn ra</div>}
            <div className="l-note"><Icon name="info" />
              {waiting && <span>{host && 'Khi bắt đầu, tất cả thành viên sẽ nhận đề. '}Phòng tự hủy khi hết thời gian chờ.</span>}
              {!waiting && <span>Thời gian làm bài được tính từ lúc chủ phòng bắt đầu thi.</span>}
            </div>
            {!compact && actions}
          </footer>
        </section>
      </div>
    </div>
    {props.children}
  </section>;
}
