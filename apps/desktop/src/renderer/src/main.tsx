/** @file Điểm vào React, điều phối trạng thái tài khoản và màn hình phòng, bài, ngân hàng, kết quả. */

import { StrictMode, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { ClientStatus, CurrentState, RoomConfig } from '../../shared/desktop-api';
import { AccountShell, AppBrand, type AccountSection } from './account-shell';
import { AuthForm, authError } from './auth-form';
import { Exam } from './exam';
import type { BankDraft } from './bank-editor';
import { QuestionBank } from './question-bank';
import { useCsvImport, type CsvImportController } from './use-csv-import';
import { ResultsHistory } from './results';
import { Icon } from './room-icon';
import { PracticeSetup, Rooms } from './rooms';
import { useNotice } from './use-notice';
import campus from './assets/auth-campus.svg';
import './styles.css';
import './auth.css';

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
function LogoutDialog({ onCancel, onConfirm, discard = false, description = 'Bài đã lưu vẫn được giữ trên máy chủ. Đăng xuất không tự nộp bài hoặc rời phòng.' }: {
  onCancel: () => void; onConfirm: () => void; discard?: boolean; description?: string;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
    return () => {
      dialog.current?.close();
    };
  }, []);
  return <dialog className="logout-dialog" ref={dialog} onCancel={onCancel} aria-labelledby="logout-title" aria-describedby="logout-description">
    <h2 id="logout-title">Đăng xuất?</h2>
    <p id="logout-description">{description}</p>
    <div className="dialog-actions">
      <button className="secondary" autoFocus onClick={onCancel}>Ở lại</button>
      <button className={discard ? 'primary danger' : 'primary'} onClick={onConfirm}>
        {discard ? 'Bỏ nháp và đăng xuất' : 'Xác nhận đăng xuất'}
      </button>
    </div>
  </dialog>;
}

/**
 * @brief Nêu rõ nháp và tiến độ CSV cục bộ bị bỏ khi người dùng kết thúc phiên.
 * @param draft Bản nháp trong RAM của cùng phiên quản trị, không gửi lên máy chủ.
 * @param csv Trạng thái nhập và đối soát do controller hiện có sở hữu.
 * @return Cảnh báo tương ứng; undefined để dùng thông báo đăng xuất mặc định.
 */
function exitWarning(draft: BankDraft | null, csv: CsvImportController): string | undefined {
  if (draft) {
    return 'Bản nháp ' + (draft.editor.kind === 'topic' ? 'chủ đề' : 'câu hỏi') +
      ' chưa lưu sẽ bị mất khi đăng xuất. Chọn Ở lại để tiếp tục soạn.';
  }
  const batch = csv.state;
  if (batch?.phase === 'unknown' || batch?.phase === 'paused' || batch?.phase === 'running') {
    const uncertain = Number(batch.phase !== 'paused' && batch.next < batch.rows.length);
    return 'Đã lưu ' + batch.next + ' câu, ' + uncertain + ' câu chưa xác nhận, ' +
      (batch.rows.length - batch.next - uncertain) + ' câu chưa gửi. Đăng xuất sẽ bỏ tiến độ trên máy. Kiểm tra ngân hàng trước khi nhập lại.';
  }
  return undefined;
}

/**
 * @brief ADMIN dùng sidebar chung, chỉ gắn ngân hàng; recovery vẫn do bridge quản lý.
 * @param props Phiên đã xác thực và callback logout hiện có.
 * @returns Workspace ngân hàng hoặc trạng thái kết nối theo phiên ADMIN.
 */
