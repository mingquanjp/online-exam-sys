/** @file Đọc vector chung với loader C và kiểm đường dẫn độc lập với thư mục làm việc. */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { ConfigError, parseServerConfig, parseClientConfig, loadServerConfig, checkServerRelations, checkClientRelations } from '../dist/config/config.js';

const fixtures = new URL('../../../tests/fixtures/config/', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('manifest.json', fixtures)));
const rawServer = readFileSync(new URL('inputs/server-minimal.json', fixtures));
const rawClient = readFileSync(new URL('inputs/client-minimal.json', fixtures));
const configPath = '/workspace/online-exam-sys/config/server.local.json';
for (const vector of manifest.cases) {
  test(`V03 TS: ${vector.id}`, () => {
    const raw = readFileSync(new URL(vector.input, fixtures));
    const parse = () => vector.kind === 'server' ? parseServerConfig(raw, vector.config_path) : parseClientConfig(raw);
    if (vector.expected.accept) {
      assert.deepEqual(parse(), JSON.parse(readFileSync(new URL(vector.effective_config, fixtures))));
    } else {
      const choices = [vector.expected, ...(vector.expected.alternatives ?? [])];
      assert.throws(parse, (error) => error instanceof ConfigError && choices.some((expected) =>
        error.category === expected.category && (!Object.hasOwn(expected, 'field') || error.field === expected.field)));
    }
  });
}

test('file loader đọc cùng absolute config từ hai cwd khác nhau, không chạm DB', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'exam-config-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const filename = join(directory, 'server.json');
  writeFileSync(filename, rawServer);
  const expected = loadServerConfig(filename);
  const moduleUrl = new URL('../dist/config/config.js', import.meta.url).href;
  for (const cwd of [directory, tmpdir()]) {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e',
      `import {loadServerConfig} from ${JSON.stringify(moduleUrl)}; console.log(JSON.stringify(loadServerConfig(process.argv[1])));`, filename], { cwd, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), expected);
  }
  assert.throws(() => loadServerConfig(join(directory, 'absent.json')), (e) => e.category === 'read');
  writeFileSync(filename, '{bad');
  assert.throws(() => loadServerConfig(filename), (e) => e.category === 'json');
});

test('relations có nhánh kiểm thực, không nới fixed profile production', () => {
  const config = parseServerConfig(rawServer, configPath);
  for (const patch of [
    { max_unauthenticated_connections: 129 }, { peer_idle_timeout_ms: 10000 },
    { tx_queue_max_bytes: 8192 + 65539 }, { command_queue_max_bytes: 524288 + 69635 },
    { completion_queue_max_bytes: 524288 + 69635 },
  ]) assert.throws(() => checkServerRelations({ ...config, ...patch }), (e) => e.category === 'relation');
  assert.throws(() => checkClientRelations({ ...parseClientConfig(rawClient), ipc_tx_max_bytes: 65539 }), (e) => e.category === 'relation');
});

test('strict guard được tái sử dụng cho UTF-8, depth, escape và khóa trùng', () => {
  for (const raw of [Buffer.from([0xff]), Buffer.from('{"x":"\\ud800"}'), Buffer.from('{"x":"\\u0000"}'),
    Buffer.from('{"x":' + '['.repeat(16) + '0' + ']'.repeat(16) + '}')]) {
    assert.throws(() => parseServerConfig(raw, configPath), (e) => e.category === 'json');
  }
  assert.throws(() => parseClientConfig(Buffer.from('{"server_host":"127.0.0.1","server_port":1,"server_port":2}')), (e) => e.category === 'duplicate' && e.field === null);
});

test('path giữ whitespace, không expand shell, kiểm bound trước và sau resolve', () => {
  const input = JSON.parse(rawServer);
  const parse = (patch) => parseServerConfig(Buffer.from(JSON.stringify({ ...input, ...patch })), configPath);
  assert.equal(parse({ database_path: '~/$HOME/db' }).database_path, '/workspace/online-exam-sys/config/~/$HOME/db');
  assert.throws(() => parse({ database_path: ' '.repeat(10) }), (e) => e.field === 'database_path');
  assert.throws(() => parse({ database_path: 'x'.repeat(4096) }), (e) => e.category === 'bound');
  assert.throws(() => parse({ node_executable: './node' }), (e) => e.field === 'node_executable');
  assert.throws(() => parse({ bind_host: 'host:5550' }), (e) => e.field === 'bind_host');
  assert.equal(parse({ bind_host: '::' }).bind_host, '::');
  assert.throws(() => parse({ bind_host: 'host\u00a0name' }), (e) => e.field === 'bind_host');
  assert.throws(() => parse({ database_path: '\u00a0' }), (e) => e.field === 'database_path');
  assert.equal(parseServerConfig(Buffer.from(JSON.stringify({ ...input, database_path: 'bbbbbbbbbbbbbbbbbbbb/../../db' })), '/' + 'x'.repeat(4080) + '/s.json').database_path, '/db');
  assert.throws(() => parseServerConfig(rawServer, 'relative.json'), (e) => e.field === 'config_path');
  assert.throws(() => parse({ ['extra\n']: 'private-value' }), (e) => e.category === 'unknown' && e.field === null && !e.message.includes('private-value'));
});

// Test này giữ file config tách khỏi wire: không tự áp cap NET lên file local.
test('config nhiều JSON whitespace không bị nhầm là frame NET quá cap', () => {
  assert.equal(parseServerConfig(Buffer.concat([rawServer, Buffer.alloc(65536, 32)]), configPath).port, 5550);
});
