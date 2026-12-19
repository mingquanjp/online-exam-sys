import { withTransaction, type TransactionResult } from '../storage/database.js';
import { OperationsRepository, type OperationReceipt } from '../storage/operations-repository.js';
import { DIFFICULTIES, OPTIONS, QuestionsRepository, type Question, type QuestionDraft, type QuestionFilters } from '../storage/questions-repository.js';
import type { DbId, DbReadContext } from '../storage/storage-types.js';
import { TopicsRepository, type Topic, type TopicChange } from '../storage/topics-repository.js';
import {
  boolean, enumeration, exactKeys, id, integer, nullableId, optionalInteger, text, ValidationError,
} from '../validation/schema.js';
import { adminQuestionListBody } from '../validation/question-reads.js';
import { channelLimits } from '../validation/strict-json.js';
import { canonicalOperation } from './operation-fingerprint.js';

type Authority = { user_id: DbId; role: 'ADMIN' | 'USER' };
type QuestionWrite = 'admin.question.create' | 'admin.question.update';
type TopicWrite = 'admin.topic.create' | 'admin.topic.update';
type Change = { question_id: DbId; expected_version: number };
type SavedEntry = { question_id: DbId; version: number } | { topic_id: DbId; version: number };
type BankWriteResult = { body: SavedEntry; replayed: boolean };
type TopicPage = { items: Topic[]; next_after: DbId | null; has_more: boolean };
type QuestionPage = { items: Question[]; next_after: DbId | null; has_more: boolean };

const MAX_VERSION = 2147483647;
const QUESTION_FIELDS = ['topic_id', 'difficulty', 'prompt', 'options', 'correct_option', 'active'];
// request_id có đúng 32 byte ASCII; trừ null (4 byte) để chừa đúng chi phí envelope NET.
const LIST_BODY_BYTES = channelLimits('NET').bytes - (Buffer.byteLength(JSON.stringify({
  v: 1, kind: 'response', request_id: '0'.repeat(32), type: 'admin.question.list',
  operation_id: null, ok: true, effect: 'NONE', replayed: false, body: null, error: null,
})) - 4);

/**
 * @brief Kiểm toàn bộ nội dung câu, gồm số byte UTF-8 của prompt và bốn phương án.
 * @param type Lệnh tạo hoặc sửa đã phân loại ở dispatcher.
 * @param body Object từ request đã giải mã.
 * @returns Nội dung để lưu và ID/version khi sửa.
 */
function parseWrite(type: QuestionWrite, body: unknown): { draft: QuestionDraft; change: Change | null } {
  let fields = QUESTION_FIELDS;
  if (type === 'admin.question.update') {
    fields = [...QUESTION_FIELDS, 'question_id', 'expected_version'];
  }
  const row = exactKeys(body, fields);
  const options = exactKeys(row.options, OPTIONS, [], 'options');
  const textRules = { allowLineTab: true };
  const draft = {
    topic_id: id(row.topic_id, 'topic_id'), difficulty: enumeration(row.difficulty, DIFFICULTIES, 'difficulty'),
    prompt: text(row.prompt, 'prompt', 1, 4096, textRules),
    options: {
      A: text(options.A, 'options.A', 1, 1024, textRules), B: text(options.B, 'options.B', 1, 1024, textRules),
      C: text(options.C, 'options.C', 1, 1024, textRules), D: text(options.D, 'options.D', 1, 1024, textRules),
    },
    correct_option: enumeration(row.correct_option, OPTIONS, 'correct_option'), active: boolean(row.active, 'active'),
  };
  let change: Change | null = null;
  if (type === 'admin.question.update') {
    change = { question_id: id(row.question_id, 'question_id'),
      expected_version: integer(row.expected_version, 0, MAX_VERSION, 'expected_version') };
  }
  return { draft, change };
}

