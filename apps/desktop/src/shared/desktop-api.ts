import type { CsvPreview } from './question-csv';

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
  base_revision?: number;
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
export interface PublishedResult {
  attempt_id: string;
  kind: 'EXAM' | 'PRACTICE';
  room_id: string | null;
  finalized_at: number;
  finalize_reason: FinalizeReason;
  score: { correct_count: number; total_count: number; score_text: string };
}
export interface ResultItem {
  position: number;
  selected_option: Choice | null;
  is_correct: boolean;
  correct_option?: Choice;
}
export interface ResultItemPage {
  attempt_id: string;
  items: ResultItem[];
  has_more: boolean;
  next_after_position: number | null;
}
export interface RoomResults {
  room_id: string;
  items: { user: User; result: PublishedResult }[];
}
export interface SubmittedAttempt {
  attempt_id: string;
  state: 'FINALIZED';
  finalized_at: number;
  finalize_reason: FinalizeReason;
}
export type PracticeReceipt = { type: 'practice.start'; body: { attempt: AttemptView['attempt'] } };
export type RoomReceipt = {
  type: 'room.create' | 'room.configure' | 'room.join' | 'room.leave' | 'room.cancel' | 'room.start' | 'room.end';
  body: { room_id: string } & Record<string, unknown>;
};
export type ExamReceipt = { type: 'answer.save'; body: SavedAnswer & { attempt_id: string } }
  | { type: 'attempt.submit'; body: SubmittedAttempt };