function AdminAccount({ status, onLogout, csvImport, draft }: { draft: { current: BankDraft | null }; status: ClientStatus; onLogout(): void; csvImport: CsvImportController }) {
  const [confirm, setConfirm] = useState(false);
  const connected = status.transport === 'CONNECTED';
  return <AccountShell user={status.user} connected={connected} connection={connectionText(status)} active="bank"
    disabled={{ rooms: true, practice: true, history: true, bank: true }} logoutDisabled={false}
    onSelect={() => {}} onLogout={() => setConfirm(true)}>
    {connected && <QuestionBank draft={draft} api={window.desktop} csvImport={csvImport} />}
    {!connected && <section className="session-state" role="status">
      <Icon name="offline"/><h1>Kết nối máy chủ bị gián đoạn</h1>
      <p>{connectionText(status)}</p>
    </section>}
    {confirm && <LogoutDialog discard={Boolean(draft.current)} onCancel={() => setConfirm(false)} onConfirm={onLogout}
      description={exitWarning(draft.current, csvImport) ?? 'Bạn có thể đăng nhập lại để tiếp tục quản lý ngân hàng câu hỏi.'} />}
  </AccountShell>;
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
        // Bước 1: Đọc trạng thái server giữa hai lần đọc sổ pending trong main.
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
        // Bước 2: Đối soát lượt bắt đầu luyện tập chưa rõ kết quả trước khi cho thử lại.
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
        // Bước 3: Cập nhật UI theo snapshot cùng người dùng và sổ thao tác vừa kiểm.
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
  /**
   * @brief Chuyển vùng giao diện; không tạo/rời phòng, bắt đầu bài hoặc gọi API nghiệp vụ.
   * @param section Mục giao diện được chọn trên sidebar.
   */
  function showSection(section: AccountSection): void {
    setPracticeOpen(section === 'practice');
    setHistoryOpen(section === 'history');
    if (examOpen) {
      setExamOpen(false);
      setRevision((value) => value + 1);
    }
    window.scrollTo(0, 0);
  }

  const practicing = snapshot?.activity.kind === 'PRACTICE';
  const showPracticeActivity = connected && attemptId !== null && accountAttempt;
  // Sidebar giữ cùng khóa busy với nút quay lại trong form luyện tập.
  const navigationBusy = practiceOpen && practicePending;
  const canLeaveForPersonal = connected && snapshot?.activity.kind === 'NONE';
  let section: AccountSection = 'rooms';
  const accountSummary = (loading || error !== '' || practicePending || showPracticeActivity) &&
    <section className="account-summary" aria-label="Hoạt động hiện tại">
      <div className="account-activity">
        {loading && <p role="status">Đang đồng bộ hoạt động từ máy chủ…</p>}
        {error && <div className="notice error" role="alert">{error}</div>}
        {showPracticeActivity && <div className="activity practice-activity" data-kind={snapshot?.activity.kind} data-testid="activity">
          <span className="activity-icon"><Icon name={practicing ? 'pencil' : 'file'} /></span>
          <div className="activity-text">
            <strong>{practicing ? `Bạn đang có lượt luyện tập #${attemptId}` : 'Bài làm gần đây'}</strong>
            <span>{practicing ? 'Tiếp tục lượt đang làm.' : 'Xem trạng thái nộp bài và kết quả.'}</span>
          </div>
          <button className="btn primary" onClick={() => setExamOpen(true)}>
            {practicing ? 'Mở bài làm' : 'Kiểm tra bài đã gửi'}
          </button>
        </div>}
        {practicePending && !practiceOpen && <p role="status">Chưa xác nhận lượt luyện tập mới. Chọn Kiểm tra trạng thái để đối chiếu với máy chủ.</p>}
      </div>
      <div className="account-summary-actions">
        {!practiceOpen && !historyOpen && !loading && connected && (error !== '' || practicePending) &&
          <button className="btn detail secondary" onClick={() => setRevision(revision + 1)}>Kiểm tra trạng thái</button>}
        {snapshot?.activity.kind === 'NONE' && connected && !loading && retryPracticeId !== null &&
          <button className="btn detail secondary" onClick={() => void startPractice({ operation_id: retryPracticeId })}>
            Xác nhận gửi lại lượt luyện tập
          </button>}
      </div>
    </section>;
  let content = accountSummary || null;
  if (snapshot && connected && !loading && error === '') {
    content = <Rooms userId={snapshot.user.user_id} connected={connected} activity={snapshot.activity}
      onState={setSnapshot} accountSummary={accountSummary} />;
  }
  if (connected && !loading && error === '' && examOpen && attemptId && accountAttempt) {
    section = 'practice';
    content = <Exam key={attemptId} attemptId={attemptId} onBack={() => showSection('rooms')} />;
  } else if (practiceOpen && canLeaveForPersonal) {
    section = 'practice';
    content = <PracticeSetup busy={practicePending} message={practiceMessage} onStart={(config: RoomConfig) => startPractice({ config })}
      onBack={() => showSection('rooms')} />;
  } else if (connected && historyOpen) {
    section = 'history';
    content = <ResultsHistory onHome={() => showSection('rooms')} />;
  }
  return <AccountShell user={status.user} connected={connected} connection={connectionText(status)} active={section}
    disabled={{ rooms: navigationBusy, practice: !canLeaveForPersonal || loading || practicePending,
      history: navigationBusy || !canLeaveForPersonal, bank: !connected || navigationBusy }}
    logoutDisabled={navigationBusy} onSelect={showSection} onLogout={() => setConfirm(true)}>
    {content}
    {!connected && <section className="session-state" role="status">
      <Icon name="offline"/><h1>Kết nối máy chủ bị gián đoạn</h1>
      <p>{connectionText(status)}</p>
    </section>}
    {confirm && <LogoutDialog onCancel={() => setConfirm(false)} onConfirm={onLogout} />}
  </AccountShell>;
}

