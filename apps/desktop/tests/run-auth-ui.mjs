/** @file Điểm chạy Electron test cho auth, ngân hàng và các ca phục hồi. */

import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
// Cùng runtime Electron đã cài; cửa sổ test ẩn, profile/DB riêng trong tmp.
const recovery = process.argv[2] === 'recovery';
const bankPagination = process.argv[2] === 'bank-pagination';
const bankForm = process.argv[2] === 'bank-form';
const bankCsv = process.argv[2] === 'bank-csv';
let modes = ['fixture', 'real'];
if (recovery || bankPagination || bankForm || bankCsv) {
  modes = ['real'];
}
for (const mode of modes) {
  const code = await new Promise((done) => {
    const child = spawn(require('electron'), [fileURLToPath(new URL('electron-auth-ui.cjs', import.meta.url)), process.execPath, mode],
      { shell: false, stdio: 'inherit', env: { ...process.env, EXAM_RECOVERY_TEST: String(Number(recovery)),
        EXAM_BANK_PAGINATION_TEST: String(Number(bankPagination)), EXAM_BANK_CSV_TEST: String(Number(bankCsv)), EXAM_BANK_FORM_TEST: String(Number(bankForm)) } });
    child.once('error', () => done(1));
    child.once('exit', done);
  });
  if (code !== 0) {
    process.exitCode = 1;
    break;
  }
}
