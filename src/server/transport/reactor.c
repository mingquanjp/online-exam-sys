/** @file reactor.c
 * @brief Điều phối socket TCP bằng poll trên một luồng; chuyển lệnh nghiệp vụ cho launcher qua callback.
 */

#include "reactor.h"
#include "exam/rx.h"
#include "exam/tx.h"
#include "exam/validation.h"

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <netdb.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

enum {
    CONNECTION_LIMIT = 128, INFLIGHT_LIMIT = 8,
    COMMAND_BYTES = 131072, IO_BUDGET = 65536, FRAME_BUDGET = 16,
    INPUT_CHUNK = 4096, TX_FRAMES = 64, CONTROL_RESERVE = 8192,
    HELLO_MS = 5000, UNAUTH_MS = 60000, AUTH_WAIT_MS = 65000,
    SLOW_TX_MS = 15000, CLOSE_MS = 2000, ACCEPT_BUDGET = 16,
    COMMAND_RATE = 20, COMMAND_BURST = 40, MAX_INTERRUPTS = 8
};

typedef struct {
    char id[33], type[65], operation[33];
    size_t bytes;
    bool auth;
} Pending;

typedef struct {
    int fd;
    ReactorTarget target;
    bool hello, authenticated, closing, ping_seen, announced;
    const char *close_reason;
    char log_username[33];
    uint64_t accepted_at, unauth_since, last_valid, partial_since, input_since;
    uint64_t tx_progress, close_at, last_ping, rate_at, auth_until;
    unsigned tokens;
    RxState rx;
    TxQueue tx;
    unsigned char input[INPUT_CHUNK];
    size_t input_used, input_length, pending_bytes;
    Pending pending[INFLIGHT_LIMIT];
} Peer;

struct Reactor {
    ServerConfig config;
    char instance[33];
    ReactorHooks hooks;
    int listener;
    bool quiescing;
    uint64_t next_id;
    size_t count, unauth_count, cursor;
    Peer peers[CONNECTION_LIMIT];
};

/** @brief Đọc clock chuẩn; monotonic xét hạn, realtime chỉ hiển thị UTC trên wire. */
static uint64_t clock_ms(clockid_t clock) {
    struct timespec value;
    if (clock_gettime(clock, &value) != 0) {
        abort();
    }
    return (uint64_t)value.tv_sec * 1000 + (uint64_t)value.tv_nsec / 1000000;
}

/** @brief Chọn clock monotonic thật hoặc clock test của cùng reactor. */
static uint64_t now_ms(Reactor *r) {
    if (r->hooks.monotonic_ms) {
        return r->hooks.monotonic_ms(r->hooks.context);
    }
    return clock_ms(CLOCK_MONOTONIC);
}

/**
 * @brief Giữ cờ cũ và bật nonblocking/close-on-exec cho socket mới hoặc socket accept.
 * @param[in] fd Descriptor do caller sở hữu; hàm không tự đóng khi lỗi.
 * @return true khi cả hai cờ được thiết lập, false khi một lệnh fcntl thất bại.
 */
static bool configure_socket_flags(int fd) {
    int flags = fcntl(fd, F_GETFL);
    int descriptor_flags = fcntl(fd, F_GETFD);
    return flags >= 0 && descriptor_flags >= 0 &&
        fcntl(fd, F_SETFL, flags | O_NONBLOCK) == 0 &&
        fcntl(fd, F_SETFD, descriptor_flags | FD_CLOEXEC) == 0;
}

/** @brief Tìm đúng target còn sống; tuyệt đối không tìm theo fd từ completion. */
static Peer *find_peer(Reactor *r, ReactorTarget target) {
    for (size_t i = 0; i < CONNECTION_LIMIT; i++) {
        Peer *p = &r->peers[i];
        if (p->fd >= 0 && p->target.connection_id == target.connection_id &&
            p->target.generation == target.generation) {
            return p;
        }
    }
    return NULL;
}

/** @brief Đóng peer một lần; BP callback chỉ đánh dead, credit BP thuộc consumer. */
static void close_peer(Reactor *r, Peer *p, const char *reason) {
    if (p->fd < 0) {
        return;
    }
    ReactorTarget target = p->target;
    close(p->fd);
    p->fd = -1;
    r->count--;
    if (!p->authenticated) {
        r->unauth_count--;
    }
    rx_clear(&p->rx);
    tx_clear(&p->tx);
    if (p->announced && r->hooks.closed) {
        r->hooks.closed(r->hooks.context, target, reason);
    }
}

/** @brief Ghi nhận trạng thái close sau reply; không nhận thêm command, flush hữu hạn. */
static void close_after_reply(Peer *p, uint64_t now, const char *reason) {
    p->closing = true;
    p->close_at = now + CLOSE_MS;
    p->close_reason = reason;
}

/**
 * @brief Serialize JSON, encode frame rồi đưa vào TX queue của peer.
 * @param[in,out] p Peer nhận frame; cập nhật mốc tiến độ khi queue từ rỗng thành có dữ liệu.
 * @param[in] root JSON mượn, chỉ đọc trong lời gọi; caller vẫn sở hữu tree.
 * @param[in] frame_class Lớp quota/ưu tiên do caller đã quyết định.
 * @param[in] now Mốc monotonic hiện tại, tính bằng mili giây.
 * @return true khi queue đã nhận frame; false khi cấp phát/encode/enqueue lỗi.
 * @note Đây là enqueue, không bảo đảm socket đã gửi hoặc nghiệp vụ đã commit.
 */
