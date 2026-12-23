/** @file main.c
 * @brief Điểm vào binary server: chọn chạy online hoặc công cụ offline qua launcher.
 */

#include "exam/build_info.h"
#include "bridge/launcher.h"

#include <sodium.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/** @brief Chọn version, launcher server hoặc một lệnh offline.
 * @param[in] argc Số đối số của CLI.
 * @param[in] argv Chế độ chạy, tham số offline và đường config do operator chọn.
 * @return EXIT_SUCCESS khi thành công; EXIT_FAILURE khi lỗi.
 */
int main(int argc, char **argv) {
    if (argc == 2 && strcmp(argv[1], "--version") == 0) {
        if (sodium_init() < 0) {
            fprintf(stderr, "libsodium initialization failed.\n");
            return EXIT_FAILURE;
        }
        exam_print_build_info("exam-server");
        fprintf(stderr, "TCP transport foundation; libsodium %s\n",
                sodium_version_string());
        return EXIT_SUCCESS;
    }

    if (argc == 3 && strcmp(argv[1], "--config") == 0) {
        return launcher_run(argv[2]);
    }
    if (argc == 4 && strcmp(argv[1], "--create-admin") == 0 && strcmp(argv[2], "--config") == 0) {
        return launcher_offline(argv[3], argv[1], NULL);
    }
    if (argc == 5 && strcmp(argv[1], "--seed") == 0 && strcmp(argv[3], "--config") == 0) {
        if (strcmp(argv[2], "F") == 0 || strcmp(argv[2], "S") == 0 ||
            strcmp(argv[2], "M") == 0 || strcmp(argv[2], "E") == 0) {
            return launcher_offline(argv[4], argv[1], argv[2]);
        }
    }
    if (argc == 5 && (strcmp(argv[1], "--backup") == 0 || strcmp(argv[1], "--restore") == 0) &&
        strcmp(argv[3], "--config") == 0) {
        return launcher_offline(argv[4], argv[1], argv[2]);
    }
    fprintf(stderr, "Usage: exam-server --version | --config <server.json> | "
                    "--create-admin --config <server.json> | --seed <F|S|M|E> --config <server.json> | "
                    "--backup <archive> --config <server.json> | --restore <archive> --config <server.json>\n");
    return EXIT_FAILURE;
}
