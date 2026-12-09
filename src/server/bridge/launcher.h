/** @file launcher.h
 * @brief Vòng đời server C và Node child; không sở hữu nghiệp vụ SQLite.
 */
#ifndef EXAM_LAUNCHER_H
#define EXAM_LAUNCHER_H

/* Đọc config, giữ khóa DB, spawn, ready/listen và dọn child trước khi trả về.
 * Chỉ gọi một lần từ main. Trả EXIT_SUCCESS chỉ sau stopped và child exit 0.
 */
int launcher_run(const char *config_path);

/* Nhường tiến trình cho Node seed offline, dùng cùng khóa DB và giữ stdin/stdout/stderr. */
int launcher_seed(const char *config_path, char *profile);

#endif