static bool enqueue_peer_message(Peer *p, const cJSON *root, TxClass frame_class, uint64_t now) {
    char *json = cJSON_PrintUnformatted(root);
    if (!json) {
        return false;
    }
    TxFrame frame = {0};
    bool empty = !tx_pending(&p->tx);
    bool ok = tx_encode(&frame, TX_NET_IPC, json, strlen(json)) == TX_ENCODED &&
        tx_enqueue(&p->tx, &frame, frame_class) == TX_ACCEPTED;
    tx_frame_free(&frame);
    cJSON_free(json);
    if (ok && empty) {
        p->tx_progress = now;
    }
    return ok;
}

/** @brief Dựng response control; nhận ownership body kể cả khi cấp phát/enqueue lỗi.
 * @note request borrowed còn sống tới khi serialize xong. Không giữ password/token.
 */
static bool enqueue_control_response(Reactor *r, Peer *p, const cJSON *request, cJSON *body, const char *code, uint64_t now) {
    cJSON *out = cJSON_CreateObject();
    cJSON *error;
    if (code) {
        error = cJSON_CreateObject();
    } else {
        error = cJSON_CreateNull();
    }
    bool built = out && error && (code || body) &&
        cJSON_AddNumberToObject(out, "v", 1) &&
        cJSON_AddStringToObject(out, "kind", "response") &&
        cJSON_AddItemReferenceToObject(out, "request_id", cJSON_GetObjectItemCaseSensitive(request, "request_id")) &&
        cJSON_AddItemReferenceToObject(out, "type", cJSON_GetObjectItemCaseSensitive(request, "type")) &&
        cJSON_AddItemReferenceToObject(out, "operation_id", cJSON_GetObjectItemCaseSensitive(request, "operation_id")) &&
        cJSON_AddBoolToObject(out, "ok", code == NULL) &&
        cJSON_AddStringToObject(out, "effect", "NONE") &&
        cJSON_AddBoolToObject(out, "replayed", false);
    if (built && code) {
        built = cJSON_AddStringToObject(error, "code", code) &&
            cJSON_AddStringToObject(error, "message", code);
        if (built) {
            if (strcmp(code, "BUSY") == 0 || strcmp(code, "RATE_LIMITED") == 0) {
                built = cJSON_AddNumberToObject(error, "retry_after_ms", 1000) != NULL;
            } else {
                built = cJSON_AddNullToObject(error, "retry_after_ms") != NULL;
            }
        }
        built = built && cJSON_AddObjectToObject(error, "details") && cJSON_AddNullToObject(out, "body");
    } else if (built) {
        built = cJSON_AddItemToObject(out, "body", body);
        if (built) {
            body = NULL;
        }
    }
    if (built) {
        built = cJSON_AddItemToObject(out, "error", error);
        if (built) {
            error = NULL;
        }
    }
    bool ok = built && enqueue_peer_message(p, out, TX_CONTROL, now);
    if (ok && r->hooks.observe) {
        r->hooks.observe(r->hooks.context, p->target, out, "tcp_enqueue", p->tx.peak_bytes, p->log_username);
    }
    cJSON_Delete(body);
    cJSON_Delete(error);
    cJSON_Delete(out);
    return ok;
}

/**
 * @brief Đọc trường string sau envelope validator, không tự kiểm lại schema ở đây.
 * @param[in] root Object JSON mượn còn sống trong lời gọi.
 * @param[in] key Trường caller đã kiểm có kiểu string.
 * @return Pointer mượn vào tree; không free riêng hoặc dùng sau khi tree bị xóa.
 */
static const char *get_json_string(const cJSON *root, const char *key) {
    return cJSON_GetObjectItemCaseSensitive(root, key)->valuestring;
}

/** @brief Tìm pending request; mảng 8 phần tử đủ nhỏ để duyệt trực tiếp. */
static Pending *find_pending(Peer *p, const char *id) {
    for (size_t i = 0; i < INFLIGHT_LIMIT; i++)
        if (p->pending[i].bytes && strcmp(p->pending[i].id, id) == 0) {
            return &p->pending[i];
        }
    return NULL;
}

/**
 * @brief Kiểm chuỗi hello dài 1–32 byte và chỉ chứa ASCII theo protocol.
 * @param[in] value Giá trị JSON mượn, có thể chưa đúng kiểu.
 * @return true nếu chuỗi hợp lệ, false nếu sai kiểu/độ dài hoặc có byte ngoài ASCII.
 */
static bool is_valid_hello_text(const cJSON *value) {
    if (!json_text(value, 1, 32)) {
        return false;
    }
    const unsigned char *s = (const unsigned char *)value->valuestring;
    for (; *s; s++) {
        if (*s > 127) {
            return false;
        }
    }
    return true;
}

/**
 * @brief Bù token theo thời gian rồi tiêu thụ một token cho lệnh nghiệp vụ mới.
 * @param[in,out] p Peer giữ số token và mốc cập nhật; quota ping được xử lý riêng.
 * @param[in] now Thời gian monotonic của lượt I/O, tính bằng mili giây.
 * @return true nếu đã lấy được token, false nếu caller phải trả RATE_LIMITED.
 */
