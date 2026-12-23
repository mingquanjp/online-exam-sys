/** @file config.c
 * @brief Đọc và kiểm cấu hình C trước khi thiết lập transport hoặc khởi chạy Node.
 */

#include "exam/config.h"
#include "exam/validation.h"

#include <arpa/inet.h>
#include <float.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

/* Config dùng cùng depth JSON gốc 16, không chịu byte cap của frame NET/BP. */
#define CONFIG_JSON_DEPTH 16

static const char *server_keys[] = {
    "bind_host", "port", "database_path", "log_directory", "max_active_users",
    "max_connections", "max_unauthenticated_connections", "max_payload_bytes",
    "rx_frame_timeout_ms", "heartbeat_interval_ms", "peer_idle_timeout_ms", "tx_queue_max_bytes",
    "command_queue_max_bytes", "completion_queue_max_bytes", "waiting_room_timeout_seconds",
    "node_executable", "business_entry_path", "business_startup_timeout_ms",
    "business_shutdown_timeout_ms", "bridge_max_payload_bytes"
};
static const char *client_keys[] = {
    "server_host", "server_port", "connect_timeout_ms", "request_timeout_ms", "max_payload_bytes", "ipc_tx_max_bytes"
};

/** @brief Copy tên field đã lọc để lỗi còn dùng được sau cJSON_Delete. */
static bool fail(ConfigError *error, const char *category, const char *field) {
    error->category = category;
    if (field == NULL) {
        error->field[0] = '\0';
    } else {
        memcpy(error->field, field, strlen(field) + 1);
    }
    return false;
}

/** @brief Chặn khóa ngoài schema, phân biệt hoa thường; root đã qua T44. */
static bool keys(const cJSON *root, const char *const *allowed, size_t count, ConfigError *error) {
    if (!cJSON_IsObject(root)) {
        return fail(error, "json", NULL);
    }
    const cJSON *item;
    cJSON_ArrayForEach(item, root) {
        size_t index = 0;
        while (index < count && strcmp(item->string, allowed[index]) != 0) index++;
        if (index == count) {
            /* Chỉ tên identifier ngắn mới được phản hồi; không echo key tùy ý chứa control. */
            const char *name = item->string;
            const char *alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_";
            bool safe = name[0] != '\0' && strchr(alphabet, name[0]) != NULL && strlen(name) <= 64;
            for (size_t i = 1; safe && name[i] != '\0'; i++) {
                if (strchr(alphabet, name[i]) == NULL && (name[i] < '0' || name[i] > '9')) {
                    safe = false;
                }
            }
            return fail(error, "unknown", safe ? name : NULL);
        }
    }
    return true;
}

/** @brief Kiểm số JSON theo giá trị trước khi cast; fallback=0 nghĩa required vì mọi số V03 đều dương. */
static bool number(const cJSON *root, const char *field, uint32_t fallback,
                   uint32_t min, uint32_t max, uint32_t *out, ConfigError *error) {
    const cJSON *item = cJSON_GetObjectItemCaseSensitive(root, field);
    if (item == NULL) {
        if (fallback == 0) {
            return fail(error, "missing", field);
        }
        *out = fallback;
        return true;
    }
    if (!json_integer(item, -DBL_MAX, DBL_MAX)) {
        return fail(error, "type", field);
    }
    if (item->valuedouble < min || item->valuedouble > max) {
        return fail(error, "bound", field);
    }
    *out = (uint32_t)item->valuedouble;
    return true;
}

/** @brief Đọc chuỗi UTF-8 đã được T44 kiểm, cấm ASCII control và giới hạn byte. */
static const char *string(const cJSON *root, const char *field, const char *fallback,
                          size_t max, ConfigError *error) {
    const cJSON *item = cJSON_GetObjectItemCaseSensitive(root, field);
    if (item == NULL && fallback == NULL) {
        fail(error, "missing", field);
        return NULL;
    }
    if (item != NULL && !cJSON_IsString(item)) {
        fail(error, "type", field);
        return NULL;
    }
    const char *value = item != NULL ? item->valuestring : fallback;
    /* Fallback là hằng nội bộ đã hợp lệ; input dùng helper chung của SCRUM-35. */
    if (item != NULL && !json_text(item, 1, max)) {
        fail(error, "string", field);
        return NULL;
    }
    return value;
}

/** @brief Nhận whitespace Unicode như String.trim/\s của TS, không phụ thuộc locale C.
 * @note Input UTF-8 đã qua T44; bảng chỉ nhận whitespace, không decode UTF-8 lần nữa.
 */