/**
 * @brief Đổi lỗi schema thành lỗi nghiệp vụ, không trả giá trị đầu vào.
 * @param error Lỗi từ validator; lỗi bất ngờ tiếp tục được ném.
 * @returns INVALID_ARGUMENT với field nếu validator xác định được.
 */
function invalidBody(error: unknown): TransactionResult<never> {
  if (!(error instanceof ValidationError)) {
    throw error;
  }
  const details: Record<string, unknown> = {};
  if (error.field !== null) {
    details.field = error.field;
  }
  return { ok: false, error: { code: 'INVALID_ARGUMENT', effect: 'NONE', details } };
}

export class QuestionBank {
  private readonly questions: QuestionsRepository;
  private readonly topics: TopicsRepository;
  private readonly operations: OperationsRepository;

  /**
   * @brief Chuẩn bị nghiệp vụ ngân hàng câu hỏi và dùng chung ledger với dispatcher.
   * @param db Kết nối dispatcher đã migrate; module không sở hữu kết nối.
   * @param allowsNewWrite Kiểm admission C08 của dispatcher, chỉ gọi với thao tác chưa có receipt.
   * @param canReadOtherReceipt Kiểm quyền tài nguyên gốc nếu operation_id đã dùng cho lệnh ngoài nhóm admin.
   */
  constructor(private readonly db: DbReadContext, private readonly allowsNewWrite: (type: QuestionWrite | TopicWrite) => boolean,
    private readonly canReadOtherReceipt: (authority: Authority, type: OperationReceipt['type'], resourceId: DbId) => boolean) {
    this.questions = new QuestionsRepository(db);
    this.topics = new TopicsRepository(db);
    this.operations = new OperationsRepository(db);
  }

  /**
   * @brief Đọc chủ đề theo quyền ADMIN, kể cả chủ đề ngừng dùng nếu không lọc trạng thái.
   * @param authority Quyền nội bộ do Auth cấp, null khi chưa xác thực.
   * @param body Body admin.topic.list từ request.
   * @returns Trang theo ID hoặc lỗi quyền/schema.
   */
  listTopics(authority: Authority | null, body: unknown): TransactionResult<TopicPage> {
    if (authority === null) {
      return { ok: false, error: { code: 'AUTH_REQUIRED', effect: 'NONE' } };
    }
    if (authority.role !== 'ADMIN') {
      return { ok: false, error: { code: 'FORBIDDEN', effect: 'NONE' } };
    }
    try {
      const row = exactKeys(body, ['active', 'after_id'], ['limit']);
      let active: boolean | null = null;
      if (row.active !== null) {
        active = boolean(row.active, 'active');
      }
      const limit = optionalInteger(row, 'limit', 20, 1, 20);
      const rows = this.topics.list({ active, after_id: nullableId(row.after_id, 'after_id'), limit });
      // 20 tên, mỗi tên tối đa 100 byte, luôn vừa một frame NET kể cả sau escape.
      const items = rows.slice(0, limit);
      const has_more = rows.length > limit;
      let next_after: DbId | null = null;
      if (has_more) {
        next_after = items[items.length - 1].topic_id;
      }
      return { ok: true, value: { items, has_more, next_after } };
    } catch (error) {
      return invalidBody(error);
    }
  }

