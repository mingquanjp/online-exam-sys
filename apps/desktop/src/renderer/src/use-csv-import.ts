/** @file Giữ đợt nhập trong App qua reconnect; mỗi câu vẫn dùng mutation/receipt ngân hàng hiện có. */
import { useEffect, useRef, useState } from 'react';
import type { ClientStatus, DesktopAPI } from '../../shared/desktop-api';
import type { CsvRow } from '../../shared/question-csv';

export interface CsvImportState {
  context: string;
  filename: string;
  topicId: string;
  active: boolean;
  rows: CsvRow[];
  next: number;
  phase: 'choose' | 'preview' | 'running' | 'paused' | 'unknown' | 'done';
  operationId: string | null;
  message: string;
}
const WRITE_INTERVAL_MS = 120;

/**
 * @brief Ghép khóa phiên giống Account; không dùng lại CSV cho người dùng/server khác.
 * @param status Snapshot phiên do App đọc từ bridge.
 * @return Khóa user/server hoặc null khi chưa có ADMIN đã xác thực.
 */
function contextOf(status: ClientStatus | null): string | null {
  if (status?.auth !== 'AUTHENTICATED' || status.user?.role !== 'ADMIN') {
    return null;
  }
  return `${status.server_instance_id}:${status.user.user_id}`;
}

/**
 * @brief Điều phối nhập tuần tự, dừng khi lỗi và chỉ tiến qua UNKNOWN sau receipt đã xác nhận.
 * @param api API preload cố định; không tạo envelope/op ID hoặc tự replay mutation.
 * @param status Phiên App hiện hành; mất kết nối không xóa bộ nhớ đợt nhập.
 * @return Trạng thái và thao tác cho màn nhập; reset khi logout hoặc đổi user/server.
 */
