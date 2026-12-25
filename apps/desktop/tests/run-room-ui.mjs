/** @file Chọn kịch bản Electron cho phòng, bài làm, luyện tập và phân trang. */

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
// Cùng Electron trong stack; hai cửa sổ ẩn, profile/DB thử được dọn sau chạy.
const child = spawn(require('electron'), [fileURLToPath(new URL('electron-room-ui.cjs', import.meta.url)), process.execPath],
  { shell: false, stdio: 'inherit', env: { ...process.env,
    EXAM_PERSONAL_RESULTS_UI: String(Number(process.argv[2] === 'personal-results')),
    EXAM_LOBBY_UI: String(Number(process.argv[2] === 'lobby')),
    EXAM_RUNNING_ROOM_UI: String(Number(process.argv[2] === 'running-room')),
    EXAM_CANCELLATION_UI: String(Number(process.argv[2] === 'cancellation')),
    EXAM_ROOM_PAGINATION: String(Number(process.argv[2] === 'pagination')),
    EXAM_HISTORY_PAGINATION: String(Number(process.argv[2] === 'history-pagination')),
    EXAM_RECOVERY_DEADLINE: String(Number(process.argv[2] === 'deadline')),
    EXAM_PRACTICE_UI: String(Number(process.argv[2] === 'practice')),
    EXAM_ROOM_RECOVERY_UI: String(Number(process.argv[2] === 'room-recovery')),
  } });
child.once('error', () => { process.exitCode = 1; });
child.once('exit', (code) => { process.exitCode = code ?? 1; });