static bool consume_command_rate_token(Peer *p, uint64_t now) {
    uint64_t gained = (now - p->rate_at) / (1000 / COMMAND_RATE);
    if (gained) {
        if (gained >= COMMAND_BURST || p->tokens + gained > COMMAND_BURST) {
            p->tokens = COMMAND_BURST;
        } else {
            p->tokens = (unsigned)(p->tokens + gained);
        }
        p->rate_at = now - (now - p->rate_at) % (1000 / COMMAND_RATE);
    }
    if (!p->tokens) {
        return false;
    }
    p->tokens--;
    return true;
}

/** @brief Xử lý một NET request đã ghép đủ frame và giải phóng tree JSON nội bộ.
 * @param[in,out] r Reactor chứa callback chuyển lệnh sang BP.
 * @param[in,out] p Peer nhận phản hồi hoặc được cập nhật trạng thái.
 * @param[in] frame Payload mượn từ read_peer; read_peer chịu trách nhiệm giải phóng.
 * @param[in] now Mốc monotonic của lượt I/O, tính bằng mili giây.
 * @note C xử lý hello/ping; Node kiểm schema và quyền của lệnh nghiệp vụ.
 */
static void handle_net_request(Reactor *r, Peer *p, const RxFrame *frame, uint64_t now) {
    /* Bước 1: Chỉ dùng request để trả lỗi nếu đã nhận diện được envelope và ID. */
    cJSON *root = NULL;
    if (json_decode_channel(frame->data, frame->len, VALID_NET, &root) != VALID_OK) {
        close_peer(r, p, "INVALID_JSON");
        return;
    }
    ValidationError error = validate_envelope(root, VALID_NET);
    if ((error.status != VALID_OK && error.status != VALID_BODY && error.status != VALID_UNSUPPORTED_VERSION) ||
        strcmp(get_json_string(root, "kind"), "request") != 0) {
        close_peer(r, p, "INVALID_ENVELOPE");
        cJSON_Delete(root);
        return;
    }
    if (r->hooks.observe) {
        r->hooks.observe(r->hooks.context, p->target, root, "net_frame", p->tx.peak_bytes, p->log_username);
    }
    const char *type = get_json_string(root, "type");
    const char *id = get_json_string(root, "request_id");
    const char *failure = NULL;
    bool terminal = false;
    cJSON *body = NULL;
    const cJSON *input = cJSON_GetObjectItemCaseSensitive(root, "body");
    ValidationError body_error;
    /* Bước 2: Kiểm trạng thái giao thức và trả lời hello/ping ngay tại transport. */
    p->last_valid = now;
    if (find_pending(p, id)) {
        failure = "INVALID_ARGUMENT";
        terminal = true;
    } else if (error.status == VALID_UNSUPPORTED_VERSION) {
        failure = "UNSUPPORTED_VERSION";
        terminal = true;
    } else if (!p->hello && strcmp(type, "sys.hello") != 0) {
        /* Trước handshake chỉ nhận sys.hello; lệnh khác bị từ chối và đóng kết nối. */
        failure = "HANDSHAKE_REQUIRED";
        terminal = true;
    } else if (error.status == VALID_BODY) {
        failure = "INVALID_ARGUMENT";
    } else if (strcmp(type, "sys.hello") == 0) {
        const char *keys[] = {"client_name", "client_version"};
        if (p->hello || !json_exact_keys(input, keys, 2, NULL, 0, &body_error) ||
            !is_valid_hello_text(cJSON_GetObjectItemCaseSensitive(input, "client_name")) ||
            !is_valid_hello_text(cJSON_GetObjectItemCaseSensitive(input, "client_version"))) {
            failure = "INVALID_ARGUMENT";
            terminal = true;
        } else {
            body = cJSON_CreateObject();
            if (body && cJSON_AddStringToObject(body, "server_instance_id", r->instance) &&
                cJSON_AddNumberToObject(body, "protocol_version", 1) &&
                cJSON_AddNumberToObject(body, "max_payload_bytes", r->config.max_payload_bytes) &&
                cJSON_AddNumberToObject(body, "heartbeat_interval_ms", r->config.heartbeat_interval_ms) &&
                cJSON_AddNumberToObject(body, "idle_timeout_ms", r->config.peer_idle_timeout_ms)) {
                p->hello = true;
            } else {
                cJSON_Delete(body);
                body = NULL;
            }
        }
    } else if (strcmp(type, "sys.ping") == 0) {
        const char *keys[] = {"nonce"};
        if (!json_exact_keys(input, keys, 1, NULL, 0, &body_error) ||
            !json_hex_id(cJSON_GetObjectItemCaseSensitive(input, "nonce"))) {
            failure = "INVALID_ARGUMENT";
        } else if (p->ping_seen && now - p->last_ping < 1000) {
            failure = "RATE_LIMITED";
        } else {
            p->ping_seen = true;
            p->last_ping = now;
            body = cJSON_CreateObject();
            if (!body || !cJSON_AddStringToObject(body, "nonce", get_json_string(input, "nonce")) ||
                !cJSON_AddNumberToObject(body, "server_time_ms", (double)clock_ms(CLOCK_REALTIME))) {
                cJSON_Delete(body);
                body = NULL;
            }
        }
    } else if (!consume_command_rate_token(p, now)) {
        failure = "RATE_LIMITED";
    } else {
        /* Bước 3: Chuyển lệnh nghiệp vụ khi còn budget. Slot chỉ được ghi sau
         * khi launcher nhận lệnh, để response BP có metadata đối chiếu. */
        bool auth = strcmp(type, "auth.login") == 0 || strcmp(type, "auth.register") == 0 || strcmp(type, "auth.resume") == 0;
        Pending *slot = NULL;
        for (size_t i = 0; i < INFLIGHT_LIMIT; i++) {
            if (p->pending[i].bytes && p->pending[i].auth) {
                failure = "AUTH_IN_PROGRESS";
            }
            if (!p->pending[i].bytes) {
                slot = &p->pending[i];
            }
        }
        if (!failure && (!slot || frame->len > COMMAND_BYTES - p->pending_bytes)) {
            failure = "BUSY";
        }
        /* Chuyển qua launcher tới Node; chỉ ghi pending bên dưới khi hook nhận lệnh. */
        if (!failure && (!r->hooks.request || r->hooks.request(r->hooks.context, p->target, root) != REACTOR_ACCEPTED)) {
            failure = "BUSY";
        }
        if (!failure) {
            snprintf(slot->id, sizeof slot->id, "%s", id);
            snprintf(slot->type, sizeof slot->type, "%s", type);
            const cJSON *operation = cJSON_GetObjectItemCaseSensitive(root, "operation_id");
            const char *operation_id = "";
            if (!cJSON_IsNull(operation)) {
                operation_id = operation->valuestring;
            }
            snprintf(slot->operation, sizeof slot->operation, "%s", operation_id);
            slot->bytes = frame->len;
            slot->auth = auth;
            p->pending_bytes += frame->len;
            if (auth) {
                p->auth_until = now + AUTH_WAIT_MS;
            }
            cJSON_Delete(root);
            return;
        }
    }
    if (!enqueue_control_response(r, p, root, body, failure, now)) {
        close_peer(r, p, "TX_FULL");
    } else if (terminal) {
        close_after_reply(p, now, failure);
    }
    cJSON_Delete(root);
}

