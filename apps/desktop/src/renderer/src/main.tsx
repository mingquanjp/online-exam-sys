import { StrictMode, useEffect, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import type { ClientStatus } from '../../shared/desktop-api';
import { QuestionBank } from './question-bank';
import logo from './online-exam-logo.png';
import './styles.css';

/** @brief Shell đọc snapshot sau subscribe; không tự mở socket hoặc spawn child khi React remount. */
function App() {
  const api = window.desktop;
  const [status, setStatus] = useState<ClientStatus | null>(null);
  const [notice, setNotice] = useState('');
  const [working, setWorking] = useState(false);
  useEffect(() => {
    if (!api) {
      return;
    }
    let disposed = false;
    let sequence = 0;
    /** @brief Bỏ snapshot cũ nếu một lượt đọc mới hơn đã bắt đầu. */
    const refresh = (): void => {
      const version = ++sequence;
      void api.getStatus().then((value) => {
        if (!disposed && version === sequence) {
          setStatus(value);
        }
      }).catch(() => {
        if (!disposed && version === sequence) {
          setStatus(null);
        }
      });
    };
    const unsubscribe = api.onStatusChanged(refresh);
    refresh();
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, [api]);
  const connected = status?.bridge === 'READY' && status.transport === 'CONNECTED';
  const signedIn = status?.auth === 'AUTHENTICATED' && status.user !== null;
  const admin = connected && signedIn && status.user?.role === 'ADMIN';

  /** @brief Gọi đăng nhập qua preload và xóa mật khẩu khỏi form ngay khi gửi. */
  async function login(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const password = event.currentTarget.elements.namedItem('password');
    if (password instanceof HTMLInputElement) {
      password.value = '';
    }
    setNotice('');
    setWorking(true);
    try {
      const reply = await api.login({ username: String(data.get('username')), password: String(data.get('password')) });
      if (!reply.ok) {
        setNotice(reply.error?.code === 'INVALID_CREDENTIALS' ? 'Tên đăng nhập hoặc mật khẩu không đúng.' : 'Chưa đăng nhập được. Hãy thử lại.');
      }
    } catch {
      setNotice('Kiểm tra tên đăng nhập và mật khẩu rồi thử lại.');
    } finally {
      setWorking(false);
    }
  }

  /** @brief Gửi ý định kết nối lại qua config hiện hành trong Electron main. */
  async function connect(): Promise<void> {
    setNotice('');
    setWorking(true);
    try {
      if (!(await api.connect()).ok) {
        setNotice('Chưa kết nối được. Kiểm tra máy chủ rồi thử lại.');
      }
    } catch {
      setNotice('Chưa kết nối được. Kiểm tra máy chủ rồi thử lại.');
    } finally {
      setWorking(false);
    }
  }

  /** @brief Đăng xuất bằng bridge, App gỡ danh sách theo trạng thái phiên trả về. */
  function logout(): void {
    setNotice('');
    void api.logout().catch(() => setNotice('Chưa xác nhận được đăng xuất.'));
  }

  let gate;
  if (!api) {
    gate = <p role="status">Hãy mở ứng dụng bằng Electron.</p>;
  } else if (!connected) {
    gate = <><h1>Chưa kết nối máy chủ</h1><p>Kiểm tra máy chủ và cấu hình mạng để truy cập ngân hàng.</p>
      {status?.bridge === 'READY' && <button type="button" className="bank-button primary" onClick={() => void connect()} disabled={working}>Kết nối lại</button>}</>;
  } else if (signedIn) {
    gate = <><h1>Không có quyền quản lý câu hỏi</h1><p>Chỉ tài khoản quản trị viên được xem ngân hàng.</p>
      <button type="button" className="bank-button" onClick={logout}>Đăng xuất</button></>;
  } else {
    gate = <><h1>Đăng nhập</h1><p>Dùng tài khoản quản trị để truy cập ngân hàng câu hỏi.</p>
      <form onSubmit={(event) => void login(event)}>
        <label>Tên đăng nhập<input name="username" autoComplete="username" required pattern="[A-Za-z0-9_]{3,32}" /></label>
        <label>Mật khẩu<input name="password" type="password" autoComplete="current-password" required /></label>
        <button className="bank-button primary" type="submit" disabled={working}>{working ? 'Đang đăng nhập…' : 'Đăng nhập'}</button>
      </form></>;
  }
  return (
    <div className="desktop-shell">
      <header className="desktop-header">
        <img className="desktop-brand" src={logo} alt="Online Exam / LAN" />
        <div className="desktop-session"><span className={connected ? 'online' : ''}>{connected ? 'Đã kết nối' : 'Chưa kết nối'}</span>
          {signedIn && <div className="desktop-user"><span aria-hidden="true">{status.user?.display_name.slice(0, 2).toUpperCase()}</span><strong>{status.user?.display_name}</strong></div>}
        </div>
      </header>
      {admin ? <div className="desktop-layout">
        <aside className="desktop-sidebar" aria-label="Quản trị nội dung">
          <p>Quản trị nội dung</p>
          <div className="desktop-current" aria-current="page"><span aria-hidden="true">▤</span><span>Câu hỏi</span></div>
          <button className="bank-button desktop-logout" type="button" onClick={logout} aria-label="Đăng xuất"><span aria-hidden="true">⇥</span><span>Đăng xuất</span></button>
        </aside>
        <QuestionBank key={`${status.user?.user_id}:${status.server_instance_id}`} api={api} />
      </div> : <main className="desktop-gate">{gate}{notice && <p role="alert" className="bank-topic-error">{notice}</p>}</main>}
    </div>
  );
}

const root = document.getElementById('root');
if (!root) {
  throw new Error('Missing renderer root.');
}
createRoot(root).render(<StrictMode><App /></StrictMode>);
