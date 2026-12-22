import { StrictMode, useEffect, useRef, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type { ClientStatus, CurrentState, RoomConfig } from '../../shared/desktop-api';
import { AuthForm, authError } from './auth-form';
import { Exam } from './exam';
import { QuestionBank } from './question-bank';
import { ResultsHistory } from './results';
import { PracticeSetup, Rooms } from './rooms';
import { useNotice } from './use-notice';
import authArt from './assets/auth-art.svg';
import './styles.css';

/** @brief Cùng một cách mô tả transport tại màn tài khoản và màn đã xác thực. */
function connectionText(status: ClientStatus | null): string {
  if (!window.desktop) {
    return 'Hãy mở bằng Electron để sử dụng ứng dụng desktop.';
  }
  if (status?.bridge === 'CLOSED') {
    return 'Kết nối ứng dụng đã dừng. Hãy mở lại ứng dụng.';
  }
  if (status?.transport === 'CONNECTED') {
    return 'Đã kết nối máy chủ';
  }
  if (status?.transport === 'DISCONNECTED') {
    return 'Chưa kết nối máy chủ. Kiểm tra máy chủ và cấu hình mạng.';
  }
  return 'Đang kết nối máy chủ…';
}

/**
 * @brief Dùng dialog native để có focus/Tab/Escape đúng, không tự viết cơ chế modal.
 * @param props Nội dung theo vai trò và callback hủy/xác nhận đăng xuất hiện có.
 * @returns Hộp thoại xác nhận đăng xuất.
 */
function LogoutDialog({ onCancel, onConfirm, description = 'Bài đã lưu vẫn được giữ trên máy chủ. Đăng xuất không tự nộp bài hoặc rời phòng.' }: {
  onCancel: () => void; onConfirm: () => void; description?: string;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
    return () => {
      dialog.current?.close();
    };
  }, []);
  return <dialog ref={dialog} onCancel={onCancel} aria-labelledby="logout-title" aria-describedby="logout-description">
    <h2 id="logout-title">Đăng xuất?</h2>
    <p id="logout-description">{description}</p>
    <div className="dialog-actions">
      <button className="secondary" autoFocus onClick={onCancel}>Ở lại</button>
      <button className="primary" onClick={onConfirm}>Xác nhận đăng xuất</button>
    </div>
  </dialog>;
}

/**
 * @brief Dùng chung header tài khoản và trạng thái kết nối; caller cung cấp điều hướng đúng vai trò.
 * @param props Phiên từ bridge, điều hướng giao diện và callback mở xác nhận đăng xuất.
 * @returns Header dùng chung cho USER và ADMIN.
 */
function AccountHeader({ status, navigation, logoutDisabled = false, onLogout }: {
  status: ClientStatus; navigation?: ReactNode; logoutDisabled?: boolean; onLogout(): void;
}) {
  const connected = status.transport === 'CONNECTED';
  return <header className="account-header" data-role={status.user?.role}>
    <a className="brand" href="#main">◈ <span>Online Exam</span></a>
    {navigation}
    <div className="account-actions">
      <div className="account-identity">
        <p className="account-name" title={status.user?.display_name}>Xin chào, {status.user?.display_name}</p>
        <p className="account-username">@{status.user?.username}</p>
      </div>
      <button className="secondary" disabled={logoutDisabled} onClick={onLogout}>Đăng xuất</button>
    </div>
    <div className="account-connection">
      <p className="connection" role="status"><span className="status-dot" data-connected={connected} aria-hidden="true" />{connectionText(status)}</p>
    </div>
  </header>;
}

/**
 * @brief ADMIN mở thẳng ngân hàng, không gắn màn thi hoặc đồng bộ activity dành cho USER.
 * @param props Phiên đã xác thực và callback logout hiện có; pending/reconnect vẫn do bridge quản lý.
 * @returns Màn ngân hàng hoặc trạng thái kết nối, không gắn các màn thi.
 */
function AdminAccount({ status, onLogout }: { status: ClientStatus; onLogout(): void }) {
  const [confirm, setConfirm] = useState(false);
  const connected = status.transport === 'CONNECTED';
  return <main className="account-page" id="main">
    <AccountHeader status={status} onLogout={() => setConfirm(true)} />
    {connected && <QuestionBank api={window.desktop} />}
    {!connected && <p className="notice" role="status">{connectionText(status)}</p>}
    {confirm && <LogoutDialog onCancel={() => setConfirm(false)} onConfirm={onLogout}
      description="Bạn có thể đăng nhập lại để tiếp tục quản lý ngân hàng câu hỏi." />}
  </main>;
}

