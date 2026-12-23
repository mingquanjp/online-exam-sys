/** @file config_test.c
 * @brief Kiểm loader C bằng bộ vector dùng chung với TypeScript và cấu hình tạm trên đĩa.
 */

#if defined(__APPLE__)
/* SDK macOS khai báo mkdtemp trong nhóm Darwin; chỉ test cần tạo thư mục tạm. */
#define _DARWIN_C_SOURCE
#endif

#include "exam/config.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#define CHECK(condition)                                                 \
    do {                                                                 \
        if (!(condition)) {                                              \
            fprintf(stderr, "FAIL line %d: %s\n", __LINE__, #condition); \
            exit(1);                                                     \
        }                                                                \
    } while (0)

/** @brief Đọc raw fixture để không mất key trùng hoặc byte JSON lỗi trước parser thật. */
static unsigned char *read_fixture(const char *path, size_t *length) {
    FILE *file = fopen(path, "rb");
    CHECK(file != NULL);
    CHECK(fseek(file, 0, SEEK_END) == 0);
    long size = ftell(file);
    CHECK(size >= 0);
    rewind(file);
    *length = (size_t)size;
    unsigned char *bytes = malloc(*length == 0 ? 1 : *length);
    CHECK(bytes != NULL);
    CHECK(fread(bytes, 1, *length, file) == *length);
    CHECK(fclose(file) == 0);
    return bytes;
}

/** @brief Manifest/expected tin cậy dùng cJSON; input config luôn qua parser SCRUM-38. */
static cJSON *fixture(const char *path) {
    size_t length;
    unsigned char *bytes = read_fixture(path, &length);
    cJSON *root = cJSON_ParseWithLength((const char *)bytes, length);
    free(bytes);
    CHECK(root != NULL);
    return root;
}

/** @brief So từng field thực tế với expected JSON, không serialize/so sánh thứ tự key. */
static void check_server(const ServerConfig *config, const cJSON *expected) {
    CHECK(strcmp(config->bind_host, cJSON_GetObjectItemCaseSensitive(expected, "bind_host")->valuestring) == 0);
    CHECK(strcmp(config->database_path, cJSON_GetObjectItemCaseSensitive(expected, "database_path")->valuestring) == 0);
    CHECK(strcmp(config->log_directory, cJSON_GetObjectItemCaseSensitive(expected, "log_directory")->valuestring) == 0);
    CHECK(strcmp(config->node_executable, cJSON_GetObjectItemCaseSensitive(expected, "node_executable")->valuestring) == 0);
    CHECK(strcmp(config->business_entry_path, cJSON_GetObjectItemCaseSensitive(expected, "business_entry_path")->valuestring) == 0);
    CHECK(config->port == cJSON_GetObjectItemCaseSensitive(expected, "port")->valuedouble);
    CHECK(config->max_active_users == cJSON_GetObjectItemCaseSensitive(expected, "max_active_users")->valuedouble);
    CHECK(config->max_connections == cJSON_GetObjectItemCaseSensitive(expected, "max_connections")->valuedouble);
    CHECK(config->max_unauthenticated_connections == cJSON_GetObjectItemCaseSensitive(expected, "max_unauthenticated_connections")->valuedouble);
    CHECK(config->max_payload_bytes == cJSON_GetObjectItemCaseSensitive(expected, "max_payload_bytes")->valuedouble);
    CHECK(config->rx_frame_timeout_ms == cJSON_GetObjectItemCaseSensitive(expected, "rx_frame_timeout_ms")->valuedouble);
    CHECK(config->heartbeat_interval_ms == cJSON_GetObjectItemCaseSensitive(expected, "heartbeat_interval_ms")->valuedouble);
    CHECK(config->peer_idle_timeout_ms == cJSON_GetObjectItemCaseSensitive(expected, "peer_idle_timeout_ms")->valuedouble);
    CHECK(config->tx_queue_max_bytes == cJSON_GetObjectItemCaseSensitive(expected, "tx_queue_max_bytes")->valuedouble);
    CHECK(config->command_queue_max_bytes == cJSON_GetObjectItemCaseSensitive(expected, "command_queue_max_bytes")->valuedouble);
    CHECK(config->completion_queue_max_bytes == cJSON_GetObjectItemCaseSensitive(expected, "completion_queue_max_bytes")->valuedouble);
    CHECK(config->waiting_room_timeout_seconds == cJSON_GetObjectItemCaseSensitive(expected, "waiting_room_timeout_seconds")->valuedouble);
    CHECK(config->business_startup_timeout_ms == cJSON_GetObjectItemCaseSensitive(expected, "business_startup_timeout_ms")->valuedouble);
    CHECK(config->business_shutdown_timeout_ms == cJSON_GetObjectItemCaseSensitive(expected, "business_shutdown_timeout_ms")->valuedouble);
    CHECK(config->bridge_max_payload_bytes == cJSON_GetObjectItemCaseSensitive(expected, "bridge_max_payload_bytes")->valuedouble);
}

/** @brief So toàn bộ effective config client với expected V03. */
static void check_client(const ClientConfig *config, const cJSON *expected) {
    CHECK(strcmp(config->server_host, cJSON_GetObjectItemCaseSensitive(expected, "server_host")->valuestring) == 0);
    CHECK(config->server_port == cJSON_GetObjectItemCaseSensitive(expected, "server_port")->valuedouble);
    CHECK(config->connect_timeout_ms == cJSON_GetObjectItemCaseSensitive(expected, "connect_timeout_ms")->valuedouble);
    CHECK(config->request_timeout_ms == cJSON_GetObjectItemCaseSensitive(expected, "request_timeout_ms")->valuedouble);
    CHECK(config->max_payload_bytes == cJSON_GetObjectItemCaseSensitive(expected, "max_payload_bytes")->valuedouble);
    CHECK(config->ipc_tx_max_bytes == cJSON_GetObjectItemCaseSensitive(expected, "ipc_tx_max_bytes")->valuedouble);
}

/** @brief Guard thật từ chối UTF-8/escape/depth; không parse lại JSON lỗi trong test. */
static void check_raw_guards(void) {
    const char *invalid[] = {
        "{\"x\":\"\xff\"}", "\xef\xbb\xbf{}", "{\"x\":\"\\ud800\"}", "{\"x\":\"\\u0000\"}",
        "{\"x\":[[[[[[[[[[[[[[[[0]]]]]]]]]]]]]]]]}",
        "{\"x\":01}", "{\"x\":1.}", "{\"x\":1e+}", "{\"x\":true false}"
    };
    ClientConfig config;
    ConfigError error;
    for (size_t i = 0; i < sizeof(invalid) / sizeof(invalid[0]); i++) {
        CHECK(!config_client_parse(invalid[i], strlen(invalid[i]), &config, &error));
        CHECK(strcmp(error.category, "json") == 0);
        CHECK(error.field[0] == '\0');
    }
    const char nul[] = "{\"x\":\"a\0b\"}";
    CHECK(!config_client_parse(nul, sizeof(nul) - 1, &config, &error));
    CHECK(strcmp(error.category, "json") == 0);
    const char *duplicate = "{\"server_port\":1,\"server_\\u0070ort\":2}";
    CHECK(!config_client_parse(duplicate, strlen(duplicate), &config, &error));
    CHECK(strcmp(error.category, "duplicate") == 0 && error.field[0] == '\0');

    /* File local được phép dài hơn cap NET, guard vẫn kiểm toàn bộ raw bytes. */
    size_t length;
    unsigned char *raw = read_fixture("tests/fixtures/config/inputs/server-minimal.json", &length);
    unsigned char *padded = malloc(length + 65536);
    CHECK(padded != NULL);
    memcpy(padded, raw, length);
    memset(padded + length, ' ', 65536);
    ServerConfig server;
    CHECK(config_server_parse(padded, length + 65536, "/project/config/server.json", &server, &error));
    CHECK(server.port == 5550);
    free(raw); free(padded);
    puts("C strict guard/config byte boundary: PASS");
}

/** @brief Ghi file thử được phép, không tạo DB hoặc config local của người dùng. */
static void write_fixture(const char *path, const void *bytes, size_t length) {
    FILE *file = fopen(path, "wb");
    CHECK(file != NULL);
    CHECK(fwrite(bytes, 1, length, file) == length);
    CHECK(fclose(file) == 0);
}

/** @brief Kiểm loader file từ hai cwd, lỗi đọc/schema và lifetime diagnostic sau cleanup. */
static void check_file_loaders(void) {
    size_t length;
    unsigned char *raw = read_fixture("tests/fixtures/config/inputs/server-minimal.json", &length);
    char original_cwd[CONFIG_PATH_BYTES + 1];
    CHECK(getcwd(original_cwd, sizeof(original_cwd)) != NULL);
    char directory[] = "/tmp/exam-config-XXXXXX";
    CHECK(mkdtemp(directory) != NULL);
    char filename[512];
    CHECK(snprintf(filename, sizeof(filename), "%s/server.json", directory) < (int)sizeof(filename));
    write_fixture(filename, raw, length);
    free(raw);

    ConfigError error;
    ServerConfig first, second;
    CHECK(config_server_load(filename, &first, &error));
    CHECK(chdir(directory) == 0);
    CHECK(config_server_load(filename, &second, &error));
    CHECK(strcmp(first.database_path, second.database_path) == 0);
    CHECK(strcmp(first.log_directory, second.log_directory) == 0);
    CHECK(strcmp(first.business_entry_path, second.business_entry_path) == 0);
    CHECK(first.port == second.port && second.max_active_users == 50);
    char expected[512];
    /* Mỗi temp dir nằm trực tiếp dưới /tmp; .. phải được normalize, không đọc DB. */
    CHECK(strcmp(first.database_path, "/tmp/var/data/exam.sqlite3") == 0);
    CHECK(strcmp(first.log_directory, "/tmp/var/log/server") == 0);
    CHECK(strcmp(first.business_entry_path, "/tmp/apps/business/dist/main.js") == 0);

    /* Relative filename tính từ cwd tại lần gọi; các path bên trong từ config dir. */
    CHECK(config_server_load("server.json", &second, &error));
    char physical_cwd[CONFIG_PATH_BYTES + 1];
    CHECK(getcwd(physical_cwd, sizeof(physical_cwd)) != NULL);
    char *slash = strrchr(physical_cwd, '/');
    CHECK(slash != NULL);
    *slash = '\0';
    CHECK(snprintf(expected, sizeof(expected), "%s/var/data/exam.sqlite3", physical_cwd) < (int)sizeof(expected));
    CHECK(strcmp(second.database_path, expected) == 0);
    CHECK(!config_server_load("missing.json", &second, &error));
    CHECK(strcmp(error.category, "read") == 0 && error.field[0] == '\0');

    write_fixture(filename, "", 0);
    CHECK(!config_server_load(filename, &second, &error));
    CHECK(strcmp(error.category, "json") == 0);
    const char *unknown = "{\"extra\":\"private-value\"}";
    write_fixture(filename, unknown, strlen(unknown));
    CHECK(!config_server_load(filename, &second, &error));
    CHECK(strcmp(error.category, "unknown") == 0 && strcmp(error.field, "extra") == 0);
    /* Cây cJSON và raw buffer đã free bên trong loader, field vẫn thuộc error. */
    ConfigError copied_error = error;
    CHECK(strcmp(copied_error.field, "extra") == 0);
    const char *unsafe_key = "{\"extra\\n\":\"private-value\"}";
    write_fixture(filename, unsafe_key, strlen(unsafe_key));
    CHECK(!config_server_load(filename, &second, &error));
    CHECK(strcmp(error.category, "unknown") == 0 && error.field[0] == '\0');

    ClientConfig client;
    const char *client_raw = "{\"server_host\":\"127.0.0.1\",\"server_port\":5550}";
    write_fixture(filename, client_raw, strlen(client_raw));
    CHECK(config_client_load(filename, &client, &error));
    CHECK(client.server_port == 5550 && client.ipc_tx_max_bytes == 262144);
    const char *duplicate = "{\"server_port\":1,\"server_port\":2}";
    write_fixture(filename, duplicate, strlen(duplicate));
    CHECK(!config_client_load(filename, &client, &error));
    CHECK(strcmp(error.category, "duplicate") == 0);
    CHECK(chdir(original_cwd) == 0);
    CHECK(unlink(filename) == 0);
    CHECK(rmdir(directory) == 0);
    puts("C file loaders/cwd/diagnostic ownership: PASS");
}

/** @brief Chạy tất cả raw vectors qua guard SCRUM-35 và schema/default/path thật. */
int main(void) {
    cJSON *manifest = fixture("tests/fixtures/config/manifest.json");
    const cJSON *vector;
    size_t checked = 0;
    cJSON_ArrayForEach(vector, cJSON_GetObjectItemCaseSensitive(manifest, "cases")) {
        const cJSON *expected = cJSON_GetObjectItemCaseSensitive(vector, "expected");
        const cJSON *category = cJSON_GetObjectItemCaseSensitive(expected, "category");
        char filename[512];
        CHECK(snprintf(filename, sizeof(filename), "tests/fixtures/config/%s", cJSON_GetObjectItemCaseSensitive(vector, "input")->valuestring) < (int)sizeof(filename));
        size_t length;
        unsigned char *bytes = read_fixture(filename, &length);
        bool server = strcmp(cJSON_GetObjectItemCaseSensitive(vector, "kind")->valuestring, "server") == 0;
        ServerConfig server_config;
        ClientConfig client_config;
        ConfigError error;
        bool ok = server ? config_server_parse(bytes, length, cJSON_GetObjectItemCaseSensitive(vector, "config_path")->valuestring, &server_config, &error)
                         : config_client_parse(bytes, length, &client_config, &error);
        bool accepted = cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(expected, "accept"));
        if (ok != accepted) {
            fprintf(stderr, "Fixture: %s\n", cJSON_GetObjectItemCaseSensitive(vector, "id")->valuestring);
        }
        CHECK(ok == accepted);
        if (ok) {
            CHECK(snprintf(filename, sizeof(filename), "tests/fixtures/config/%s", cJSON_GetObjectItemCaseSensitive(vector, "effective_config")->valuestring) < (int)sizeof(filename));
            cJSON *effective = fixture(filename);
            if (server) {
                check_server(&server_config, effective);
            } else {
                check_client(&client_config, effective);
            }
            cJSON_Delete(effective);
        } else {
            const cJSON *field = cJSON_GetObjectItemCaseSensitive(expected, "field");
            bool matches = strcmp(error.category, category->valuestring) == 0 &&
                (field == NULL || (cJSON_IsNull(field) ? error.field[0] == '\0' : strcmp(error.field, field->valuestring) == 0));
            const cJSON *alternative;
            cJSON_ArrayForEach(alternative, cJSON_GetObjectItemCaseSensitive(expected, "alternatives")) {
                field = cJSON_GetObjectItemCaseSensitive(alternative, "field");
                if (strcmp(error.category, cJSON_GetObjectItemCaseSensitive(alternative, "category")->valuestring) == 0 &&
                    (field == NULL || (cJSON_IsNull(field) ? error.field[0] == '\0' : strcmp(error.field, field->valuestring) == 0))) {
                    matches = true;
                }
            }
            CHECK(matches);
        }
        free(bytes);
        checked++;
    }
    cJSON_Delete(manifest);

    cJSON *root = fixture("tests/fixtures/config/inputs/server-minimal.json");
    ServerConfig config;
    ConfigError error;
    CHECK(config_server_from_object(root, "/workspace/online-exam-sys/config/server.local.json", &config, &error));
    ServerConfig bad = config;
    bad.max_unauthenticated_connections = 129;
    CHECK(!config_server_relations(&bad, &error));
    bad = config; bad.peer_idle_timeout_ms = 10000;
    CHECK(!config_server_relations(&bad, &error));
    bad = config; bad.tx_queue_max_bytes = 8192 + 65539;
    CHECK(!config_server_relations(&bad, &error));
    bad = config; bad.command_queue_max_bytes = 524288 + 69635;
    CHECK(!config_server_relations(&bad, &error));
    bad = config; bad.completion_queue_max_bytes = 524288 + 69635;
    CHECK(!config_server_relations(&bad, &error));
    ClientConfig client = {0};
    client.max_payload_bytes = 65536; client.ipc_tx_max_bytes = 65539;
    CHECK(!config_client_relations(&client, &error));
    CHECK(!config_server_from_object(root, "relative.json", &config, &error));
    cJSON_ReplaceItemInObjectCaseSensitive(root, "database_path", cJSON_CreateString("~/$HOME/db"));
    CHECK(config_server_from_object(root, "/project/config/server.json", &config, &error));
    CHECK(strcmp(config.database_path, "/project/config/~/$HOME/db") == 0);
    cJSON_ReplaceItemInObjectCaseSensitive(root, "database_path", cJSON_CreateString("\xc2\xa0"));
    CHECK(!config_server_from_object(root, "/project/config/server.json", &config, &error));
    cJSON_ReplaceItemInObjectCaseSensitive(root, "database_path", cJSON_CreateString("db"));
    cJSON_ReplaceItemInObjectCaseSensitive(root, "bind_host", cJSON_CreateString("host\xc2\xa0name"));
    CHECK(!config_server_from_object(root, "/project/config/server.json", &config, &error));
    cJSON_ReplaceItemInObjectCaseSensitive(root, "bind_host", cJSON_CreateString("::"));
    CHECK(config_server_from_object(root, "/project/config/server.json", &config, &error));
    char long_path[4097];
    memset(long_path, 'x', 4096); long_path[4096] = '\0';
    cJSON_ReplaceItemInObjectCaseSensitive(root, "database_path", cJSON_CreateString(long_path));
    CHECK(!config_server_from_object(root, "/project/config/server.json", &config, &error));
    CHECK(strcmp(error.category, "bound") == 0);
    memset(long_path, 'x', 4081); long_path[0] = '/'; strcpy(long_path + 4081, "/s.json");
    cJSON_ReplaceItemInObjectCaseSensitive(root, "database_path", cJSON_CreateString("bbbbbbbbbbbbbbbbbbbb/../../db"));
    CHECK(config_server_from_object(root, long_path, &config, &error));
    CHECK(strcmp(config.database_path, "/db") == 0);
    cJSON_Delete(root);
    printf("C raw config: %zu fixtures PASS; relations/path PASS\n", checked);
    check_raw_guards();
    check_file_loaders();
    return 0;
}
