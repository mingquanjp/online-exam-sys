import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { ClientStatus } from '../../shared/desktop-api';
import './styles.css';

/** @brief Shell đọc snapshot sau subscribe; không tự mở socket hoặc spawn child khi React remount. */
function App() {
  const [status, setStatus] = useState<ClientStatus | null>(null);
  useEffect(() => {
    const api = window.desktop;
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
        if (!disposed) {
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
  }, []);
  let connection = 'Đang khởi động kết nối…';
  if (!window.desktop) {
    connection = 'Hãy mở bằng Electron để sử dụng ứng dụng desktop.';
  } else if (status?.bridge === 'CLOSED') {
    connection = 'Kết nối ứng dụng đã dừng. Hãy mở lại ứng dụng để kết nối lại.';
  } else if (status?.transport === 'CONNECTED') {
    connection = 'Đã kết nối máy chủ. Các chức năng tài khoản và bài thi đang được tích hợp.';
  } else if (status?.transport === 'DISCONNECTED') {
    connection = 'Chưa kết nối máy chủ. Kiểm tra máy chủ và cấu hình mạng.';
  }
  return (
    <main>
      <p className="eyebrow">THỰC HÀNH LẬP TRÌNH MẠNG · NHÓM 4</p>
      <h1>Online Exam</h1>
      <p className="intro">Thi trắc nghiệm và luyện tập qua mạng LAN.</p>
      <section aria-label="Trạng thái dự án">
        <span className="badge">Kết nối ứng dụng</span>
        <h2>Online Exam — Nhóm 4</h2>
        <p>Chức năng tài khoản, phòng thi và làm bài sẽ được triển khai ở các mốc tiếp theo.</p>
        <p className="status" role="status">{connection}</p>
      </section>
      <footer>Nguyễn Minh Quân · Đặng Hoàng Quân</footer>
    </main>
  );
}

const root = document.getElementById('root');
if (!root) {
  throw new Error('Missing renderer root.');
}
createRoot(root).render(<StrictMode><App /></StrictMode>);
