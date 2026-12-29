/** @file Form đăng nhập/đăng ký và ánh xạ lỗi xác thực thành thông báo trên màn hình. */

import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { Reply } from '../../shared/desktop-api';

const symbols = {
  user: 'M16 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0M4 21a8 8 0 0 1 16 0',
  id: 'M3 5h18v14H3zM12 10h6m-6 4h4M9 10a1 1 0 1 1-2 0 1 1 0 0 1 2 0M6 15a2 2 0 0 1 4 0',
  lock: 'M6 10h12a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2M8 10V7a4 4 0 0 1 8 0v3M12 15v2',
  eye: 'M2 12Q12-4 22 12Q12 28 2 12ZM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0',
  hide: 'M3 3l18 18M9 5q8-1 13 7l-3 4M6 7l-4 5q6 10 14 6M10 10a3 3 0 0 0 4 4',
  go: 'M4 12h16m-6-6 6 6-6 6',
};

function AuthIcon({ name }: { name: keyof typeof symbols }) {
  return <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d={symbols[name]}/></svg>;
}

interface AuthFormProps {
  mode: 'login' | 'register';
  connected: boolean;
  initialUsername: string;
  onSwitch: () => void;
  onRegistered: (username: string) => void;
}

/** @brief Chỉ dùng mã lỗi công khai; không đưa message/exception thô của peer vào UI. */
export function authError(reply: Pick<Reply, 'error'>): string {
  switch (reply.error?.code) {
    case 'INVALID_CREDENTIALS': return 'Tên đăng nhập hoặc mật khẩu chưa đúng.';
    case 'USERNAME_TAKEN': return 'Tên đăng nhập đã được sử dụng. Hãy chọn tên khác.';
    case 'INVALID_ARGUMENT': return 'Thông tin chưa hợp lệ. Hãy kiểm tra lại các trường đã nhập.';
    case 'RATE_LIMITED': return 'Bạn đang gửi yêu cầu quá nhanh. Hãy chờ một chút rồi thử lại.';
    case 'BUSY':
    case 'RESOURCE_LIMIT': return 'Máy chủ đang bận. Hãy thử lại sau.';
    case 'AUTH_REQUIRED':
    case 'LOCAL_AUTH_REQUIRED':
    case 'SESSION_INVALID':
    case 'SESSION_EXPIRED':
    case 'SESSION_REPLACED': return 'Phiên không còn hiệu lực. Hãy đăng nhập lại.';
    case 'LOCAL_NOT_CONNECTED':
    case 'LOCAL_CONNECTION_LOST': return 'Kết nối máy chủ bị gián đoạn. Hãy kiểm tra kết nối.';
    case 'LOCAL_BRIDGE_CLOSED': return 'Kết nối ứng dụng đã dừng. Hãy mở lại ứng dụng.';
    default: return 'Chưa xác nhận kết quả từ máy chủ. Kiểm tra kết nối trước khi thử lại.';
  }
}

/**
 * @brief Form chỉ kiểm nhập liệu để hỗ trợ người dùng; main/server vẫn validate và quyết định kết quả.
 * @note Mật khẩu chỉ giữ trong form đang mở, không dùng để tự retry hoặc lưu qua reload.
 */