static size_t whitespace_width(const char *value) {
    if (*value != '\0' && strchr(" \t\r\n\v\f", *value) != NULL) {
        return 1;
    }
    static const char *unicode_spaces[] = {
        "\xc2\xa0", "\xe1\x9a\x80", "\xe2\x80\x80", "\xe2\x80\x81", "\xe2\x80\x82",
        "\xe2\x80\x83", "\xe2\x80\x84", "\xe2\x80\x85", "\xe2\x80\x86", "\xe2\x80\x87",
        "\xe2\x80\x88", "\xe2\x80\x89", "\xe2\x80\x8a", "\xe2\x80\xa8", "\xe2\x80\xa9",
        "\xe2\x80\xaf", "\xe2\x81\x9f", "\xe3\x80\x80", "\xef\xbb\xbf"
    };
    for (size_t i = 0; i < sizeof(unicode_spaces) / sizeof(unicode_spaces[0]); i++) {
        size_t length = strlen(unicode_spaces[i]);
        if (strncmp(value, unicode_spaces[i], length) == 0) {
            return length;
        }
    }
    return 0;
}

/** @brief Normalize lexical POSIX, không dùng realpath vì path DB mới có thể chưa tồn tại.
 * @param[in] value Path đã kiểm string, tối đa 4096 byte.
 * @param[in] config_path Absolute path file cấu hình.
 * @param[out] out Buffer caller, ít nhất CONFIG_PATH_BYTES+1 byte.
 * @return true khi path đã resolve nằm trong bound.
 */
static bool resolve_path(const char *value, const char *config_path, const char *field,
                         char *target, ConfigError *error) {
    char joined[2 * CONFIG_PATH_BYTES + 2];
    char normalized[2 * CONFIG_PATH_BYTES + 2];
    char *out = normalized;
    const char *last_slash = strrchr(config_path, '/');
    if (config_path[0] != '/' || strlen(config_path) > CONFIG_PATH_BYTES) {
        return fail(error, "string", "config_path");
    }
    size_t prefix = value[0] == '/' ? 0 : (size_t)(last_slash - config_path) + 1;
    memcpy(joined, config_path, prefix);
    strcpy(joined + prefix, value);
    size_t used = 1;
    out[0] = '/'; out[1] = '\0';
    char *save = NULL;
    for (char *part = strtok_r(joined, "/", &save); part != NULL; part = strtok_r(NULL, "/", &save)) {
        if (strcmp(part, ".") == 0) {
            continue;
        }
        if (strcmp(part, "..") == 0) {
            if (used > 1) {
                char *slash = strrchr(out, '/');
                used = slash == out ? 1 : (size_t)(slash - out);
                out[used] = '\0';
            }
            continue;
        }
        size_t length = strlen(part);
        size_t separator = used > 1 ? 1 : 0;
        if (used + separator + length >= sizeof(normalized)) {
            return fail(error, "bound", field);
        }
        if (separator != 0) {
            out[used++] = '/';
        }
        memcpy(out + used, part, length + 1);
        used += length;
    }
    if (used > CONFIG_PATH_BYTES) {
        return fail(error, "bound", field);
    }
    memcpy(target, out, used + 1);
    return true;
}

/** @brief Đọc path theo V03; khoảng trắng bên trong hợp lệ, chuỗi toàn space không hợp lệ. */
static bool path_field(const cJSON *root, const char *field, const char *fallback,
                       const char *config_path, char *out, ConfigError *error) {
    const char *value = string(root, field, fallback, CONFIG_PATH_BYTES, error);
    if (value == NULL) {
        return false;
    }
    const char *non_space = value;
    size_t width;
    while ((width = whitespace_width(non_space)) != 0) non_space += width;
    if (*non_space == '\0') {
        return fail(error, "string", field);
    }
    return resolve_path(value, config_path, field, out, error);
}

/** @brief IPv4 client kiểm bằng inet_pton; server nhận IP literal hoặc hostname không chứa port. */
static bool host(const cJSON *root, const char *field, bool client, char *out, ConfigError *error) {
    const char *value = string(root, field, NULL, CONFIG_HOST_BYTES, error);
    if (value == NULL) {
        return false;
    }
    for (const char *cursor = value; *cursor != '\0'; cursor++) {
        if (whitespace_width(cursor) != 0) {
            return fail(error, "string", field);
        }
    }
    struct in_addr ipv4;
    struct in6_addr ipv6;
    bool is4 = inet_pton(AF_INET, value, &ipv4) == 1;
    bool is6 = inet_pton(AF_INET6, value, &ipv6) == 1;
    if (strpbrk(value, " /[]") != NULL || (client && (!is4 || ipv4.s_addr == INADDR_ANY)) ||
        (!client && !is4 && !is6 && strchr(value, ':') != NULL)) {
        return fail(error, "string", field);
    }
    strcpy(out, value);
    return true;
}

