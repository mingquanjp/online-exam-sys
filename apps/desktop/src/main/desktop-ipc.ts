/** @file Đăng ký handler IPC của Electron và chuyển lời gọi hợp lệ sang ClientBridge. */

import type { IpcMain, IpcMainInvokeEvent, WebContents } from 'electron';
import { ClientBridge } from './client-bridge.js';
import { assertIpcSource } from './ipc-validation.js';
import { previewQuestionCsv } from './question-csv.js';
import { CHANNELS } from '../shared/desktop-api.js';

/**
 * @brief Đăng ký các API có tên cố định; kiểm source trước khi đọc body hoặc thao tác bridge.
 * @param source Chỉ main cung cấp WebContents/URL hiện hành; renderer không chọn cửa sổ đích.
 * @note request() kiểm schema/envelope/byte qua cùng helper SCRUM-12; không dựng envelope lần hai ở đây.
 */
export function bindDesktopIpc(ipc: Pick<IpcMain, 'handle' | 'removeHandler'>, bridge: ClientBridge,
  source: () => { contents: WebContents; url: string } | null): () => void {
  const routes: Record<string, (input: unknown) => unknown> = {
    [CHANNELS.connect]: () => bridge.connect(),
    [CHANNELS.status]: () => bridge.refreshStatus(),
    [CHANNELS.register]: (input) => bridge.request('auth.register', input),
    [CHANNELS.currentState]: () => bridge.request('state.get', {}),
    [CHANNELS.login]: (input) => bridge.request('auth.login', input),
    [CHANNELS.logout]: () => bridge.request('auth.logout', {}),
    [CHANNELS.saveAnswer]: (input) => bridge.request('answer.save', input),
    [CHANNELS.submitAttempt]: (input) => bridge.request('attempt.submit', input),
    [CHANNELS.retryExam]: (input) => bridge.retryExam(input),
    [CHANNELS.startPractice]: (input) => bridge.request('practice.start', input),
    [CHANNELS.retryPractice]: (input) => bridge.retryPractice(input),
    [CHANNELS.getPracticeReceipt]: (input) => bridge.request('operation.get', input, 'practice'),
    [CHANNELS.getExamReceipt]: (input) => bridge.request('operation.get', input, 'exam'),
    [CHANNELS.getAttempt]: (input) => bridge.request('attempt.get', input),
    [CHANNELS.listAttemptItems]: (input) => bridge.request('attempt.items', input),
    [CHANNELS.listCatalog]: (input) => bridge.request('catalog.list', input),
    [CHANNELS.listAdminTopics]: (input) => bridge.request('admin.topic.list', input),
    [CHANNELS.createTopic]: (input) => bridge.request('admin.topic.create', input),
    [CHANNELS.updateTopic]: (input) => bridge.request('admin.topic.update', input),
    [CHANNELS.previewQuestionCsv]: (input) => {
      if (bridge.status.auth !== 'AUTHENTICATED' || bridge.status.user?.role !== 'ADMIN') {
        throw new Error('Admin required');
      }
      return previewQuestionCsv(input);
    },
    [CHANNELS.createQuestion]: (input) => bridge.request('admin.question.create', input),
    [CHANNELS.updateQuestion]: (input) => bridge.request('admin.question.update', input),
    [CHANNELS.getBankReceipt]: (input) => bridge.request('operation.get', input, 'bank'),
    [CHANNELS.listAdminQuestions]: (input) => bridge.request('admin.question.list', input),
    [CHANNELS.listRooms]: (input) => bridge.request('room.list', input),
    [CHANNELS.getRoom]: (input) => bridge.request('room.get', input),
    [CHANNELS.getRoomReceipt]: (input) => bridge.request('operation.get', input, 'room'),
    [CHANNELS.getResult]: (input) => bridge.request('result.get', input),
    [CHANNELS.listHistory]: (input) => bridge.request('history.list', input),
    [CHANNELS.listResultItems]: (input) => bridge.request('result.items', input),
    [CHANNELS.getRoomResults]: (input) => bridge.request('room.results', input),
    [CHANNELS.createRoom]: (input) => bridge.request('room.create', input),
    [CHANNELS.configureRoom]: (input) => bridge.request('room.configure', input),
    [CHANNELS.joinRoom]: (input) => bridge.request('room.join', input),
    [CHANNELS.leaveRoom]: (input) => bridge.request('room.leave', input),
    [CHANNELS.cancelRoom]: (input) => bridge.request('room.cancel', input),
    [CHANNELS.startRoom]: (input) => bridge.request('room.start', input),
    [CHANNELS.endRoom]: (input) => bridge.request('room.end', input),
    [CHANNELS.pending]: () => bridge.getPendingOperations(),
  };
  const noArguments: readonly string[] = [CHANNELS.connect, CHANNELS.status, CHANNELS.currentState, CHANNELS.logout, CHANNELS.pending];
  for (const [channel, handle] of Object.entries(routes)) {
    ipc.handle(channel, (event: IpcMainInvokeEvent, input: unknown) => {
      try {
        const current = source();
        if (current === null) {
          throw new Error('No renderer');
        }
        assertIpcSource(event, current.contents, current.url);
        // API không có đối số chỉ nhận undefined, không cho giấu token/type trong payload bị bỏ qua.
        if (noArguments.includes(channel) && input !== undefined) {
          throw new Error('Unexpected input');
        }
        // request() validate đồng bộ rồi chỉ giữ metadata/resolve; không giữ input password trong một await ở handler.
        return handle(input);
      } catch {
        // Electron sẽ serialize Error; không chuyển stack/nội dung exception gốc của peer.
        throw new Error('Invalid desktop request');
      }
    });
  }
  return () => {
    for (const channel of Object.keys(routes)) {
      ipc.removeHandler(channel);
    }
  };
}