export function AuthForm({ mode, connected, initialUsername, onSwitch, onRegistered }: AuthFormProps) {
  const register = mode === 'register';
  const [username, setUsername] = useState(initialUsername);
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [shown, setShown] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const form = useRef<HTMLFormElement>(null);
  const errorBox = useRef<HTMLDivElement>(null);
  const submitting = useRef(false);
  const active = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  useEffect(() => {
    if (error) {
      errorBox.current?.focus();
    }
  }, [error]);

  /** @brief Một lần submit tương ứng một gọi bridge; không tự gửi lại credential khi timeout. */
  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (submitting.current || !connected) {
      return;
    }
    const next: Record<string, string> = {};
    const encoder = new TextEncoder();
    const trimmedName = displayName.replace(/^[\x09-\x0d\x20]+|[\x09-\x0d\x20]+$/g, '');
    const nameBytes = encoder.encode(trimmedName).length;
    if (register && (nameBytes < 1 || nameBytes > 100 || /[\x00-\x1f\x7f]/.test(trimmedName))) {
      next.display_name = 'Nhập tên hiển thị từ 1–100 byte UTF-8, không chứa ký tự điều khiển.';
    }
    if (!/^[a-zA-Z0-9_]{3,32}$/.test(username)) {
      next.username = 'Dùng 3–32 ký tự chữ ASCII, số hoặc dấu gạch dưới.';
    }
    const passwordBytes = encoder.encode(password).length;
    if (passwordBytes < 8 || passwordBytes > 128 || /[\x00-\x1f\x7f]/.test(password)) {
      next.password = 'Mật khẩu cần 8–128 byte UTF-8, không chứa ký tự điều khiển.';
    }
    setErrors(next);
    setError('');
    const first = Object.keys(next)[0];
    if (first) {
      form.current?.querySelector<HTMLInputElement>(`[name="${first}"]`)?.focus();
      return;
    }
    submitting.current = true;
    setBusy(true);
    try {
      let reply: Reply;
      if (register) {
        reply = await window.desktop.register({ username, display_name: trimmedName, password });
      } else {
        reply = await window.desktop.login({ username, password });
      }
      if (!active.current) {
        return;
      }
      setPassword('');
      setShown(false);
      if (!reply.ok) {
        setError(authError(reply));
      } else if (register) {
        onRegistered(username);
      }
    } catch {
      if (active.current) {
        setPassword('');
        setShown(false);
        setError('Không gửi được yêu cầu. Kiểm tra kết nối ứng dụng rồi thử lại.');
      }
    } finally {
      submitting.current = false;
      if (active.current) {
        setBusy(false);
      }
    }
  }

  let title = 'Đăng nhập';
  let description = 'Chào mừng bạn trở lại Examdesk.';
  let button = 'Đăng nhập';
  let passwordType = 'password';
  let passwordAutocomplete = 'current-password';
  let toggle = 'Hiện mật khẩu';
  if (register) {
    title = 'Tạo tài khoản';
    description = 'Đăng ký để tham gia phòng thi và luyện tập.';
    button = 'Tạo tài khoản';
    passwordAutocomplete = 'new-password';
  }
  if (busy) {
    button = 'Đang gửi yêu cầu…';
  }
  if (shown) {
    passwordType = 'text';
    toggle = 'Ẩn mật khẩu';
  }
  return <>
    <div className="intro-form"><h1>{title}</h1><p>{description}</p></div>
    <form ref={form} onChange={event => {
      const input = event.target;
      if (input instanceof HTMLInputElement) {
        setErrors(previous => ({ ...previous, [input.name]: '' }));
        setError('');
      }
    }} data-mode={mode} onSubmit={(event) => void submit(event)} noValidate aria-label={title} aria-busy={busy}>
      {register && <div className="entry">
        <label htmlFor="display-name">Tên hiển thị</label>
        <div className="input"><AuthIcon name="id"/>
          <input id="display-name" name="display_name" value={displayName} onChange={(event) => setDisplayName(event.target.value)}
            placeholder="Nhập họ và tên" autoComplete="name" readOnly={busy} required aria-invalid={Boolean(errors.display_name)} aria-describedby="display-name-error" />
        </div>
        <span className="err" id="display-name-error">{errors.display_name}</span>
      </div>}
      <div className="entry">
        <label htmlFor="username">Tên đăng nhập</label>
        <div className="input"><AuthIcon name="user"/>
          <input id="username" name="username" value={username} onChange={(event) => setUsername(event.target.value)}
            autoComplete="username" autoCapitalize="none" spellCheck={false} readOnly={busy} required
            placeholder="Nhập tên đăng nhập" aria-invalid={Boolean(errors.username)} aria-describedby="username-error" />
        </div>
        <span className="err" id="username-error">{errors.username}</span>
      </div>
      <div className="entry">
        <label htmlFor="password">Mật khẩu</label>
        <div className="input"><AuthIcon name="lock"/>
          <input id="password" name="password" type={passwordType} value={password} onChange={(event) => setPassword(event.target.value)}
            autoComplete={passwordAutocomplete} readOnly={busy} required placeholder="Nhập mật khẩu"
            aria-invalid={Boolean(errors.password)} aria-describedby="password-error" />
          <button type="button" onClick={() => setShown(!shown)} disabled={busy}
            aria-label={toggle} aria-pressed={shown}><AuthIcon name={shown ? 'hide' : 'eye'}/></button>
        </div>
        <span className="err" id="password-error">{errors.password}</span>
      </div>
      {error && <div className="notice error" ref={errorBox} tabIndex={-1} role="alert">{error}</div>}
      <button className="primary" type="submit" aria-label={title} disabled={busy || !connected}>{button}<AuthIcon name="go"/></button>
      {busy && <p className="feedback" role="status">Máy chủ đang xử lý. Vui lòng chờ xác nhận.</p>}
    </form>
    <div className="foot">
      {register && <>Đã có tài khoản? <button className="link" disabled={busy} onClick={onSwitch}>Đăng nhập</button></>}
      {!register && <>Chưa có tài khoản? <button className="link" disabled={busy} onClick={onSwitch}>Tạo tài khoản</button></>}
    </div>
  </>;
}