/** @brief Kiểm quan hệ trước khi consumer dùng số byte/slot để cấp phát; không dùng unsigned subtraction gây underflow. */
bool config_server_relations(const ServerConfig *config, ConfigError *error) {
    if (config->max_unauthenticated_connections > config->max_connections) {
        return fail(error, "relation", "max_unauthenticated_connections");
    }
    if (config->peer_idle_timeout_ms <= config->heartbeat_interval_ms) {
        return fail(error, "relation", "peer_idle_timeout_ms");
    }
    if ((uint64_t)config->tx_queue_max_bytes < 8192ULL + config->max_payload_bytes + 4) {
        return fail(error, "relation", "tx_queue_max_bytes");
    }
    if ((uint64_t)config->command_queue_max_bytes < 524288ULL + config->bridge_max_payload_bytes + 4) {
        return fail(error, "relation", "command_queue_max_bytes");
    }
    if ((uint64_t)config->completion_queue_max_bytes < 524288ULL + config->bridge_max_payload_bytes + 4) {
        return fail(error, "relation", "completion_queue_max_bytes");
    }
    return true;
}

/** @brief Kiểm queue IPC chứa được frame tối đa và header. */
bool config_client_relations(const ClientConfig *config, ConfigError *error) {
    if ((uint64_t)config->ipc_tx_max_bytes < (uint64_t)config->max_payload_bytes + 4) {
        return fail(error, "relation", "ipc_tx_max_bytes");
    }
    return true;
}

/** @brief Tạo effective server config, caller chỉ dùng out khi true; không thay đổi hay sở hữu cây input. */
bool config_server_from_object(const cJSON *root, const char *config_path, ServerConfig *out, ConfigError *error) {
    *error = (ConfigError){0};
    if (config_path[0] != '/' || strlen(config_path) > CONFIG_PATH_BYTES) {
        return fail(error, "string", "config_path");
    }
    if (!keys(root, server_keys, sizeof(server_keys) / sizeof(server_keys[0]), error)) {
        return false;
    }
    if (!host(root, "bind_host", false, out->bind_host, error) ||
        !number(root, "port", 0, 1, 65535, &out->port, error) ||
        !path_field(root, "database_path", NULL, config_path, out->database_path, error) ||
        !path_field(root, "log_directory", NULL, config_path, out->log_directory, error) ||
        !path_field(root, "business_entry_path", "../apps/business/dist/main.js", config_path, out->business_entry_path, error)) {
        return false;
    }
    const char *executable = string(root, "node_executable", "node", CONFIG_PATH_BYTES, error);
    if (executable == NULL) {
        return false;
    }
    if (strcmp(executable, "node") == 0) {
        strcpy(out->node_executable, executable);
    } else if (executable[0] != '/') {
        return fail(error, "string", "node_executable");
    } else if (!resolve_path(executable, config_path, "node_executable", out->node_executable, error)) {
        return false;
    }
    if (!number(root, "max_active_users", 50, 50, 50, &out->max_active_users, error)) {
        return false;
    }
    if (!number(root, "max_connections", 128, 128, 128, &out->max_connections, error)) {
        return false;
    }
    if (!number(root, "max_unauthenticated_connections", 64, 64, 64, &out->max_unauthenticated_connections, error)) {
        return false;
    }
    if (!number(root, "max_payload_bytes", 65536, 65536, 65536, &out->max_payload_bytes, error)) {
        return false;
    }
    if (!number(root, "rx_frame_timeout_ms", 10000, 10000, 10000, &out->rx_frame_timeout_ms, error)) {
        return false;
    }
    if (!number(root, "heartbeat_interval_ms", 10000, 10000, 10000, &out->heartbeat_interval_ms, error)) {
        return false;
    }
    if (!number(root, "peer_idle_timeout_ms", 35000, 35000, 35000, &out->peer_idle_timeout_ms, error)) {
        return false;
    }
    if (!number(root, "tx_queue_max_bytes", 131072, 131072, 131072, &out->tx_queue_max_bytes, error)) {
        return false;
    }
    if (!number(root, "command_queue_max_bytes", 8388608, 8388608, 8388608, &out->command_queue_max_bytes, error)) {
        return false;
    }
    if (!number(root, "completion_queue_max_bytes", 8388608, 8388608, 8388608, &out->completion_queue_max_bytes, error)) {
        return false;
    }
    if (!number(root, "waiting_room_timeout_seconds", 1800, 1800, 1800, &out->waiting_room_timeout_seconds, error)) {
        return false;
    }
    if (!number(root, "business_startup_timeout_ms", 10000, 1000, 60000, &out->business_startup_timeout_ms, error)) {
        return false;
    }
    if (!number(root, "business_shutdown_timeout_ms", 10000, 1000, 60000, &out->business_shutdown_timeout_ms, error)) {
        return false;
    }
    if (!number(root, "bridge_max_payload_bytes", 69632, 69632, 69632, &out->bridge_max_payload_bytes, error)) {
        return false;
    }
    return config_server_relations(out, error);
}