/** @brief Đọc có budget, giữ nguyên chunk dư khi hết 16 frame; không append vô hạn. */
static void read_peer(Reactor *r, Peer *p, uint64_t now) {
    size_t read_bytes = 0, frames = 0;
    unsigned interrupts = 0;
    while (p->fd >= 0 && !p->closing && frames < FRAME_BUDGET) {
        if (p->input_used == p->input_length) {
            p->input_used = p->input_length = 0;
            /* Header/payload vừa ghép từ input dư có thể đã quá hạn trước lượt này.
             * Kiểm trước recv để byte mới không hoàn tất một frame đã hết hạn. */
            if ((p->rx.header_used || p->rx.payload) &&
                now >= p->partial_since + r->config.rx_frame_timeout_ms) {
                close_peer(r, p, "FRAME_TIMEOUT");
                break;
            }
            if (read_bytes >= IO_BUDGET) {
                break;
            }
            /* TCP trả một đoạn byte, có thể chưa đủ hoặc chứa nhiều frame. */
            ssize_t n = recv(p->fd, p->input, sizeof p->input, 0);
            if (n > 0) {
                interrupts = 0;
                p->input_length = (size_t)n;
                p->input_since = now;
                read_bytes += (size_t)n;
            } else if (n == 0) {
                RxFinishStatus end = rx_finish(&p->rx);
                const char *reason = "EOF";
                if (end == RX_TRUNCATED) {
                    reason = "TRUNCATED_FRAME";
                }
                close_peer(r, p, reason);
                break;
            } else if (errno == EINTR) {
                if (++interrupts == MAX_INTERRUPTS) {
                    break;
                }
                continue;
            } else if (errno == EAGAIN || errno == EWOULDBLOCK) {
                break;
            } else {
                close_peer(r, p, "READ_ERROR");
                break;
            }
        }
        if (!p->rx.header_used && !p->rx.payload) {
            p->partial_since = p->input_since;
        }
        RxFrame frame = {0};
        /* Ghép tối đa một frame mỗi lượt; byte dư được giữ qua input_used. */
        RxResult result = rx_feed(&p->rx, p->input + p->input_used,
                                  p->input_length - p->input_used, &frame, 1);
        p->input_used += result.consumed;
        /* Chỉ kiểm JSON và định tuyến khi đã nhận đủ frame. */
        if (result.frame_count) {
            p->partial_since = 0;
            frames++;
            handle_net_request(r, p, &frame, now);
            rx_frame_free(&frame);
        }
        if (result.status == RX_LENGTH_ERROR || result.status == RX_NO_MEMORY) {
            close_peer(r, p, "INVALID_FRAME");
            break;
        }
    }
}

