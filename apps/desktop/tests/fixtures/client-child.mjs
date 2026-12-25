// Child fixture IPC; không thay bằng chứng binary C hoặc auth server thật.
import { randomBytes } from 'node:crypto';
const mode = process.argv[2];
let bytes = Buffer.alloc(0);
let sequence = 0;
let user = null;
let oldSave;
let oldStatus;
let oldLogin;
let oldState;
let oldRoom;
let lostRoomOperation;
let oldRoomView;
let submitted;
let savedTopic;
let stateReads = 0;
const heldSaves = [];
let connected = false;
let instance = 'a'.repeat(32);
let reconnecting = false;
let lostOperation = null;
let retryDenied = false;
const userA = { user_id: '9223372036854775807', username: 'student_a', display_name: 'Minh Quân', role: 'USER' };
const userB = { ...userA, user_id: '2', username: 'student_b' };
const encode = (value) => {
  const body = Buffer.from(JSON.stringify(value));
  const frame = Buffer.alloc(4 + body.length);
  frame.writeUInt32BE(body.length);
  body.copy(frame, 4);
  return frame;
};
const send = (value) => process.stdout.write(encode(value));
const event = (type, body) => send({ v: 1, kind: 'event', type, event_seq: String(++sequence), body });
const reply = (r, body, effect = 'NONE') => send({ v: 1, kind: 'response', request_id: r.request_id,
  type: r.type, operation_id: r.operation_id, ok: true, effect, replayed: false, body, error: null });
const changeUser = (next) => {
  user = next;
  let auth = 'UNAUTHENTICATED';
  let reason = 'LOGOUT';
  if (user !== null) {
    auth = 'AUTHENTICATED';
    reason = 'LOGIN';
  }
  event('local.auth_changed', { auth, reason, user });
};
const saveBody = (r) => ({ attempt_id: r.body.attempt_id, position: r.body.position,
  selected_option: r.body.selected_option, revision: r.body.expected_revision + 1, saved_at: 1 });

if (mode === 'hang-shutdown') {
  process.on('SIGTERM', () => {});
}
if (mode === 'no-ready') {
  setInterval(() => {}, 1000);
} else {
  let version = 1;
  if (mode === 'bad-ready') {
    version = 2;
  }
  if (mode === 'malformed') {
    // Một write < PIPE_BUF để lỗi có sẵn sau ready, trước lượt flush của main.
    process.stdout.write(Buffer.concat([encode({ v: 1, kind: 'event', type: 'local.ready', event_seq: String(++sequence),
      body: { client_version: '0.1.0', protocol_version: version } }), Buffer.from('password should never be relayed\n')]));
  } else {
    event('local.ready', { client_version: '0.1.0', protocol_version: version });
  }
}

