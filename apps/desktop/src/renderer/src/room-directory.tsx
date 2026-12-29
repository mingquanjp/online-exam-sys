import { useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { Available, CurrentState, RoomDraft, RoomPage, RoomSummary, Topic } from '../../shared/desktop-api';
import { AccountControls } from './account-shell';
import { Icon } from './room-icon';
import { RoomItem, states, initials, type Filter } from './directory-parts';
import { CreateRoom, type RoomInputs } from './directory-create';
import './room-directory.css';

interface Props {
  userId: string; activity: CurrentState['activity']; blocked: boolean; busy: boolean;
  catalog: { topics: Topic[]; all: Available | null; catalogError: string; reload: () => void };
  page: RoomPage | null; pageNo: number; first: number; limit: number; elapsed: number;
  pageFilter: Filter; loading: boolean;
  filter: Filter; query: string; change: (filter: Filter, query: string) => void;
  previous: () => void; next: () => void; refresh: () => void;
  join: (room: RoomSummary) => void; open: (id: string) => void;
  create: (draft: RoomDraft) => void; clearMessage: () => void;
  accountSummary: ReactNode; feedback: ReactNode; error: string; retry: () => void;
}

export function RoomDirectory(props: Props) {
  const { userId, activity, page, pageNo, limit, catalog, blocked, busy, filter, query, change, loading } = props;
  const [list, setList] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const [draft, setDraft] = useState<RoomInputs | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [mobile, setMobile] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  const filters = useRef<HTMLDivElement>(null);
  const modal = drawer || selected !== null;
  const rows = page?.items ?? [];
  const counts = page?.directory?.counts;
  const total = counts?.[props.pageFilter] ?? 0;
  const current = rows.find(room => room.room_id === activity.room_id);
  const first = props.first;
  const pages = page?.has_more ? pageNo + Math.max(1,Math.ceil((total-first-rows.length)/limit)) : pageNo;
  const cannotCreate = blocked || activity.kind !== 'NONE';
  const caption = 'Hiển thị ' + (first+1) + '–' + (first+rows.length) + ' trong ' + total + ' phòng';

  useEffect(() => {
    if (selected && !page?.items.some(item => item.room_id === selected)) {
      setSelected(null);
    }
  }, [page,selected]);
  useEffect(() => {
    function shortcut(e: KeyboardEvent) {
      if (modal || e.isComposing || e.altKey || e.ctrlKey || e.metaKey) {
        return;
      }
      if (e.key === '/' && document.activeElement !== search.current) {
        e.preventDefault();
        search.current?.focus();
      }
      if (e.key === 'Escape') {
        setMobile(false);
        if (document.activeElement === search.current) {
          change(filter,'');
        }
      }
    }
    document.addEventListener('keydown', shortcut);
    return () => {
      document.removeEventListener('keydown',shortcut);
    };
  }, [modal,change,filter]);

  function home() {
    change('ALL','');
    setMobile(false);
    filters.current?.scrollTo(0,0);
    window.scrollTo(0,0);
  }
  function showCreate() {
    props.clearMessage();
    setDrawer(true);
  }
  const entries = Object.entries(states) as [Filter,string][];
  return <section id="examdesk" data-theme="light"
    className={'rooms-workspace' + (mobile ? ' show-side' : '')} data-screen="directory" aria-label="Phòng thi">
    <a className="skip" href="#rooms">Tới danh sách phòng thi</a>
    <RoomSidebar home={home} busy={busy} setMobile={setMobile} />
    <div className="wrap desk-main">
      <div className="heading">
        <div className="title-block">
          <button className="mobile" onClick={()=>setMobile(true)} aria-label="Mở điều hướng"><Icon name="menu" /></button>
          <h1 tabIndex={-1}>Phòng thi</h1>
          <button id="openCount" onClick={()=>change('OPEN',query)}>{counts?.OPEN ?? '…'} phòng có thể tham gia</button>
        </div>
        <div className="heading-tools"><div className="search"><Icon name="search" />
          <input type="text" ref={search} inputMode="search" autoComplete="off" spellCheck={false} maxLength={100}
            placeholder="Tìm tên, mã phòng" id="query" aria-label="Tìm theo tên, mã phòng, chủ đề hoặc chủ phòng" aria-keyshortcuts="/"
            value={query} onChange={e=>change(filter,e.target.value)} />
          {!query && <kbd aria-hidden="true">/</kbd>}
          {query && <button id="clear" className="icon-button" onClick={()=>{change(filter,'');search.current?.focus();}} aria-label="Xóa từ khóa tìm kiếm"><Icon name="x" /></button>}
        </div>
        <button className="btn primary create" id="create" onClick={showCreate} disabled={cannotCreate}><Icon name="plus" />Tạo phòng</button></div>
      </div>
      <div id="notice" aria-live="polite">
        {props.accountSummary}
        {!drawer && props.feedback}
        {activity.kind==='ROOM' && activity.room_id && <div className="activity">
          <span className="activity-icon"><Icon name="rooms" /></span>
          <div className="activity-text"><strong>{current?.name ?? 'Phòng #'+activity.room_id}</strong>
          <span>{current?.owner.user_id===userId?'Bạn là chủ phòng':'Bạn đã tham gia'}</span></div>
          <button className="btn primary" aria-label="Về phòng hiện tại" onClick={()=>props.open(activity.room_id!)}>Tiếp tục</button></div>}
      </div>
      <div className="toolbar room-toolbar">
        <div ref={filters} id="filters" className="filters" role="group" aria-label="Lọc theo trạng thái">
          {entries.map(([key,label])=><button key={key} data-filter={key} aria-pressed={filter===key}
            aria-label={label+' · '+(counts?.[key] ?? '…')+' phòng'} onClick={e=>{
              change(key,query);
              if (filters.current && filters.current.scrollWidth>filters.current.clientWidth) {
                e.currentTarget.scrollIntoView({block:'nearest',inline:'nearest'});
              }
            }}>{label}<span>{counts?.[key] ?? '–'}</span></button>)}
        </div>
        <div className="display-tools room-toolbar-actions">
          {!props.error && <button className="icon-button refresh" disabled={busy || loading} onClick={props.refresh} title="Làm mới danh sách" aria-label="Làm mới danh sách"><Icon name="refresh" /></button>}
          <div className="switch" role="group" aria-label="Bố cục phòng thi">
            <button className="icon-button" aria-pressed={!list} onClick={()=>setList(false)} title="Dạng thẻ" aria-label="Dạng thẻ"><Icon name="rooms" /></button>
            <button className="icon-button" aria-pressed={list} onClick={()=>setList(true)} title="Dạng danh sách" aria-label="Dạng danh sách"><Icon name="list" /></button>
          </div>
        </div>
      </div>
      {props.error && <div className="room-toolbar"><p role="alert">{props.error}</p><button className="btn detail" disabled={busy} onClick={props.retry}>Thử lại</button></div>}
      {loading && <p role="status" className={page ? 'sr' : undefined}>Đang tải danh sách phòng…</p>}
      <section id="rooms" tabIndex={-1} aria-label="Danh sách phòng thi" aria-busy={loading}
        className={'room-grid '+(list?'rows':'tiles')+(!rows.length?' empty':'')}>
        {list && rows.length>0 && <div className="exam-head" aria-hidden="true"><span>Tên phòng · Chủ phòng</span><span>Đề thi</span><span>Sĩ số</span><span>Trạng thái</span><span /></div>}
        {rows.map((room,i)=>{
          const id = room.room_id;
          const active = activity.room_id === id;
          const own = active || room.owner.user_id === userId;
          const remainingMs = page?.directory?.remaining_ms[i];
          const remaining = remainingMs == null ? null : Math.max(0,remainingMs-props.elapsed);
          const canJoin = !own && !blocked && activity.kind==='NONE' && room.state==='WAITING' && remaining!==0 && room.member_count<room.capacity;
          const topicId = room.config.topic_id;
          const topic = topicId === null ? 'Tất cả chủ đề' : catalog.topics.find(t=>t.topic_id===topicId)?.name ?? 'Chủ đề #'+topicId;
          return <RoomItem key={id} room={room} remaining={remaining} active={active} own={own} canJoin={canJoin} topic={topic}
            busy={busy} updating={loading} list={list} selected={selected===id} show={()=>setSelected(id)} close={()=>setSelected(null)}
            enter={()=>{
              setSelected(null);
              if (own) {
                props.open(id);
              } else if (canJoin && !loading) {
                props.join(room);
              }
            }} />;
        })}
        {page && !rows.length && <div className="no-match"><Icon name="search" />
          <h2>{counts?.ALL || query ? 'Không tìm thấy phòng phù hợp':'Chưa có phòng thi'}</h2>
          {query || filter!=='ALL' ? <button className="btn detail" onClick={home}>Xóa bộ lọc</button> :
            <button className="btn detail" disabled={cannotCreate} onClick={showCreate}>Tạo phòng</button>}
        </div>}
      </section>
      <nav className="pager room-pagination" aria-label="Phân trang phòng thi">
        <span role="status">{rows.length ? caption : ''}</span>
        <div hidden={pages<=1 && pageNo===1 && Boolean(page)} className="page-buttons">
          <button className="icon-button" aria-label="Trang trước" disabled={blocked||loading||pageNo===1} onClick={props.previous}><Icon name="prev" /></button>
          <span><strong aria-current="page">Trang {pageNo}</strong> / {pages}</span>
          <button className="icon-button" aria-label="Trang tiếp" disabled={blocked||loading||!page?.has_more} onClick={props.next}><Icon name="next" /></button>
        </div>
      </nav>
    </div>
    {drawer && <CreateRoom catalog={catalog} blocked={blocked} busy={busy} feedback={props.feedback}
      saved={draft} submit={props.create} dismiss={saved=>{setDrawer(false);setDraft(saved);props.clearMessage();}} />}
  </section>;
}

/**
 * @brief Dùng chung điều hướng tài khoản cho danh sách và phòng đang mở.
 * @param props Điều hướng về danh sách và khóa thao tác khi chờ phản hồi.
 * @return Sidebar dùng AccountControls hiện có, không tạo phiên hoặc API mới.
 */
export function RoomSidebar({ home, busy, logoutBusy = busy, setMobile, practice = false, history = false, admin }: {
  home: () => void; busy: boolean; logoutBusy?: boolean; practice?: boolean; history?: boolean; admin?: { topics: boolean; open(topics: boolean): void }; setMobile: (open: boolean) => void;
}) {
  const shell = useContext(AccountControls);
  const [menu, setMenu] = useState<'profile' | null>(null);
  const tools = useRef<HTMLDivElement>(null);
  const displayName = shell?.user?.display_name ?? '';
  const profileName = shell?.user?.username ?? '';

  useEffect(() => {
    function outside(event: PointerEvent) {
      if (!tools.current?.contains(event.target as Node)) {
        setMenu(null);
      }
    }
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        setMenu(null);
      }
    }
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, []);

  return <>
    <aside className="side" aria-label="Điều hướng tài khoản"><div className="wrap top-inner">
      <button className="brand" disabled={busy} onClick={home} aria-label={admin ? 'Examdesk · Về ngân hàng câu hỏi' : 'Examdesk · Về danh sách phòng thi'}>
        <svg aria-hidden="true" width="33" height="33" viewBox="0 0 36 36"><path fill="var(--action)" d="M9 3h27l-6 8H3zM8 14h22l-6 8H2zM7 25h23l-6 8H1z"/></svg><strong>Examdesk</strong>
      </button>
      <button className="mobile exit-side" onClick={()=>setMobile(false)} aria-label="Đóng"><Icon name="x" /></button>
      <nav className="nav" aria-label="Điều hướng chính">
        {admin ? <>
          <button className={'nav-btn' + (!admin.topics ? ' current' : '')} disabled={busy} onClick={home}
            aria-current={!admin.topics ? 'page' : undefined} aria-label="Ngân hàng câu hỏi" title="Câu hỏi"><Icon name="file"/><span>Câu hỏi</span></button>
          <button className={'nav-btn' + (admin.topics ? ' current' : '')} disabled={busy} onClick={() => admin.open(true)}
            aria-current={admin.topics ? 'page' : undefined} aria-label="Quản lý chủ đề" title="Chủ đề"><Icon name="books"/><span>Chủ đề</span></button>
        </> : <>
        <button className={practice || history ? 'nav-btn' : 'nav-btn current'} title="Phòng thi" aria-current={practice || history ? undefined : 'page'} disabled={busy} onClick={home} aria-label="Phòng thi"><Icon name="rooms" /><span>Phòng thi</span></button>
        <button className={practice ? 'nav-btn current' : 'nav-btn'} aria-current={practice ? 'page' : undefined} title="Luyện tập" aria-label="Luyện tập cá nhân" disabled={busy || shell?.disabled.practice}
          onClick={()=>shell?.onSelect('practice')}><Icon name="pencil" /><span>Luyện tập</span></button>
        <button className={history ? 'nav-btn current' : 'nav-btn'} aria-current={history ? 'page' : undefined} title="Lịch sử" aria-label="Lịch sử cá nhân" disabled={busy || shell?.disabled.history}
          onClick={()=>shell?.onSelect('history')}><Icon name="history" /><span>Lịch sử</span></button>
      </>}
      </nav>
      <div className="utilities" ref={tools}>
        <button className="side-action" title="Đăng xuất" aria-label="Đăng xuất" disabled={logoutBusy || shell?.logoutDisabled} onClick={shell?.onLogout}><Icon name="exit" /><span>Đăng xuất</span></button>
        <div className="divider" />
        <span className={'connection'+(shell?.connected?'':' offline')} role="status" title={shell?.connection}><span className="beacon" /><span>{shell?.connection}</span></span>
        <span className="utility-line" />
        <button className="profile" aria-expanded={menu==='profile'} aria-label={'Tài khoản '+displayName}
          onClick={()=>setMenu(menu==='profile'?null:'profile')}><span className="avatar me">{initials(displayName)}</span>
          <span className="who"><strong>{displayName}</strong><small>{admin ? 'Quản trị viên' : '@' + profileName}</small></span><Icon name="down" /></button>
        {menu && <div className="popover" role="group" aria-label="Tài khoản">
          <div className="mini-account"><span className="avatar me">{initials(displayName)}</span><div><strong>{displayName}</strong><small>@{profileName} · {admin ? 'Quản trị viên' : 'Thí sinh'}</small></div></div>
        </div>}
      </div>
    </div></aside>
    <button className="shade" aria-label="Đóng điều hướng" onClick={()=>setMobile(false)} />
  </>;
}