/** @brief Tạo effective client config từ cây đã qua T44; không mở kết nối TCP. */
bool config_client_from_object(const cJSON *root, ClientConfig *out, ConfigError *error) {
    *error = (ConfigError){0};
    if (!keys(root, client_keys, sizeof(client_keys) / sizeof(client_keys[0]), error)) {
        return false;
    }
    if (!host(root, "server_host", true, out->server_host, error)) {
        return false;
    }
    if (!number(root, "server_port", 0, 1, 65535, &out->server_port, error)) {
        return false;
    }
    if (!number(root, "connect_timeout_ms", 5000, 5000, 5000, &out->connect_timeout_ms, error)) {
        return false;
    }
    if (!number(root, "request_timeout_ms", 5000, 5000, 5000, &out->request_timeout_ms, error)) {
        return false;
    }
    if (!number(root, "max_payload_bytes", 65536, 65536, 65536, &out->max_payload_bytes, error)) {
        return false;
    }
    if (!number(root, "ipc_tx_max_bytes", 262144, 262144, 262144, &out->ipc_tx_max_bytes, error)) {
        return false;
    }
    return config_client_relations(out, error);
}

/** @brief Guard JSON chung; lỗi raw chỉ báo category vì decoder không giao cây lỗi.
 * @param[in] bytes Buffer borrowed, length byte, không cần NUL kết thúc.
 * @param[in] length Số byte thực đọc, không phải length do peer khai báo.
 * @param[out] root Cây caller sở hữu khi thành công; gọi cJSON_Delete sau schema.
 * @param[out] error Lý do an toàn, không chứa raw JSON hoặc giá trị config.
 * @return true khi guard thành công và root là object không có key trùng.
 */
static bool decode(const void *bytes, size_t length, cJSON **root, ConfigError *error) {
    ValidationStatus status = json_decode(bytes, length, length, CONFIG_JSON_DEPTH, root);
    if (status == VALID_OK) {
        return true;
    }
    if (status == VALID_NO_MEMORY) {
        return fail(error, "memory", NULL);
    }
    return fail(error, status == VALID_DUPLICATE_KEY ? "duplicate" : "json", NULL);
}

/** @brief Parse server qua guard SCRUM-35 rồi schema V03; không giữ input/tree.
 * @param[in] bytes Buffer raw borrowed có length byte.
 * @param[in] length Số byte input thực tế.
 * @param[in] config_path Absolute path file đã chọn, dùng resolve DB/log/entry.
 * @param[out] out Struct caller sở hữu, chỉ dùng khi trả true.
 * @param[out] error Lỗi giữ bản sao tên field an toàn, không cần free.
 * @return true khi toàn bộ config hợp lệ; false khi lỗi guard/schema/path.
 */
bool config_server_parse(const void *bytes, size_t length, const char *config_path,
                         ServerConfig *out, ConfigError *error) {
    cJSON *root = NULL;
    if (!decode(bytes, length, &root, error)) {
        return false;
    }
    bool ok = config_server_from_object(root, config_path, out, error);
    cJSON_Delete(root);
    return ok;
}

/** @brief Parse client qua cùng guard và schema IPv4 V03, không kết nối TCP.
 * @param[in] bytes Buffer raw borrowed có length byte.
 * @param[in] length Số byte input thực tế.
 * @param[out] out Struct caller sở hữu, chỉ dùng khi trả true.
 * @param[out] error Lý do và tên field an toàn; không giữ pointer vào input.
 * @return true khi config hợp lệ; false khi lỗi guard hoặc schema.
 */
