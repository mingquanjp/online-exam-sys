import { useLayoutEffect, useRef, type ReactNode } from 'react';
import type { RoomSummary } from '../../shared/desktop-api';
import { Icon } from './room-icon';
import { roomDuration } from './room-time';

export const levels = ['Dễ', 'Trung bình', 'Khó'];
export const states = { ALL: 'Tất cả', OPEN: 'Còn chỗ', WAITING: 'Chờ bắt đầu', RUNNING: 'Đang thi', ENDED: 'Đã kết thúc', CANCELLED: 'Đã hủy' };
export type Filter = keyof typeof states;

export function initials(name: string) {
  return name.trim().split(/\s+/).slice(-2).map(part => Array.from(part)[0]).join('').toUpperCase();
}

export function Modal({ form = false, busy, close, children }: {
  form?: boolean; busy: boolean; close: () => void; children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) {
      return;
    }
    const trigger = document.activeElement;
    dialog.showModal();
    return () => {
      dialog.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) {
        trigger.focus({ preventScroll: true });
      }
    };
  }, []);
  let closePolicy: 'closerequest' | 'none' = 'closerequest';
  if (busy) {
    closePolicy = 'none';
  }
  return <dialog id="modal" ref={ref} className={form ? 'form-dialog' : 'room-dialog'} aria-labelledby="modal-heading" closedby={closePolicy}
    onCancel={event => {
      event.preventDefault();
      if (!busy) {
        close();
      }
    }} onClick={event => {
      if (busy || event.target !== event.currentTarget) {
        return;
      }
      const box = event.currentTarget.getBoundingClientRect();
      if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) {
        close();
      }
    }}>{children}</dialog>;
}

export function CloseButton({ close, busy }: { close: () => void; busy: boolean }) {
  return <button type="button" className="icon-button dialog-x" disabled={busy} aria-label="Đóng hộp thoại" onClick={close}><Icon name="x" /></button>;
}

export function Meter({ counts }: { counts: number[] }) {
  return <div className="meter" aria-hidden="true">{counts.map((n, i) =>
    n > 0 && Number.isFinite(n) && <i key={i} className={'k' + i} style={{ flex: n }} />)}</div>;
}

interface RoomProps {
  room: RoomSummary; remaining: number | null; own: boolean; canJoin: boolean;
  topic: string; busy: boolean; updating: boolean; active: boolean; list: boolean; selected: boolean;
  show: () => void; close: () => void; enter: () => void;
}

