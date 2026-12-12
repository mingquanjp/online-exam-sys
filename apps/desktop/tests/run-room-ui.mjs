import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
// Cùng Electron trong stack; hai cửa sổ ẩn, profile/DB thử được dọn sau chạy.
const child = spawn(require('electron'), [fileURLToPath(new URL('electron-room-ui.cjs', import.meta.url)), process.execPath],
  { shell: false, stdio: 'inherit' });
child.once('error', () => { process.exitCode = 1; });
child.once('exit', (code) => { process.exitCode = code ?? 1; });
