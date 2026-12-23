/** @file Bổ sung kiểu cho window.desktop do preload cung cấp khi renderer chạy trong Electron. */

import type { DesktopAPI } from '../shared/desktop-api';

declare global {
  interface Window {
    desktop: DesktopAPI;
  }
}

export {};