/** @brief Deadline gần nhất của peer; auth grace có hạn, ping không gia hạn unauth. */
static uint64_t peer_deadline(Reactor *r, Peer *p) {
    uint64_t deadline;
    if (p->closing) {
        deadline = p->close_at;
    } else {
        deadline = p->last_valid + r->config.peer_idle_timeout_ms;
    }
    if (p->closing) {
        return deadline;
    }
    if (!p->hello && p->accepted_at + HELLO_MS < deadline) {
        deadline = p->accepted_at + HELLO_MS;
    }
    if (!p->authenticated) {
        uint64_t unauth = p->unauth_since + UNAUTH_MS;
        if (p->auth_until > unauth) {
            unauth = p->auth_until;
        }
        if (unauth < deadline) {
            deadline = unauth;
        }
    }
    if ((p->rx.header_used || p->rx.payload) && p->partial_since + r->config.rx_frame_timeout_ms < deadline) {
        deadline = p->partial_since + r->config.rx_frame_timeout_ms;
    }
    if (tx_pending(&p->tx) && p->tx_progress + SLOW_TX_MS < deadline) {
        deadline = p->tx_progress + SLOW_TX_MS;
    }
    return deadline;
}

/** @brief Đóng peer tới hạn mà không ảnh hưởng các socket còn lại. */
static void expire_peer(Reactor *r, Peer *p, uint64_t now) {
    if (p->fd < 0 || now < peer_deadline(r, p)) {
        return;
    }
    const char *reason;
    if (p->closing) {
        reason = p->close_reason;
    } else if (!p->hello && now >= p->accepted_at + HELLO_MS) {
        reason = "HELLO_TIMEOUT";
    } else if ((p->rx.header_used || p->rx.payload) && now >= p->partial_since + r->config.rx_frame_timeout_ms) {
        reason = "FRAME_TIMEOUT";
    } else if (tx_pending(&p->tx) && now >= p->tx_progress + SLOW_TX_MS) {
        reason = "TX_TIMEOUT";
    } else if (!p->authenticated && now >= p->unauth_since + UNAUTH_MS && now >= p->auth_until) {
        reason = "UNAUTH_TIMEOUT";
    } else {
        reason = "IDLE_TIMEOUT";
    }
    close_peer(r, p, reason);
}

/** @brief Accept tối đa 16/lượt; cap đầy thì đóng socket mới, không cấp thêm state. */
static void accept_peers(Reactor *r, uint64_t now) {
    for (size_t n = 0; n < ACCEPT_BUDGET; n++) {
        struct sockaddr_storage address;
        socklen_t length = sizeof address;
        /* Không cấp ID vượt miền int64 của protocol; launcher sẽ fail-stop. */
        if (r->next_id > INT64_MAX) {
            close(r->listener);
            r->listener = -1;
            return;
        }
        int fd = accept(r->listener, (struct sockaddr *)&address, &length);
        if (fd < 0) {
            if (errno == EINTR || errno == ECONNABORTED) {
                continue;
            }
            break;
        }
        Peer *p = NULL;
        for (size_t i = 0; i < CONNECTION_LIMIT; i++)
            if (r->peers[i].fd < 0 && r->peers[i].target.generation < INT32_MAX) {
                p = &r->peers[i];
                break;
            }
        if (!p || r->count >= r->config.max_connections || r->unauth_count >= r->config.max_unauthenticated_connections ||
            !configure_socket_flags(fd)) {
            close(fd);
            continue;
        }
        uint32_t generation = p->target.generation + 1;
        *p = (Peer){.fd = fd, .target = {r->next_id++, generation}, .accepted_at = now,
            .unauth_since = now, .last_valid = now, .rate_at = now, .tokens = COMMAND_BURST,
            .rx = rx_init(RX_NET_IPC), .tx = tx_queue_init(TX_FRAMES, r->config.tx_queue_max_bytes, CONTROL_RESERVE)};
        r->count++;
        r->unauth_count++;
        char ip[INET6_ADDRSTRLEN];
        /* Metadata cần địa chỉ IP, không cần zone/interface của IPv6 link-local. */
        const void *raw_ip;
        if (address.ss_family == AF_INET) {
            raw_ip = (const void *)&((struct sockaddr_in *)&address)->sin_addr;
        } else {
            raw_ip = (const void *)&((struct sockaddr_in6 *)&address)->sin6_addr;
        }
        if (!inet_ntop(address.ss_family, raw_ip, ip, sizeof ip) ||
            (r->hooks.opened && !r->hooks.opened(r->hooks.context, p->target, ip))) {
            close_peer(r, p, "OPEN_REJECTED");
        } else {
            p->announced = true;
        }
    }
}

/** @brief Tạo reactor chưa listen; config là đầu ra loader, không thêm schema thứ hai.
 * @param[in] config Cấu hình đã validate bằng loader V03.
 * @param[in] ready_instance Instance 32 hex từ ready, được copy vào reactor.
 * @param[in] hooks Callback borrowed context phải sống lâu hơn reactor.
 * @return Reactor thuộc caller hoặc NULL nếu instance/allocation/signal policy lỗi.
 */
Reactor *reactor_create(const ServerConfig *config, const char *ready_instance, ReactorHooks hooks) {
    if (!config || !ready_instance || strlen(ready_instance) != 32 ||
        strspn(ready_instance, "0123456789abcdef") != 32 || tx_ignore_sigpipe() != 0) {
        return NULL;
    }
    Reactor *r = calloc(1, sizeof *r);
    if (!r) {
        return NULL;
    }
    r->config = *config;
    memcpy(r->instance, ready_instance, 33);
    r->hooks = hooks;
    r->listener = -1;
    r->next_id = 1;
    for (size_t i = 0; i < CONNECTION_LIMIT; i++) {
        r->peers[i].fd = -1;
    }
    return r;
}

