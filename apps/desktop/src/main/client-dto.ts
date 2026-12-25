/** @file Kiểm và chiếu request/response thành DTO công khai ở ranh giới main. */

import { attemptPageBody, idPageBody } from '../../../business/src/validation/paging.js';
import { parseRoomConfig } from '../../../business/src/validation/room-config.js';
import { ROOM_READS, ROOM_WRITES, roomCommand, roomReply, publicAvailable, pageRows } from './room-dto.js';
import { exactKeys, text, id, nullableId, hexId, integer, enumeration, boolean, invalid } from '../../../business/src/validation/schema.js';
import { localBody } from '../../../business/src/validation/envelope.js';
import { adminQuestionListBody } from '../../../business/src/validation/question-reads.js';
import { adminTopicListBody, BANK_WRITES, MAX_VERSION, OPTIONS, parseQuestionWrite, parseTopicWrite, questionDraft } from '../../../business/src/validation/admin-bank.js';
import type { User, ClientStatus, PublishedResult, Reply, ResultItem } from '../shared/desktop-api.js';

export const COMMANDS = ['local.connect', 'local.status', 'local.shutdown',
  'auth.register', 'auth.login', 'auth.logout', 'state.get', 'answer.save', 'attempt.get', 'attempt.items',
  'attempt.submit', 'practice.start', 'operation.get', 'result.get', 'result.items', 'history.list', 'room.results', 'admin.question.list', 'admin.topic.list', ...BANK_WRITES, ...ROOM_READS, ...ROOM_WRITES] as const;
export type Command = (typeof COMMANDS)[number];
export const ACCOUNT_READS: readonly string[] = [
  'state.get', 'attempt.get', 'attempt.items', 'operation.get', 'result.get', 'result.items', 'history.list', 'room.results', 'admin.question.list', 'admin.topic.list', ...ROOM_READS,
];
export const TRANSPORTS = ['DISCONNECTED', 'CONNECTING', 'HANDSHAKING', 'CONNECTED', 'RECONNECTING'] as const;
export const AUTH_STATES = ['UNAUTHENTICATED', 'PENDING', 'AUTHENTICATED', 'REAUTH_REQUIRED'] as const;