/** @brief Điều phối màn tài khoản trên bridge hiện có; React không mở socket hoặc tự lưu phiên. */
function App() {
  const [status, setStatus] = useState<ClientStatus | null>(null);
  const csvImport = useCsvImport(window.desktop, status);
  const draft = useRef<BankDraft | null>(null);
  const draftOwner = useRef<string | null>(null);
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
          // Chỉ nối lại bản nháp trong cùng phiên quản trị. Không lưu xuống đĩa.
          if (value.auth === 'AUTHENTICATED' || value.auth === 'REAUTH_REQUIRED' || value.bridge === 'CLOSED') {
            let owner: string | null = null;
            if (value.auth === 'AUTHENTICATED' && value.user?.role === 'ADMIN') {
              owner = value.server_instance_id + ':' + value.user.user_id;
            }
            if (owner === null || owner !== draftOwner.current) {
              draft.current = null;
            }
            draftOwner.current = owner;
          }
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
    draft.current = null;
    draftOwner.current = null;
    csvImport.reset();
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
    return <main className="session-exit"><AppBrand/><section className="session-state" role="status">
      <Icon name="exit"/><h1>Đang đăng xuất…</h1>
      <p>Đang chờ xác nhận từ máy chủ.</p>
    </section></main>;
  }
  if (status?.auth === 'AUTHENTICATED' && status.user !== null) {
    const context = `${status.server_instance_id}:${status.user.user_id}`;
    if (status.user.role === 'ADMIN') {
      return <AdminAccount draft={draft} key={context} csvImport={csvImport} status={status} onLogout={() => void logout()} />;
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
  const brand = <div className="brand"><svg aria-hidden="true" width="33" height="33" viewBox="0 0 36 36"><path fill="var(--action)" d="M9 3h27l-6 8H3zM8 14h22l-6 8H2zM7 25h23l-6 8H1z"/></svg><strong>Examdesk</strong></div>;
  return <div id="access16">
    <main id="main">
      <aside className="auth-art">
        {brand}
        <div className="intro"><h2>Thi cùng lớp.<br/><span>Luyện tập mỗi ngày.</span></h2></div>
        <img className="campus" src={campus} alt="" />
      </aside>
      <section aria-label="Tài khoản">
        <div className="top">{brand}</div>
        <div id="content">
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
        </div>
        <div className={connected ? 'status server-status' : 'status server-status off'}><i aria-hidden="true"/>
          <p role="status">{connectionText(status)}</p>
          {!connected && <button className="link" disabled={!canConnect} onClick={() => void connect()}>{connectionButton}</button>}
        </div>
        {canLogoutLocally &&
          <button className="secondary" onClick={() => setConfirmLocalLogout(true)}>Đăng xuất trên máy này</button>}
        {confirmLocalLogout && <LogoutDialog discard={Boolean(draft.current)} description={exitWarning(draft.current, csvImport)} onCancel={() => setConfirmLocalLogout(false)} onConfirm={() => void logout()} />}
      </section>
    </main>
  </div>;
}

const root = document.getElementById('root');
if (!root) {
  throw new Error('Missing renderer root.');
}
createRoot(root).render(<StrictMode><App /></StrictMode>);
