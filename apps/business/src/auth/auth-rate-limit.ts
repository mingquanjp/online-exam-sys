/** @file Giới hạn tần suất thử xác thực theo IP, tách khỏi hàng đợi công việc mật khẩu. */

interface IpBucket {
  tokens: number;
  at: number;
}

export class AuthRateLimit {
  private readonly ips = new Map<string, IpBucket>();
  private readonly usernames = new Map<string, number[]>();

  /**
   * @brief Giới hạn job auth: IP 5/s burst 50, username 5/phút theo 03 §12.2.
   * @param ip Địa chỉ do C accept cung cấp, không đọc từ body NET.
   * @param username Username đã chuẩn hóa; token không hợp lệ chưa xác định được username.
   * @param now Milliseconds monotonic, không dùng giờ UTC của client.
   * @returns null khi được nhận, hoặc retry_after_ms trong 100..60000.
   */
  take(ip: string, username: string | null, now: number): number | null {
    // Xóa cửa sổ đã hết để tên/IP thử một lần không nằm trong RAM mãi.
    for (const [key, bucket] of this.ips) {
      if (now - bucket.at >= 10000) {
        this.ips.delete(key);
      }
    }
    for (const [key, attempts] of this.usernames) {
      const recent = attempts.filter((at) => now - at < 60000);
      if (recent.length === 0) {
        this.usernames.delete(key);
      } else {
        this.usernames.set(key, recent);
      }
    }
    const previous = this.ips.get(ip);
    let tokens = 50;
    if (previous !== undefined) {
      tokens = Math.min(50, previous.tokens + (now - previous.at) / 200);
    }
    this.ips.set(ip, { tokens, at: now });
    if (tokens < 1) {
      return Math.max(100, Math.ceil((1 - tokens) * 200));
    }
    // IP vẫn tính một lần thử nếu username đã bị giới hạn.
    this.ips.set(ip, { tokens: tokens - 1, at: now });
    if (username !== null) {
      const attempts = this.usernames.get(username) ?? [];
      if (attempts.length >= 5) {
        return Math.max(100, Math.ceil(60000 - (now - attempts[0])));
      }
      attempts.push(now);
      this.usernames.set(username, attempts);
    }
    return null;
  }
}
