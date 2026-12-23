/** @file Đọc và kiểm cấu hình Node theo cùng contract với loader C, dùng vị trí file config làm gốc đường dẫn. */

import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { posix as path } from 'node:path';
import { decodeJsonObject } from '../validation/strict-json.js';
import { exactKeys, integer, optionalInteger, text, ValidationError, type JsonObject } from '../validation/schema.js';

/** @brief Lỗi cấu hình chỉ giữ field schema và lý do, không giữ giá trị hay nội dung file. */
export class ConfigError extends Error {
  /** @brief Tạo diagnostic không chứa nội dung file hoặc giá trị cấu hình. */
  constructor(readonly category: string, readonly field: string | null = null) {
    super(`Config: ${field ?? 'file'} (${category})`);
    this.name = 'ConfigError';
  }
}

const serverDefaults = {
  max_active_users: 50, max_connections: 128, max_unauthenticated_connections: 64,
  max_payload_bytes: 65536, rx_frame_timeout_ms: 10000, heartbeat_interval_ms: 10000,
  peer_idle_timeout_ms: 35000, tx_queue_max_bytes: 131072,
  command_queue_max_bytes: 8388608, completion_queue_max_bytes: 8388608,
  waiting_room_timeout_seconds: 1800, business_startup_timeout_ms: 10000,
  business_shutdown_timeout_ms: 10000, bridge_max_payload_bytes: 69632,
};
const clientDefaults = {
  connect_timeout_ms: 5000, request_timeout_ms: 5000, max_payload_bytes: 65536, ipc_tx_max_bytes: 262144,
};
export type ServerConfig = typeof serverDefaults & {
  bind_host: string; port: number; database_path: string; log_directory: string;
  node_executable: string; business_entry_path: string;
};
export type ClientConfig = typeof clientDefaults & { server_host: string; server_port: number };

/** @brief Đọc chuỗi theo helper chung, chuyển lỗi về vocabulary config. */
function stringField(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string') {
    throw new ConfigError('type', field);
  }
  try { return text(value, field, 1, max); }
  catch { throw new ConfigError('string', field); }
}

/** @brief Ghép từ config dir và normalize lexical; không đụng filesystem hay expand shell. */
export function resolveConfigPath(value: unknown, configPath: string, field: string): string {
  const raw = stringField(value, field, 4096);
  if (!raw.trim()) {
    throw new ConfigError('string', field);
  }
  const resolved = path.resolve(path.dirname(configPath), raw);
  if (Buffer.byteLength(resolved) > 4096) {
    throw new ConfigError('bound', field);
  }
  return resolved;
}

/** @brief Kiểm host, dùng isIP có sẵn để phân biệt IPv4/IPv6 với hostname. */
function host(value: unknown, field: string, client: boolean): string {
  const result = stringField(value, field, 255);
  if (/\s|[\x00-\x1f\x7f/]/u.test(result) || result.includes('://')) {
    throw new ConfigError('string', field);
  }
  const version = isIP(result);
  let invalidHost: boolean;
  if (client) {
    invalidHost = version !== 4 || result === '0.0.0.0';
  } else {
    invalidHost = version === 0 && /[:\[\]]/.test(result);
  }
  if (invalidHost) {
    throw new ConfigError('string', field);
  }
  return result;
}

/** @brief Kiểm số theo giá trị; default chỉ áp khi không có own key. */
function numberField(row: JsonObject, field: string, min: number, max: number, fallback?: number): number {
  if (!Object.hasOwn(row, field) && fallback === undefined) {
    throw new ConfigError('missing', field);
  }
  if (Object.hasOwn(row, field) && (typeof row[field] !== 'number' || !Number.isInteger(row[field]))) {
    throw new ConfigError('type', field);
  }
  try {
    if (fallback === undefined) {
      return integer(row[field], min, max, field);
    }
    return optionalInteger(row, field, fallback, min, max);
  } catch { throw new ConfigError('bound', field); }
}

/** @brief Kiểm các quan hệ độc lập với fixed profile, để không giấu lỗi quan hệ sau default. */
export function checkServerRelations(config: ServerConfig): void {
  if (config.max_unauthenticated_connections > config.max_connections) {
    throw new ConfigError('relation', 'max_unauthenticated_connections');
  }
  if (config.peer_idle_timeout_ms <= config.heartbeat_interval_ms) {
    throw new ConfigError('relation', 'peer_idle_timeout_ms');
  }
  if (config.tx_queue_max_bytes - 8192 < config.max_payload_bytes + 4) {
    throw new ConfigError('relation', 'tx_queue_max_bytes');
  }
  for (const field of ['command_queue_max_bytes', 'completion_queue_max_bytes'] as const) {
    if (config[field] - 524288 < config.bridge_max_payload_bytes + 4) {
      throw new ConfigError('relation', field);
    }
  }
}

/** @brief Kiểm queue IPC phải chứa được frame tối đa, gồm 4 byte header. */
export function checkClientRelations(config: ClientConfig): void {
  if (config.ipc_tx_max_bytes < config.max_payload_bytes + 4) {
    throw new ConfigError('relation', 'ipc_tx_max_bytes');
  }
}