  /**
   * @brief Tạo hoặc sửa chủ đề, giữ nguyên các câu hỏi và snapshot đã gán.
   * @param authority Quyền nội bộ do Auth cấp, null khi chưa xác thực.
   * @param type Lệnh tạo hoặc sửa chủ đề.
   * @param operationId ID thao tác để tra và ghi receipt.
   * @param body Body admin.topic.create/update từ request.
   * @param now Thời gian máy chủ tính bằng UTC ms.
   * @returns ID/version sau commit hoặc replay, hoặc lỗi có effect NONE.
   */
  writeTopic(authority: Authority | null, type: TopicWrite, operationId: string, body: unknown,
    now: number): TransactionResult<BankWriteResult> {
    if (authority === null) {
      return { ok: false, error: { code: 'AUTH_REQUIRED', effect: 'NONE' } };
    }
    if (authority.role !== 'ADMIN') {
      return { ok: false, error: { code: 'FORBIDDEN', effect: 'NONE' } };
    }
    let name: string;
    let change: TopicChange | null = null;
    try {
      let fields = ['name'];
      if (type === 'admin.topic.update') {
        fields = ['name', 'topic_id', 'expected_version', 'active'];
      }
      const row = exactKeys(body, fields);
      name = text(row.name, 'name', 1, 100, { trim: true });
      if (type === 'admin.topic.update') {
        change = { topic_id: id(row.topic_id, 'topic_id'),
          expected_version: integer(row.expected_version, 0, MAX_VERSION, 'expected_version'),
          active: boolean(row.active, 'active') };
      }
    } catch (error) {
      return invalidBody(error);
    }

    return this.commitWrite(authority, type, operationId, { name, ...change }, now, () => {
      let version = 1;
      if (change !== null) {
        const current = this.topics.version(change.topic_id);
        if (current === null) {
          return { ok: false, error: { code: 'NOT_FOUND', effect: 'NONE' } };
        }
        if (current !== change.expected_version) {
          return { ok: false, error: { code: 'VERSION_CONFLICT', effect: 'NONE', details: { current_version: current } } };
        }
        if (current === MAX_VERSION) {
          return { ok: false, error: { code: 'RESOURCE_LIMIT', effect: 'NONE' } };
        }
        version = current + 1;
      }
      const owner = this.topics.idByName(name);
      if (owner !== null && owner !== change?.topic_id) {
        return { ok: false, error: { code: 'INVALID_ARGUMENT', effect: 'NONE', details: { field: 'name' } } };
      }
      const topic_id = this.topics.save(name, now, change);
      return { ok: true, value: { topic_id, version } };
    });
  }

  /**
   * @brief Trả trang câu hỏi có đáp án đúng cho ADMIN hiện hành, vừa một response NET.
   * @param authority Quyền nội bộ do dispatcher resolve từ phiên, null khi chưa xác thực.
   * @param body Body admin.question.list cần kiểm schema.
   * @returns Trang theo ID hoặc lỗi quyền/schema; cursor là ID cuối thực trả nếu còn hàng.
   */
  list(authority: Authority | null, body: unknown): TransactionResult<QuestionPage> {
    if (authority === null) {
      return { ok: false, error: { code: 'AUTH_REQUIRED', effect: 'NONE' } };
    }
    if (authority.role !== 'ADMIN') {
      return { ok: false, error: { code: 'FORBIDDEN', effect: 'NONE' } };
    }
    let filters: QuestionFilters;
    try {
      filters = adminQuestionListBody(body);
    } catch (error) {
      return invalidBody(error);
    }

    const rows = this.questions.list(filters);
    let page: QuestionPage = { items: [], next_after: null, has_more: false };
    for (const question of rows.slice(0, filters.limit)) {
      const items = [...page.items, question];
      const hasMore = items.length < rows.length;
      let cursor: DbId | null = null;
      if (hasMore) {
        cursor = question.question_id;
      }
      const candidate = { items, next_after: cursor, has_more: hasMore };
      // Đo JSON đã escape, gồm cả cursor; một câu hợp lệ luôn lọt trang đầu.
      if (Buffer.byteLength(JSON.stringify(candidate)) > LIST_BODY_BYTES) {
        break;
      }
      page = candidate;
    }
    return { ok: true, value: page };
  }