bool config_client_parse(const void *bytes, size_t length, ClientConfig *out, ConfigError *error) {
    cJSON *root = NULL;
    if (!decode(bytes, length, &root, error)) {
        return false;
    }
    bool ok = config_client_from_object(root, out, error);
    cJSON_Delete(root);
    return ok;
}

/** @brief Đọc một file local; mọi nhánh đều đóng FILE, caller free buffer thành công.
 * @note Không áp cap wire lên config. fseek/ftell dùng cho file config local,
 * lỗi đọc/seek/cấp phát đều được trả trước khi consumer khởi động tài nguyên.
 */
static unsigned char *read_config(const char *path, size_t *length, ConfigError *error) {
    FILE *file = fopen(path, "rb");
    if (file == NULL) {
        fail(error, "read", NULL);
        return NULL;
    }
    long size = -1;
    if (fseek(file, 0, SEEK_END) == 0) {
        size = ftell(file);
    }
    if (size < 0 || (uintmax_t)size > SIZE_MAX || fseek(file, 0, SEEK_SET) != 0) {
        fclose(file);
        fail(error, "read", NULL);
        return NULL;
    }
    *length = (size_t)size;
    unsigned char *bytes = malloc(*length == 0 ? 1 : *length);
    if (bytes == NULL) {
        fclose(file);
        fail(error, "memory", NULL);
        return NULL;
    }
    bool ok = fread(bytes, 1, *length, file) == *length;
    /* Không nhận prefix hợp lệ nếu file lớn lên trong lúc đọc. */
    if (fgetc(file) != EOF || ferror(file)) {
        ok = false;
    }
    if (fclose(file) != 0) {
        ok = false;
    }
    if (!ok) {
        free(bytes);
        fail(error, "read", NULL);
        return NULL;
    }
    return bytes;
}

/** @brief Đọc đúng server file, resolve tên file từ cwd một lần trước khi đọc.
 * @param[in] config_path Tên file do caller chọn, không fallback sang file khác.
 * @param[out] out Effective config, caller chỉ sử dụng khi true.
 * @param[out] error Lỗi read/memory/guard/schema/path, không giữ buffer nội bộ.
 * @return true khi đã đọc và kiểm đầy đủ, không mở DB/spawn/listen.
 */
bool config_server_load(const char *config_path, ServerConfig *out, ConfigError *error) {
    char absolute[CONFIG_PATH_BYTES + 1];
    char base[CONFIG_PATH_BYTES + 1];
    /* Tên file là argv/path native, không tạo cây JSON chỉ để kiểm chuỗi này. */
    size_t length = strlen(config_path);
    if (length == 0 || length > CONFIG_PATH_BYTES) {
        return fail(error, "string", "config_path");
    }
    for (size_t i = 0; i < length; i++) {
        unsigned char byte = (unsigned char)config_path[i];
        if (byte < 32 || byte == 127) {
            return fail(error, "string", "config_path");
        }
    }
    if (config_path[0] == '/') {
        strcpy(base, "/");
    } else {
        if (getcwd(base, sizeof(base)) == NULL) {
            return fail(error, "read", NULL);
        }
        /* resolve_path lấy dirname; slash cuối khiến base là chính cwd. */
        size_t used = strlen(base);
        if (used == CONFIG_PATH_BYTES) {
            return fail(error, "bound", "config_path");
        }
        base[used] = '/'; base[used + 1] = '\0';
    }
    if (!resolve_path(config_path, base, "config_path", absolute, error)) {
        return false;
    }
    unsigned char *bytes = read_config(absolute, &length, error);
    if (bytes == NULL) {
        return false;
    }
    bool ok = config_server_parse(bytes, length, absolute, out, error);
    free(bytes);
    return ok;
}

/** @brief Đọc client file rồi gọi parser chung; không giữ buffer hay mở TCP.
 * @param[in] config_path Tên file được chọn, tương đối từ cwd hoặc tuyệt đối.
 * @param[out] out Effective config, chỉ dùng khi true.
 * @param[out] error Lý do và tên field an toàn, không cần free.
 * @return true khi đọc và validate thành công; lỗi không fallback.
 */
bool config_client_load(const char *config_path, ClientConfig *out, ConfigError *error) {
    size_t length;
    unsigned char *bytes = read_config(config_path, &length, error);
    if (bytes == NULL) {
        return false;
    }
    bool ok = config_client_parse(bytes, length, out, error);
    free(bytes);
    return ok;
}