/** @brief Resolve host bằng libc và bind địa chỉ đầu tiên thành công sau Node ready.
 * @param[in,out] r Reactor chưa mở listener; không gọi lại khi đã listen.
 * @return true khi socket đã nonblocking/listen; lỗi dọn mọi tài nguyên tạm.
 */
bool reactor_listen(Reactor *r) {
    if (r->listener >= 0) {
        return false;
    }
    char service[6];
    snprintf(service, sizeof service, "%u", r->config.port);
    struct addrinfo hints = {.ai_family = AF_UNSPEC, .ai_socktype = SOCK_STREAM, .ai_flags = AI_PASSIVE};
    struct addrinfo *addresses = NULL;
    if (getaddrinfo(r->config.bind_host, service, &hints, &addresses) != 0) {
        return false;
    }
    for (struct addrinfo *a = addresses; a; a = a->ai_next) {
        int fd = socket(a->ai_family, a->ai_socktype, a->ai_protocol);
        if (fd < 0) {
            continue;
        }
        int reuse = 1;
        if (configure_socket_flags(fd) && setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &reuse, sizeof reuse) == 0 &&
            bind(fd, a->ai_addr, a->ai_addrlen) == 0 && listen(fd, CONNECTION_LIMIT) == 0) {
            r->listener = fd;
            break;
        }
        close(fd);
    }
    freeaddrinfo(addresses);
    return r->listener >= 0;
}

/** @brief Ngừng accept/RX nhưng giữ socket cho các response đã được Node nhận.
 * @param[in,out] r Reactor do launcher sở hữu; gọi lặp không đổi kết quả.
 */
void reactor_quiesce(Reactor *r) {
    r->quiescing = true;
    if (r->listener >= 0) {
        close(r->listener);
        r->listener = -1;
    }
}

/** @brief Kiểm tra còn buffer TCP cần flush trước khi launcher dọn reactor.
 * @param[in] r Reactor mượn cùng luồng.
 * @return true nếu bất kỳ peer nào còn TX.
 */
bool reactor_tx_pending(const Reactor *r) {
    for (size_t i = 0; i < CONNECTION_LIMIT; i++) {
        if (r->peers[i].fd >= 0 && tx_pending(&r->peers[i].tx)) {
            return true;
        }
    }
    return false;
}

/** @brief Một lượt công bằng: expiry → poll → accept → RX/TX có budget mỗi peer.
 * @param[in,out] r Reactor một owner; launcher sẽ phối hợp pipe BP qua các lượt hữu hạn.
 * @param[in,out] bridge_fds Tối đa ba pollfd BP borrowed; caller nhận revents, tự xử lý/dọn fd.
 * @param[in] bridge_count Số pipe BP, bằng 0 khi chưa tích hợp launcher.
 * @param[in] max_wait_ms Thời gian chờ tối đa không âm, bị chặn bởi deadline/input dư.
 * @return 0 thành công/EINTR, -1 nếu poll lỗi hoặc chưa listen.
 */
int reactor_step(Reactor *r, struct pollfd *bridge_fds, size_t bridge_count, int max_wait_ms) {
    if ((r->listener < 0 && !r->quiescing) || max_wait_ms < 0 || bridge_count > 3 || (bridge_count && !bridge_fds)) {
        errno = EINVAL;
        return -1;
    }
    /* Bước 1: Chuẩn bị lượt poll từ các peer còn sống. Bắt đầu ở cursor để đổi
     * thứ tự phục vụ giữa các lượt; byte đang giữ trong RAM cần một lượt ngay. */
    struct pollfd fds[CONNECTION_LIMIT + 4] = {{.fd = r->listener, .events = POLLIN}};
    ReactorTarget targets[CONNECTION_LIMIT + 1];
    size_t indices[CONNECTION_LIMIT + 1];
    nfds_t count = 1;
    uint64_t now = now_ms(r);
    int wait = max_wait_ms;
    for (size_t n = 0; n < CONNECTION_LIMIT; n++) {
        size_t i = (r->cursor + n) % CONNECTION_LIMIT;
        Peer *p = &r->peers[i];
        expire_peer(r, p, now);
        if (p->fd >= 0 && p->closing && !tx_pending(&p->tx)) {
            close_peer(r, p, p->close_reason);
        }
        if (p->fd < 0) {
            continue;
        }
        if (p->input_used < p->input_length && !p->closing && !r->quiescing) {
            wait = 0;
        }
        uint64_t deadline = peer_deadline(r, p);
        if (deadline - now < (uint64_t)wait) {
            wait = (int)(deadline - now);
        }
        indices[count] = i;
        targets[count] = p->target;
        short events = 0;
        if (!p->closing && !r->quiescing) {
            events |= POLLIN;
        }
        if (tx_pending(&p->tx)) {
            events |= POLLOUT;
        }
        fds[count++] = (struct pollfd){.fd = p->fd, .events = events};
    }
    for (size_t i = 0; i < bridge_count; i++) {
        bridge_fds[i].revents = 0;
        fds[count + i] = bridge_fds[i];
    }
    /* Bước 2: Chờ đến khi socket/pipe sẵn sàng hoặc tới hạn gần nhất của peer. */
    int result = poll(fds, count + (nfds_t)bridge_count, wait);
    if (result < 0) {
        if (errno == EINTR) {
            return 0;
        }
        return -1;
    }
    for (size_t i = 0; i < bridge_count; i++) {
        bridge_fds[i].revents = fds[count + i].revents;
    }
    now = now_ms(r);
    if (fds[0].revents & (POLLERR | POLLHUP | POLLNVAL)) {
        errno = EIO;
        return -1;
    }
    if (fds[0].revents & POLLIN) {
        accept_peers(r, now);
    }
    if (r->listener < 0 && !r->quiescing) {
        errno = EOVERFLOW;
        return -1;
    }
    /* Bước 3: Dùng target đã chụp trước poll để sự kiện cũ không áp vào slot mới. */
    for (nfds_t n = 1; n < count; n++) {
        Peer *p = &r->peers[indices[n]];
        if (!find_peer(r, targets[n])) {
            continue;
        }
        expire_peer(r, p, now);
        if (p->fd >= 0 && p->closing && !tx_pending(&p->tx)) {
            close_peer(r, p, p->close_reason);
        }
        if (p->fd < 0) {
            continue;
        }
        if (fds[n].revents & (POLLERR | POLLNVAL)) {
            close_peer(r, p, "SOCKET_ERROR");
            continue;
        }
        /* HUP có thể còn byte: đọc hết frame hợp lệ trước khi recv trả EOF. */
        if (!r->quiescing && !p->closing && ((fds[n].revents & (POLLIN | POLLHUP)) || p->input_used < p->input_length)) {
            read_peer(r, p, now);
        }
        if (p->fd >= 0 && (fds[n].revents & POLLOUT)) {
            TxDrainResult sent = tx_drain(&p->tx, p->fd, IO_BUDGET);
            if (sent.sent) {
                p->tx_progress = now;
            }
            if (sent.status == TX_PEER_ERROR) {
                close_peer(r, p, "WRITE_ERROR");
            }
        }
        if (p->fd >= 0 && p->closing && !tx_pending(&p->tx)) {
            close_peer(r, p, p->close_reason);
        }
    }
    r->cursor = (r->cursor + 1) % CONNECTION_LIMIT;
    return 0;
}

