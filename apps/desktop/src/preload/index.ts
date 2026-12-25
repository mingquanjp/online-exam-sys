/** @file Đưa tập API cố định lên window.desktop qua contextBridge; subscription trả hàm hủy đăng ký. */

import { contextBridge, ipcRenderer } from 'electron';
import type { DesktopAPI } from '../shared/desktop-api';
import { CHANNELS } from '../shared/desktop-api';

/** @brief Subscription chỉ phát tín hiệu invalidate; không xuất Electron event hoặc ipcRenderer. */
function onChanged(channel: string, callback: () => void): () => void {
  const listener = (): void => callback();
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
}

const desktopAPI: DesktopAPI = Object.freeze({
  stage: 'bridge',
  connect: () => ipcRenderer.invoke(CHANNELS.connect),
  getStatus: () => ipcRenderer.invoke(CHANNELS.status),
  getCurrentState: () => ipcRenderer.invoke(CHANNELS.currentState),
  register: (input: Parameters<DesktopAPI['register']>[0]) => ipcRenderer.invoke(CHANNELS.register, input),
  login: (input: Parameters<DesktopAPI['login']>[0]) => ipcRenderer.invoke(CHANNELS.login, input),
  logout: () => ipcRenderer.invoke(CHANNELS.logout),
  saveAnswer: (input: Parameters<DesktopAPI['saveAnswer']>[0]) => ipcRenderer.invoke(CHANNELS.saveAnswer, input),
  submitAttempt: (input: Parameters<DesktopAPI['submitAttempt']>[0]) => ipcRenderer.invoke(CHANNELS.submitAttempt, input),
  retryExam: (input: Parameters<DesktopAPI['retryExam']>[0]) => ipcRenderer.invoke(CHANNELS.retryExam, input),
  startPractice: (input: Parameters<DesktopAPI['startPractice']>[0]) => ipcRenderer.invoke(CHANNELS.startPractice, input),
  retryPractice: (input: Parameters<DesktopAPI['retryPractice']>[0]) => ipcRenderer.invoke(CHANNELS.retryPractice, input),
  getPracticeReceipt: (input: Parameters<DesktopAPI['getPracticeReceipt']>[0]) => ipcRenderer.invoke(CHANNELS.getPracticeReceipt, input),
  getExamReceipt: (input: Parameters<DesktopAPI['getExamReceipt']>[0]) => ipcRenderer.invoke(CHANNELS.getExamReceipt, input),
  getAttempt: (input: Parameters<DesktopAPI['getAttempt']>[0]) => ipcRenderer.invoke(CHANNELS.getAttempt, input),
  listAttemptItems: (input: Parameters<DesktopAPI['listAttemptItems']>[0]) => ipcRenderer.invoke(CHANNELS.listAttemptItems, input),
  listCatalog: (input: Parameters<DesktopAPI['listCatalog']>[0]) => ipcRenderer.invoke(CHANNELS.listCatalog, input),
  listAdminTopics: (input: Parameters<DesktopAPI['listAdminTopics']>[0]) => ipcRenderer.invoke(CHANNELS.listAdminTopics, input),
  createTopic: (input: Parameters<DesktopAPI['createTopic']>[0]) => ipcRenderer.invoke(CHANNELS.createTopic, input),
  updateTopic: (input: Parameters<DesktopAPI['updateTopic']>[0]) => ipcRenderer.invoke(CHANNELS.updateTopic, input),
  previewQuestionCsv: (input: Parameters<DesktopAPI['previewQuestionCsv']>[0]) => ipcRenderer.invoke(CHANNELS.previewQuestionCsv, input),
  createQuestion: (input: Parameters<DesktopAPI['createQuestion']>[0]) => ipcRenderer.invoke(CHANNELS.createQuestion, input),
  updateQuestion: (input: Parameters<DesktopAPI['updateQuestion']>[0]) => ipcRenderer.invoke(CHANNELS.updateQuestion, input),
  getBankReceipt: (input: Parameters<DesktopAPI['getBankReceipt']>[0]) => ipcRenderer.invoke(CHANNELS.getBankReceipt, input),
  listAdminQuestions: (input: Parameters<DesktopAPI['listAdminQuestions']>[0]) => ipcRenderer.invoke(CHANNELS.listAdminQuestions, input),
  listRooms: (input: Parameters<DesktopAPI['listRooms']>[0]) => ipcRenderer.invoke(CHANNELS.listRooms, input),
  getRoom: (input: Parameters<DesktopAPI['getRoom']>[0]) => ipcRenderer.invoke(CHANNELS.getRoom, input),
  getRoomReceipt: (input: Parameters<DesktopAPI['getRoomReceipt']>[0]) => ipcRenderer.invoke(CHANNELS.getRoomReceipt, input),
  getResult: (input: Parameters<DesktopAPI['getResult']>[0]) => ipcRenderer.invoke(CHANNELS.getResult, input),
  listHistory: (input: Parameters<DesktopAPI['listHistory']>[0]) => ipcRenderer.invoke(CHANNELS.listHistory, input),
  listResultItems: (input: Parameters<DesktopAPI['listResultItems']>[0]) => ipcRenderer.invoke(CHANNELS.listResultItems, input),
  getRoomResults: (input: Parameters<DesktopAPI['getRoomResults']>[0]) => ipcRenderer.invoke(CHANNELS.getRoomResults, input),
  createRoom: (input: Parameters<DesktopAPI['createRoom']>[0]) => ipcRenderer.invoke(CHANNELS.createRoom, input),
  configureRoom: (input: Parameters<DesktopAPI['configureRoom']>[0]) => ipcRenderer.invoke(CHANNELS.configureRoom, input),
  joinRoom: (input: Parameters<DesktopAPI['joinRoom']>[0]) => ipcRenderer.invoke(CHANNELS.joinRoom, input),
  leaveRoom: (input: Parameters<DesktopAPI['leaveRoom']>[0]) => ipcRenderer.invoke(CHANNELS.leaveRoom, input),
  cancelRoom: (input: Parameters<DesktopAPI['cancelRoom']>[0]) => ipcRenderer.invoke(CHANNELS.cancelRoom, input),
  startRoom: (input: Parameters<DesktopAPI['startRoom']>[0]) => ipcRenderer.invoke(CHANNELS.startRoom, input),
  endRoom: (input: Parameters<DesktopAPI['endRoom']>[0]) => ipcRenderer.invoke(CHANNELS.endRoom, input),
  getPendingOperations: () => ipcRenderer.invoke(CHANNELS.pending),
  onPendingChanged: (callback: () => void) => onChanged(CHANNELS.pendingChanged, callback),
  onStatusChanged: (callback: () => void) => onChanged(CHANNELS.statusChanged, callback),
  onDomainChanged: (callback: Parameters<DesktopAPI['onDomainChanged']>[0]) => {
    /** @brief Chỉ body public từ main; callback không nhận event có quyền Electron. */
    const listener = (_event: Electron.IpcRendererEvent, value: Parameters<typeof callback>[0]): void => callback(value);
    ipcRenderer.on(CHANNELS.domainChanged, listener);
    return () => {
      ipcRenderer.removeListener(CHANNELS.domainChanged, listener);
    };
  },
});
contextBridge.exposeInMainWorld('desktop', desktopAPI);
