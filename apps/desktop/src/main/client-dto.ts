import { exactKeys, text, id, nullableId, hexId, integer, enumeration, boolean, invalid } from '../../../business/src/validation/schema.js';
import { localBody } from '../../../business/src/validation/envelope.js';
import { adminQuestionListBody, catalogListBody, DIFFICULTIES } from '../../../business/src/validation/question-reads.js';
import type { User, ClientStatus, Reply, Page } from '../shared/desktop-api.js';

const BANK_READS = ['catalog.list', 'admin.question.list'] as const;
export const COMMANDS = ['local.connect', 'local.status', 'local.shutdown',
  'auth.register', 'auth.login', 'auth.logout', 'answer.save', ...BANK_READS] as const;
export type Command = (typeof COMMANDS)[number];
export const TRANSPORTS = ['DISCONNECTED', 'CONNECTING', 'HANDSHAKING', 'CONNECTED', 'RECONNECTING'] as const;
export const AUTH_STATES = ['UNAUTHENTICATED', 'PENDING', 'AUTHENTICATED', 'REAUTH_REQUIRED'] as const;

/** @brief Nhận hai lệnh đọc của S-013 để kiểm trạng thái phiên và effect. */
export function isBankRead(type: string): boolean {
  return type === 'catalog.list' || type === 'admin.question.list';
}

/** @brief Kiểm body các API đã xuất; consumer thêm schema khi tích hợp chức năng mới. */
export function commandBody(type: Command, value: unknown): Record<string, unknown> {
  if (type.startsWith('local.')) {
    return localBody(type, value);
  }
  if (type === 'auth.logout') {
    return exactKeys(value, []);
  }
  if (type === 'catalog.list') {
    return catalogListBody(value);
  }
  if (type === 'admin.question.list') {
    return adminQuestionListBody(value);
  }
  if (type === 'answer.save') {
    const row = exactKeys(value, ['attempt_id', 'position', 'selected_option', 'expected_revision']);
    return { attempt_id: id(row.attempt_id, 'attempt_id'), position: integer(row.position, 1, 100, 'position'),
      selected_option: enumeration(row.selected_option, ['A', 'B', 'C', 'D'], 'selected_option'),
      expected_revision: integer(row.expected_revision, 0, 2147483647, 'expected_revision') };
  }
  const fields = ['username', 'password'];
  if (type === 'auth.register') {
    fields.push('display_name');
  }
  const row = exactKeys(value, fields);
  const username = text(row.username, 'username', 3, 32);
  if (!/^[a-zA-Z0-9_]+$/.test(username)) {
    invalid('username');
  }
  const body: Record<string, unknown> = { username, password: text(row.password, 'password', 8, 128) };
  if (type === 'auth.register') {
    body.display_name = text(row.display_name, 'display_name', 1, 100, { trim: true });
  }
  return body;
}

/**
 * @brief Lọc trang trước khi trả renderer, giữ cursor của hàng cuối thực trả.
 * @param row Body đã kiểm tập trường.
 * @param project Hàm kiểm và chọn các trường cần cho màn danh sách.
 * @param key Trường ID của hàng dùng làm cursor.
 * @return Trang đã lọc, ném lỗi nếu cursor không hợp lệ.
 */
function listPage<K extends string, T extends Record<K, string>>(
  row: Record<string, unknown>, project: (item: unknown) => T, key: K,
): Page<T> {
  if (!Array.isArray(row.items) || row.items.length > 20) {
    invalid('items');
  }
  const items = row.items.map(project);
  const has_more = boolean(row.has_more, 'has_more');
  const next_after = nullableId(row.next_after, 'next_after');
  if ((has_more && (next_after === null || next_after !== items.at(-1)?.[key])) || (!has_more && next_after !== null)) {
    invalid('next_after');
  }
  return { items, has_more, next_after };
}

/** @brief Chỉ xuất bốn trường User; từ chối token/hash/khóa lạ. */
export function publicUser(value: unknown): User {
  const row = exactKeys(value, ['user_id', 'username', 'display_name', 'role']);
  return { user_id: id(row.user_id, 'user_id'), username: text(row.username, 'username', 3, 32),
    display_name: text(row.display_name, 'display_name', 1, 100), role: enumeration(row.role, ['USER', 'ADMIN'], 'role') };
}

/** @brief Kiểm snapshot C; trạng thái bridge do main thêm. */
export function publicStatus(value: unknown): Omit<ClientStatus, 'bridge'> {
  const row = exactKeys(value, ['transport', 'auth', 'user', 'server_instance_id']);
  let user: User | null = null;
  let instance: string | null = null;
  if (row.user !== null) {
    user = publicUser(row.user);
  }
  if (row.server_instance_id !== null) {
    instance = hexId(row.server_instance_id, 'server_instance_id');
  }
  return { transport: enumeration(row.transport, TRANSPORTS, 'transport'),
    auth: enumeration(row.auth, AUTH_STATES, 'auth'), user, server_instance_id: instance };
}