export interface AttemptView {
  attempt: { attempt_id: string; room_id: string | null; total_count: number; remaining_ms: number; writable: boolean;
    state: 'OPEN' | 'FINALIZED'; finalized_at: number | null; finalize_reason: FinalizeReason | null; result_available: boolean };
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

export type RoomState = 'WAITING' | 'RUNNING' | 'ENDED' | 'CANCELLED';
export interface RoomConfig {
  topic_id: string | null;
  easy_count: number;
  medium_count: number;
  hard_count: number;
  duration_seconds: number;
}
export interface RoomSummary {
  room_id: string;
  name: string;
  owner: User;
  state: RoomState;
  member_count: number;
  capacity: number;
  config: RoomConfig;
  config_version: number;
  created_at: number;
  waiting_expires_at: number;
  cancelled_at: number | null;
  cancel_reason: 'HOST_CANCEL' | 'WAIT_TIMEOUT' | null;
  started_at: number | null;
  deadline_at: number | null;
  ended_at: number | null;
}
export interface RoomView {
  room: RoomSummary;
  members: { user: User; is_owner: boolean; connected: boolean }[];
  my_attempt_id: string | null;
  server_time_ms: number;
  remaining_ms: number | null;
  waiting_remaining_ms: number | null;
  accepts_members: boolean;
}
export interface RoomPage extends Page<RoomSummary> {
  directory?: { counts: Record<RoomState | 'ALL' | 'OPEN', number>; remaining_ms: (number | null)[] };
}
export interface Page<T> { items: T[]; next_after: string | null; has_more: boolean }
export type Difficulty = AttemptItem['difficulty'];
export interface QuestionFilter {
  topic_id: string | null;
  difficulty: Difficulty | null;
  active: boolean | null;
  after_id: string | null;
  limit?: number;
}
export interface QuestionDraft {
  topic_id: string;
  difficulty: Difficulty;
  prompt: string;
  options: Record<Choice, string>;
  correct_option: Choice;
  active: boolean;
}
export type QuestionListItem = QuestionDraft & { question_id: string; version: number };
export interface AdminTopic { topic_id: string; name: string; active: boolean; version: number }
export type TopicUpdate = Pick<AdminTopic, 'topic_id' | 'name' | 'active'> & { expected_version: number };
export type QuestionUpdate = QuestionDraft & { question_id: string; expected_version: number };
export type BankReceipt = { type: 'admin.topic.create' | 'admin.topic.update'; body: { topic_id: string; version: number } }
  | { type: 'admin.question.create' | 'admin.question.update'; body: { question_id: string; version: number } };
export interface Available { easy: number; medium: number; hard: number }
export interface Topic { topic_id: string; name: string; available: Available }
export type CatalogPage = Page<Topic> & { all_available: Available };
export type BodyReply<T> = Omit<Reply, 'body'> & { body: T | null };
export interface RoomDraft { name: string; config: RoomConfig }
export interface ConfigureRoom extends RoomDraft { room_id: string; expected_config_version: number }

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
  listCatalog(input: { after_id: string | null; limit?: number }): Promise<BodyReply<CatalogPage>>;
  listAdminTopics(input: { active: boolean | null; after_id: string | null; limit?: number }): Promise<BodyReply<Page<AdminTopic>>>;
  createTopic(input: { name: string }): Promise<Reply>;
  updateTopic(input: TopicUpdate): Promise<Reply>;
  previewQuestionCsv(input: { text: string; topic_id: string; active: boolean }): Promise<CsvPreview>;
  createQuestion(input: QuestionDraft): Promise<Reply>;
  updateQuestion(input: QuestionUpdate): Promise<Reply>;
  getBankReceipt(input: { operation_id: string }): Promise<BodyReply<{ found: boolean; receipt: BankReceipt | null }>>;
  listAdminQuestions(input: QuestionFilter): Promise<BodyReply<Page<QuestionListItem>>>;
  listRooms(input: { state: RoomState | null; after_id: string | null; limit?: number;
    directory?: { query: string; open_only: boolean } }): Promise<BodyReply<RoomPage>>;
  getRoom(input: { room_id: string }): Promise<BodyReply<RoomView>>;
  getRoomReceipt(input: { operation_id: string }): Promise<BodyReply<{ found: boolean; receipt: RoomReceipt | null }>>;
  getResult(input: { attempt_id: string }): Promise<BodyReply<{ result: PublishedResult }>>;
  listResultItems(input: { attempt_id: string; after_position: number; limit?: number }): Promise<BodyReply<ResultItemPage>>;
  listHistory(input: { after_id: string | null; limit?: number }): Promise<BodyReply<Page<PublishedResult>>>;
  getRoomResults(input: { room_id: string }): Promise<BodyReply<RoomResults>>;
  createRoom(input: RoomDraft): Promise<BodyReply<{ room_id: string; config_version: number }>>;
  configureRoom(input: ConfigureRoom): Promise<BodyReply<{ room_id: string; config_version: number }>>;
  joinRoom(input: { room_id: string }): Promise<Reply>;
  leaveRoom(input: { room_id: string }): Promise<Reply>;
  cancelRoom(input: { room_id: string }): Promise<Reply>;
  startRoom(input: { room_id: string; expected_config_version: number }): Promise<Reply>;
  endRoom(input: { room_id: string }): Promise<Reply>;
  submitAttempt(input: { attempt_id: string }): Promise<Omit<Reply, 'body'> & { body: SubmittedAttempt | null }>;
  retryExam(input: { operation_id: string }): Promise<Reply>;
  startPractice(input: { config: RoomConfig }): Promise<BodyReply<PracticeReceipt['body']>>;
  retryPractice(input: { operation_id: string }): Promise<BodyReply<PracticeReceipt['body']>>;
  getPracticeReceipt(input: { operation_id: string }): Promise<BodyReply<{ found: boolean; receipt: PracticeReceipt | null }>>;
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
  startPractice: 'exam:practice-start', retryPractice: 'exam:practice-retry', getPracticeReceipt: 'exam:practice-receipt',
  retryExam: 'exam:retry-exam', submitAttempt: 'exam:submit-attempt', getExamReceipt: 'exam:operation-get',
  pendingChanged: 'exam:pending-changed', statusChanged: 'exam:status-changed',
  domainChanged: 'exam:domain-changed',
  listCatalog: 'exam:catalog', listRooms: 'exam:rooms', getRoom: 'exam:room',
  getRoomReceipt: 'exam:room-receipt',
  listAdminTopics: 'exam:listAdminTopics',
  createTopic: 'exam:createTopic',
  updateTopic: 'exam:updateTopic',
  previewQuestionCsv: 'exam:preview-question-csv',
  createQuestion: 'exam:createQuestion',
  updateQuestion: 'exam:updateQuestion',
  getBankReceipt: 'exam:getBankReceipt',
  listAdminQuestions: 'exam:admin-question-list',
  listHistory: 'exam:history', listResultItems: 'exam:result-items',
  getResult: 'exam:result', getRoomResults: 'exam:room-results',
  createRoom: 'exam:room-create', configureRoom: 'exam:room-configure', joinRoom: 'exam:room-join',
  leaveRoom: 'exam:room-leave', cancelRoom: 'exam:room-cancel', startRoom: 'exam:room-start', endRoom: 'exam:room-end',
} as const;
