/** @file Khung quản trị, nhãn trạng thái và chi tiết chỉ đọc của ngân hàng. */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { RoomSidebar } from './room-directory';
import { Icon } from './room-icon';
import { Breadcrumbs, type BreadcrumbLink } from './breadcrumbs';
import type { AdminTopic, QuestionListItem, Difficulty } from '../../shared/desktop-api';
import './room-lobby.css';
import './exam.css';

export const difficultyLabels = { EASY: 'Dễ', MEDIUM: 'Trung bình', HARD: 'Khó' };

/** @brief Điều hướng quản trị, dùng cùng hồ sơ và trạng thái kết nối với sidebar thí sinh. */
export function BankShell({ children, topics, busy, logoutBusy = busy, navigate, current, parents, mode }: {
  children: ReactNode; topics: boolean; busy: boolean; logoutBusy?: boolean; navigate(topics: boolean): void;
  current: string; parents?: BreadcrumbLink[]; mode: string;
}) {
  const [mobile, setMobile] = useState(false);
  /** @brief Đóng menu hẹp khi chuyển mục. */
  function open(topic: boolean) {
    setMobile(false);
    navigate(topic);
  }
  return <section id="examdesk" data-screen="exam" data-theme="light" className={mobile ? 'show-side' : ''}>
    <RoomSidebar home={() => open(false)} admin={{ topics, open }} busy={busy} logoutBusy={logoutBusy} setMobile={setMobile}/>
    <div id="published" className={'wrap desk-main bank ' + mode}>
      <div className="l-top"><div className="l-flex">
        <button className="mobile" aria-label="Mở điều hướng" onClick={() => setMobile(true)}><Icon name="menu"/></button>
        <Breadcrumbs homeLabel="Ngân hàng câu hỏi"
          onHome={() => open(false)} current={current} parents={parents} disabled={busy}/>
      </div></div>
      <div className="bank-view">{children}</div>
    </div>
  </section>;
}

/** @brief Màu và nhãn độ khó dùng chung cho CSV và danh sách. */
export function Level({ value }: { value: Difficulty }) {
  return <span className={'blevel lv' + ['EASY', 'MEDIUM', 'HARD'].indexOf(value)}>{difficultyLabels[value]}</span>;
}

/** @brief Phân biệt ngừng theo chủ đề với ngừng riêng từng câu. */
export function Usage({ active, paused }: { active: boolean; paused?: boolean }) {
  const inherited = active && paused;
  return <span className={'bstate ' + (!active ? 'off' : inherited ? 'warn' : '')}>
    <i/>{!active ? 'Tạm ngừng' : inherited ? 'Ngừng theo chủ đề' : 'Đang dùng'}</span>;
}

/** @brief Dùng dialog native để giữ focus và hỗ trợ phím Escape. */
export function BankDialog({ title, children, close, variant }: {
  title: string; children: ReactNode; close(): void; variant: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = ref.current!;
    node.showModal();
    return () => node.close();
  }, []);
  return <dialog id="pop" ref={ref} className={variant} aria-labelledby="admin-dialog-title"
    onCancel={event => { event.preventDefault(); close(); }}>
    <div className="pophead"><h2 id="admin-dialog-title">{title}</h2>
      <button type="button" className="bico" aria-label="Đóng" onClick={close}><Icon name="x"/></button></div>
    {children}
  </dialog>;
}

/** @brief Xem dữ liệu đã đọc trên trang hiện hành, không tạo truy vấn theo từng dòng. */
export function BankList({ rows, topics, topicList, locked, edit, filterTopic }: {
  rows: QuestionListItem[]; topics: AdminTopic[]; topicList?: AdminTopic[]; locked: boolean;
  filterTopic?(id: string): void;
  edit(item: AdminTopic | QuestionListItem): void;
}) {
  const [detail, setDetail] = useState<QuestionListItem | AdminTopic | null>(null);
  const names = new Map(topics.map(t => [t.topic_id, t]));
  const title = topicList ? 'chủ đề' : 'câu hỏi';
  const items: (QuestionListItem | AdminTopic)[] = topicList ?? rows;
  return <>
    <table className={'btable ' + (topicList ? 'bank-topic-list' : 'bank-table')} aria-label={'Danh sách ' + title}>
      <colgroup><col style={{width:'8%'}}/><col/>{!topicList && <><col style={{width:'16%'}}/><col style={{width:'12%'}}/></>}
        <col style={{width:topicList ? '23%' : '15%'}}/><col style={{width:'11%'}}/></colgroup>
      <thead><tr><th>Mã</th><th>{topicList ? 'Tên chủ đề' : 'Nội dung câu hỏi'}</th>
        {!topicList && <><th>Chủ đề</th><th>Độ khó</th></>}<th>Trạng thái</th><th>Thao tác</th></tr></thead>
      <tbody>{items.map(item => {
        const id = 'prompt' in item ? item.question_id : item.topic_id;
        const topic = names.get(item.topic_id);
        return <tr key={id} onClick={() => setDetail(item)}>
          <td className="bid bank-id">#{id.padStart(3,'0')}</td>
          <td className="bmain"><button className="bp">{'prompt' in item ? item.prompt : item.name}</button></td>
          {'prompt' in item && <><td>{topic?.name ?? 'Chủ đề #' + item.topic_id}</td><td><Level value={item.difficulty}/></td></>}
          <td><Usage active={item.active} paused={'prompt' in item && topic?.active === false}/></td>
          <td><div className="bopts">
            <button className="bico" aria-label={'Xem chi tiết ' + title + ' ' + id} title="Xem chi tiết"><Icon name="eye"/></button>
            <button className="bico" disabled={locked} title="Chỉnh sửa"
              aria-label={'Sửa ' + title + ' ' + ('prompt' in item ? id : item.name)}
              onClick={event => { event.stopPropagation(); edit(item); }}><Icon name="pencil"/></button>
          </div></td>
        </tr>;
      })}</tbody>
    </table>
    {detail && <BankDialog title={'Chi tiết ' + title} variant="drawer" close={() => setDetail(null)}>
      <div className="popbody">
        <div className="bline"><b>#{'prompt' in detail ? detail.question_id : detail.topic_id}</b>
          <Usage active={detail.active} paused={'prompt' in detail && names.get(detail.topic_id)?.active === false}/></div>
        <h3>{'prompt' in detail ? detail.prompt : detail.name}</h3>
        {'prompt' in detail && <>
          {Object.entries(detail.options).map(([key, text]) =>
            <div key={key} className={'banswer ' + (key === detail.correct_option ? 'right' : '')}>
              <b>{key}</b><span>{text}</span>{key === detail.correct_option && <Icon name="check"/>}</div>)}
          <div className="bmeta">
            <div className="bline">Chủ đề<b>{names.get(detail.topic_id)?.name ?? detail.topic_id}</b></div>
            <div className="bline">Độ khó<Level value={detail.difficulty}/></div>
            <div className="bline">Đáp án đúng<b>{detail.correct_option}</b></div>
          </div>
        </>}
        <div className="bmeta"><div className="bline">Phiên bản<b>{detail.version}</b></div></div>
        <div className="bnote"><Icon name="info"/>Thay đổi chỉ áp dụng cho đề mới. Đề đã phát được giữ nguyên.</div>
      </div>
      <div className="popactions">
        {filterTopic && <button className="vbtn" onClick={() => filterTopic(detail.topic_id)}>Xem câu hỏi</button>}
        <button className="vbtn navy" disabled={locked}
        onClick={() => { setDetail(null); edit(detail); }}><Icon name="pencil"/>Chỉnh sửa</button></div>
    </BankDialog>}
  </>;
}
