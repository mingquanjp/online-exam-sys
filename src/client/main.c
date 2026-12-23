/** @file main.c
 * @brief Điểm vào client C do Electron khởi chạy, nối stdin/stdout của tiến trình với vòng IPC.
 */

#include "exam/build_info.h"
#include "exam/config.h"
#include "exam/tx.h"
#include "exam/validation.h"
#include "client.h"

#include <signal.h>
#include <fcntl.h>
#include <inttypes.h>
#include <time.h>
#include <sodium.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

enum { DIAGNOSTIC_LINE_BYTES = 512 };
static volatile sig_atomic_t stopping;

/** @brief Signal handler chỉ đặt cờ; cleanup chạy trên cùng luồng poll. */
static void stop_signal(int number) {
    (void)number;
    stopping = 1;
}

/**
 * @brief Xuất JSONL metadata ra stderr nonblocking; không ghi stdout IPC hoặc payload bí mật.
 * @param[in] context Không dùng; stderr do parent sở hữu, callback không đóng descriptor.
 * @param[in] event Literal do client chọn.
 * @param[in] root Envelope đã qua validation hoặc NULL với lifecycle; chỉ đọc metadata.
 * @param[in] generation Thế hệ socket local, không phải connection_id của server.
 * @param[in] reason Literal lifecycle hoặc NULL.
 * @note Một write nhỏ hơn PIPE_BUF; khi pipe đầy/lỗi thì bỏ diagnostic, không chặn TCP.
 */
static void diagnostic(void *context, const char *event, const cJSON *root,
                       uint64_t generation, const char *reason) {
    (void)context;
    struct timespec now;
    struct tm utc;
    char date[32], stamp[64], socket_generation[21], line[DIAGNOSTIC_LINE_BYTES];
    if (clock_gettime(CLOCK_REALTIME, &now) != 0 || !gmtime_r(&now.tv_sec, &utc) ||
        strftime(date, sizeof date, "%Y-%m-%dT%H:%M:%S", &utc) == 0) {
        return;
    }
    snprintf(stamp, sizeof stamp, "%s.%03ldZ", date, now.tv_nsec / 1000000);
    snprintf(socket_generation, sizeof socket_generation, "%" PRIu64, generation);
    cJSON *out = cJSON_CreateObject();
    bool built = out && cJSON_AddStringToObject(out, "timestamp", stamp) &&
        cJSON_AddStringToObject(out, "source", "ClientC") &&
        cJSON_AddStringToObject(out, "event", event) &&
        cJSON_AddStringToObject(out, "socket_generation", socket_generation);
    const cJSON *ok = cJSON_GetObjectItemCaseSensitive(root, "ok");
    const char *severity = "INFO";
    if (reason && (strcmp(reason, "NETWORK_ERROR") == 0 || strcmp(reason, "TIMEOUT") == 0)) {
        severity = "WARN";
    }
    if (cJSON_IsFalse(ok)) {
        severity = "WARN";
        const cJSON *error = cJSON_GetObjectItemCaseSensitive(root, "error");
        const char *code = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(error, "code"));
        if (code && strcmp(code, "INTERNAL_ERROR") == 0) {
            severity = "ERROR";
        }
    }
    built = built && cJSON_AddStringToObject(out, "severity", severity);
    if (root && built) {
        const char *type = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(root, "type"));
        if (!type || !json_known_type(type, VALID_NET)) {
            type = "unknown";
        }
        built = cJSON_AddStringToObject(out, "type", type) != NULL;
        const char *fields[] = {"request_id", "operation_id"};
        for (size_t i = 0; built && i < 2; i++) {
            const cJSON *id = cJSON_GetObjectItemCaseSensitive(root, fields[i]);
            if (json_hex_id(id)) {
                built = cJSON_AddStringToObject(out, fields[i], id->valuestring) != NULL;
            }
        }
        if (built && cJSON_IsBool(ok)) {
            built = cJSON_AddBoolToObject(out, "ok", cJSON_IsTrue(ok)) != NULL;
            const cJSON *error = cJSON_GetObjectItemCaseSensitive(root, "error");
            const cJSON *code = cJSON_GetObjectItemCaseSensitive(error, "code");
            if (built && json_text(code, 1, 64) &&
                strspn(code->valuestring, "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_") == strlen(code->valuestring)) {
                built = cJSON_AddStringToObject(out, "error_code", code->valuestring) != NULL;
            }
        }
    }
    if (built && reason) {
        built = cJSON_AddStringToObject(out, "reason", reason) != NULL;
    }
    if (built && cJSON_PrintPreallocated(out, line, sizeof line - 1, false)) {
        size_t length = strlen(line);
        line[length++] = '\n';
        (void)write(STDERR_FILENO, line, length);
    }
    cJSON_Delete(out);
}

/** @brief CLI chỉ nhận đường dẫn cấu hình, không nhận endpoint/password/token trên argv. */
int main(int argc, char **argv) {
    if (argc == 2 && strcmp(argv[1], "--version") == 0) {
        exam_print_build_info("exam-client");
        return EXIT_SUCCESS;
    }

    if (argc != 3 || strcmp(argv[1], "--config") != 0) {
        fprintf(stderr, "Usage: exam-client --version | --config <client.json>\n");
        return EXIT_FAILURE;
    }
    ClientConfig config;
    ConfigError error;
    if (!config_client_load(argv[2], &config, &error)) {
        fprintf(stderr, "Client config: %s %s\n", error.category, error.field);
        return EXIT_FAILURE;
    }
    struct sigaction action = {.sa_handler = stop_signal};
    sigemptyset(&action.sa_mask);
    if (sodium_init() < 0 || tx_ignore_sigpipe() != 0 ||
        sigaction(SIGTERM, &action, NULL) != 0 || sigaction(SIGINT, &action, NULL) != 0) {
        fprintf(stderr, "Client initialization failed.\n");
        return EXIT_FAILURE;
    }
    int flags = fcntl(STDERR_FILENO, F_GETFL);
    ClientHooks hooks = {0};
    /* Không bật diagnostic nếu không bảo đảm stderr không chặn vòng poll. */
    if (flags >= 0 && fcntl(STDERR_FILENO, F_SETFL, flags | O_NONBLOCK) == 0) {
        hooks.observe = diagnostic;
    }
    Client *client = client_create(&config, STDIN_FILENO, STDOUT_FILENO, hooks);
    if (!client) {
        fprintf(stderr, "Client initialization failed.\n");
        return EXIT_FAILURE;
    }
    ClientResult result = CLIENT_RUNNING;
    while (result == CLIENT_RUNNING) {
        if (stopping) {
            client_stop(client);
        }
        result = client_step(client, 50);
    }
    client_free(client);
    if (result == CLIENT_ERROR) {
        fprintf(stderr, "Client bridge failed.\n");
        return EXIT_FAILURE;
    }
    return EXIT_SUCCESS;
}