/**
 * @brief Đọc hoạt động từ server sau login/reload; lỗi đọc không biến thành một lần login mới.
 * @note Component được gắn key theo user/instance; cleanup loại snapshot của context cũ.
 */
function Account({ status, onLogout }: { status: ClientStatus; onLogout: () => void }) {
  const [snapshot, setSnapshot] = useState<CurrentState | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const [confirm, setConfirm] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [examOpen, setExamOpen] = useState(false);
  const [practiceOpen, setPracticeOpen] = useState(false);
  const [practicePending, setPracticePending] = useState(false);
  const [retryPracticeId, setRetryPracticeId] = useState<string | null>(null);
  const [practiceMessage, setPracticeMessage] = useState('');
  const [recentPractice, setRecentPractice] = useState<string | null>(null);
  const startingPractice = useRef(false);
  const [unconfirmedAttempt, setUnconfirmedAttempt] = useState<string | null>(null);
  const connected = status.transport === 'CONNECTED';
  useEffect(() => {
    let disposed = false;
    setSnapshot(null);
    setUnconfirmedAttempt(null);
    setError('');
    setLoading(connected);
    const api = window.desktop;
    let pendingChanged = false;
    const unsubscribe = api.onPendingChanged(() => {
      pendingChanged = true;
    });
    /** @brief Chỉ đọc lại khi pending đổi trong lượt sync; state cũ không mở vùng thao tác. */
    async function sync(): Promise<void> {
      let recoveredPractice: string | null = null;
      while (!disposed) {
        pendingChanged = false;
        const before = await api.getPendingOperations();
        if (disposed) {
          return;
        }
        const reply = await api.getCurrentState();
        if (disposed) {
          return;
        }
        if (reply.error?.code === 'LOCAL_OPERATION_PENDING') {
          continue;
        }
        if (!reply.ok || reply.body === null || reply.body.user.user_id !== status.user?.user_id) {
          setError(authError(reply));
          setLoading(false);
          return;
        }
        const after = await api.getPendingOperations();
        if (disposed) {
          return;
        }
        // state.get cũng phát pending event; chỉ ý định ghi mới làm lượt sync cần đọc lại.
        const writesBefore = before.items.filter((item) => item.operation_id !== null);
        const writesAfter = after.items.filter((item) => item.operation_id !== null);
        if (JSON.stringify(writesBefore) !== JSON.stringify(writesAfter)) {
          continue;
        }
        if (pendingChanged) {
          // Notification có thể tới sau response snapshot; xác nhận lại registry local, không thêm RPC server.
          const latest = await api.getPendingOperations();
          if (disposed) {
            return;
          }
          const latestWrites = latest.items.filter((item) => item.operation_id !== null);
          if (JSON.stringify(writesAfter) !== JSON.stringify(latestWrites)) {
            continue;
          }
        }
        const pendingStart = writesAfter.find((item) => item.type === 'practice.start');
        let retryId: string | null = null;
        if (pendingStart?.status === 'UNKNOWN' && pendingStart.operation_id !== null) {
          const receipt = await api.getPracticeReceipt({ operation_id: pendingStart.operation_id });
          if (disposed) {
            return;
          }
          if (receipt.ok && receipt.body?.found && receipt.body.receipt !== null) {
            recoveredPractice = receipt.body.receipt.body.attempt.attempt_id;
            // Registry vừa đổi; đọc lại state hiện tại, không dùng AttemptMeta trong receipt làm snapshot.
            continue;
          }
          if (receipt.ok && receipt.body?.found === false && reply.body.activity.kind === 'NONE') {
            retryId = pendingStart.operation_id;
          }
        }
        setRetryPracticeId(retryId);
        setPracticePending(pendingStart !== undefined);
        if (reply.body.activity.kind === 'PRACTICE') {
          setRecentPractice(reply.body.activity.attempt_id);
        } else if (recoveredPractice !== null) {
          setRecentPractice(recoveredPractice);
        }
        setSnapshot(reply.body);
        if (reply.body.activity.attempt_id === null) {
          const submission = writesAfter.find((item) => item.type === 'attempt.submit');
          setUnconfirmedAttempt(submission?.resource_id ?? null);
        }
        setLoading(false);
        return;
      }
    }
    if (connected) {
      void sync().catch(() => {
        if (!disposed) {
          setError('Chưa đọc được hoạt động hiện tại. Hãy kiểm tra trạng thái.');
          setLoading(false);
        }
      });
    }
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, [connected, revision, status.user?.user_id]);

  /** @brief Gửi đúng một yêu cầu bắt đầu, rồi đồng bộ activity bằng state.get. */
  async function startPractice(action: Parameters<typeof window.desktop.startPractice>[0] | { operation_id: string }): Promise<void> {
    const retry = 'operation_id' in action;
    if (!connected || startingPractice.current || (!retry && practicePending) || snapshot?.activity.kind !== 'NONE') {
      return;
    }
    startingPractice.current = true;
    setPracticePending(true);
    setPracticeMessage('');
    try {
      let reply;
      if (retry) {
        reply = await window.desktop.retryPractice(action);
      } else {
        reply = await window.desktop.startPractice(action);
      }
      if (reply.ok && reply.body !== null) {
        setRecentPractice(reply.body.attempt.attempt_id);
        setPracticeOpen(false);
        setExamOpen(true);
        setRevision((value) => value + 1);
      } else if (reply.effect === 'UNKNOWN' || retry) {
        setPracticeOpen(false);
        setRevision((value) => value + 1);
      } else if (reply.error?.code === 'ACTIVE_ACTIVITY') {
        setPracticeOpen(false);
        setRevision((value) => value + 1);
      } else {
        let message = 'Chưa bắt đầu được lượt luyện tập. Hãy kiểm tra cấu hình và thử lại.';
        if (reply.error?.code === 'INSUFFICIENT_QUESTIONS') {
          message = 'Ngân hàng hiện không đủ câu hỏi. Cập nhật số câu khả dụng để thử lại.';
        }
        setPracticeMessage(message);
        setPracticePending(false);
      }
    } catch {
      setPracticeOpen(false);
      setRevision((value) => value + 1);
    } finally {
      startingPractice.current = false;
    }
  }

  const attemptId = snapshot?.activity.attempt_id ?? unconfirmedAttempt ?? recentPractice;
  const accountAttempt = snapshot?.activity.kind === 'PRACTICE' ||
    (snapshot?.activity.kind === 'NONE' && attemptId !== null);
  if (connected && !loading && error === '' && examOpen && attemptId && accountAttempt) {
    return <Exam key={attemptId} attemptId={attemptId} onBack={() => {
      setExamOpen(false);
      setRevision((value) => value + 1);
    }} />;
  }

  /**
   * @brief Chuyển vùng giao diện; không tạo/rời phòng, bắt đầu bài hoặc gọi API nghiệp vụ.
   * @param section Mục giao diện được chọn trên header.
   */
  function showSection(section: 'rooms' | 'practice' | 'history'): void {
    setPracticeOpen(section === 'practice');
    setHistoryOpen(section === 'history');
  }

  const inRoom = snapshot?.activity.kind === 'ROOM';
  let activity = 'Hiện không có hoạt động đang diễn ra.';
  if (snapshot?.activity.kind === 'PRACTICE') {
    activity = `Bạn đang có lượt luyện tập #${snapshot.activity.attempt_id}.`;
  }
  // Header của form luyện tập giữ cùng khóa busy với nút quay lại trong form.
  const navigationBusy = practiceOpen && practicePending;
  const header = <AccountHeader status={status} logoutDisabled={navigationBusy} onLogout={() => setConfirm(true)}
    navigation={
      <nav className="account-navigation" aria-label="Chức năng chính">
        <button aria-current={!practiceOpen && !historyOpen} disabled={navigationBusy}
          onClick={() => showSection('rooms')}>Phòng thi</button>
        <button aria-current={practiceOpen}
          disabled={!(snapshot?.activity.kind === 'NONE' && connected && !loading && !practicePending)}
          onClick={() => showSection('practice')}>Luyện tập cá nhân</button>
        <button aria-current={historyOpen} disabled={navigationBusy || !(connected && snapshot?.activity.kind === 'NONE')}
          onClick={() => showSection('history')}>Lịch sử cá nhân</button>
      </nav>
    } />;
  if (connected && practiceOpen && snapshot?.activity.kind === 'NONE') {
    return <main className="account-page" id="main">{header}
      <PracticeSetup busy={practicePending} message={practiceMessage} onStart={(config: RoomConfig) => startPractice({ config })}
        onBack={() => setPracticeOpen(false)} />
      {confirm && <LogoutDialog onCancel={() => setConfirm(false)} onConfirm={onLogout} />}
    </main>;
  }
  if (connected && historyOpen) {
    return <main className="account-page" id="main">{header}<ResultsHistory onHome={() => setHistoryOpen(false)} />
      {confirm && <LogoutDialog onCancel={() => setConfirm(false)} onConfirm={onLogout} />}
    </main>;
  }
  return <main className="account-page" id="main">
    {header}
    {(!inRoom || loading || error !== '' || practicePending) && <section className="account-summary" aria-label="Hoạt động hiện tại">
      <div className="account-activity">
        {loading && <p role="status">Đang đồng bộ hoạt động từ máy chủ…</p>}
        {error && <div className="notice error" role="alert">{error}</div>}
        {snapshot && !inRoom && <div className="activity" data-kind={snapshot.activity.kind} data-testid="activity"><h2>Hoạt động hiện tại</h2><p>{activity}</p>
          {connected && attemptId && accountAttempt && <button className="primary" onClick={() => setExamOpen(true)}>
            {snapshot.activity.attempt_id === null ? 'Kiểm tra bài đã gửi' : 'Mở bài làm'}
          </button>}
        </div>}
        {practicePending && !practiceOpen && <p role="status">Chưa xác nhận lượt luyện tập mới. Chọn Kiểm tra trạng thái để đối chiếu với máy chủ.</p>}
      </div>
      <div className="account-summary-actions">
        {!practiceOpen && !historyOpen && !loading && connected && (error !== '' || practicePending) &&
          <button className="secondary" onClick={() => setRevision(revision + 1)}>Kiểm tra trạng thái</button>}
        {snapshot?.activity.kind === 'NONE' && connected && !loading && retryPracticeId !== null &&
          <button className="secondary" onClick={() => void startPractice({ operation_id: retryPracticeId })}>
            Xác nhận gửi lại lượt luyện tập
          </button>}
      </div>
    </section>}
    {snapshot && connected && !loading && error === '' && <Rooms userId={snapshot.user.user_id} connected={connected} activity={snapshot.activity} onState={setSnapshot} />}
    {confirm && <LogoutDialog onCancel={() => setConfirm(false)} onConfirm={onLogout} />}
  </main>;
}

/** @brief Điều phối màn tài khoản trên bridge hiện có; React không mở socket hoặc tự lưu phiên. */
function App() {
  const [status, setStatus] = useState<ClientStatus | null>(null);
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [username, setUsername] = useState('');
  const [notice, setNotice] = useNotice();
  const [loggingOut, setLoggingOut] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [confirmLocalLogout, setConfirmLocalLogout] = useState(false);
  const mounted = useRef(false);
  const logoutInFlight = useRef(false);
  useEffect(() => {
    mounted.current = true;
    const api = window.desktop;
    if (!api) {
      return () => {
        mounted.current = false;
      };
    }
    let disposed = false;
    let sequence = 0;
    /** @brief Subscribe trước snapshot; kết quả đọc cũ không ghi đè lượt đọc mới hơn. */
    const refresh = (): void => {
      const version = ++sequence;
      void api.getStatus().then((value) => {
        if (!disposed && version === sequence) {
          setStatus(value);
          if (value.auth === 'AUTHENTICATED') {
            setConfirmLocalLogout(false);
          }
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
      mounted.current = false;
      unsubscribe();
    };
  }, []);

  /** @brief Logout intent làm unmount dữ liệu cá nhân ngay; chỉ ACK thật mới xác nhận thu hồi server. */
  async function logout(): Promise<void> {
    if (logoutInFlight.current) {
      return;
    }
    logoutInFlight.current = true;
    setConfirmLocalLogout(false);
    setLoggingOut(true);
    setUsername('');
    setMode('login');
    setNotice(null);
    let message = 'Đã đăng xuất trên máy này. Chưa xác nhận thu hồi phiên trên máy chủ.';
    let confirmed = false;
    try {
      const reply = await window.desktop.logout();
      if (reply.ok && reply.body?.logged_out === true) {
        message = 'Đã đăng xuất. Máy chủ đã xác nhận thu hồi phiên.';
        confirmed = true;
      }
    } catch {
      message = 'Chưa xác nhận đăng xuất. Hãy đóng ứng dụng để kết thúc phiên cục bộ.';
    } finally {
      if (mounted.current) {
        setNotice({ text: message, autoDismiss: confirmed });
        setLoggingOut(false);
      }
      logoutInFlight.current = false;
    }
  }

  /** @brief Chỉ retry endpoint config đã được main chọn; không cho UI gửi host/path tùy ý. */
  async function connect(): Promise<void> {
    if (connecting) {
      return;
    }
    setConnecting(true);
    try {
      const reply = await window.desktop.connect();
      if (mounted.current && !reply.ok) {
        setNotice({ text: authError(reply) });
      }
    } catch {
      if (mounted.current) {
        setNotice({ text: 'Không kết nối được. Kiểm tra cấu hình hoặc mở lại ứng dụng.' });
      }
    } finally {
      if (mounted.current) {
        setConnecting(false);
      }
    }
  }

  if (loggingOut) {
    return <main className="account-page"><section className="account-card" role="status">Đang đăng xuất…</section></main>;
  }
  if (status?.auth === 'AUTHENTICATED' && status.user !== null) {
    const context = `${status.server_instance_id}:${status.user.user_id}`;
    if (status.user.role === 'ADMIN') {
      return <AdminAccount key={context} status={status} onLogout={() => void logout()} />;
    }
    return <Account key={context} status={status} onLogout={() => void logout()} />;
  }
  let connected = false;
  let canConnect = false;
  if (status?.bridge === 'READY') {
    connected = status.transport === 'CONNECTED' && status.auth !== 'PENDING';
    canConnect = status.transport === 'DISCONNECTED' && !connecting;
  }
  let connectionButton = 'Kết nối lại';
  if (connecting) {
    connectionButton = 'Đang kết nối…';
  }
  const canLogoutLocally = status?.bridge === 'READY' &&
    (status.transport === 'RECONNECTING' || status.auth === 'PENDING' ||
      (status.transport === 'DISCONNECTED' && status.server_instance_id !== null));
  return <div className="auth-page">
    <header className="auth-header"><a className="brand" href="#main">◈ <span>Online Exam</span></a><span>THI TRẮC NGHIỆM · NHÓM 4</span></header>
    <main className="auth-layout" id="main" data-register={mode === 'register'}>
      <section className="auth-art" aria-label="Giới thiệu Online Exam">
        <span className="art-tag">Online Exam · Học tập cùng nhau</span>
        <img src={authArt} alt="" />
        <h2>Thi và luyện tập<br />theo cách của bạn.</h2>
        <p>Tham gia phòng thi cùng lớp hoặc tự luyện tập với ngân hàng câu hỏi trên mạng nội bộ.</p>
      </section>
      <section className="auth-panel" aria-label="Tài khoản"><div className="auth-inner">
        {notice && <div className="notice" role="status">{notice.text}</div>}
        {status?.auth === 'REAUTH_REQUIRED' && <div className="notice" role="status">Phiên cần xác thực lại. Hãy đăng nhập và đồng bộ trạng thái; thao tác chưa xác nhận cần được đối chiếu trước khi gửi lại.</div>}
        <AuthForm key={mode} mode={mode} initialUsername={username} connected={connected}
          onSwitch={() => {
            setNotice(null);
            if (mode === 'login') {
              setMode('register');
            } else {
              setMode('login');
            }
          }}
          onRegistered={(value) => {
            setUsername(value);
            setMode('login');
            setNotice({ text: 'Tài khoản đã được tạo. Hãy đăng nhập để tiếp tục.', autoDismiss: true });
          }} />
        <div className="server-status"><span className="status-dot" data-connected={connected} />
          <p role="status">{connectionText(status)}</p>
          {!connected && <button className="link" disabled={!canConnect} onClick={() => void connect()}>{connectionButton}</button>}
        </div>
        {canLogoutLocally &&
          <button className="secondary" onClick={() => setConfirmLocalLogout(true)}>Đăng xuất trên máy này</button>}
        {confirmLocalLogout && <LogoutDialog onCancel={() => setConfirmLocalLogout(false)} onConfirm={() => void logout()} />}
      </div></section>
    </main>
    <footer>Thực hành lập trình mạng · Nguyễn Minh Quân &amp; Đặng Hoàng Quân</footer>
  </div>;
}

const root = document.getElementById('root');
if (!root) {
  throw new Error('Missing renderer root.');
}
createRoot(root).render(<StrictMode><App /></StrictMode>);
