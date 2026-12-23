/** @file Điểm chạy Electron smoke cho preload, main và vòng đời client child. */

import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
// electron package trả đường binary đã cài; không tải/cài runtime trong test.
for (const mode of ['fixture', 'native']) {
  const passed = await new Promise((resolve) => {
    const child = spawn(require('electron'), [fileURLToPath(new URL('electron-bridge-smoke.cjs', import.meta.url)), process.execPath, mode],
      { shell: false, stdio: 'inherit' });
    child.once('error', () => {
      console.error('Cannot start installed Electron runtime');
      resolve(false);
    });
    child.once('exit', (code) => resolve(code === 0));
  });
  if (!passed) {
    process.exitCode = 1;
    break;
  }
}
