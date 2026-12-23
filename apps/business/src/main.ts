/** @file Chọn chế độ serve, version hoặc công cụ offline của tiến trình Node do launcher gọi. */

import 'node:sqlite';
import { runCreateAdmin } from './admin/create-admin.js';
import { runColdBackup } from './admin/cold-backup.js';
import { runSeed } from './admin/seed.js';
import { serveBusiness } from './bridge/runtime.js';

const args = process.argv.slice(2);

if (args.length === 1 && args[0] === '--version') {
  process.stderr.write(
    `exam-business 0.1.0 | Node ${process.versions.node} | SQLite ${process.versions.sqlite}\n`,
  );
} else if (args.length === 3 && args[0] === '--serve' && args[1] === '--config') {
  serveBusiness(args[2]!);
} else if (args.length === 4 && args[0] === '--seed' && args[2] === '--config') {
  await runSeed(args[3]!, args[1]!);
} else if (args.length === 3 && args[0] === '--create-admin' && args[1] === '--config') {
  await runCreateAdmin(args[2]!);
} else if (args.length === 4 && (args[0] === '--backup' || args[0] === '--restore') && args[2] === '--config') {
  await runColdBackup(args[3]!, args[1]!, args[0] === '--restore');
} else {
  process.stderr.write('Usage: node dist/main.js --version | --serve --config <absolute-path> | '
    + '--seed <F|S|M|E> --config <absolute-path> | --create-admin --config <absolute-path> | '
    + '--backup <archive> --config <absolute-path> | --restore <archive> --config <absolute-path>\n');
  process.exitCode = 1;
}
