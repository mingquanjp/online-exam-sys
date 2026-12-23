/** @file Nối lệnh ngân hàng đã định tuyến với QuestionBank và chuyển kết quả sang kiểu response BP. */

import type { Authority } from '../auth/sessions.js';
import { clockNow } from '../domain/clock.js';
import { QuestionBank } from '../domain/question-bank.js';
import { CatalogRepository } from '../storage/catalog-repository.js';
import type { TransactionError } from '../storage/database.js';
import type { OperationReceipt } from '../storage/operations-repository.js';
import type { DbReadContext } from '../storage/storage-types.js';
import type { RequestDto } from '../validation/envelope.js';
import { catalogListBody } from '../validation/question-reads.js';
import { requestError, type RequestReply } from './dispatcher.js';

/**
 * @brief Dựng lỗi NET từ thông tin đã lọc của domain, giữ effect và chi tiết xung đột.
 * @param error Lỗi nghiệp vụ hoặc transaction, không gồm chẩn đoán SQL nội bộ.
 * @return Lỗi tương quan để dispatcher đưa vào response.
 */
function errorReply(error: TransactionError): RequestReply {
  const reply = requestError(error.code);
  reply.effect = error.effect;
  reply.error!.details = error.details ?? {};
  reply.error!.retry_after_ms = error.retry_after_ms ?? null;
  return reply;
}

/**
 * @brief Nối catalogue và lệnh admin vào cùng kết nối, sau bước Auth đã xác thực phiên.
 * @param db SQLite do dispatcher quản lý.
 * @param allowsNewWrite Policy C08 của runtime, domain gọi sau khi tra replay.
 * @param canReadOtherReceipt Kiểm quyền tài nguyên gốc khi ID thao tác đã dùng ở domain khác.
 * @return Handler đồng bộ trả reply hoặc undefined với lệnh ngoài ngân hàng.
 */
export function questionBankRequests(db: DbReadContext, allowsNewWrite: (type: string) => boolean,
  canReadOtherReceipt: (user: Pick<Extract<Authority, { ok: true }>['user'], 'user_id' | 'role'>, type: OperationReceipt['type'],
    resourceId: string) => boolean) {
  const catalog = new CatalogRepository(db);
  const bank = new QuestionBank(db, allowsNewWrite, canReadOtherReceipt);

  /**
   * @brief Kiểm body theo lệnh và chuyển DTO đã lọc về dispatcher.
   * @param request Request đã qua schema envelope và kiểm phiên.
   * @param user User từ authority hiện hành do Auth cấp.
   * @return Reply đủ effect/replayed hoặc undefined khi lệnh thuộc domain khác.
   */
  return (request: RequestDto, user: Extract<Authority, { ok: true }>['user']): RequestReply | undefined => {
    const { type, body, operation_id } = request;
    if (type === 'catalog.list') {
      const { after_id, limit } = catalogListBody(body);
      return { ok: true, effect: 'NONE', replayed: false, body: { ...catalog.list(after_id, limit) }, error: null };
    }
    if (type === 'admin.question.list' || type === 'admin.topic.list') {
      let result;
      if (type === 'admin.question.list') {
        result = bank.list(user, body);
      } else {
        result = bank.listTopics(user, body);
      }
      if (!result.ok) {
        return errorReply(result.error);
      }
      return { ok: true, effect: 'NONE', replayed: false, body: { ...result.value }, error: null };
    }
    if (type === 'admin.question.create' || type === 'admin.question.update' ||
      type === 'admin.topic.create' || type === 'admin.topic.update') {
      if (operation_id === null) {
        return requestError('INVALID_ARGUMENT');
      }
      const now = clockNow().utc_ms;
      let result;
      if (type === 'admin.question.create' || type === 'admin.question.update') {
        result = bank.write(user, type, operation_id, body, now);
      } else {
        result = bank.writeTopic(user, type, operation_id, body, now);
      }
      if (!result.ok) {
        return errorReply(result.error);
      }
      return { ok: true, effect: 'APPLIED', replayed: result.value.replayed, body: result.value.body, error: null };
    }
    return undefined;
  };
}
