/** @file main.c
 * @brief Điểm vào client C do Electron khởi chạy, nối stdin/stdout của tiến trình với vòng IPC.
 */

#include "exam/build_info.h"
#include "exam/config.h"
#include "exam/tx.h"
#include "client.h"

#include <signal.h>
#include <sodium.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static volatile sig_atomic_t stopping;

/** @brief Signal handler chỉ đặt cờ; cleanup chạy trên cùng luồng poll. */
static void stop_signal(int number) {
    (void)number;
    stopping = 1;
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
    Client *client = client_create(&config, STDIN_FILENO, STDOUT_FILENO, (ClientHooks){0});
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
