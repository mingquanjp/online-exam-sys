/** @file Đo thời lượng tác vụ auth bằng queue hiện có trên dữ liệu giả, tách khỏi bài đo toàn hệ thống. */

import { performance } from 'node:perf_hooks';
import { PasswordQueue } from '../apps/business/dist/auth/password-queue.js';
import { SCRYPT_PROFILE } from '../apps/business/dist/auth/password.js';

// Password tổng hợp cố định chỉ dùng benchmark; không đọc credentials hoặc dữ liệu thật.
const queue = new PasswordQueue();
const rssBefore = process.memoryUsage().rss;
const start = performance.now();
const result = await new Promise((resolve) => {
  queue.submit('benchmark:1', { kind: 'hash', password: 'benchmark-fixture-password' }, resolve);
});
const elapsed = performance.now() - start;
queue.stop();
console.log(JSON.stringify({
  platform: process.platform, arch: process.arch, node: process.version, openssl: process.versions.openssl,
  profile: SCRYPT_PROFILE, jobs: 1, status: result.status, elapsed_ms: Number(elapsed.toFixed(3)),
  rss_before_bytes: rssBefore, rss_after_bytes: process.memoryUsage().rss,
  process_peak_rss_kib: process.resourceUsage().maxRSS,
}, null, 2));
if (result.status !== 'hashed') {
  process.exitCode = 1;
}