/** @brief Lọc response đã qua envelope/correlation; không relay message/details tùy ý. */
export function publicReply(row: Record<string, unknown>): Reply {
  const type = enumeration(row.type, COMMANDS, 'type');
  let body: Record<string, unknown> | null = null;
  let error: Reply['error'] = null;
  if (row.ok) {
    switch (row.type) {
      case 'local.connect': {
        const data = exactKeys(row.body, ['connected', 'server_instance_id']);
        if (data.connected !== true) {
          invalid('connected');
        }
        body = { connected: true, server_instance_id: hexId(data.server_instance_id, 'server_instance_id') };
        break;
      }
      case 'local.status':
        body = { ...publicStatus(row.body) };
        break;
      case 'local.shutdown':
      case 'auth.logout': {
        let field = 'stopping';
        if (row.type === 'auth.logout') {
          field = 'logged_out';
        }
        const data = exactKeys(row.body, [field]);
        if (data[field] !== true) {
          invalid(field);
        }
        body = { [field]: true };
        break;
      }
      case 'auth.login':
      case 'auth.register': {
        const data = exactKeys(row.body, ['user']);
        body = { user: publicUser(data.user) };
        break;
      }
      case 'answer.save': {
        const data = exactKeys(row.body, ['attempt_id', 'position', 'selected_option', 'revision', 'saved_at']);
        body = { attempt_id: id(data.attempt_id, 'attempt_id'), position: integer(data.position, 1, 100, 'position'),
          selected_option: enumeration(data.selected_option, ['A', 'B', 'C', 'D'], 'selected_option'),
          revision: integer(data.revision, 1, 2147483647, 'revision'),
          saved_at: integer(data.saved_at, 0, Number.MAX_SAFE_INTEGER, 'saved_at') };
        break;
      }
      case 'catalog.list': {
        const page = exactKeys(row.body, ['items', 'has_more', 'next_after', 'all_available']);
        body = { ...listPage(page, (value) => {
          const item = exactKeys(value, ['topic_id', 'name', 'available']);
          return { topic_id: id(item.topic_id, 'topic_id'), name: text(item.name, 'name', 1, 100) };
        }, 'topic_id') };
        break;
      }
      case 'admin.question.list': {
        const page = exactKeys(row.body, ['items', 'has_more', 'next_after']);
        body = { ...listPage(page, (value) => {
          // S-013 cần nội dung danh sách. Đáp án và các phương án để lại cho API của màn biên tập.
          const item = exactKeys(value, ['question_id', 'topic_id', 'difficulty', 'prompt', 'options',
            'correct_option', 'active', 'version']);
          return { question_id: id(item.question_id, 'question_id'), topic_id: id(item.topic_id, 'topic_id'),
            difficulty: enumeration(item.difficulty, DIFFICULTIES, 'difficulty'),
            prompt: text(item.prompt, 'prompt', 1, 4096, { allowLineTab: true }), active: boolean(item.active, 'active') };
        }, 'question_id') };
        break;
      }
      default:
        invalid('type');
    }
  } else {
    const data = exactKeys(row.error, ['code', 'message', 'retry_after_ms', 'details']);
    const code = text(data.code, 'code', 1, 64);
    enumeration(code, ['UNSUPPORTED_VERSION', 'HANDSHAKE_REQUIRED', 'UNKNOWN_TYPE', 'INVALID_ARGUMENT',
      'AUTH_REQUIRED', 'AUTH_IN_PROGRESS', 'INVALID_CREDENTIALS', 'USERNAME_TAKEN', 'SESSION_INVALID',
      'SESSION_EXPIRED', 'SESSION_REPLACED', 'FORBIDDEN', 'NOT_FOUND', 'REVISION_CONFLICT',
      'OPERATION_CONFLICT', 'DEADLINE_EXCEEDED', 'ATTEMPT_FINALIZED', 'FINALIZATION_PENDING',
      'BUSY', 'RATE_LIMITED', 'RESOURCE_LIMIT', 'DATABASE_ERROR', 'INTERNAL_ERROR', 'OUTCOME_UNKNOWN',
      'LOCAL_NOT_CONNECTED', 'LOCAL_AUTH_REQUIRED', 'LOCAL_TIMEOUT', 'LOCAL_CONNECTION_LOST',
      'LOCAL_BRIDGE_CLOSED', 'LOCAL_BRIDGE_PROTOCOL_ERROR', 'LOCAL_QUEUE_FULL'], 'code');
    const details = exactKeys(data.details, [], ['field', 'position', 'current_revision']);
    const safeDetails: Record<string, unknown> = {};
    if (Object.hasOwn(details, 'field')) {
      safeDetails.field = enumeration(details.field, ['username', 'password', 'display_name', 'body', 'type',
        'attempt_id', 'position', 'selected_option', 'expected_revision', 'host', 'port',
        'topic_id', 'difficulty', 'active', 'after_id', 'limit'], 'field');
    }
    for (const field of ['position', 'current_revision']) {
      if (Object.hasOwn(details, field)) {
        safeDetails[field] = integer(details[field], 0, 2147483647, field);
      }
    }
    let retry: number | null = null;
    if (data.retry_after_ms !== null) {
      retry = integer(data.retry_after_ms, 100, 60000, 'retry_after_ms');
    }
    error = { code, message: 'Yêu cầu chưa hoàn tất. Kiểm tra trạng thái trước khi thử lại.',
      retry_after_ms: retry, details: safeDetails };
  }
  const effect = enumeration(row.effect, ['NONE', 'APPLIED', 'UNKNOWN'], 'effect');
  const replayed = boolean(row.replayed, 'replayed');
  const expectsNone = type.startsWith('local.') || isBankRead(type);
  if ((!row.ok && effect === 'APPLIED') || (replayed && row.type !== 'answer.save') ||
      (row.ok && expectsNone && effect !== 'NONE') || (row.ok && !expectsNone && effect !== 'APPLIED')) {
    invalid('effect');
  }
  let operation: string | null = null;
  if (row.operation_id !== null) {
    operation = hexId(row.operation_id, 'operation_id');
  }
  return { request_id: hexId(row.request_id, 'request_id'), operation_id: operation,
    type, ok: boolean(row.ok, 'ok'), effect, replayed, body, error };
}