/** @brief Đối chiếu response đã validate với metadata pending của peer.
 * @param[in,out] peer Peer sở hữu các slot request đang chờ.
 * @param[in] root NET response đã validate, chỉ mượn trong lời gọi.
 * @return Slot mượn từ peer, hoặc NULL nếu ID, type hay operation_id lệch.
 */
static Pending *match_response(Peer *peer, const cJSON *root) {
    Pending *slot = find_pending(peer, get_json_string(root, "request_id"));
    const cJSON *operation = cJSON_GetObjectItemCaseSensitive(root, "operation_id");
    const char *operation_id = cJSON_GetStringValue(operation);
    if (!operation_id) {
        operation_id = "";
    }
    if (!slot || strcmp(slot->type, get_json_string(root, "type")) != 0 ||
        strcmp(slot->operation, operation_id) != 0) {
        return NULL;
    }
    return slot;
}

/** @brief Trả slot transport sau khi gửi hoặc loại response đã đối chiếu.
 * @param[in,out] peer Peer cần cập nhật bộ đếm và thời hạn auth đang chờ.
 * @param[in,out] slot Slot đang dùng thuộc peer; được đặt về rỗng sau lời gọi.
 */
static void complete_response(Peer *peer, Pending *slot) {
    peer->pending_bytes -= slot->bytes;
    if (slot->auth) {
        peer->auth_until = 0;
    }
    *slot = (Pending){0};
}

/** @brief Enqueue output của T49 sau kiểm authority; chỉ release slot khi TX nhận.
 * @param[in,out] r Reactor sở hữu queue và pending metadata cục bộ.
 * @param[in] target Identity được đối chiếu cả ID lẫn generation.
 * @param[in] root NET response/event borrowed đã validate bởi routing.
 * @return SENT chuyển bản encode vào TX; root luôn thuộc caller, lỗi không ACK giả.
 */
ReactorSend reactor_send(Reactor *r, ReactorTarget target, const cJSON *root) {
    Peer *p = find_peer(r, target);
    if (!p || p->closing) {
        return REACTOR_STALE;
    }
    if (validate_envelope(root, VALID_NET).status != VALID_OK) {
        return REACTOR_INVALID;
    }
    const char *kind = get_json_string(root, "kind");
    Pending *slot = NULL;
    if (strcmp(kind, "response") == 0) {
        slot = match_response(p, root);
        if (!slot) {
            return REACTOR_INVALID;
        }
    } else if (strcmp(kind, "event") != 0) {
        return REACTOR_INVALID;
    }
    /* BP đã xác thực; chỉ lấy username chuẩn hóa từ ACK login/resume thành công. */
    if (slot && p->authenticated && cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(root, "ok")) &&
        (strcmp(slot->type, "auth.login") == 0 || strcmp(slot->type, "auth.resume") == 0)) {
        const cJSON *body = cJSON_GetObjectItemCaseSensitive(root, "body");
        const cJSON *user = cJSON_GetObjectItemCaseSensitive(body, "user");
        const cJSON *username = cJSON_GetObjectItemCaseSensitive(user, "username");
        p->log_username[0] = '\0';
        if (json_text(username, 3, sizeof p->log_username - 1)) {
            strcpy(p->log_username, username->valuestring);
        }
    }
    if (r->hooks.observe) {
        r->hooks.observe(r->hooks.context, target, root, "bp_response", p->tx.peak_bytes, p->log_username);
    }
    if (!enqueue_peer_message(p, root, TX_NORMAL, now_ms(r))) {
        close_peer(r, p, "TX_FULL");
        return REACTOR_FULL;
    }
    if (r->hooks.observe) {
        r->hooks.observe(r->hooks.context, target, root, "tcp_enqueue", p->tx.peak_bytes, p->log_username);
    }
    if (slot) {
        complete_response(p, slot);
    }
    return REACTOR_SENT;
}

