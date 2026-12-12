/* Chỉ khai báo DTO public; renderer/preload không import module Node. */
export interface User {
  user_id: string;
  username: string;
  display_name: string;
  role: 'USER' | 'ADMIN';
}

export interface ClientStatus {
  transport: 'DISCONNECTED' | 'CONNECTING' | 'HANDSHAKING' | 'CONNECTED' | 'RECONNECTING';
  auth: 'UNAUTHENTICATED' | 'PENDING' | 'AUTHENTICATED' | 'REAUTH_REQUIRED';
  user: User | null;
  server_instance_id: string | null;
  bridge: 'STARTING' | 'READY' | 'CLOSED';
}

export interface CurrentState {
  user: User;
  activity: { kind: 'NONE' | 'ROOM' | 'PRACTICE'; room_id: string | null; attempt_id: string | null };
  server_time_ms: number;
}

export type StateReply = Omit<Reply, 'body'> & { body: CurrentState | null };

export interface PendingOperation {
  request_id: string;
  operation_id: string | null;
  type: string;
  server_instance_id: string | null;
  resource_id: string | null;
  position: number | null;
  selected_option: string | null;
  status: 'PENDING' | 'UNKNOWN';
}

export interface Reply {
  request_id: string;
  operation_id: string | null;
  type: string;
  ok: boolean;
  effect: 'NONE' | 'APPLIED' | 'UNKNOWN';
  replayed: boolean;
  body: Record<string, unknown> | null;
  error: { code: string; message: string; retry_after_ms: number | null; details: Record<string, unknown> } | null;
}

export interface SaveAnswer {
  attempt_id: string;
  position: number;
  selected_option: 'A' | 'B' | 'C' | 'D';
  expected_revision: number;
}

export type Choice = SaveAnswer['selected_option'];
export type SavedAnswer = Pick<SaveAnswer, 'position' | 'selected_option'> & { revision: number; saved_at: number };
export type FinalizeReason = 'EARLY_SUBMIT' | 'TIME_EXPIRED' | 'HOST_END';
export interface SubmittedAttempt {
  attempt_id: string;
  state: 'FINALIZED';
  finalized_at: number;
  finalize_reason: FinalizeReason;
}
export type ExamReceipt = { type: 'answer.save'; body: SavedAnswer & { attempt_id: string } }
  | { type: 'attempt.submit'; body: SubmittedAttempt };
export interface AttemptView {
  attempt: { attempt_id: string; room_id: string | null; total_count: number; remaining_ms: number; writable: boolean;
    state: 'OPEN' | 'FINALIZED'; finalize_reason: FinalizeReason | null; result_available: boolean };
  answers: SavedAnswer[];
}
export interface AttemptItem {
  position: number;
  topic_name: string;
  difficulty: 'EASY' | 'MEDIUM' | 'HARD';
  prompt: string;
  options: Record<Choice, string>;
}
export interface AttemptPage {
  attempt_id: string;
  items: AttemptItem[];
  has_more: boolean;
  next_after_position: number | null;
}

export interface DesktopAPI {
  readonly stage: 'bridge';
  connect(): Promise<Reply>;
  getStatus(): Promise<ClientStatus>;
  getCurrentState(): Promise<StateReply>;
  register(input: { username: string; display_name: string; password: string }): Promise<Reply>;
  login(input: { username: string; password: string }): Promise<Reply>;
  logout(): Promise<Reply>;
  getAttempt(input: { attempt_id: string }): Promise<Omit<Reply, 'body'> & { body: AttemptView | null }>;
  listAttemptItems(input: { attempt_id: string; after_position: number; limit?: number }): Promise<Omit<Reply, 'body'> & { body: AttemptPage | null }>;
  saveAnswer(input: SaveAnswer): Promise<Omit<Reply, 'body'> & { body: (SavedAnswer & { attempt_id: string }) | null }>;
  submitAttempt(input: { attempt_id: string }): Promise<Omit<Reply, 'body'> & { body: SubmittedAttempt | null }>;
  getExamReceipt(input: { operation_id: string }): Promise<Omit<Reply, 'body'> & { body: { found: boolean; receipt: ExamReceipt | null } | null }>;
  getPendingOperations(): Promise<{ items: PendingOperation[] }>;
  onPendingChanged(callback: () => void): () => void;
  onStatusChanged(callback: () => void): () => void;
  onDomainChanged(callback: (event: { type: 'room.changed' | 'attempt.changed'; body: Record<string, unknown> }) => void): () => void;
}

// Tên channel cố định; không cung cấp invoke/send tổng quát cho renderer.
export const CHANNELS = {
  connect: 'exam:connect', status: 'exam:status', currentState: 'exam:current-state', register: 'exam:register', login: 'exam:login',
  logout: 'exam:logout', saveAnswer: 'exam:save-answer', pending: 'exam:pending',
  getAttempt: 'exam:attempt', listAttemptItems: 'exam:attempt-items',
  submitAttempt: 'exam:submit-attempt', getExamReceipt: 'exam:operation-get',
  pendingChanged: 'exam:pending-changed', statusChanged: 'exam:status-changed',
  domainChanged: 'exam:domain-changed',
} as const;