/** @brief Cả thẻ và chi tiết dùng thời gian còn lại tính từ cùng snapshot server. */
export function RoomItem({ room, remaining, own, canJoin, topic, busy, updating, active, list, selected, show, close, enter }: RoomProps) {
  const { state, config, member_count: members, capacity, owner, room_id: id } = room;
  const full = state === 'WAITING' && members >= capacity;
  const counts = [config.easy_count, config.medium_count, config.hard_count];
  const total = counts.reduce((n, c) => n + c, 0);
  const seconds = config.duration_seconds;
  const time = Math.floor(seconds / 60) + ' phút' + (seconds % 60 ? ' ' + seconds % 60 + ' giây' : '');
  const status = <span className={'status ' + (full ? 'FULL' : state)}><b />{full ? 'Đã đủ người' : states[state]}</span>;
  const code = <span className="room-code">#{id}</span>;
  const host = <div className="owner" title={'Chủ phòng · ' + owner.display_name}>
    <span className="avatar" aria-hidden="true">{initials(owner.display_name)}</span>
    <span className="owner-text"><span className="sr">Chủ phòng </span>{owner.display_name}</span></div>;
  let note = 'Sau khi tham gia, bạn sẽ vào phòng chờ.';
  let ended = 'Đã đóng phòng';
  if (state === 'CANCELLED') {
    ended = room.cancel_reason === 'WAIT_TIMEOUT' ? 'Hết giờ chờ' : 'Chủ phòng đã hủy';
    note = room.cancel_reason === 'WAIT_TIMEOUT' ? 'Phòng đã hết thời gian chờ.' : 'Chủ phòng đã hủy buổi thi này.';
  } else if (state === 'ENDED') {
    note = 'Phòng thi đã kết thúc.';
  } else if (state === 'RUNNING') {
    note = 'Bài thi đã bắt đầu. Phòng không nhận thêm thành viên.';
  } else if (remaining === 0) {
    note = 'Đã hết thời gian chờ. Hãy làm mới danh sách.';
  } else if (own) {
    note = 'Mở phòng để xem thành viên và các thao tác hiện có.';
  } else if (full) {
    note = 'Phòng đã đủ ' + capacity + ' thành viên.';
  } else if (!canJoin) {
    note = 'Bạn chưa thể tham gia phòng lúc này.';
  }
  const counter = remaining === null ? <span className="closed">{ended}</span> :
    <span className="timeleft"><Icon name="clock" />{state === 'WAITING' ? 'Chờ tối đa' : 'Còn lại'} <b>{roomDuration(remaining)}</b></span>;
  const title = <h2><button className="room-open" aria-haspopup="dialog" title={room.name} onClick={show}>{room.name}</button></h2>;
  let action = <button className="btn detail card-action" onClick={show}>Chi tiết</button>;
  if (own) {
    action = <button className="btn primary card-action" onClick={enter}>Mở phòng</button>;
  } else if (canJoin) {
    action = <button className="btn join card-action" onClick={show}>Tham gia</button>;
  }
  const metrics = <>
    <div><span><Icon name="file" />Số câu</span><strong>{total}</strong></div>
    <div><span><Icon name="clock" />Thời lượng</span><strong>{time}</strong></div>
    <div><span><Icon name="users" />Sĩ số</span><strong>{members}<small> / {capacity}</small></strong></div>
  </>;
  return <>
    <article className={'room room-card room-card-body ' + (list ? 'exam' : 'sheet') + (active ? ' mine' : '')}
      data-room={id} onClick={event => {
        if (!(event.target as HTMLElement).closest('button')) {
          show();
        }
      }}>
      {list ? <>
        <div className="subject">{title}<div className="author">{code}<em>·</em>{owner.display_name}</div></div>
        <div className="lengths"><span><Icon name="file" />{total} câu</span><span><Icon name="clock" />{time}</span></div>
        <div className="seats"><span><Icon name="users" /><strong>{members}</strong> / {capacity}</span><div><i style={{width: 100 * members / capacity + '%'}} /></div></div>
        <div className="phase">{status}{counter}</div>{action}
      </> : <>
        <div className="sheet-top">{status}{code}</div>{title}{host}<div className="numbers">{metrics}</div>
        <div className="sheet-foot">{counter}{action}</div>
      </>}
    </article>
    {selected && <Modal busy={busy} close={close}>
      <div className="room-tag">{status}{code}<CloseButton busy={busy} close={close} /></div>
      <div className="overview">
        <h2 id="modal-heading" tabIndex={-1} title={room.name}>{room.name}</h2>
        <div className="host">{host}<span className="topic-label">{topic}</span></div>
        <div className="brief">
          <div><span><Icon name="file" />Số câu</span><b>{total}</b></div>
          <div><span><Icon name="clock" />Thời lượng</span><b>{time}</b></div>
          <div><span><Icon name="users" />Sĩ số</span><b>{members} / {capacity}</b></div>
        </div>
        <h3>Phân bố câu hỏi</h3><Meter counts={counts} />
        <div className="keyline">{counts.map((n, i) => <span className={'k' + i} key={i}>{levels[i]} <b>{n}</b></span>)}</div>
        <p className="room-note"><Icon name="info" /><span>{note}</span></p>
      </div>
      <div className="dialog-foot">{remaining !== null && counter}
        {canJoin && <button className="btn detail" onClick={close}>Để sau</button>}
        {canJoin && <button className="btn primary" disabled={updating || busy} onClick={enter}>Tham gia phòng</button>}
        {!canJoin && !own && <button className="btn detail" onClick={close}>Đóng</button>}
        {own && <button className="btn primary" onClick={enter}>Mở phòng</button>}
      </div>
    </Modal>}
  </>;
}