process.stdin.on('data', (chunk) => {
  bytes = Buffer.concat([bytes, chunk]);
  while (bytes.length >= 4 && bytes.length >= bytes.readUInt32BE() + 4) {
    const end = bytes.readUInt32BE() + 4;
    const r = JSON.parse(bytes.subarray(4, end));
    bytes = bytes.subarray(end);
    switch (r.type) {
      case 'local.connect':
        connected = true;
        reply(r, { connected: true, server_instance_id: instance });
        break;
      case 'local.status': {
        let auth = 'UNAUTHENTICATED';
        let transport = 'DISCONNECTED';
        if (user !== null) {
          auth = 'AUTHENTICATED';
        }
        if (connected) {
          transport = 'CONNECTED';
        } else if (reconnecting) {
          transport = 'RECONNECTING';
        }
        if (instance !== 'a'.repeat(32) && user === null) {
          auth = 'REAUTH_REQUIRED';
        }
        const snapshot = { transport, auth, user, server_instance_id: instance };
        if (mode === 'logout-race' && user !== null) {
          oldStatus = { request: r, body: snapshot };
        } else {
          reply(r, snapshot);
        }
        break;
      }
      case 'auth.login':
        if (mode === 'login-logout-race') {
          oldLogin = r;
        } else {
          if (mode === 'state-once-error') {
            setTimeout(() => {
              reply(r, { user: userA }, 'APPLIED');
              changeUser(userA);
            }, 150);
          } else {
            let nextUser = userA;
            if (mode === 'recovery-logout' && r.body.username === 'student_b') {
              nextUser = userB;
            }
            if (mode === 'bank-lost-ack') {
              nextUser = { ...userA, role: 'ADMIN' };
            }
            reply(r, { user: nextUser }, 'APPLIED');
            changeUser(nextUser);
          }
        }
        break;
      case 'auth.register':
        reply(r, { user: userA }, 'APPLIED');
        break;
      case 'state.get': {
        stateReads++;
        if (mode === 'state-once-error' && stateReads === 1) {
          send({ v: 1, kind: 'response', request_id: r.request_id, operation_id: null, type: r.type,
            ok: false, effect: 'NONE', replayed: false, body: null, error: { code: 'BUSY', message: 'busy', details: {}, retry_after_ms: null } });
          break;
        }
        let activity = { kind: 'NONE', room_id: null, attempt_id: null };
        if (mode === 'state-once-error') {
          activity = { kind: 'ROOM', room_id: '9223372036854775807', attempt_id: null };
        }
        const state = { user, activity, server_time_ms: 10 };
        if (mode === 'hold-state' || (mode === 'state-pending-race' && stateReads === 1) ||
            (mode === 'instance-recovery' && lostOperation === null)) {
          oldState = { request: r, body: state };
        } else {
          reply(r, state);
        }
        break;
      }
      case 'catalog.list':
        reply(r, { items: [], next_after: null, has_more: false, all_available: { easy: 0, medium: 0, hard: 0 } });
        break;
      case 'room.list':
        reply(r, { items: [], next_after: null, has_more: false });
        break;
      case 'room.get':
        if (mode === 'hold-room-view') {
          oldRoomView = r;
          break;
        }
        reply(r, { room: { room_id: r.body.room_id, name: 'Phòng thử', owner: userA, state: 'WAITING',
          member_count: 1, capacity: 50, config: { topic_id: null, easy_count: 1, medium_count: 0, hard_count: 0, duration_seconds: 60 },
          config_version: 1, created_at: 0, waiting_expires_at: 1800000, cancelled_at: null, cancel_reason: null,
          started_at: null, deadline_at: null, ended_at: null },
          members: [{ user: userA, is_owner: true, connected: true }], my_attempt_id: null, server_time_ms: 10,
          remaining_ms: null, waiting_remaining_ms: 1799990, accepts_members: true });
        break;
      case 'room.create':
      case 'room.end':
        if (mode === 'hold-room-write') {
          oldRoom = r;
          break;
        }
        if (mode === 'unknown-room-write' || mode.startsWith('room-receipt-')) {
          lostRoomOperation = r;
          send({ v: 1, kind: 'response', request_id: r.request_id, operation_id: r.operation_id,
            type: r.type, ok: false, effect: 'UNKNOWN', replayed: false, body: null,
            error: { code: 'LOCAL_CONNECTION_LOST', message: 'ignored', details: {}, retry_after_ms: null } });
          break;
        }
        if (r.type === 'room.end') {
          reply(r, { room_id: r.body.room_id, state: 'ENDED', ended_at: 10 }, 'APPLIED');
        } else {
          reply(r, { room_id: '1', config_version: 1 }, 'APPLIED');
        }
        break;
      case 'answer.save':
        if (['recovery', 'instance-recovery', 'status-instance-recovery', 'recovery-logout'].includes(mode)) {
          lostOperation = r;
          send({ v: 1, kind: 'response', request_id: r.request_id, operation_id: r.operation_id,
            type: r.type, ok: false, effect: 'UNKNOWN', replayed: false, body: null,
            error: { code: 'LOCAL_CONNECTION_LOST', message: 'ignored', details: {}, retry_after_ms: null } });
          connected = false;
          user = null;
          event('local.connection_changed', { transport: 'DISCONNECTED', reason: 'NETWORK_ERROR' });
          reconnecting = true;
          event('local.connection_changed', { transport: 'RECONNECTING', reason: 'RETRY' });
          if (mode !== 'recovery-logout') {
            setTimeout(() => {
              reconnecting = false;
              if (mode !== 'recovery') {
                instance = 'd'.repeat(32);
              }
              connected = true;
              if (mode === 'instance-recovery') {
                event('local.connection_changed', { transport: 'CONNECTED', reason: 'SERVER_CHANGED' });
                event('local.auth_changed', { auth: 'REAUTH_REQUIRED', user: null, reason: 'SERVER_CHANGED' });
              }
              event('local.connection_changed', { transport: 'CONNECTED', reason: 'CONNECTED' });
              if (mode === 'recovery') {
                user = userA;
                event('local.auth_changed', { auth: 'AUTHENTICATED', user, reason: 'RESUME' });
              }
              if (oldState) {
                reply(oldState.request, oldState.body);
                oldState = null;
              }
            }, 100);
          }
        } else if (mode === 'submit-lost-ack') {
          setTimeout(() => reply(r, saveBody(r), 'APPLIED'), 25);
        } else if (mode === 'shutdown-burst') {
          heldSaves.push(r);
        } else if (mode === 'hold' || mode === 'switch-user' || mode === 'close-input-first') {
          oldSave = r;
        } else if (mode === 'die') {
          process.exit(1);
        } else if (mode === 'retry-auth-required' && lostOperation !== null) {
          if (r.operation_id !== lostOperation.operation_id || JSON.stringify(r.body) !== JSON.stringify(lostOperation.body)) {
            throw new Error('Retry changed the original operation');
          }
          if (retryDenied) {
            reply(r, saveBody(r), 'APPLIED');
          } else {
            retryDenied = true;
            send({ v: 1, kind: 'response', request_id: r.request_id, operation_id: r.operation_id,
              type: r.type, ok: false, effect: 'NONE', replayed: false, body: null,
              error: { code: 'AUTH_REQUIRED', message: 'ignored', details: {}, retry_after_ms: null } });
          }
        } else if (mode === 'unknown' || mode === 'retry-auth-required') {
          lostOperation = r;
          send({ v: 1, kind: 'response', request_id: r.request_id, operation_id: r.operation_id,
            type: r.type, ok: false, effect: 'UNKNOWN', replayed: false, body: null,
            error: { code: 'LOCAL_CONNECTION_LOST', message: 'raw-secret', details: {}, retry_after_ms: null } });
        } else if (mode === 'bad-correlation') {
          reply({ ...r, operation_id: randomBytes(16).toString('hex') }, saveBody(r), 'APPLIED');
        } else if (mode === 'token') {
          reply(r, { ...saveBody(r), resume_token: 'secret' }, 'APPLIED');
        } else {
          reply(r, saveBody(r), 'APPLIED');
          if (mode === 'state-pending-race' && oldState) {
            reply(oldState.request, oldState.body);
            oldState = null;
          }
        }
        break;
      case 'attempt.submit':
        submitted = r;
        send({ v: 1, kind: 'response', request_id: r.request_id, operation_id: r.operation_id,
          type: r.type, ok: false, effect: 'UNKNOWN', replayed: false, body: null,
          error: { code: 'LOCAL_TIMEOUT', message: 'timeout', details: {}, retry_after_ms: null } });
        break;
      case 'admin.topic.update':
        savedTopic = r;
        send({ v: 1, kind: 'response', request_id: r.request_id, operation_id: r.operation_id, type: r.type,
          ok: false, effect: 'UNKNOWN', replayed: false, body: null,
          error: { code: 'LOCAL_CONNECTION_LOST', message: 'ignored', details: {}, retry_after_ms: null } });
        break;
      case 'operation.get':
        if (r.body.operation_id === lostRoomOperation?.operation_id) {
          if (mode === 'room-receipt-missing') {
            reply(r, { found: false, receipt: null });
            break;
          }
          let roomId = lostRoomOperation.body.room_id ?? '1';
          if (mode === 'room-receipt-wrong-room') {
            roomId = '2';
          }
          let type = lostRoomOperation.type;
          let body = { room_id: roomId, state: 'ENDED', ended_at: 10 };
          if (type === 'room.create' || mode === 'room-receipt-wrong-type') {
            if (mode === 'room-receipt-wrong-type') {
              type = 'room.configure';
            }
            body = { room_id: roomId, config_version: 1 };
          }
          const receipt = { found: true, receipt: { type, body } };
          if (mode === 'room-receipt-hold') {
            oldState = { request: r, body: receipt };
          } else {
            reply(r, receipt);
          }
        } else if (r.body.operation_id === savedTopic?.operation_id) {
          reply(r, { found: true, receipt: { type: savedTopic.type,
            body: { topic_id: savedTopic.body.topic_id, version: savedTopic.body.expected_version + 1 } } });
        } else if (r.body.operation_id === submitted?.operation_id) {
          reply(r, { found: true, receipt: { type: 'attempt.submit',
            body: { attempt_id: submitted.body.attempt_id, state: 'FINALIZED', finalized_at: 1,
              finalize_reason: 'EARLY_SUBMIT' } } });
        } else {
          reply(r, { found: false, receipt: null });
        }
        break;
      case 'auth.logout':
        if (mode === 'recovery-logout') {
          // RESUME đã queue trước logout không được mở lại user khi main đang chờ kết thúc logout.
          event('local.auth_changed', { auth: 'AUTHENTICATED', user: userA, reason: 'RESUME' });
          setTimeout(() => {
            connected = false;
            reconnecting = false;
            send({ v: 1, kind: 'response', request_id: r.request_id, operation_id: null,
              type: r.type, ok: false, effect: 'NONE', replayed: false, body: null,
              error: { code: 'LOCAL_NOT_CONNECTED', message: 'offline', details: {}, retry_after_ms: null } });
            changeUser(null);
          }, 30);
          break;
        }
        if (mode === 'state-once-error') {
          send({ v: 1, kind: 'response', request_id: r.request_id, operation_id: null, type: r.type,
            ok: false, effect: 'UNKNOWN', replayed: false, body: null,
            error: { code: 'LOCAL_TIMEOUT', message: 'timeout', details: {}, retry_after_ms: null } });
          changeUser(null);
          break;
        }
        if (mode === 'logout-race' || mode === 'login-logout-race') {
          if (mode === 'logout-race') {
            reply(oldStatus.request, oldStatus.body);
          } else {
            reply(oldLogin, { user: userA }, 'APPLIED');
          }
          // LOGIN đã xếp ở stdout trước lúc C nhận logout; main không được mở lại quyền lưu.
          changeUser(userA);
          setTimeout(() => {
            reply(r, { logged_out: true }, 'APPLIED');
            changeUser(null);
          }, 30);
          break;
        }
        reply(r, { logged_out: true }, 'APPLIED');
        changeUser(null);
        if (oldRoomView) {
          reply(oldRoomView, { room: { room_id: '1', name: 'Old room', owner: userA, state: 'WAITING', member_count: 1,
            capacity: 50, config: { topic_id: null, easy_count: 1, medium_count: 0, hard_count: 0, duration_seconds: 60 },
            config_version: 1, created_at: 0, waiting_expires_at: 1800000, cancelled_at: null, cancel_reason: null,
            started_at: null, deadline_at: null, ended_at: null }, members: [{ user: userA, is_owner: true, connected: true }],
            my_attempt_id: null, server_time_ms: 10, remaining_ms: null, waiting_remaining_ms: 1799990, accepts_members: true });
          oldRoomView = null;
        }
        if (oldRoom) {
          reply(oldRoom, { room_id: '1', config_version: 1 }, 'APPLIED');
          oldRoom = null;
        }
        if (oldState) {
          reply(oldState.request, oldState.body);
          oldState = null;
        }
        if (mode === 'switch-user') {
          changeUser(userB);
          reply(oldSave, saveBody(oldSave), 'APPLIED');
        }
        break;
      case 'local.shutdown':
        if (mode === 'shutdown-burst') {
          for (const saved of heldSaves) {
            reply(saved, saveBody(saved), 'APPLIED');
          }
          reply(r, { stopping: true });
          process.stdout.end(() => process.exit(0));
        } else if (mode === 'close-input-first') {
          process.stdin.destroy();
          setTimeout(() => {
            reply(oldSave, saveBody(oldSave), 'APPLIED');
            reply(r, { stopping: true });
            process.stdout.end(() => process.exit(0));
          }, 50);
        } else if (mode !== 'hang-shutdown') {
          reply(r, { stopping: true });
          process.stdout.end(() => process.exit(0));
        }
        break;
    }
  }
});
process.stdin.on('end', () => {
  if (mode !== 'hang-shutdown') {
    process.stdout.end(() => process.exit(0));
  }
});
