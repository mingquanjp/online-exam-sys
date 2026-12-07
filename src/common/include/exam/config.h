/** @file config.h
 * @brief Loader cấu hình V03 dùng guard JSON SCRUM-35, không mở socket hoặc DB.
 */
#ifndef EXAM_CONFIG_H
#define EXAM_CONFIG_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <cJSON.h>

#define CONFIG_PATH_BYTES 4096
#define CONFIG_HOST_BYTES 255

typedef struct {
    const char *category;
    char field[65]; /* Bản sao tên an toàn, rỗng khi lỗi file/guard chưa xác định field. */
} ConfigError;

typedef struct {
    char bind_host[CONFIG_HOST_BYTES + 1];
    char database_path[CONFIG_PATH_BYTES + 1];
    char log_directory[CONFIG_PATH_BYTES + 1];
    char node_executable[CONFIG_PATH_BYTES + 1];
    char business_entry_path[CONFIG_PATH_BYTES + 1];
    uint32_t port, max_active_users, max_connections, max_unauthenticated_connections;
    uint32_t max_payload_bytes, rx_frame_timeout_ms, heartbeat_interval_ms, peer_idle_timeout_ms;
    uint32_t tx_queue_max_bytes, command_queue_max_bytes, completion_queue_max_bytes;
    uint32_t waiting_room_timeout_seconds, business_startup_timeout_ms, business_shutdown_timeout_ms;
    uint32_t bridge_max_payload_bytes;
} ServerConfig;

typedef struct {
    char server_host[CONFIG_HOST_BYTES + 1];
    uint32_t server_port, connect_timeout_ms, request_timeout_ms, max_payload_bytes, ipc_tx_max_bytes;
} ClientConfig;

/* Input phải là cây đã qua strict UTF-8/JSON guard T44 (không BOM/NUL/surrogate,
 * duplicate decoded key/depth/trailing JSON). Các hàm này không nhận raw bytes.
 * Borrow root trong lời gọi; out do caller sở hữu, chỉ dùng khi trả true.
 * error không giữ pointer vào root, không free field riêng.
 * config_path absolute đã chọn, không realpath hay kiểm tài nguyên tồn tại.
 * Caller không được thay boundary T44 bằng cJSON_Parse đơn thuần trong production.
 */
bool config_server_from_object(const cJSON *root, const char *config_path, ServerConfig *out, ConfigError *error);
bool config_client_from_object(const cJSON *root, ClientConfig *out, ConfigError *error);

/* Parse raw bytes bằng json_decode rồi schema riêng; không kiểm NET/BP envelope.
 * Borrow bytes, không giữ input/tree sau lời gọi. Chỉ dùng out khi true.
 * config_path của server phải absolute, chỉ dùng làm gốc resolve path.
 */
bool config_server_parse(const void *bytes, size_t length, const char *config_path,
                         ServerConfig *out, ConfigError *error);
bool config_client_parse(const void *bytes, size_t length, ClientConfig *out, ConfigError *error);

/* Đọc đúng file, không fallback; path tương đối của file tính từ cwd lúc gọi.
 * Path trong server config luôn tính từ thư mục file đã chọn. Caller nên truyền
 * absolute path để giữ cùng lựa chọn khi chuyển cho Node. Loader đóng file và
 * giải phóng buffer/tree cả khi lỗi; out/error đều do caller sở hữu.
 */
bool config_server_load(const char *config_path, ServerConfig *out, ConfigError *error);
bool config_client_load(const char *config_path, ClientConfig *out, ConfigError *error);

/* Kiểm quan hệ sau áp default; công khai để kiểm nhánh bị fixed bound che. */
bool config_server_relations(const ServerConfig *config, ConfigError *error);
bool config_client_relations(const ClientConfig *config, ConfigError *error);

#endif