/** @brief Trả slot transport cho response sai epoch mà router đã đối chiếu vé BP.
 * @param[in,out] r Reactor sở hữu các slot TCP đang chờ.
 * @param[in] target Định danh kết nối gồm connection_id và generation.
 * @param[in] root NET response đã validate; tree vẫn thuộc caller.
 * @return REACTOR_SENT nếu đã trả slot, REACTOR_STALE nếu peer đã đóng hoặc
 * đang đóng, REACTOR_INVALID nếu response không khớp request đang chờ.
 * @note Hàm không đưa frame vào TCP TX.
 */
ReactorSend reactor_discard_response(Reactor *r, ReactorTarget target, const cJSON *root) {
    Peer *peer = find_peer(r, target);
    if (!peer || peer->closing) {
        return REACTOR_STALE;
    }
    Pending *slot = match_response(peer, root);
    if (!slot) {
        return REACTOR_INVALID;
    }
    complete_response(peer, slot);
    return REACTOR_SENT;
}

/** @brief Áp mirror đã được BP kiểm; không nhận auth flag từ NET client.
 * @param[in,out] r Reactor giữ counter unauth cục bộ, không giữ session Node.
 * @param[in] target Đúng identity còn sống.
 * @param[in] authenticated Mirror từ binding control đã validate.
 * @return false nếu target cũ hoặc không còn quota unauth để chuyển mirror.
 */
bool reactor_set_authenticated(Reactor *r, ReactorTarget target, bool authenticated) {
    Peer *p = find_peer(r, target);
    if (!p || p->closing) {
        return false;
    }
    if (!authenticated) {
        p->log_username[0] = '\0';
    }
    if (p->authenticated == authenticated) {
        return true;
    }
    if (!authenticated && r->unauth_count >= r->config.max_unauthenticated_connections) {
        /* Caller phải có cơ hội enqueue ACK logout trước khi đóng có giới hạn. */
        return false;
    }
    if (authenticated) {
        r->unauth_count--;
    } else {
        r->unauth_count++;
        p->unauth_since = now_ms(r);
    }
    p->authenticated = authenticated;
    return true;
}

/** @brief Lấy snapshot số đo transport cho logger/test, không lộ socket hoặc payload.
 * @param[in,out] r Reactor một owner.
 * @param[in] target Đúng ID/generation còn sống.
 * @param[out] out Bản sao counter, caller chỉ dùng nếu trả true.
 * @return false khi target cũ; không sửa output trong trường hợp đó.
 */
bool reactor_peer_stats(Reactor *r, ReactorTarget target, ReactorPeerStats *out) {
    Peer *p = find_peer(r, target);
    if (!p) {
        return false;
    }
    *out = (ReactorPeerStats){.pending_bytes = p->pending_bytes,
        .tx_frames = p->tx.frame_count, .tx_bytes = p->tx.bytes};
    for (size_t i = 0; i < INFLIGHT_LIMIT; i++) {
        if (p->pending[i].bytes) {
            out->pending_requests++;
        }
    }
    return true;
}

/** @brief Đóng ngay kết nối theo yêu cầu của BP hoặc launcher.
 * @param[in,out] r Reactor sở hữu socket, buffer và các slot của kết nối.
 * @param[in] target Định danh kết nối gồm connection_id và generation.
 * @param[in] reason Lý do đóng, chỉ cần còn hợp lệ tới khi hàm trả về.
 * @note Callback closed chạy đồng bộ; nếu cần dùng reason sau callback thì phải sao chép.
 */
void reactor_close(Reactor *r, ReactorTarget target, const char *reason) {
    Peer *p = find_peer(r, target);
    if (p) {
        close_peer(r, p, reason);
    }
}

/** @brief Ngừng RX sau khi đã enqueue terminal output, tránh bỏ ACK logout.
 * @param[in,out] r Reactor một owner.
 * @param[in] target Identity cần đóng sau flush.
 * @param[in] reason Literal sống tới callback closed (tối đa 2s).
 */
void reactor_close_after_flush(Reactor *r, ReactorTarget target, const char *reason) {
    Peer *p = find_peer(r, target);
    if (p && !p->closing) {
        close_after_reply(p, now_ms(r), reason);
    }
}

/** @brief Dọn toàn bộ socket và buffer; gọi sau khi caller ngừng mọi thao tác reactor. */
void reactor_free(Reactor *r) {
    if (!r) {
        return;
    }
    if (r->listener >= 0) {
        close(r->listener);
    }
    for (size_t i = 0; i < CONNECTION_LIMIT; i++) {
        close_peer(r, &r->peers[i], "SHUTDOWN");
    }
    free(r);
}
