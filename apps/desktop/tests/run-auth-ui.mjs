import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
// Cùng runtime Electron đã cài; cửa sổ test ẩn, profile/DB riêng trong tmp.
for (const mode of ['fixture', 'real']) {
  const code = await new Promise((done) => {
    const child = spawn(require('electron'), [fileURLToPath(new URL('electron-auth-ui.cjs', import.meta.url)), process.execPath, mode],
      { shell: false, stdio: 'inherit' });
    child.once('error', () => done(1));
    child.once('exit', done);
  });
  if (code !== 0) {
    process.exitCode = 1;
    break;
  }
}
