#include "exam/build_info.h"
#include "bridge/launcher.h"

#include <sodium.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/** @brief Chọn version hoặc launcher; không mở DB/socket trong nhánh version.
 * @param[in] argc Số đối số của CLI.
 * @param[in] argv Version hoặc đường config do operator chọn.
 * @return EXIT_SUCCESS với version hoặc launcher đã shutdown sạch; EXIT_FAILURE khi lỗi.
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
    fprintf(stderr, "Usage: exam-server --version | --config <server.json>\n");
    return EXIT_FAILURE;
}
