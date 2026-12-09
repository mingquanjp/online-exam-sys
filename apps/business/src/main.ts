import 'node:sqlite';
import { serveBusiness } from './bridge/runtime.js';

const args = process.argv.slice(2);

if (args.length === 1 && args[0] === '--version') {
  process.stderr.write(
    `exam-business 0.1.0 | Node ${process.versions.node} | SQLite ${process.versions.sqlite}\n`,
  );
} else if (args.length === 3 && args[0] === '--serve' && args[1] === '--config') {
  serveBusiness(args[2]!);
} else {
  process.stderr.write('Usage: node dist/main.js --version | --serve --config <absolute-path>\n');
  process.exitCode = 1;
}
