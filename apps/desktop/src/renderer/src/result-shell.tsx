/** Khung dùng chung với màn làm bài. Không gắn hai sidebar khi xem từ lịch sử. */
import { useState, type ReactNode, type Ref } from 'react';
import { Breadcrumbs, type BreadcrumbLink } from './breadcrumbs';
import { RoomSidebar } from './room-directory';
import { Icon } from './room-icon';
import './room-lobby.css';
import './exam.css';
import './results.css';

/**
 * @brief Dùng chung khung V12 cho kết quả/lịch sử, không tạo thêm phiên hay request.
 * @param props Tiêu đề, breadcrumb, mục sidebar và nội dung màn hiện tại.
 * @return Một sidebar cùng vùng nội dung light mode theo thiết kế đã duyệt.
 */
export function ResultShell({ onHome, title, parents, section, children, start, busy = false, setup = false }: {
  onHome(): void; title: string; parents?: BreadcrumbLink[]; section: 'history' | 'practice' | 'rooms';
  children: ReactNode; start?: Ref<HTMLDivElement>; busy?: boolean; setup?: boolean;
}) {
  const [mobile, setMobile] = useState(false);
  return <section id="examdesk" data-screen="exam" data-theme="light" className={mobile ? 'show-side' : ''} aria-label={title}>
    <RoomSidebar home={onHome} busy={busy} practice={section === 'practice'} history={section === 'history'} setMobile={setMobile}/>
    <div id="published" className={'wrap desk-main ' + (setup ? 'practice-page' : 'results-page')} ref={start} aria-labelledby={start ? 'history-title' : undefined}>
      <div className="l-top"><div className="l-flex">
        <button className="mobile" onClick={() => setMobile(true)} aria-label="Mở điều hướng"><Icon name="menu"/></button>
        <Breadcrumbs disabled={busy} onHome={onHome} current={title} parents={parents}/>
      </div></div>
      {children}
    </div>
  </section>;
}