  /**
   * @brief Tạo hoặc sửa câu hỏi; ghi receipt cùng transaction và chỉ báo thành công sau commit.
   * @param authority Quyền nội bộ do dispatcher resolve từ phiên, null khi chưa xác thực.
   * @param type Lệnh tạo hoặc sửa do dispatcher phân loại.
   * @param operationId ID thao tác đã qua schema envelope.
   * @param body Body nghiệp vụ cần kiểm schema.
   * @param now UTC ms từ server dùng cho updated_at và receipt.
   * @returns ID/version sau commit hoặc replay; không đưa nội dung/key câu hỏi vào receipt.
   */
  write(authority: Authority | null, type: QuestionWrite, operationId: string, body: unknown,
    now: number): TransactionResult<BankWriteResult> {
    if (authority === null) {
      return { ok: false, error: { code: 'AUTH_REQUIRED', effect: 'NONE' } };
    }
    if (authority.role !== 'ADMIN') {
      return { ok: false, error: { code: 'FORBIDDEN', effect: 'NONE' } };
    }
    let payload: ReturnType<typeof parseWrite>;
    try {
      payload = parseWrite(type, body);
    } catch (error) {
      return invalidBody(error);
    }
    const { draft, change } = payload;
    return this.commitWrite(authority, type, operationId, { ...draft, ...change }, now, () => {
      const topicActive = this.questions.topicActive(draft.topic_id);
      if (topicActive === null) {
        return { ok: false, error: { code: 'NOT_FOUND', effect: 'NONE' } };
      }
      if (draft.active && !topicActive) {
        return { ok: false, error: { code: 'INVALID_ARGUMENT', effect: 'NONE', details: { field: 'topic_id' } } };
      }
      let version = 1;
      if (change !== null) {
        const current = this.questions.version(change.question_id);
        if (current === null) {
          return { ok: false, error: { code: 'NOT_FOUND', effect: 'NONE' } };
        }
        if (current !== change.expected_version) {
          return { ok: false, error: { code: 'VERSION_CONFLICT', effect: 'NONE', details: { current_version: current } } };
        }
        if (current === MAX_VERSION) {
          return { ok: false, error: { code: 'RESOURCE_LIMIT', effect: 'NONE' } };
        }
        version = current + 1;
      }
      const question_id = this.questions.save(draft, authority.user_id, now, change);
      return { ok: true, value: { question_id, version } };
    });
  }

  /**
   * @brief Dùng chung replay, admission và transaction ghi receipt cho các lệnh quản trị ngân hàng.
   * @param authority Quyền ADMIN đã kiểm ở lệnh gọi.
   * @param type Tên lệnh ghi.
   * @param operationId ID thao tác theo envelope.
   * @param payload Body đã validate và chuẩn hóa dùng để so với receipt.
   * @param now Thời gian commit tính bằng UTC ms.
   * @param apply Phần ghi DB của từng lệnh, chỉ được gọi trong transaction.
   * @returns Kết quả sau commit hoặc kết quả replay.
   */
  private commitWrite(authority: Authority, type: QuestionWrite | TopicWrite, operationId: string,
    payload: Parameters<typeof canonicalOperation>[1], now: number,
    apply: () => TransactionResult<SavedEntry>): TransactionResult<BankWriteResult> {
    const { sha256_hex: fingerprint } = canonicalOperation(type, payload);
    const replay = this.operations.lookup(authority.user_id, operationId, (receiptType, resourceId) => {
      return receiptType.startsWith('admin.') || this.canReadOtherReceipt(authority, receiptType, resourceId);
    }, fingerprint);
    if (!replay.ok) {
      return { ok: false, error: { code: replay.error.code, effect: replay.error.effect } };
    }
    if (replay.value !== null) {
      return { ok: true, value: { body: replay.value.body as SavedEntry, replayed: true } };
    }
    if (!this.allowsNewWrite(type)) {
      return { ok: false, error: { code: 'RESOURCE_LIMIT', effect: 'NONE' } };
    }
    return withTransaction(this.db, () => {
      const result = apply();
      if (!result.ok) {
        return result;
      }
      const body = result.value;
      let resourceId: DbId;
      if ('topic_id' in body) {
        resourceId = body.topic_id;
      } else {
        resourceId = body.question_id;
      }
      this.operations.record(authority.user_id, operationId, resourceId, fingerprint, { type, body }, now);
      return { ok: true, value: { body, replayed: false } };
    });
  }
}
