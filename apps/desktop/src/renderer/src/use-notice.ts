/** @file Quản lý vòng đời thông báo ngắn qua timer và cleanup của React. */

import { useEffect, useState } from 'react';

const NOTICE_DURATION_MS = 6000;

type Notice = { text: string; autoDismiss?: boolean; tone?: 'success' | 'warning' | 'error' };

/**
 * @brief Chỉ tự ẩn phản hồi được đánh dấu.
 * @return Thông báo hiện tại và hàm cập nhật cho màn đang hiển thị.
 */
export function useNotice() {
  const [notice, setNotice] = useState<Notice | null>(null);

  useEffect(() => {
    if (!notice?.autoDismiss) {
      return;
    }
    const timer = window.setTimeout(() => {
      setNotice((current) => {
        if (current === notice) {
          return null;
        }
        return current;
      });
    }, NOTICE_DURATION_MS);
    return () => window.clearTimeout(timer);
  }, [notice]);

  return [notice, setNotice] as const;
}