export function useCsvImport(api: DesktopAPI, status: ClientStatus | null) {
  const [state, setState] = useState<CsvImportState | null>(null);
  const [busy, setBusy] = useState(false);
  const current = useRef<CsvImportState | null>(null);
  const inFlight = useRef(false);
  const generation = useRef(0);

  /**
   * @brief Công bố cùng snapshot cho callback async và React, tránh click đôi trước lần render tiếp.
   * @param value Bản mới hoặc null để bỏ đợt nhập local.
   */
  function publish(value: CsvImportState | null): void {
    current.current = value;
    setState(value);
  }

  /** @brief Bỏ đợt nhập local; không hủy câu đã commit hoặc xóa pending của bridge. */
  function reset(): void {
    generation.current++;
    publish(null);
  }

  useEffect(() => {
    const context = contextOf(status);
    if (context !== null && current.current !== null && current.current.context !== context) {
      reset();
    }
  }, [status]);

  /** @brief Mở bản nháp cho ADMIN hiện hành; không ghi server. */
  function open(): void {
    const context = contextOf(status);
    if (context === null || inFlight.current) {
      return;
    }
    publish({ context, filename: '', topicId: '', active: true, rows: [], next: 0,
      phase: 'choose', operationId: null, message: '' });
  }

  /**
   * @brief Kiểm toàn bộ file trong main bằng validator hiện có, chỉ nhận kết quả của lượt hiện hành.
   * @param text Nội dung UTF-8 đã kiểm dung lượng, filename chỉ để hiển thị.
   * @param topicId Chủ đề được admin chọn; active là nguồn sinh đề mới.
   */
  async function preview(text: string, filename: string, topicId: string, active: boolean): Promise<void> {
    const draft = current.current;
    if (draft === null || draft !== state || inFlight.current) {
      return;
    }
    inFlight.current = true;
    setBusy(true);
    const version = generation.current;
    try {
      const reply = await api.previewQuestionCsv({ text, topic_id: topicId, active });
      if (version === generation.current) {
        publish({ ...draft, filename, topicId, active, rows: reply.rows, next: 0,
          phase: 'preview', operationId: null, message: reply.error });
      }
    } catch {
      if (version === generation.current) {
        publish({ ...draft, message: 'Chưa kiểm tra được file. Kiểm tra phiên admin và kết nối rồi chọn lại.' });
      }
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  /**
   * @brief Đánh dấu lỗi đọc file, không bỏ câu đã lưu hoặc mở lại một đợt đang nhập.
   * @param message Mô tả lỗi hiển thị tại bước chọn file.
   */
  function fileError(message: string): void {
    if (current.current !== null && current.current === state && !inFlight.current && current.current.next === 0 && current.current.operationId === null) {
      publish({ ...current.current, rows: [], phase: 'choose', message });
    }
  }

  /**
   * @brief Đổi chủ đề/checkbox trước lần ghi đầu; giữ nguyên nội dung đã kiểm.
   * @param topicId Chủ đề nhận toàn bộ câu; server vẫn kiểm quyền và tính khả dụng khi ghi.
   * @param active Cho phép đưa các câu vào nguồn sinh đề mới.
   */
  function configure(topicId: string, active: boolean): void {
    const batch = current.current;
    if (batch === null || inFlight.current || batch.next > 0 || !['choose', 'preview'].includes(batch.phase)) {
      return;
    }
    publish({ ...batch, topicId, active, rows: batch.rows.map((row) => {
      if (row.draft === null) {
        return row;
      }
      return { ...row, draft: { ...row.draft, topic_id: topicId, active } };
    }) });
  }

  /** @brief Gửi lần lượt; khoảng nghỉ giữ đợt nhập dưới quota hiện có, không nới quota server. */
  async function start(): Promise<void> {
    let batch = current.current;
    if (batch === null || inFlight.current || !['preview', 'paused'].includes(batch.phase) ||
        batch.rows.length === 0 || batch.rows.some((row) => row.draft === null) || (batch.message !== '' && batch.phase === 'preview')) {
      return;
    }
    inFlight.current = true;
    setBusy(true);
    const version = generation.current;
    try {
      while (batch.next < batch.rows.length && version === generation.current) {
        const live = await api.getStatus();
        if (version !== generation.current) {
          return;
        }
        if (contextOf(live) !== batch.context || live.transport !== 'CONNECTED') {
          publish({ ...batch, phase: 'paused', message: 'Đã tạm dừng. Kết nối lại đúng phiên admin trước khi tiếp tục.' });
          return;
        }
        batch = { ...batch, phase: 'running', message: '' };
        publish(batch);
        const draft = batch.rows[batch.next].draft!;
        const reply = await api.createQuestion(draft);
        if (version !== generation.current) {
          return;
        }
        if (reply.ok && reply.effect === 'APPLIED') {
          batch = { ...batch, next: batch.next + 1 };
          publish(batch);
        } else if (reply.effect === 'UNKNOWN') {
          publish({ ...batch, phase: 'unknown', operationId: reply.operation_id,
            message: `Chưa xác nhận câu số ${batch.next + 1}. Các câu tiếp theo chưa được gửi.` });
          return;
        } else {
          publish({ ...batch, phase: 'paused', message: `Chưa lưu câu số ${batch.next + 1}. Kiểm tra kết nối, phiên admin và trạng thái chủ đề trước khi tiếp tục.` });
          return;
        }
        // Nhường event loop và giữ khoảng cách giữa các mutation kể cả khi server trả rất nhanh.
        await new Promise((resolve) => setTimeout(resolve, WRITE_INTERVAL_MS));
      }
      if (version === generation.current) {
        publish({ ...batch, phase: 'done', message: '' });
      }
    } catch {
      if (version === generation.current) {
        // IPC lỗi không chứng minh NONE; khóa gửi mới để đối soát sổ pending trước.
        publish({ ...batch, phase: 'unknown', message: 'Chưa xác nhận yêu cầu cuối. Kiểm tra biên nhận trước khi tiếp tục.' });
      }
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  /** @brief Chỉ đọc receipt; không tự gửi lại câu hỏi khi chưa tìm thấy kết quả. */
  async function checkReceipt(): Promise<void> {
    const batch = current.current;
    if (batch?.phase !== 'unknown' || inFlight.current) {
      return;
    }
    inFlight.current = true;
    setBusy(true);
    const version = generation.current;
    try {
      let operationId = batch.operationId;
      if (operationId === null) {
        const pending = await api.getPendingOperations();
        operationId = pending.items.find((item) => item.type === 'admin.question.create' && item.status === 'UNKNOWN')?.operation_id ?? null;
      }
      if (operationId === null) {
        if (version === generation.current) {
          publish({ ...batch, message: 'Chưa tìm được thao tác để đối soát. Không nhập lại file; kiểm tra ngân hàng trước khi bắt đầu đợt mới.' });
        }
        return;
      }
      const reply = await api.getBankReceipt({ operation_id: operationId });
      if (version !== generation.current) {
        return;
      }
      if (reply.ok && reply.body?.found && reply.body.receipt?.type === 'admin.question.create') {
        const next = batch.next + 1;
        let phase: CsvImportState['phase'] = 'paused';
        if (next === batch.rows.length) {
          phase = 'done';
        }
        publish({ ...batch, next, phase, operationId: null,
          message: 'Máy chủ xác nhận đã lưu câu đang chờ. Chỉ tiếp tục các câu chưa gửi.' });
      } else {
        publish({ ...batch, operationId, message: 'Chưa xác nhận được kết quả. Hãy kiểm tra lại biên nhận sau hoặc đăng xuất. Không nhập lại tệp khi chưa kiểm tra ngân hàng.' });
      }
    } catch {
      if (version === generation.current) {
        publish({ ...batch, message: 'Chưa đọc được biên nhận. Hãy thử lại sau khi kết nối.' });
      }
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  let visibleState = state;
  const context = contextOf(status);
  if (state !== null && context !== null && state.context !== context) {
    visibleState = null;
  }
  return { state: visibleState, busy, open, reset, preview, configure, fileError, start, checkReceipt };
}
export type CsvImportController = ReturnType<typeof useCsvImport>;
