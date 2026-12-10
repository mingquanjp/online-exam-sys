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

export type Difficulty = 'EASY' | 'MEDIUM' | 'HARD';

export interface CatalogFilter {
  after_id: string | null;
  limit?: number;
}

export interface QuestionFilter extends CatalogFilter {
  topic_id: string | null;
  difficulty: Difficulty | null;
  active: boolean | null;
}

export interface QuestionListItem {
  question_id: string;
  topic_id: string;
  difficulty: Difficulty;
  prompt: string;
  active: boolean;
}

export interface CatalogTopic { topic_id: string; name: string }

export interface Page<T> { items: T[]; has_more: boolean; next_after: string | null }

type PageReply<T> = Omit<Reply, 'body'> & { body: Page<T> | null };

export interface DesktopAPI {
  readonly stage: 'bridge';
  connect(): Promise<Reply>;
  getStatus(): Promise<ClientStatus>;
  register(input: { username: string; display_name: string; password: string }): Promise<Reply>;
  login(input: { username: string; password: string }): Promise<Reply>;
  logout(): Promise<Reply>;
  saveAnswer(input: SaveAnswer): Promise<Reply>;
  listCatalog(input: CatalogFilter): Promise<PageReply<CatalogTopic>>;
  listAdminQuestions(input: QuestionFilter): Promise<PageReply<QuestionListItem>>;
  getPendingOperations(): Promise<{ items: PendingOperation[] }>;
  onPendingChanged(callback: () => void): () => void;
  onStatusChanged(callback: () => void): () => void;
  onDomainChanged(callback: (event: { type: 'room.changed' | 'attempt.changed'; body: Record<string, unknown> }) => void): () => void;
}

// Tên channel cố định; không cung cấp invoke/send tổng quát cho renderer.
export const CHANNELS = {
  connect: 'exam:connect', status: 'exam:status', register: 'exam:register', login: 'exam:login',
  logout: 'exam:logout', saveAnswer: 'exam:save-answer', pending: 'exam:pending',
  listCatalog: 'exam:catalog-list', listAdminQuestions: 'exam:admin-question-list',
  pendingChanged: 'exam:pending-changed', statusChanged: 'exam:status-changed',
  domainChanged: 'exam:domain-changed',
} as const;
