/** @file Giới hạn số tác vụ mật khẩu chạy và chờ để auth không chiếm hết tài nguyên của Node. */

import { performance } from 'node:perf_hooks';
import { hashPassword, passwordBuffer, verifyPassword } from './password.js';

export const PASSWORD_QUEUE_LIMITS = Object.freeze({ waiting: 64, timeout_ms: 60000 });
export type PasswordTask = { kind: 'hash'; password: unknown } |
  { kind: 'verify'; password: unknown; encoded: string };
export type PasswordWork = { kind: 'hash'; password: Buffer } |
  { kind: 'verify'; password: Buffer; encoded: string };
export type PasswordResult = { status: 'hashed'; encoded: string } | { status: 'verified'; matches: boolean };
export type PasswordCompletion = PasswordResult | { status: 'expired' | 'cancelled' | 'failed' };
export type PasswordAdmission = { status: 'accepted'; ticket: symbol; deadline: number } |
  { status: 'full' | 'connection_busy' | 'stopped' };
type PasswordRunner = (work: PasswordWork) => Promise<PasswordResult>;
type Completion = (result: PasswordCompletion) => void;
interface Job {
  ticket: symbol;
  connection: string;
  deadline: number;
  work: PasswordWork;
  complete: Completion | null;
  timer: ReturnType<typeof setTimeout> | undefined;
}

/** @brief Chỉ chạy primitive async; kết quả không chứa password và không có authority. */
async function runPassword(work: PasswordWork): Promise<PasswordResult> {
  if (work.kind === 'hash') {
    return { status: 'hashed', encoded: await hashPassword(work.password) };
  }
  return { status: 'verified', matches: await verifyPassword(work.password, work.encoded) };
}

/** Sở hữu buffer của job, slot chờ và slot đang chạy cho đến khi hoàn tất hoặc hủy. */
export class PasswordQueue {
  private readonly jobs = new Map<symbol, Job>();
  private readonly waiting: Job[] = [];
  private running: Job | null = null;
  private stopped = false;
  private readonly now: () => number;
  private readonly run: PasswordRunner;

  /**
   * @brief Tạo queue dùng chung cho auth; runtime dùng clock monotonic và scrypt thật.
   * @param testHooks Chỉ thay clock/runner khi test deadline mà không đợi 60 giây.
   * @param observe Callback đồng bộ chỉ đọc số đo test; không reenter/throw hoặc nhận password.
   */
  constructor(testHooks: { now?: () => number; run?: PasswordRunner } = {},
    private readonly observe?: (waiting: number, running: number) => void) {
    this.now = testHooks.now ?? (() => performance.now());
    this.run = testHooks.run ?? runPassword;
  }

  /** @brief Đếm slot thực; running vẫn là 1 khi job đã hủy nhưng callback chưa về. */
  get counts(): { running: number; waiting: number } {
    let running = 0;
    if (this.running !== null) {
      running = 1;
    }
    return { running, waiting: this.waiting.length };
  }

  /**
   * @brief Nhận tối đa một job/connection và một running + 64 waiting; input sai throw ValidationError.
   * @param connection Khóa nội bộ gồm connection_id/generation, do caller tạo, không do user khai.
   * @param task Password được validate/copy; queue không giữ chuỗi password gốc.
   * @param complete Enqueue completion vào dispatcher, không throw/reenter queue hoặc tự cấp phiên.
   * @returns Ticket và deadline monotonic cục bộ; từ chối không giữ password/không gọi complete.
   * @note Dispatcher kiểm lại deadline/ticket/generation/active/auth_version trước áp dụng.
   */
  submit(connection: string, task: PasswordTask, complete: Completion): PasswordAdmission {
    if (this.stopped) {
      return { status: 'stopped' };
    }
    this.expire();
    if ([...this.jobs.values()].some((job) => job.connection === connection)) {
      return { status: 'connection_busy' };
    }
    if (this.running && this.waiting.length >= PASSWORD_QUEUE_LIMITS.waiting) {
      return { status: 'full' };
    }

    const password = passwordBuffer(task.password);
    let work: PasswordWork;
    if (task.kind === 'hash') {
      work = { kind: 'hash', password };
    } else {
      work = { kind: 'verify', password, encoded: task.encoded };
    }
    const ticket = Symbol('password-job');
    const job: Job = { ticket, connection, work, deadline: this.now() + PASSWORD_QUEUE_LIMITS.timeout_ms,
      complete, timer: undefined };
    this.jobs.set(ticket, job);
    this.waiting.push(job);
    this.observe?.(this.waiting.length, this.counts.running);
    this.armTimer(job);
    this.pump();
    return { status: 'accepted', ticket, deadline: job.deadline };
  }