/** @brief Kiểm tập khóa qua helper chung; chỉ nêu key lạ nếu là identifier ASCII ngắn. */
function keys(row: JsonObject, required: string[], optional: string[]): void {
  try { exactKeys(row, required, optional); }
  catch (error) {
    if (error instanceof ValidationError && required.includes(error.field ?? '')) {
      throw new ConfigError('missing', error.field);
    }
    const key = Object.keys(row).find((key) => !required.includes(key) && !optional.includes(key));
    let safeKey: string | null = null;
    if (key && /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.exec(key)?.[0] === key) {
      safeKey = key;
    }
    throw new ConfigError('unknown', safeKey);
  }
}

/** @brief Decode bằng guard SCRUM-12, không mất duplicate keys trước JSON.parse.
 * @note File config dùng schema riêng. Giới hạn wire hiện có không được áp ngầm lên file local.
 */
function decode(bytes: Uint8Array): JsonObject {
  try { return decodeJsonObject(bytes, { bytes: bytes.byteLength, depth: 16 }); }
  catch (error) {
    let category = 'json';
    let field: string | null = null;
    if (error instanceof ValidationError) {
      field = error.field;
      if (error.reason === 'DUPLICATE_KEY') {
        category = 'duplicate';
      }
    }
    throw new ConfigError(category, field);
  }
}

/** @brief Tạo effective server config từ raw bytes, không mở DB hoặc tạo tiến trình.
 * @param bytes Buffer borrowed; parser không sửa hoặc giữ buffer sau lời gọi.
 * @param configPath Absolute path file đã chọn bởi C, dùng làm gốc resolve path.
 * @returns Object đủ 20 field V03; lỗi guard/schema/path ném ConfigError.
 */
export function parseServerConfig(bytes: Uint8Array, configPath: string): ServerConfig {
  stringField(configPath, 'config_path', 4096);
  if (!path.isAbsolute(configPath)) {
    throw new ConfigError('string', 'config_path');
  }
  const row = decode(bytes);
  keys(row, ['bind_host', 'port', 'database_path', 'log_directory'], [...Object.keys(serverDefaults), 'node_executable', 'business_entry_path']);
  const numbers = { ...serverDefaults };
  for (const field of Object.keys(serverDefaults) as (keyof typeof serverDefaults)[]) {
    const timeout = field === 'business_startup_timeout_ms' || field === 'business_shutdown_timeout_ms';
    let min = serverDefaults[field];
    let max = serverDefaults[field];
    if (timeout) {
      min = 1000;
      max = 60000;
    }
    numbers[field] = numberField(row, field, min, max, serverDefaults[field]);
  }
  let executable = 'node';
  if (Object.hasOwn(row, 'node_executable')) {
    executable = stringField(row.node_executable, 'node_executable', 4096);
  }
  if (executable !== 'node' && !path.isAbsolute(executable)) {
    throw new ConfigError('string', 'node_executable');
  }
  const bindHost = host(row.bind_host, 'bind_host', false);
  const port = numberField(row, 'port', 1, 65535);
  const databasePath = resolveConfigPath(row.database_path, configPath, 'database_path');
  const logDirectory = resolveConfigPath(row.log_directory, configPath, 'log_directory');
  let nodeExecutable = executable;
  if (executable !== 'node') {
    nodeExecutable = resolveConfigPath(executable, configPath, 'node_executable');
  }
  let businessEntry: unknown = '../apps/business/dist/main.js';
  if (Object.hasOwn(row, 'business_entry_path')) {
    businessEntry = row.business_entry_path;
  }
  const businessEntryPath = resolveConfigPath(businessEntry, configPath, 'business_entry_path');
  const config: ServerConfig = {
    ...numbers, bind_host: bindHost, port, database_path: databasePath,
    log_directory: logDirectory, node_executable: nodeExecutable, business_entry_path: businessEntryPath,
  };
  checkServerRelations(config);
  return config;
}

/** @brief Cấu hình client dùng chung vectors; Node business chỉ dùng loader server. */
export function parseClientConfig(bytes: Uint8Array): ClientConfig {
  const row = decode(bytes);
  keys(row, ['server_host', 'server_port'], Object.keys(clientDefaults));
  const config: ClientConfig = {
    ...clientDefaults, server_host: host(row.server_host, 'server_host', true), server_port: numberField(row, 'server_port', 1, 65535),
  };
  for (const field of Object.keys(clientDefaults) as (keyof typeof clientDefaults)[]) {
    config[field] = numberField(row, field, clientDefaults[field], clientDefaults[field], clientDefaults[field]);
  }
  checkClientRelations(config);
  return config;
}

/** @brief Đọc đúng file được chọn; lỗi không fallback, không mở DB hoặc resolve symlink.
 * @param configPath Absolute path do C chọn; path tương đối tính từ cwd lần gọi.
 * @returns Effective server config; lỗi đọc/parse/schema ném ConfigError an toàn.
 */
export function loadServerConfig(configPath: string): ServerConfig {
  const absolutePath = path.resolve(configPath);
  let bytes: Buffer;
  try { bytes = readFileSync(absolutePath); }
  catch { throw new ConfigError('read'); }
  return parseServerConfig(bytes, absolutePath);
}