/** @brief Kiểm body các API đã xuất; consumer thêm schema khi tích hợp chức năng mới. */
export function commandBody(type: Command, value: unknown): Record<string, unknown> {
  if (type === 'admin.question.list') {
    return adminQuestionListBody(value);
  }
  if (type === 'admin.topic.list') {
    return adminTopicListBody(value);
  }
  if (type === 'admin.topic.create' || type === 'admin.topic.update') {
    const { name, change } = parseTopicWrite(value, type === 'admin.topic.update');
    return { name, ...change };
  }
  if (type === 'admin.question.create' || type === 'admin.question.update') {
    const { draft, change } = parseQuestionWrite(value, type === 'admin.question.update');
    return { ...draft, ...change };
  }
  if ([...ROOM_READS, ...ROOM_WRITES].includes(type as (typeof ROOM_READS)[number])) {
    return roomCommand(type, value);
  }
  if (type.startsWith('local.')) {
    return localBody(type, value);
  }
  if (type === 'auth.logout' || type === 'state.get') {
    return exactKeys(value, []);
  }
  if (type === 'answer.save') {
    const row = exactKeys(value, ['attempt_id', 'position', 'selected_option', 'expected_revision']);
    return { attempt_id: id(row.attempt_id, 'attempt_id'), position: integer(row.position, 1, 100, 'position'),
      selected_option: enumeration(row.selected_option, ['A', 'B', 'C', 'D'], 'selected_option'),
      expected_revision: integer(row.expected_revision, 0, 2147483647, 'expected_revision') };
  }
  if (type === 'attempt.get' || type === 'attempt.submit' || type === 'result.get') {
    const row = exactKeys(value, ['attempt_id']);
    return { attempt_id: id(row.attempt_id, 'attempt_id') };
  }
  if (type === 'room.results') {
    const row = exactKeys(value, ['room_id']);
    return { room_id: id(row.room_id, 'room_id') };
  }
  if (type === 'practice.start') {
    return { config: parseRoomConfig(exactKeys(value, ['config']).config) };
  }
  if (type === 'operation.get') {
    const row = exactKeys(value, ['operation_id']);
    return { operation_id: hexId(row.operation_id, 'operation_id') };
  }
  if (type === 'attempt.items' || type === 'result.items') {
    return attemptPageBody(value);
  }
  if (type === 'history.list') {
    return idPageBody(value);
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

/** @brief Giữ revision và lựa chọn đã commit từ snapshot hoặc ACK. */
function savedAnswer(row: Record<string, unknown>) {
  return { position: integer(row.position, 1, 100, 'position'),
    selected_option: enumeration(row.selected_option, ['A', 'B', 'C', 'D'] as const, 'selected_option'),
    revision: integer(row.revision, 1, 2147483647, 'revision'),
    saved_at: integer(row.saved_at, 0, Number.MAX_SAFE_INTEGER, 'saved_at') };
}

const FINALIZE_REASONS = ['EARLY_SUBMIT', 'TIME_EXPIRED', 'HOST_END'] as const;

/**
 * @brief Giữ chỉ các trường kết quả đã công bố trong contract.
 * @param value Kết quả chính chủ hoặc một mục trong bảng điểm phòng.
 * @returns Điểm public, không chứa đề, lựa chọn hoặc đáp án mẫu.
 */
function publishedResult(value: unknown): PublishedResult {
  const row = exactKeys(value, ['attempt_id', 'kind', 'room_id', 'finalized_at', 'finalize_reason', 'score']);
  const score = exactKeys(row.score, ['correct_count', 'total_count', 'score_text']);
  const total = integer(score.total_count, 1, 100, 'total_count');
  const scoreText = text(score.score_text, 'score_text', 4, 5);
  if (!/^(?:[0-9]\.[0-9]{2}|10\.00)$/.test(scoreText)) {
    invalid('score_text');
  }
  return { attempt_id: id(row.attempt_id, 'attempt_id'), room_id: nullableId(row.room_id, 'room_id'),
    kind: enumeration(row.kind, ['EXAM', 'PRACTICE'], 'kind'),
    finalized_at: integer(row.finalized_at, 0, Number.MAX_SAFE_INTEGER, 'finalized_at'),
    finalize_reason: enumeration(row.finalize_reason, FINALIZE_REASONS, 'finalize_reason'),
    score: { correct_count: integer(score.correct_count, 0, total, 'correct_count'), total_count: total, score_text: scoreText } };
}

/** @brief Chỉ đưa trạng thái chốt về UI, kể cả khi đọc lại receipt. */
function submittedAttempt(value: unknown) {
  const row = exactKeys(value, ['attempt_id', 'state', 'finalized_at', 'finalize_reason']);
  return { attempt_id: id(row.attempt_id, 'attempt_id'), state: enumeration(row.state, ['FINALIZED'] as const, 'state'),
    finalized_at: integer(row.finalized_at, 0, Number.MAX_SAFE_INTEGER, 'finalized_at'),
    finalize_reason: enumeration(row.finalize_reason, FINALIZE_REASONS, 'finalize_reason') };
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

/**
 * @brief Giới hạn ACK và receipt quản trị vào ID và version đã commit.
 * @param type Tên mutation.
 * @param value Body ACK hoặc receipt.
 * @returns ID tài nguyên đúng loại và version mới.
 */
function savedBankEntry(type: string, value: unknown) {
  let field = 'question_id';
  if (type.startsWith('admin.topic.')) {
    field = 'topic_id';
  }
  const row = exactKeys(value, [field, 'version']);
  return { [field]: id(row[field], field), version: integer(row.version, 1, MAX_VERSION, 'version') };
}

/** @brief Kiểm metadata công khai của bài từ attempt.get và practice.start. */
function attemptMeta(value: unknown) {
  const meta = exactKeys(value, ['attempt_id', 'room_id', 'total_count', 'writable', 'remaining_ms',
    'kind', 'state', 'started_at', 'deadline_at', 'finalized_at', 'finalize_reason', 'config',
    'result_available', 'server_time_ms']);
  const total = integer(meta.total_count, 1, 100, 'total_count');
  let finalizedAt: number | null = null;
  if (meta.finalized_at !== null) {
    finalizedAt = integer(meta.finalized_at, 0, Number.MAX_SAFE_INTEGER, 'finalized_at');
  }
  return { attempt_id: id(meta.attempt_id, 'attempt_id'), room_id: nullableId(meta.room_id, 'room_id'),
    total_count: total, writable: boolean(meta.writable, 'writable'),
    state: enumeration(meta.state, ['OPEN', 'FINALIZED'], 'state'),
    finalized_at: finalizedAt,
    finalize_reason: meta.finalize_reason === null ? null : enumeration(meta.finalize_reason, FINALIZE_REASONS, 'finalize_reason'),
    result_available: boolean(meta.result_available, 'result_available'),
    remaining_ms: integer(meta.remaining_ms, 0, Number.MAX_SAFE_INTEGER, 'remaining_ms') };
}

/**
 * @brief Kiểm vị trí tăng dần và cursor chung cho trang đề hoặc trang chấm.
 * @param row Envelope body đã kiểm danh sách trường.
 * @param items Các mục đã qua validator riêng.
 * @returns Trang có cursor khớp vị trí cuối nếu còn dữ liệu.
 */
function positionPage<T extends { position: number }>(row: Record<string, unknown>, items: T[]) {
  const has_more = boolean(row.has_more, 'has_more');
  const cursor = row.next_after_position;
  if (items.some((item, index) => index > 0 && item.position <= items[index - 1].position) ||
      (has_more && (items.length === 0 || cursor !== items.at(-1)?.position)) || (!has_more && cursor !== null)) {
    invalid('next_after_position');
  }
  return { attempt_id: id(row.attempt_id, 'attempt_id'), items, has_more, next_after_position: cursor };
}

/** @brief Lọc response đã qua envelope/correlation; không relay message/details tùy ý. */
export function publicReply(row: Record<string, unknown>): Reply {
  const type = enumeration(row.type, COMMANDS, 'type');
  let body: Record<string, unknown> | null = null;
  let error: Reply['error'] = null;
  if (row.ok) {
    switch (row.type) {
      case 'result.get': {
        const data = exactKeys(row.body, ['result']);
        body = { result: publishedResult(data.result) };
        break;
      }
      case 'history.list': {
        const page = pageRows(exactKeys(row.body, ['items', 'has_more', 'next_after']), 'attempt_id');
        body = { ...page, items: page.items.map(publishedResult) };
        break;
      }
      case 'result.items': {
        const data = exactKeys(row.body, ['attempt_id', 'items', 'has_more', 'next_after_position']);
        if (!Array.isArray(data.items) || data.items.length > 5) {
          invalid('items');
        }
        const items = data.items.map((value) => {
          const item = exactKeys(value, ['position', 'selected_option', 'is_correct'], ['correct_option']);
          let selected_option = null;
          if (item.selected_option !== null) {
            selected_option = enumeration(item.selected_option, OPTIONS, 'selected_option');
          }
          const is_correct = boolean(item.is_correct, 'is_correct');
          if (selected_option === null && is_correct) {
            invalid('is_correct');
          }
          const result: ResultItem = { position: integer(item.position, 1, 100, 'position'), selected_option, is_correct };
          if (Object.hasOwn(item, 'correct_option')) {
            const correctOption = enumeration(item.correct_option, OPTIONS, 'correct_option');
            if (is_correct || selected_option === correctOption) {
              invalid('correct_option');
            }
            result.correct_option = correctOption;
          }
          return result;
        });
        body = positionPage(data, items);
        break;
      }
      case 'room.results': {
        const data = exactKeys(row.body, ['room_id', 'items']);
        const roomId = id(data.room_id, 'room_id');
        if (!Array.isArray(data.items) || data.items.length > 50) {
          invalid('items');
        }
        const items = data.items.map((value) => {
          const item = exactKeys(value, ['user', 'result']);
          const result = publishedResult(item.result);
          if (result.kind !== 'EXAM' || result.room_id !== roomId) {
            invalid('room_id');
          }
          return { user: publicUser(item.user), result };
        });
        body = { room_id: roomId, items };
        break;
      }
      case 'admin.question.list': {
        const page = pageRows(exactKeys(row.body, ['items', 'has_more', 'next_after']), 'question_id');
        body = { ...page, items: page.items.map((value) => {
          const item = exactKeys(value, ['question_id', 'topic_id', 'difficulty', 'prompt', 'options',
            'correct_option', 'active', 'version']);
          return { ...questionDraft(item), question_id: id(item.question_id, 'question_id'),
            version: integer(item.version, 1, MAX_VERSION, 'version') };
        }) };
        break;
      }
      case 'admin.topic.list': {
        const page = pageRows(exactKeys(row.body, ['items', 'has_more', 'next_after']), 'topic_id');
        body = { ...page, items: page.items.map((value) => {
          const item = exactKeys(value, ['topic_id', 'name', 'active', 'version']);
          return { topic_id: id(item.topic_id, 'topic_id'), name: text(item.name, 'name', 1, 100),
            active: boolean(item.active, 'active'), version: integer(item.version, 1, MAX_VERSION, 'version') };
        }) };
        break;
      }
      case 'admin.topic.create':
      case 'admin.topic.update':
      case 'admin.question.create':
      case 'admin.question.update':
        body = savedBankEntry(type, row.body);
        break;
      case 'catalog.list':
      case 'room.list':
      case 'room.get':
      case 'room.create':
      case 'room.configure':
      case 'room.join':
      case 'room.leave':
      case 'room.cancel':
      case 'room.start':
      case 'room.end':
        body = roomReply(type, row.body, publicUser);
        break;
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
        body = { attempt_id: id(data.attempt_id, 'attempt_id'), ...savedAnswer(data) };
        break;
      }
      case 'attempt.submit':
        body = submittedAttempt(row.body);
        break;
      case 'operation.get': {
        const data = exactKeys(row.body, ['found', 'receipt']);
        if (data.found === false && data.receipt === null) {
          body = { found: false, receipt: null };
          break;
        }
        if (data.found !== true) {
          invalid('found');
        }
        const receipt = exactKeys(data.receipt, ['type', 'body']);
        const kind = enumeration(receipt.type, ['attempt.submit', 'answer.save', 'practice.start', ...BANK_WRITES, ...ROOM_WRITES], 'type');
        if (kind === 'attempt.submit') {
          body = { found: true, receipt: { type: kind, body: submittedAttempt(receipt.body) } };
        } else if (kind === 'answer.save') {
          const saved = exactKeys(receipt.body, ['attempt_id', 'position', 'selected_option', 'revision', 'saved_at']);
          body = { found: true, receipt: { type: kind, body: { attempt_id: id(saved.attempt_id, 'attempt_id'), ...savedAnswer(saved) } } };
        } else if (kind === 'practice.start') {
          const saved = exactKeys(receipt.body, ['attempt']);
          const attempt = attemptMeta(saved.attempt);
          if (attempt.room_id !== null || attempt.state !== 'OPEN') {
            invalid('attempt');
          }
          body = { found: true, receipt: { type: kind, body: { attempt } } };
        } else if (ROOM_WRITES.includes(kind as (typeof ROOM_WRITES)[number])) {
          // Receipt có cùng schema với ACK phòng, không tạo bộ lọc body thứ hai.
          body = { found: true, receipt: { type: kind, body: roomReply(kind, receipt.body, publicUser) } };
        } else {
          body = { found: true, receipt: { type: kind, body: savedBankEntry(kind, receipt.body) } };
        }
        break;
      }
      case 'practice.start': {
        const data = exactKeys(row.body, ['attempt']);
        const attempt = attemptMeta(data.attempt);
        if (attempt.room_id !== null || attempt.state !== 'OPEN') {
          invalid('attempt');
        }
        body = { attempt };
        break;
      }
      case 'attempt.get': {
        const data = exactKeys(row.body, ['attempt', 'answers']);
        const attempt = attemptMeta(data.attempt);
        const total = attempt.total_count;
        if (!Array.isArray(data.answers) || data.answers.length > total) {
          invalid('answers');
        }
        const answers = data.answers.map((item) =>
          savedAnswer(exactKeys(item, ['position', 'selected_option', 'revision', 'saved_at'])));
        if (answers.some((answer, index) => answer.position > total || (index > 0 && answer.position <= answers[index - 1].position))) {
          invalid('answers');
        }
        body = { attempt, answers };
        break;
      }
      case 'attempt.items': {
        const data = exactKeys(row.body, ['attempt_id', 'items', 'has_more', 'next_after_position']);
        if (!Array.isArray(data.items) || data.items.length > 5) {
          invalid('items');
        }
        const items = data.items.map((value) => {
          const item = exactKeys(value, ['position', 'topic_name', 'difficulty', 'prompt', 'options']);
          const options = exactKeys(item.options, ['A', 'B', 'C', 'D']);
          const rules = { allowLineTab: true };
          return { position: integer(item.position, 1, 100, 'position'), topic_name: text(item.topic_name, 'topic_name', 1, 100),
            difficulty: enumeration(item.difficulty, ['EASY', 'MEDIUM', 'HARD'] as const, 'difficulty'),
            prompt: text(item.prompt, 'prompt', 1, 4096, rules),
            options: { A: text(options.A, 'A', 1, 1024, rules), B: text(options.B, 'B', 1, 1024, rules),
              C: text(options.C, 'C', 1, 1024, rules), D: text(options.D, 'D', 1, 1024, rules) } };
        });
        body = positionPage(data, items);
        break;
      }
      case 'state.get': {
        const data = exactKeys(row.body, ['user', 'activity', 'server_time_ms']);
        const activity = exactKeys(data.activity, ['kind', 'room_id', 'attempt_id']);
        const kind = enumeration(activity.kind, ['NONE', 'ROOM', 'PRACTICE'], 'kind');
        const roomId = nullableId(activity.room_id, 'room_id');
        const attemptId = nullableId(activity.attempt_id, 'attempt_id');
        if ((kind === 'NONE' && (roomId !== null || attemptId !== null)) ||
            (kind === 'ROOM' && roomId === null) ||
            (kind === 'PRACTICE' && (roomId !== null || attemptId === null))) {
          invalid('activity');
        }
        body = { user: publicUser(data.user), activity: { kind, room_id: roomId, attempt_id: attemptId },
          server_time_ms: integer(data.server_time_ms, 0, Number.MAX_SAFE_INTEGER, 'server_time_ms') };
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
      'VERSION_CONFLICT', 'ACTIVE_ACTIVITY', 'ROOM_FULL', 'ROOM_NOT_WAITING', 'ROOM_NOT_RUNNING',
      'ROOM_CANCELLED', 'ROOM_WAIT_EXPIRED', 'OWNER_CANNOT_LEAVE', 'INSUFFICIENT_QUESTIONS',
      'OPERATION_CONFLICT', 'DEADLINE_EXCEEDED', 'ATTEMPT_FINALIZED', 'FINALIZATION_PENDING', 'RESULTS_NOT_RELEASED',
      'BUSY', 'RATE_LIMITED', 'RESOURCE_LIMIT', 'DATABASE_ERROR', 'INTERNAL_ERROR', 'OUTCOME_UNKNOWN',
      'LOCAL_NOT_CONNECTED', 'LOCAL_AUTH_REQUIRED', 'LOCAL_TIMEOUT', 'LOCAL_CONNECTION_LOST',
      'LOCAL_BRIDGE_CLOSED', 'LOCAL_BRIDGE_PROTOCOL_ERROR', 'LOCAL_QUEUE_FULL'], 'code');
    const details = exactKeys(data.details, [], ['field', 'position', 'current_revision', 'current_version', 'available']);
    const safeDetails: Record<string, unknown> = {};
    if (Object.hasOwn(details, 'field')) {
      safeDetails.field = enumeration(details.field, ['username', 'password', 'display_name', 'body', 'type',
        'name', 'config', 'topic_id', 'easy_count', 'medium_count', 'hard_count', 'duration_seconds',
        'room_id', 'state', 'after_id', 'expected_config_version', 'difficulty', 'active',
        'question_id', 'expected_version', 'prompt', 'options', 'options.A', 'options.B', 'options.C', 'options.D', 'correct_option',
        'attempt_id', 'operation_id', 'position', 'selected_option', 'expected_revision', 'after_position', 'limit', 'host', 'port'], 'field');
    }
    for (const field of ['position', 'current_revision', 'current_version']) {
      if (Object.hasOwn(details, field)) {
        safeDetails[field] = integer(details[field], 0, 2147483647, field);
      }
    }
    if (Object.hasOwn(details, 'available')) {
      safeDetails.available = publicAvailable(details.available);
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
  const roomWrite = ROOM_WRITES.includes(type as (typeof ROOM_WRITES)[number]);
  const bankWrite = BANK_WRITES.some((write) => write === type);
  const read = type.startsWith('local.') || ACCOUNT_READS.includes(type);
  if ((!row.ok && effect === 'APPLIED') ||
      (replayed && (!row.ok || (type !== 'answer.save' && type !== 'attempt.submit' && type !== 'practice.start' && !roomWrite && !bankWrite))) ||
      (row.ok && read && effect !== 'NONE') || (row.ok && !read && effect !== 'APPLIED')) {
    invalid('effect');
  }
  let operation: string | null = null;
  if (row.operation_id !== null) {
    operation = hexId(row.operation_id, 'operation_id');
  }
  return { request_id: hexId(row.request_id, 'request_id'), operation_id: operation,
    type, ok: boolean(row.ok, 'ok'), effect, replayed, body, error };
}