  /** @brief Hủy bằng ticket; job đang chạy giữ buffer/slot tới callback thật, không response hai lần. */
  cancel(ticket: symbol): void {
    const job = this.jobs.get(ticket);
    if (job) {
      this.finish(job, { status: 'cancelled' });
    }
    this.pump();
  }

  /** @brief Timer gọi để kết thúc job quá hạn; test clock điều khiển cũng gọi được trực tiếp. */
  expire(): void {
    const now = this.now();
    for (const job of [...this.jobs.values()]) {
      if (now >= job.deadline) {
        this.finish(job, { status: 'expired' });
      }
    }
    this.pump();
  }

  /** @brief Dừng nhận việc, hủy các job; vẫn chờ callback running để dọn buffer an toàn. */
  stop(): void {
    this.stopped = true;
    for (const job of [...this.jobs.values()]) this.finish(job, { status: 'cancelled' });
  }

  /** @brief Timer chỉ đánh thức; clock monotonic quyết định hạn và đặt lại nếu timer tới sớm. */
  private armTimer(job: Job): void {
    job.timer = setTimeout(() => {
      this.expire();
      if (job.complete) {
        this.armTimer(job);
      }
    }, Math.max(1, Math.ceil(job.deadline - this.now())));
    job.timer.unref();
  }

  /** @brief Chốt logic đúng một lần; không xóa buffer còn đang được scrypt mượn. */
  private finish(job: Job, result: PasswordCompletion): void {
    const complete = job.complete;
    if (!complete) {
      return;
    }
    job.complete = null;
    clearTimeout(job.timer);
    if (job !== this.running) {
      const index = this.waiting.indexOf(job);
      if (index !== -1) {
        this.waiting.splice(index, 1);
      }
      job.work.password.fill(0);
      this.jobs.delete(job.ticket);
    }
    complete(result);
  }

  /** @brief Chỉ khởi chạy một primitive; job chờ hết hạn không được gọi scrypt. */
  private pump(): void {
    if (this.running || this.stopped) {
      return;
    }
    const job = this.waiting.shift();
    if (!job) {
      return;
    }
    if (this.now() >= job.deadline) {
      this.finish(job, { status: 'expired' });
      this.pump();
      return;
    }
    this.running = job;
    this.observe?.(this.waiting.length, this.counts.running);
    // Bắt cả lỗi đồng bộ của API lẫn Promise reject mà không đưa secret vào completion.
    try {
      this.run(job.work).then((result) => this.completed(job, result),
        () => this.completed(job, { status: 'failed' }));
    } catch {
      this.completed(job, { status: 'failed' });
    }
  }

  /** @brief Callback thật trả slot; callback muộn chỉ cleanup, không hoàn tất logic lần hai. */
  private completed(job: Job, result: PasswordCompletion): void {
    if (this.now() >= job.deadline) {
      this.finish(job, { status: 'expired' });
    } else {
      this.finish(job, result);
    }
    job.work.password.fill(0);
    this.jobs.delete(job.ticket);
    this.running = null;
    this.pump();
  }
}
