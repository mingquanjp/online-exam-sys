/** @file client.h
 * @brief Một vòng poll cho pipe IPC và TCP; reconnect/resume nội bộ, không thực thi nghiệp vụ.
 */
#ifndef EXAM_CLIENT_H
#define EXAM_CLIENT_H

#include "exam/config.h"
#include <cJSON.h>

typedef struct Client Client;
typedef enum { CLIENT_RUNNING, CLIENT_DONE, CLIENT_ERROR } ClientResult;
typedef struct {
    void *context;
    /* NULL dùng CLOCK_MONOTONIC; hook giúp test deadline không phải chờ thật. */
    uint64_t (*monotonic_ms)(void *context);
    /* Diagnostic đồng bộ, chỉ quan sát; root borrowed, không giữ hoặc sửa payload.
     * NULL ở lifecycle; reason chỉ là literal nội bộ. Không đổi luồng nếu logger lỗi. */
    void (*observe)(void *context, const char *event, const cJSON *root,
                    uint64_t socket_generation, const char *reason);
} ClientHooks;

/* Config đã validate. Borrow hai fd pipe suốt vòng đời, đặt chúng nonblocking;
 * caller đóng fd sau client_free. Client sở hữu TCP/RX/TX, user và token RAM.
 * Gọi sodium_init/tx_ignore_sigpipe trước create. Không nhận endpoint/token qua argv.
 */
Client *client_create(const ClientConfig *config, int input_fd, int output_fd, ClientHooks hooks);
/* Một caller/luồng duy nhất; max_wait_ms >= 0. Chỉ DONE/ERROR mới kết thúc loop. */
ClientResult client_step(Client *client, int max_wait_ms);
/* Dừng transport, không logout/leave/submit. Flush IPC tối đa 2 giây. */
void client_stop(Client *client);
/* Dọn cả state dở; không đóng hai fd borrowed, không gửi nghiệp vụ mới. */
void client_free(Client *client);

#endif
