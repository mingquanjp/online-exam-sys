/** @file build_info.h
 * @brief Giao diện in phiên bản dùng chung cho hai binary C.
 */

#ifndef EXAM_BUILD_INFO_H
#define EXAM_BUILD_INFO_H

/* Diagnostic output goes to stderr; client stdout is reserved for framed IPC. */
void exam_print_build_info(const char *program_name);

#endif
