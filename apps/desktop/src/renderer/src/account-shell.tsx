import { createContext, type ReactNode } from 'react';
import type { ClientStatus } from '../../shared/desktop-api';

export type AccountSection = 'rooms' | 'practice' | 'history' | 'bank';

const items = [
  { section: 'rooms', label: 'Phòng thi', text: 'Phòng thi', path: 'M3 4h7v7H3z M14 4h7v7h-7z M3 15h7v5H3z M14 15h7v5h-7z' },
  { section: 'practice', label: 'Luyện tập cá nhân', text: 'Luyện tập', path: 'M4 4h16v16H4z M8 8h8 M8 12h8 M8 16h4' },
  { section: 'history', label: 'Lịch sử cá nhân', text: 'Lịch sử', path: 'M4 19V5 M4 19h17 M8 15l4-5 4 3 5-7' },
  { section: 'bank', label: 'Ngân hàng câu hỏi', text: 'Ngân hàng câu hỏi', path: 'M4 5h16v15H4z M4 9h16 M9 9v11' },
] as const;

/** @brief Nhận diện Examdesk cho khung tài khoản khi màn chức năng chưa sẵn sàng. */
export function AppBrand() {
  return <a className="brand" href="#main"><svg aria-hidden="true" width="33" height="33" viewBox="0 0 36 36">
    <path fill="currentColor" d="M9 3h27l-6 8H3zM8 14h22l-6 8H2zM7 25h23l-6 8H1z"/>
  </svg><strong>Examdesk</strong></a>;
}

/**
 * @brief Bố cục tài khoản dùng chung. Quyền điều hướng và thao tác vẫn do màn tài khoản quyết định.
 * @param props Tài khoản, trạng thái kết nối, mục đang mở và các thao tác điều hướng.
 */
export interface AccountOptions {
  user: ClientStatus['user']; connected: boolean; connection: string; active: AccountSection;
  disabled: Record<AccountSection, boolean>; logoutDisabled: boolean;
  onSelect: (section: AccountSection) => void; onLogout: () => void; children: ReactNode;
}

export const AccountControls = createContext<Omit<AccountOptions, 'children'> | null>(null);

export function AccountShell({ children, ...options }: AccountOptions) {
  const { user, connected, connection, active, disabled, logoutDisabled, onSelect, onLogout } = options;

  return <div className="account-shell">
    <header className="account-header" data-role={user?.role}>
      <AppBrand />
      <div className="account-actions">
        <div className="account-connection">
          <p className="connection" role="status"><span className="status-dot" data-connected={connected} aria-hidden="true" />{connection}</p>
        </div>
        <div className="account-identity">
          <p className="account-name" title={user?.display_name}>{user?.display_name}</p>
          <p className="account-username">@{user?.username}</p>
        </div>
      </div>
    </header>
    <aside className="account-sidebar" aria-label="Điều hướng tài khoản">
      <nav className="account-navigation" aria-label="Chức năng chính">
        {items.filter(({ section }) => {
          if (user?.role === 'ADMIN') {
            return section === 'bank';
          }
          return section !== 'bank';
        }).map(({ section, label, text, path }) =>
          <button key={section} aria-current={active === section ? 'page' : undefined} aria-label={label} title={label}
            disabled={disabled[section]} onClick={() => onSelect(section)}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d={path} /></svg><span>{text}</span>
          </button>)}
      </nav>
      <button className="account-logout" aria-label="Đăng xuất" title="Đăng xuất" disabled={logoutDisabled} onClick={onLogout}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 4H4v16h6 M10 12h11 M17 8l4 4-4 4" /></svg><span>Đăng xuất</span>
      </button>
    </aside>
    <main className="account-page" id="main"><AccountControls.Provider value={options}>{children}</AccountControls.Provider></main>
  </div>;
}
