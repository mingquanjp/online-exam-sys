/** @file client.c
 * @brief Client C: poll IPC/TCP, mapping, heartbeat, retry IPC và reconnect/resume.
 */
#include "client.h"
#include "exam/rx.h"
#include "exam/tx.h"
#include "exam/validation.h"

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <limits.h>
#include <poll.h>
#include <sodium.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

enum {
    ACTIVE_LIMIT = 8, COMMAND_BYTES = 131072, IO_BYTES = 65536,
    FRAME_BUDGET = 16, CHUNK_BYTES = 4096, IPC_FRAMES = 32,
    NET_FRAMES = 64, NET_CONTROL_BYTES = 8192, HELLO_MS = 5000,
    AUTH_MS = 65000, PING_MS = 10000, IDLE_MS = 35000,
    PARTIAL_MS = 10000, SLOW_MS = 15000, CLOSE_MS = 2000,
    RECONNECT_FIRST_MS = 500, RECONNECT_MAX_MS = 10000, RECONNECT_BUDGET_MS = 120000
};
typedef enum { DISCONNECTED, CONNECTING, HANDSHAKING, CONNECTED, RECONNECTING } Transport;
typedef enum { UNAUTHENTICATED, AUTH_PENDING, AUTHENTICATED, REAUTH_REQUIRED } Auth;
typedef struct { char id[33], type[65], operation[33]; } Request;
typedef struct {
    bool active, awaiting, auth, logout;
    Request ipc;
    char net_id[33];
    uint64_t deadline, retry_at, wire_start;
    unsigned retries;
    size_t bytes;
    cJSON *retry_request; /* Chỉ W giữ cùng op/body; không giữ bản auth chứa password để retry. */
} Pending;
typedef struct {
    RxState rx;
    unsigned char input[CHUNK_BYTES];
    size_t used, length;
    uint64_t input_at, partial_at;
} Stream;

struct Client {
    ClientConfig config;
    ClientHooks hooks;
    int input_fd, output_fd, socket_fd;
    Transport transport;
    Auth auth;
    Stream ipc, net;
    TxQueue to_main, to_server;
    Pending pending[ACTIVE_LIMIT];
    Request connect_request;
    bool connecting_request, closing, failed, logging_out, ping_pending;
    bool reconnect_allowed, resume_pending;
    uint64_t reconnect_until, reconnect_at, reconnect_delay, resume_until;
    uint64_t socket_generation; /* Phân biệt readiness cũ khi hệ điều hành tái sử dụng fd. */
    uint64_t connect_until, hello_until, last_valid, next_ping, close_until;
    uint64_t net_enqueued, net_written, net_progress, ipc_progress, event_seq;
    size_t pending_bytes;
    char hello_id[33], ping_id[33], resume_id[33], nonce[33], instance[33], token[65];
    char *net_event_seq;
    cJSON *user;
};

/** @brief Đọc monotonic chuẩn hoặc clock fixture; không dùng giờ hệ thống để xét hạn. */
static uint64_t now_ms(Client *c) {
    if (c->hooks.monotonic_ms) {
        return c->hooks.monotonic_ms(c->hooks.context);
    }
    struct timespec value;
    if (clock_gettime(CLOCK_MONOTONIC, &value) != 0) {
        abort();
    }
    return (uint64_t)value.tv_sec * 1000 + (uint64_t)value.tv_nsec / 1000000;
}

/**
 * @brief Bật nonblocking và giữ các cờ fd hiện có.
 * @param[in] fd Descriptor mượn từ caller; không tự đóng khi lỗi.
 * @return true nếu đọc/đặt cờ thành công, false khi fcntl lỗi.
 */
static bool set_nonblocking(int fd) {
    int flags = fcntl(fd, F_GETFL);
    return flags >= 0 && fcntl(fd, F_SETFL, flags | O_NONBLOCK) == 0;
}

/**
 * @brief Đọc chuỗi JSON đã được caller kiểm schema.
 * @param[in] root Object mượn còn sống trong lời gọi.
 * @param[in] key Tên trường bắt buộc có kiểu string.
 * @return Pointer mượn vào tree, không free hoặc dùng sau khi tree bị xóa.
 */
static const char *get_json_string(const cJSON *root, const char *key) {
    return cJSON_GetObjectItemCaseSensitive(root, key)->valuestring;
}

/**
 * @brief So giá trị trường JSON với literal, nhận cả body chưa qua schema.
 * @param[in] root Tree JSON mượn.
 * @param[in] key Tên trường cần kiểm.
 * @param[in] expected Chuỗi cần so chính xác.
 * @return true nếu trường là string và bằng expected, false nếu thiếu/sai kiểu/khác giá trị.
 */
static bool json_string_equals(const cJSON *root, const char *key, const char *expected) {
    const cJSON *value = cJSON_GetObjectItemCaseSensitive(root, key);
    return cJSON_IsString(value) && strcmp(value->valuestring, expected) == 0;
}

/**
 * @brief Sinh ID ngẫu nhiên 128 bit bằng libsodium cho request hoặc nonce.
 * @param[out] out Buffer ít nhất 33 byte, nhận 32 ký tự hex và NUL.
 */
static void generate_random_id(char out[33]) {
    unsigned char bytes[16];
    randombytes_buf(bytes, sizeof bytes);
    sodium_bin2hex(out, 33, bytes, sizeof bytes);
}

/**
 * @brief Tạo JSON envelope nền cho thông điệp IPC/NET.
 * @param[in] kind Loại request/response/event do caller chọn.
 * @param[in] type Tên lệnh hoặc sự kiện theo protocol.
 * @return Tree mới thuộc caller, hoặc NULL khi cấp phát/thêm trường lỗi.
 */
static cJSON *create_message_envelope(const char *kind, const char *type) {
    cJSON *root = cJSON_CreateObject();
    if (!root || !cJSON_AddNumberToObject(root, "v", 1) ||
        !cJSON_AddStringToObject(root, "kind", kind) || !cJSON_AddStringToObject(root, "type", type)) {
        cJSON_Delete(root);
        return NULL;
    }
    return root;
}

/** @brief Serialize bằng cJSON rồi dùng TX hiện có; không giữ pointer vào tree.
 * @param[in,out] c State loop; lỗi output IPC là lỗi bridge terminal.
 * @param[in,out] queue FIFO đích nhận ownership frame chỉ khi enqueue thành công.
 * @param[in] root Tree borrowed, không bị thay đổi.
 * @param[in] frame_class Control chỉ do code đã kiểm tra cấp.
 * @return true khi queue đã nhận frame. Caller vẫn sở hữu root.
 */
static bool enqueue(Client *c, TxQueue *queue, const cJSON *root, TxClass frame_class) {
    char *json = NULL;
    TxFrame frame = {0};
    bool ok = false;
    if (root) {
        json = cJSON_PrintUnformatted(root);
    }
    /* Đóng gói JSON thành frame: 4 byte độ dài big-endian, tiếp theo là payload. */
    if (json && tx_encode(&frame, TX_NET_IPC, json, strlen(json)) == TX_ENCODED) {
        bool was_empty = !tx_pending(queue);
        size_t length = frame.len;
        /* Queue chỉ nhận ownership buffer khi enqueue thành công; chưa gửi socket ở đây. */
        if (tx_enqueue(queue, &frame, frame_class) == TX_ACCEPTED) {
            ok = true;
            if (queue == &c->to_server) {
                c->net_enqueued += length;
                if (was_empty) {
                    c->net_progress = now_ms(c);
                }
            } else if (was_empty) {
                c->ipc_progress = now_ms(c);
            }
        }
    }
    tx_frame_free(&frame);
    cJSON_free(json);
    if (!ok && queue == &c->to_main) {
        c->failed = true;
    }
    return ok;
}

/**
 * @brief Dựng response và đưa vào queue IPC về Electron.
 * @param[in,out] c State sở hữu queue; lỗi tạo/enqueue đánh dấu bridge failed.
 * @param[in] request Identity IPC mượn để trả đúng ID/type/operation.
 * @param[in] body DTO mượn khi thành công; hàm không nhận ownership.
 * @param[in] code NULL khi thành công, hoặc mã lỗi local.
 * @param[in] effect NONE/UNKNOWN do caller xác định theo trạng thái yêu cầu.
 */
static void emit_ipc_reply(Client *c, const Request *request, const cJSON *body,
                           const char *code, const char *effect) {
    cJSON *root = create_message_envelope("response", request->type);
    cJSON *error = NULL;
    bool built = root && cJSON_AddStringToObject(root, "request_id", request->id) &&
        cJSON_AddBoolToObject(root, "ok", code == NULL) &&
        cJSON_AddStringToObject(root, "effect", effect) && cJSON_AddBoolToObject(root, "replayed", false);
    if (request->operation[0]) {
        built = built && cJSON_AddStringToObject(root, "operation_id", request->operation);
    } else {
        built = built && cJSON_AddNullToObject(root, "operation_id");
    }
    if (code) {
        error = cJSON_AddObjectToObject(root, "error");
        built = built && cJSON_AddNullToObject(root, "body") && error &&
            cJSON_AddStringToObject(error, "code", code) &&
            cJSON_AddStringToObject(error, "message", code) &&
            cJSON_AddNullToObject(error, "retry_after_ms") && cJSON_AddObjectToObject(error, "details");
    } else {
        built = built && cJSON_AddItemReferenceToObject(root, "body", (cJSON *)body) &&
            cJSON_AddNullToObject(root, "error");
    }
    if (!built || !enqueue(c, &c->to_main, root, TX_CONTROL)) {
        c->failed = true;
    }
    cJSON_Delete(root);
}

/**
 * @brief Đưa event vào queue IPC với sequence riêng tăng dần của client.
 * @param[in,out] c State sở hữu event_seq/queue IPC.
 * @param[in] type Tên event gửi về Electron.
 * @param[in] body DTO mượn, được serialize trước khi hàm trả.
 */
static void emit_ipc_event(Client *c, const char *type, const cJSON *body) {
    cJSON *root = create_message_envelope("event", type);
    char seq[21];
    if (c->event_seq == UINT64_MAX) {
        c->failed = true;
        cJSON_Delete(root);
        return;
    }
    snprintf(seq, sizeof seq, "%" PRIu64, ++c->event_seq);
    if (!root || !cJSON_AddStringToObject(root, "event_seq", seq) ||
        !cJSON_AddItemReferenceToObject(root, "body", (cJSON *)body) ||
        !enqueue(c, &c->to_main, root, TX_CONTROL)) {
        c->failed = true;
    }
    cJSON_Delete(root);
}

/** @brief Đổi enum nội bộ thành literal theo protocol v1. */
static const char *transport_name(Transport state) {
    const char *names[] = {"DISCONNECTED", "CONNECTING", "HANDSHAKING", "CONNECTED", "RECONNECTING"};
    return names[state];
}

/**
 * @brief Gọi observer tùy chọn; diagnostic không sở hữu hoặc sửa state transport.
 * @param[in,out] c Client giữ callback do executable cấp.
 * @param[in] name Literal mốc xử lý, không lấy từ payload.
 * @param[in] root Envelope borrowed hoặc NULL với lifecycle.
 * @param[in] reason Literal lifecycle hoặc NULL.
 */
static void observe(Client *c, const char *name, const cJSON *root, const char *reason) {
    if (c->hooks.observe) {
        c->hooks.observe(c->hooks.context, name, root, c->socket_generation, reason);
    }
}

/** @brief Đổi trạng thái auth thành literal, không xuất token. */
static const char *auth_name(Auth state) {
    const char *names[] = {"UNAUTHENTICATED", "PENDING", "AUTHENTICATED", "REAUTH_REQUIRED"};
    return names[state];
}

/** @brief Báo lifecycle kết nối; main có thể dùng local.status để đọc snapshot. */
static void connection_event(Client *c, const char *reason) {
    observe(c, "connection_changed", NULL, reason);
    cJSON *body = cJSON_CreateObject();
    if (!body || !cJSON_AddStringToObject(body, "transport", transport_name(c->transport)) ||
        !cJSON_AddStringToObject(body, "reason", reason)) {
        c->failed = true;
    } else {
        emit_ipc_event(c, "local.connection_changed", body);
    }
    cJSON_Delete(body);
}

/** @brief Báo user theo whitelist đã kiểm, user chỉ borrowed trong serialize. */
static void auth_event(Client *c, const char *reason) {
    observe(c, "auth_changed", NULL, reason);
    cJSON *body = cJSON_CreateObject();
    bool built = body && cJSON_AddStringToObject(body, "auth", auth_name(c->auth)) &&
        cJSON_AddStringToObject(body, "reason", reason);
    if (c->user) {
        built = built && cJSON_AddItemReferenceToObject(body, "user", c->user);
    } else {
        built = built && cJSON_AddNullToObject(body, "user");
    }
    if (!built) {
        c->failed = true;
    } else {
        emit_ipc_event(c, "local.auth_changed", body);
    }
    cJSON_Delete(body);
}

/** @brief Dọn slot và bản W dùng retry; không giải phóng dữ liệu của slot khác. */
static void release_pending(Client *c, Pending *p) {
    c->pending_bytes -= p->bytes;
    cJSON_Delete(p->retry_request);
    *p = (Pending){0};
}

/** @brief Xóa context user/token local, không giả là server đã revoke. */
static void forget_auth(Client *c) {
    sodium_memzero(c->token, sizeof c->token);
    cJSON_Delete(c->user);
    c->user = NULL;
    c->auth = UNAUTHENTICATED;
}

/** @brief Hủy đợt tự nối khi logout/revoke/shutdown; không tự xác nhận revoke server. */
static void stop_reconnect(Client *c) {
    c->reconnect_allowed = false;
    c->reconnect_until = 0;
    c->reconnect_at = 0;
    c->resume_pending = false;
}

/** @brief Xếp lần nối sau bằng clock hiện có; mỗi đợt chỉ có một ngân sách hai phút. */
static void schedule_reconnect(Client *c) {
    uint64_t now = now_ms(c);
    if (!c->reconnect_allowed || c->closing || c->failed || c->logging_out) {
        return;
    }
    if (c->reconnect_until == 0) {
        c->reconnect_until = now + RECONNECT_BUDGET_MS;
        c->reconnect_delay = RECONNECT_FIRST_MS;
    }
    if (now >= c->reconnect_until) {
        stop_reconnect(c);
        return;
    }
    /* Jitter ±20% dùng RNG libsodium, không thêm bộ sinh số hoặc timer riêng. */
    uint32_t spread = (uint32_t)(c->reconnect_delay / 5);
    c->reconnect_at = now + c->reconnect_delay - spread + randombytes_uniform(2 * spread + 1);
    c->reconnect_delay *= 2;
    if (c->reconnect_delay > RECONNECT_MAX_MS) {
        c->reconnect_delay = RECONNECT_MAX_MS;
    }
    c->transport = RECONNECTING;
    connection_event(c, "RETRY");
}

/** @brief Đóng TCP, bỏ queue và kết thúc mỗi IPC còn bay đúng một lần.
 * @note Bộ đếm byte của TX chứng minh NONE chỉ khi chưa gửi byte đầu của lần NET
 *       hiện tại. Sau BUSY+NONE, retry chưa gửi vẫn NONE. Không hủy transaction server.
 *       Lỗi mạng giữ token cho resume; logout/revoke dừng reconnect và xóa token riêng.
 */
static void disconnect(Client *c, const char *code, const char *reason) {
    if (c->connecting_request) {
        emit_ipc_reply(c, &c->connect_request, NULL, code, "NONE");
        c->connecting_request = false;
    }
    for (size_t i = 0; i < ACTIVE_LIMIT; i++) {
        Pending *p = &c->pending[i];
        if (!p->active) {
            continue;
        }
        const char *effect = "NONE";
        if (p->awaiting && c->net_written > p->wire_start) {
            effect = "UNKNOWN";
        }
        emit_ipc_reply(c, &p->ipc, NULL, code, effect);
        release_pending(c, p);
    }
    /* Snapshot trước khi reset để chỉ báo thay đổi nếu phiên TCP đã có trạng thái. */
    bool was_connected = c->transport != DISCONNECTED;
    if (c->socket_fd >= 0) {
        close(c->socket_fd);
        c->socket_fd = -1;
    }
    rx_clear(&c->net.rx);
    c->net = (Stream){.rx = rx_init(RX_NET_IPC)};
    tx_clear(&c->to_server);
    c->net_enqueued = 0;
    c->net_written = 0;
    c->ping_pending = false;
    c->resume_pending = false;
    free(c->net_event_seq);
    c->net_event_seq = NULL;
    c->transport = DISCONNECTED;
    c->auth = UNAUTHENTICATED;
    cJSON_Delete(c->user);
    c->user = NULL;
    if (was_connected) {
        connection_event(c, reason);
    }
    if (c->logging_out) {
        c->logging_out = false;
        forget_auth(c);
        auth_event(c, "LOGOUT");
    }
    schedule_reconnect(c);
}

/** @brief Đọc identity IPC sau envelope hợp lệ; ID int64 trong body không bị ép sang double. */
static Request request_ref(const cJSON *root) {
    Request ref = {0};
    snprintf(ref.id, sizeof ref.id, "%s", get_json_string(root, "request_id"));
    snprintf(ref.type, sizeof ref.type, "%s", get_json_string(root, "type"));
    const cJSON *op = cJSON_GetObjectItemCaseSensitive(root, "operation_id");
    if (cJSON_IsString(op)) {
        snprintf(ref.operation, sizeof ref.operation, "%s", op->valuestring);
    }
    return ref;
}

/** @brief Phát NET control do C tạo; caller sở hữu body và nhận request_id mới. */
static bool send_control(Client *c, const char *type, const cJSON *body, char id[33]) {
    cJSON *root = create_message_envelope("request", type);
    generate_random_id(id);
    bool ok = root && cJSON_AddStringToObject(root, "request_id", id) &&
        cJSON_AddNullToObject(root, "operation_id") &&
        cJSON_AddItemReferenceToObject(root, "body", (cJSON *)body) &&
        enqueue(c, &c->to_server, root, TX_CONTROL);
    if (ok) {
        observe(c, "request_queued", root, NULL);
    }
    cJSON_Delete(root);
    return ok;
}

/** @brief TCP thật đã connect; bắt đầu budget hello riêng, chưa báo connected cho main. */
static void start_hello(Client *c) {
    c->transport = HANDSHAKING;
    c->hello_until = now_ms(c) + HELLO_MS;
    cJSON *body = cJSON_CreateObject();
    if (!body || !cJSON_AddStringToObject(body, "client_name", "online-exam-sys") ||
        !cJSON_AddStringToObject(body, "client_version", EXAM_VERSION) ||
        !send_control(c, "sys.hello", body, c->hello_id)) {
        disconnect(c, "LOCAL_QUEUE_FULL", "NETWORK_ERROR");
    }
    cJSON_Delete(body);
}

/**
 * @brief Kiểm host IPv4/port local bằng validator và inet_pton chuẩn.
 * @param[in] body Input chưa tin cậy của local.connect.
 * @param[out] address Địa chỉ cho connect, chỉ dùng khi hàm trả true.
 * @return true khi body đúng schema và endpoint hợp lệ, false nếu bị từ chối.
 */
static bool parse_server_endpoint(const cJSON *body, struct sockaddr_in *address) {
    const char *keys[] = {"host", "port"};
    ValidationError error;
    const cJSON *host = cJSON_GetObjectItemCaseSensitive(body, "host");
    const cJSON *port = cJSON_GetObjectItemCaseSensitive(body, "port");
    if (!json_exact_keys(body, keys, 2, NULL, 0, &error) ||
        !json_text(host, 1, 15) || !json_integer(port, 1, 65535)) {
        return false;
    }
    *address = (struct sockaddr_in){.sin_family = AF_INET, .sin_port = htons((uint16_t)port->valuedouble)};
    return inet_pton(AF_INET, host->valuestring, &address->sin_addr) == 1 &&
        address->sin_addr.s_addr != htonl(INADDR_ANY);
}

/** @brief Mở một TCP mới cho lần đầu hoặc reconnect; giữ một đường xử lý SO_ERROR/hello.
 * @param[in,out] c Sở hữu socket mới và generation; pipe IPC giữ nguyên.
 */
static void start_connection(Client *c) {
    struct sockaddr_in address = {.sin_family = AF_INET, .sin_port = htons(c->config.server_port)};
    if (inet_pton(AF_INET, c->config.server_host, &address.sin_addr) != 1) {
        c->failed = true;
        return;
    }
    c->socket_generation++;
    c->socket_fd = socket(AF_INET, SOCK_STREAM, 0);
    if (c->socket_fd < 0 || !set_nonblocking(c->socket_fd) ||
        fcntl(c->socket_fd, F_SETFD, FD_CLOEXEC) < 0) {
        disconnect(c, "LOCAL_CONNECTION_LOST", "NETWORK_ERROR");
        return;
    }
    c->transport = CONNECTING;
    c->connect_until = now_ms(c) + c->config.connect_timeout_ms;
    connection_event(c, "START");
    int result = connect(c->socket_fd, (struct sockaddr *)&address, sizeof address);
    if (result == 0) {
        start_hello(c);
    } else if (errno != EINPROGRESS) {
        disconnect(c, "LOCAL_CONNECTION_LOST", "NETWORK_ERROR");
    }
}

/** @brief Bắt đầu connect EINPROGRESS; slot local.connect được giữ tới hello hoặc lỗi. */
static void local_connect(Client *c, const Request *ref, const cJSON *body) {
    struct sockaddr_in address;
    if (!parse_server_endpoint(body, &address)) {
        emit_ipc_reply(c, ref, NULL, "INVALID_ARGUMENT", "NONE");
        return;
    }
    /* Đổi server phải khởi chạy child mới theo §9.1, không đổi context âm thầm sau mất TCP. */
    if (strcmp(get_json_string(body, "host"), c->config.server_host) != 0 ||
        ntohs(address.sin_port) != c->config.server_port) {
        emit_ipc_reply(c, ref, NULL, "INVALID_ARGUMENT", "NONE");
        return;
    }
    if (c->transport != DISCONNECTED) {
        emit_ipc_reply(c, ref, NULL, "INVALID_ARGUMENT", "NONE");
        return;
    }
    c->connect_request = *ref;
    c->connecting_request = true;
    c->reconnect_allowed = true;
    start_connection(c);
}

/** @brief Snapshot local; không xuất endpoint/token hoặc quyền do client tự cấp. */
static void local_status(Client *c, const Request *ref) {
    cJSON *body = cJSON_CreateObject();
    bool built = body && cJSON_AddStringToObject(body, "transport", transport_name(c->transport)) &&
        cJSON_AddStringToObject(body, "auth", auth_name(c->auth));
    if (c->user) {
        built = built && cJSON_AddItemReferenceToObject(body, "user", c->user);
    } else {
        built = built && cJSON_AddNullToObject(body, "user");
    }
    if (c->instance[0]) {
        built = built && cJSON_AddStringToObject(body, "server_instance_id", c->instance);
    } else {
        built = built && cJSON_AddNullToObject(body, "server_instance_id");
    }
    if (built) {
        emit_ipc_reply(c, ref, body, NULL, "NONE");
    } else {
        c->failed = true;
    }
    cJSON_Delete(body);
}

/** @brief Gửi lần NET mới từ request W giữ nguyên hoặc input borrowed; không đổi op/body. */
static bool send_pending(Client *c, Pending *p, const cJSON *input) {
    cJSON *root = cJSON_Duplicate(input, true);
    generate_random_id(p->net_id);
    p->wire_start = c->net_enqueued;
    bool ok = root && cJSON_ReplaceItemInObjectCaseSensitive(root, "request_id", cJSON_CreateString(p->net_id)) &&
        enqueue(c, &c->to_server, root, TX_NORMAL);
    if (ok) {
        observe(c, "request_queued", root, NULL);
    }
    cJSON_Delete(root);
    p->awaiting = ok;
    return ok;
}

/**
 * @brief Kiểm trạng thái local rồi nhận lệnh nghiệp vụ vào pending và TX queue hữu hạn.
 * @param[in,out] c State client với 8 slot pending; auth local chỉ là mirror của server.
 * @param[in] ref Identity IPC đã kiểm để trả response đúng request.
 * @param[in] root Request JSON mượn; hàm không giữ pointer sau khi trả.
 * @note Không tự quyết định quyền/commit; thao tác đã forward có thể UNKNOWN khi mất kết nối.
 */
static void handle_business_command(Client *c, const Request *ref, const cJSON *root) {
    /* Bước 1: Xét trạng thái TCP và auth local. Ý định logout chặn reconnect
     * ngay để lần nối lại không khôi phục phiên mà người dùng muốn thoát. */
    bool logout = strcmp(ref->type, "auth.logout") == 0;
    bool auth = strcmp(ref->type, "auth.login") == 0 || strcmp(ref->type, "auth.register") == 0;
    if (logout) {
        ValidationError error;
        if (!json_exact_keys(cJSON_GetObjectItemCaseSensitive(root, "body"), NULL, 0, NULL, 0, &error)) {
            emit_ipc_reply(c, ref, NULL, "INVALID_ARGUMENT", "NONE");
            return;
        }
        c->logging_out = true;
        stop_reconnect(c);
    }
    if (c->transport != CONNECTED) {
        emit_ipc_reply(c, ref, NULL, "LOCAL_NOT_CONNECTED", "NONE");
        if (logout) {
            disconnect(c, "LOCAL_CONNECTION_LOST", "STOPPED");
        }
        return;
    }
    if (c->logging_out && !logout) {
        emit_ipc_reply(c, ref, NULL, "LOCAL_AUTH_REQUIRED", "NONE");
        return;
    }
    if (c->auth == AUTH_PENDING) {
        emit_ipc_reply(c, ref, NULL, "AUTH_IN_PROGRESS", "NONE");
        if (logout) {
            disconnect(c, "LOCAL_CONNECTION_LOST", "STOPPED");
        }
        return;
    }
    if ((auth && c->auth == AUTHENTICATED) || (!auth && c->auth != AUTHENTICATED)) {
        emit_ipc_reply(c, ref, NULL, "LOCAL_AUTH_REQUIRED", "NONE");
        if (logout) {
            disconnect(c, "LOCAL_CONNECTION_LOST", "STOPPED");
        }
        return;
    }
    /* Bước 2: Giữ một slot tương quan IPC↔NET, với giới hạn cả số lệnh lẫn byte. */
    Pending *slot = NULL;
    for (size_t i = 0; i < ACTIVE_LIMIT; i++) {
        if (!c->pending[i].active) {
            slot = &c->pending[i];
            break;
        }
    }
    char *encoded = cJSON_PrintUnformatted(root);
    size_t bytes = 0;
    if (encoded) {
        bytes = strlen(encoded);
    }
    cJSON_free(encoded);
    if (!slot || bytes == 0 || bytes > COMMAND_BYTES - c->pending_bytes) {
        emit_ipc_reply(c, ref, NULL, "LOCAL_QUEUE_FULL", "NONE");
        if (logout) {
            disconnect(c, "LOCAL_CONNECTION_LOST", "STOPPED");
        }
        return;
    }
    *slot = (Pending){.active = true, .ipc = *ref, .auth = auth, .logout = logout,
        .bytes = bytes, .deadline = now_ms(c) + c->config.request_timeout_ms};
    if (auth) {
        slot->deadline = now_ms(c) + AUTH_MS;
    }
    c->pending_bytes += bytes;
    /* Bước 3: Giữ bản lệnh ghi cho retry đủ điều kiện rồi đẩy yêu cầu sang TCP. */
    if (ref->operation[0]) {
        slot->retry_request = cJSON_Duplicate(root, true);
        if (!slot->retry_request) {
            c->failed = true;
        }
    }
    if (c->failed || !send_pending(c, slot, root)) {
        emit_ipc_reply(c, ref, NULL, "LOCAL_QUEUE_FULL", "NONE");
        release_pending(c, slot);
        if (logout) {
            disconnect(c, "LOCAL_CONNECTION_LOST", "STOPPED");
        }
        return;
    }
    if (auth) {
        c->auth = AUTH_PENDING;
    }
}

/**
 * @brief Kiểm và điều phối request IPC đã parse từ Electron.
 * @param[in,out] c State client; request trùng/lỗi có thể kết thúc bridge.
 * @param[in] root Tree JSON mượn, envelope đã được kiểm ở handle_received_frame.
 * @param[in] error Kết quả validation để phân biệt body lỗi với request hợp lệ.
 */
static void handle_ipc_message(Client *c, const cJSON *root, ValidationError error) {
    if (!json_string_equals(root, "kind", "request")) {
        c->failed = true;
        return;
    }
    Request ref = request_ref(root);
    bool duplicate = c->connecting_request && strcmp(c->connect_request.id, ref.id) == 0;
    Request original = ref;
    const char *effect = "NONE";
    if (duplicate) {
        original = c->connect_request;
        c->connecting_request = false;
    }
    for (size_t i = 0; i < ACTIVE_LIMIT; i++) {
        Pending *p = &c->pending[i];
        if (p->active && strcmp(p->ipc.id, ref.id) == 0) {
            duplicate = true;
            original = p->ipc;
            if (p->awaiting && c->net_written > p->wire_start) {
                effect = "UNKNOWN";
            }
            release_pending(c, p);
        }
    }
    if (duplicate) {
        /* Chỉ trả một lỗi cho ID gốc; không nói thao tác đầu đã rollback nếu nó đã gửi. */
        emit_ipc_reply(c, &original, NULL, "INVALID_ARGUMENT", effect);
        client_stop(c);
        return;
    }
    if (error.status != VALID_OK || !cJSON_IsObject(cJSON_GetObjectItemCaseSensitive(root, "body"))) {
        emit_ipc_reply(c, &ref, NULL, "INVALID_ARGUMENT", "NONE");
        return;
    }
    const cJSON *body = cJSON_GetObjectItemCaseSensitive(root, "body");
    if (strcmp(ref.type, "local.connect") == 0) {
        local_connect(c, &ref, body);
    } else if (strcmp(ref.type, "local.status") == 0 || strcmp(ref.type, "local.shutdown") == 0) {
        ValidationError body_error;
        if (!json_exact_keys(body, NULL, 0, NULL, 0, &body_error)) {
            emit_ipc_reply(c, &ref, NULL, "INVALID_ARGUMENT", "NONE");
        } else if (strcmp(ref.type, "local.status") == 0) {
            local_status(c, &ref);
        } else {
            cJSON *out = cJSON_CreateObject();
            if (!out || !cJSON_AddBoolToObject(out, "stopping", true)) {
                c->failed = true;
            } else {
                emit_ipc_reply(c, &ref, out, NULL, "NONE");
                client_stop(c);
            }
            cJSON_Delete(out);
        }
    } else {
        handle_business_command(c, &ref, root);
    }
}

/** @brief Kiểm User trước lọc auth response, không serialize row/token/hash thô qua IPC. */
static bool user_valid(const cJSON *user) {
    const char *keys[] = {"user_id", "username", "display_name", "role"};
    ValidationError error;
    return json_exact_keys(user, keys, 4, NULL, 0, &error) &&
        json_id(cJSON_GetObjectItemCaseSensitive(user, "user_id"), false) &&
        json_text(cJSON_GetObjectItemCaseSensitive(user, "username"), 3, 32) &&
        json_text(cJSON_GetObjectItemCaseSensitive(user, "display_name"), 1, 100) &&
        (json_string_equals(user, "role", "USER") || json_string_equals(user, "role", "ADMIN"));
}

/**
 * @brief Nhận login thành công, giữ token tại C và lọc token khỏi response IPC.
 * @param[in,out] c State nhận bản sao user và token trong RAM.
 * @param[in,out] root Response mượn; thay body bằng DTO chỉ chứa user trước khi trả về Electron.
 * @return true nếu schema/cấp phát thành công; false để caller đóng stream theo đường lỗi.
 */
static bool handle_login_response(Client *c, cJSON *root) {
    cJSON *body = cJSON_GetObjectItemCaseSensitive(root, "body");
    const char *keys[] = {"user", "resume_token", "idle_ttl_ms"};
    ValidationError error;
    const cJSON *token = cJSON_GetObjectItemCaseSensitive(body, "resume_token");
    const cJSON *user = cJSON_GetObjectItemCaseSensitive(body, "user");
    if (!json_exact_keys(body, keys, 3, NULL, 0, &error) || !user_valid(user) ||
        !json_text(token, 64, 64) || strspn(token->valuestring, "0123456789abcdef") != 64 ||
        !json_integer(cJSON_GetObjectItemCaseSensitive(body, "idle_ttl_ms"), 86400000, 86400000)) {
        return false;
    }
    cJSON *copy = cJSON_Duplicate(user, true);
    cJSON *safe = cJSON_CreateObject();
    if (!copy || !safe || !cJSON_AddItemReferenceToObject(safe, "user", copy)) {
        cJSON_Delete(copy);
        cJSON_Delete(safe);
        return false;
    }
    char saved[65];
    memcpy(saved, token->valuestring, 65);
    if (!cJSON_ReplaceItemInObjectCaseSensitive(root, "body", safe)) {
        cJSON_Delete(copy);
        cJSON_Delete(safe);
        sodium_memzero(saved, sizeof saved);
        return false;
    }
    memcpy(c->token, saved, sizeof saved);
    sodium_memzero(saved, sizeof saved);
    cJSON_Delete(c->user);
    c->user = copy;
    c->auth = AUTHENTICATED;
    return true;
}

/**
 * @brief Kiểm phản hồi handshake trước khi công bố kết nối sẵn sàng.
 * @param[in,out] c State nhận server instance và quyết định có resume phiên cũ.
 * @param[in] root Response sys.hello mượn, đã tương quan request ID ở caller.
 * @return true nếu chấp nhận handshake, false nếu schema hoặc trạng thái không hợp lệ.
 */
static bool handle_hello_response(Client *c, const cJSON *root) {
    const cJSON *body = cJSON_GetObjectItemCaseSensitive(root, "body");
    const char *keys[] = {"server_instance_id", "protocol_version", "max_payload_bytes", "heartbeat_interval_ms", "idle_timeout_ms"};
    ValidationError error;
    if (!json_string_equals(root, "type", "sys.hello") || !cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(root, "ok")) ||
        !json_string_equals(root, "effect", "NONE") || !cJSON_IsFalse(cJSON_GetObjectItemCaseSensitive(root, "replayed")) ||
        !cJSON_IsNull(cJSON_GetObjectItemCaseSensitive(root, "operation_id")) ||
        !json_exact_keys(body, keys, 5, NULL, 0, &error) ||
        !json_hex_id(cJSON_GetObjectItemCaseSensitive(body, "server_instance_id")) ||
        !json_integer(cJSON_GetObjectItemCaseSensitive(body, "protocol_version"), 1, 1) ||
        !json_integer(cJSON_GetObjectItemCaseSensitive(body, "max_payload_bytes"), 65536, 65536) ||
        !json_integer(cJSON_GetObjectItemCaseSensitive(body, "heartbeat_interval_ms"), PING_MS, PING_MS) ||
        !json_integer(cJSON_GetObjectItemCaseSensitive(body, "idle_timeout_ms"), IDLE_MS, IDLE_MS)) {
        return false;
    }
    const char *instance = get_json_string(body, "server_instance_id");
    bool changed = c->instance[0] && strcmp(c->instance, instance) != 0;
    snprintf(c->instance, sizeof c->instance, "%s", instance);
    c->transport = CONNECTED;
    c->next_ping = now_ms(c) + PING_MS;
    if (changed) {
        forget_auth(c);
        c->auth = REAUTH_REQUIRED;
        connection_event(c, "SERVER_CHANGED");
        auth_event(c, "SERVER_CHANGED");
    }
    if (c->connecting_request) {
        cJSON *out = cJSON_CreateObject();
        if (!out || !cJSON_AddBoolToObject(out, "connected", true) ||
            !cJSON_AddStringToObject(out, "server_instance_id", c->instance)) {
            c->failed = true;
        } else {
            emit_ipc_reply(c, &c->connect_request, out, NULL, "NONE");
        }
        cJSON_Delete(out);
        c->connecting_request = false;
    }
    connection_event(c, "CONNECTED");
    if (!changed && c->token[0]) {
        cJSON *body = cJSON_CreateObject();
        if (!body || !cJSON_AddStringToObject(body, "resume_token", c->token) ||
            !send_control(c, "auth.resume", body, c->resume_id)) {
            disconnect(c, "LOCAL_QUEUE_FULL", "NETWORK_ERROR");
        } else {
            c->resume_pending = true;
            c->resume_until = now_ms(c) + c->config.request_timeout_ms;
            c->auth = AUTH_PENDING;
        }
        cJSON_Delete(body);
    } else {
        c->reconnect_until = 0;
    }
    return true;
}

/**
 * @brief Xử lý ACK resume nội bộ, cập nhật auth theo phản hồi server.
 * @param[in,out] c State nhận user mới hoặc chuyển sang yêu cầu đăng nhập lại.
 * @param[in] root Response mượn; token vẫn giữ riêng trong C.
 * @return false nếu schema/cấp phát lỗi; phản hồi resume bị từ chối hợp lệ vẫn được xử lý.
 */
static bool handle_resume_response(Client *c, const cJSON *root) {
    if (!json_string_equals(root, "type", "auth.resume") ||
        !cJSON_IsNull(cJSON_GetObjectItemCaseSensitive(root, "operation_id")) ||
        !cJSON_IsFalse(cJSON_GetObjectItemCaseSensitive(root, "replayed"))) {
        return false;
    }
    if (!cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(root, "ok"))) {
        if (!json_string_equals(root, "effect", "NONE")) {
            return false;
        }
        const cJSON *error = cJSON_GetObjectItemCaseSensitive(root, "error");
        bool terminal = json_string_equals(error, "code", "SESSION_INVALID") ||
            json_string_equals(error, "code", "SESSION_EXPIRED") || json_string_equals(error, "code", "SESSION_REPLACED");
        if (!terminal) {
            const cJSON *retry = cJSON_GetObjectItemCaseSensitive(error, "retry_after_ms");
            disconnect(c, "LOCAL_CONNECTION_LOST", "NETWORK_ERROR");
            if (c->transport == RECONNECTING && json_integer(retry, 100, 60000) &&
                c->reconnect_at < now_ms(c) + (uint64_t)retry->valuedouble) {
                c->reconnect_at = now_ms(c) + (uint64_t)retry->valuedouble;
            }
            return true;
        }
        bool expired = json_string_equals(error, "code", "SESSION_EXPIRED");
        stop_reconnect(c);
        disconnect(c, "LOCAL_CONNECTION_LOST", "NETWORK_ERROR");
        forget_auth(c);
        c->auth = REAUTH_REQUIRED;
        if (expired) {
            auth_event(c, "EXPIRED");
        } else {
            auth_event(c, "REPLACED");
        }
        return true;
    }
    const cJSON *body = cJSON_GetObjectItemCaseSensitive(root, "body");
    const char *keys[] = {"user", "idle_ttl_ms"};
    ValidationError error;
    const cJSON *user = cJSON_GetObjectItemCaseSensitive(body, "user");
    if (!json_string_equals(root, "effect", "APPLIED") ||
        !json_exact_keys(body, keys, 2, NULL, 0, &error) || !user_valid(user) ||
        !json_integer(cJSON_GetObjectItemCaseSensitive(body, "idle_ttl_ms"), 86400000, 86400000)) {
        return false;
    }
    cJSON *copy = cJSON_Duplicate(user, true);
    if (!copy) {
        c->failed = true;
        return false;
    }
    cJSON_Delete(c->user);
    c->user = copy;
    c->auth = AUTHENTICATED;
    c->resume_pending = false;
    c->reconnect_until = 0;
    auth_event(c, "RESUME");
    return true;
}

/**
 * @brief Chấp nhận và ghi nhớ event_seq mới hơn; so chuỗi thập phân để không mất độ chính xác.
 * @param[in,out] c State giữ sequence cuối cùng đã chấp nhận từ server.
 * @param[in] seq Chuỗi sequence đã qua schema, mượn từ event hiện tại.
 * @return true khi đã lưu sequence mới, false nếu cũ/trùng hoặc không cấp phát được.
 */
static bool accept_net_event_sequence(Client *c, const char *seq) {
    if (c->net_event_seq) {
        size_t before = strlen(c->net_event_seq);
        size_t after = strlen(seq);
        if (after < before || (after == before && strcmp(seq, c->net_event_seq) <= 0)) {
            return false;
        }
    }
    char *copy = strdup(seq);
    if (!copy) {
        return false;
    }
    free(c->net_event_seq);
    c->net_event_seq = copy;
    return true;
}

/**
 * @brief Kiểm event từ server rồi cập nhật phiên hoặc chuyển hint về IPC.
 * @param[in,out] c State giữ sequence/binding mirror; revoked không tự resume.
 * @param[in] root Event mượn đã qua envelope validation.
 * @return true nếu schema và sequence được chấp nhận, false để caller ngắt stream.
 */
static bool handle_net_event(Client *c, const cJSON *root) {
    const cJSON *body = cJSON_GetObjectItemCaseSensitive(root, "body");
    const char *type = get_json_string(root, "type");
    const char *reason = NULL;
    ValidationError error;
    const char *keys[] = {"reason", "room_id"};
    size_t count = 2;
    if (strcmp(type, "session.revoked") == 0) {
        count = 1;
    } else if (strcmp(type, "attempt.changed") == 0) {
        keys[1] = "attempt_id";
    }
    if (!json_exact_keys(body, keys, count, NULL, 0, &error) ||
        !json_text(cJSON_GetObjectItemCaseSensitive(body, "reason"), 1, 32)) {
        return false;
    }
    reason = get_json_string(body, "reason");
    if (strcmp(type, "session.revoked") == 0) {
        if (strcmp(reason, "NEW_LOGIN") != 0 && strcmp(reason, "RESUMED_ELSEWHERE") != 0 &&
            strcmp(reason, "EXPIRED") != 0 && strcmp(reason, "ACCOUNT_CHANGED") != 0) {
            return false;
        }
    } else {
        if (!json_id(cJSON_GetObjectItemCaseSensitive(body, keys[1]), false)) {
            return false;
        }
        if (strcmp(type, "attempt.changed") == 0) {
            if (strcmp(reason, "FINALIZED") != 0) {
                return false;
            }
        } else if (strcmp(reason, "MEMBERSHIP") != 0 && strcmp(reason, "PRESENCE") != 0 &&
            strcmp(reason, "CONFIG") != 0 && strcmp(reason, "STARTED") != 0 &&
            strcmp(reason, "ENDED") != 0 && strcmp(reason, "CANCELLED") != 0) {
            return false;
        }
    }
    if (!accept_net_event_sequence(c, get_json_string(root, "event_seq"))) {
        return false;
    }
    if (strcmp(type, "session.revoked") == 0) {
        bool expired = strcmp(reason, "EXPIRED") == 0;
        stop_reconnect(c);
        disconnect(c, "LOCAL_CONNECTION_LOST", "NETWORK_ERROR");
        forget_auth(c);
        c->auth = REAUTH_REQUIRED;
        if (expired) {
            auth_event(c, "EXPIRED");
        } else {
            auth_event(c, "REPLACED");
        }
    } else {
        emit_ipc_event(c, type, body);
    }
    return true;
}

/**
 * @brief Tương quan response điều khiển/nghiệp vụ trước khi cập nhật pending.
 * @param[in,out] c State chứa request ID, retry budget và pending slots.
 * @param[in,out] root Response mượn; login có thể lọc body trước khi chuyển lên IPC.
 * @return true nếu response được xử lý hợp lệ, false để caller ngắt stream.
 */
static bool handle_net_response(Client *c, cJSON *root) {
    /* Bước 1: Xử lý phản hồi điều khiển do client C tự tạo trước. */
    const char *id = get_json_string(root, "request_id");
    if (c->transport == HANDSHAKING) {
        return strcmp(id, c->hello_id) == 0 && handle_hello_response(c, root);
    }
    if (c->resume_pending && strcmp(id, c->resume_id) == 0) {
        return handle_resume_response(c, root);
    }
    if (c->ping_pending && strcmp(id, c->ping_id) == 0) {
        const cJSON *body = cJSON_GetObjectItemCaseSensitive(root, "body");
        const char *keys[] = {"nonce", "server_time_ms"};
        ValidationError error;
        if (!json_string_equals(root, "type", "sys.ping") || !cJSON_IsNull(cJSON_GetObjectItemCaseSensitive(root, "operation_id")) ||
            !json_string_equals(root, "effect", "NONE") || !cJSON_IsFalse(cJSON_GetObjectItemCaseSensitive(root, "replayed")) ||
            !cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(root, "ok")) ||
            !json_exact_keys(body, keys, 2, NULL, 0, &error) || !json_string_equals(body, "nonce", c->nonce) ||
            !json_integer(cJSON_GetObjectItemCaseSensitive(body, "server_time_ms"), 0, 9007199254740991.0)) {
            return false;
        }
        c->ping_pending = false;
        return true;
    }
    /* Bước 2: Với lệnh từ Electron, tra slot NET rồi đối chiếu type và operation_id. */
    Pending *p = NULL;
    for (size_t i = 0; i < ACTIVE_LIMIT; i++) {
        if (c->pending[i].active && c->pending[i].awaiting && strcmp(c->pending[i].net_id, id) == 0) {
            p = &c->pending[i];
            break;
        }
    }
    if (!p) {
        /* Response trễ/ID không còn chờ không được đổi auth hoặc trả IPC lần hai. */
        return true;
    }
    const cJSON *operation = cJSON_GetObjectItemCaseSensitive(root, "operation_id");
    bool same_operation = cJSON_IsNull(operation) && !p->ipc.operation[0];
    if (cJSON_IsString(operation)) {
        same_operation = strcmp(operation->valuestring, p->ipc.operation) == 0;
    }
    if (!json_string_equals(root, "type", p->ipc.type) || !same_operation) {
        return false;
    }
    const cJSON *failure = cJSON_GetObjectItemCaseSensitive(root, "error");
    /* Bước 3: Chỉ hẹn gửi lại khi server xác nhận chưa áp dụng lượt hiện tại. */
    const cJSON *retry = cJSON_GetObjectItemCaseSensitive(failure, "retry_after_ms");
    if (p->retry_request && p->retries < 2 && json_string_equals(root, "effect", "NONE") &&
        (json_string_equals(failure, "code", "BUSY") || json_string_equals(failure, "code", "RATE_LIMITED")) &&
        json_integer(retry, 100, 60000)) {
        uint64_t delay = (uint64_t)retry->valuedouble;
        delay += randombytes_uniform((uint32_t)(delay / 5 + 1));
        if (now_ms(c) + delay < p->deadline) {
            p->awaiting = false;
            p->retry_at = now_ms(c) + delay;
            p->retries++;
            return true;
        }
    }
    bool ok = cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(root, "ok"));
    bool login = strcmp(p->ipc.type, "auth.login") == 0;
    if (ok && (p->auth || p->logout) &&
        (!json_string_equals(root, "effect", "APPLIED") || !cJSON_IsFalse(cJSON_GetObjectItemCaseSensitive(root, "replayed")))) {
        return false;
    }
    if (p->auth) {
        c->auth = UNAUTHENTICATED;
    }
    if (ok && login) {
        if (!handle_login_response(c, root)) {
            return false;
        }
    } else if (ok && p->auth) {
        const char *keys[] = {"user"};
        ValidationError error;
        const cJSON *body = cJSON_GetObjectItemCaseSensitive(root, "body");
        if (!json_exact_keys(body, keys, 1, NULL, 0, &error) ||
            !user_valid(cJSON_GetObjectItemCaseSensitive(body, "user"))) {
            return false;
        }
    } else if (ok && p->logout) {
        const cJSON *body = cJSON_GetObjectItemCaseSensitive(root, "body");
        const char *keys[] = {"logged_out"};
        ValidationError error;
        if (!json_exact_keys(body, keys, 1, NULL, 0, &error) ||
            !cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(body, "logged_out"))) {
            return false;
        }
    }
    /* Bước 4: Trả ID IPC gốc cho Electron và giải phóng slot sau khi xếp phản hồi. */
    if (!cJSON_ReplaceItemInObjectCaseSensitive(root, "request_id", cJSON_CreateString(p->ipc.id)) ||
        !enqueue(c, &c->to_main, root, TX_NORMAL)) {
        c->failed = true;
    }
    bool logout = p->logout;
    bool expired = json_string_equals(failure, "code", "SESSION_EXPIRED");
    bool session_ended = expired || json_string_equals(failure, "code", "SESSION_REPLACED") ||
        json_string_equals(failure, "code", "SESSION_INVALID");
    release_pending(c, p);
    if (login && ok) {
        c->reconnect_allowed = true;
        auth_event(c, "LOGIN");
    }
    if (logout) {
        disconnect(c, "LOCAL_CONNECTION_LOST", "STOPPED");
    } else if (session_ended) {
        stop_reconnect(c);
        disconnect(c, "LOCAL_CONNECTION_LOST", "NETWORK_ERROR");
        forget_auth(c);
        c->auth = REAUTH_REQUIRED;
        if (expired) {
            auth_event(c, "EXPIRED");
        } else {
            auth_event(c, "REPLACED");
        }
    }
    return true;
}

/**
 * @brief Parse và kiểm envelope, sau đó điều phối thông điệp IPC hoặc NET đúng chiều.
 * @param[in,out] c State của client; lỗi NET có thể ngắt và lên lịch nối lại.
 * @param[in] input Payload mượn từ read_stream; caller giải phóng frame sau lời gọi.
 * @param[in] ipc true cho pipe từ Electron, false cho TCP từ server.
 * @note Hàm sở hữu tree JSON vừa parse và dọn trước khi trả; token login không chuyển lên UI.
 */
static void handle_received_frame(Client *c, RxFrame *input, bool ipc) {
    /* Bước 1: Chọn schema theo nguồn rồi parse/kiểm envelope trước khi tin ID/type. */
    cJSON *root = NULL;
    ValidationChannel channel = VALID_NET;
    if (ipc) {
        channel = VALID_IPC;
    }
    ValidationStatus decoded = json_decode_channel(input->data, input->len, channel, &root);
    ValidationError error = {decoded, NULL};
    if (decoded == VALID_OK) {
        error = validate_envelope(root, channel);
    }

    /* Bước 2: Lỗi IPC kết thúc bridge; lỗi NET đi qua disconnect/reconnect hiện có. */
    if (ipc && error.status == VALID_UNSUPPORTED_VERSION && json_string_equals(root, "kind", "request")) {
        /* Envelope đã tin được ID. Chỉ phát ACK v1 khi type thuộc whitelist v1. */
        Request ref = request_ref(root);
        if (cJSON_ReplaceItemInObjectCaseSensitive(root, "v", cJSON_CreateNumber(1)) &&
            validate_envelope(root, VALID_IPC).status == VALID_OK) {
            emit_ipc_reply(c, &ref, NULL, "UNSUPPORTED_VERSION", "NONE");
            client_stop(c);
        } else {
            c->failed = true;
        }
    } else if (decoded != VALID_OK || (error.status != VALID_OK && error.status != VALID_BODY)) {
        if (ipc) {
            c->failed = true;
        } else {
            disconnect(c, "LOCAL_CONNECTION_LOST", "NETWORK_ERROR");
        }
    } else if (ipc) {
        /* Bước 3a: Request từ Electron được kiểm và chuyển xuống luồng command. */
        handle_ipc_message(c, root, error);
    } else {
        /* Bước 3b: Response/event từ server phải khớp schema và trạng thái đang chờ. */
        c->last_valid = now_ms(c);
        bool accepted = false;
        if (json_string_equals(root, "kind", "response")) {
            /* Ghi trước handle_login_response lọc token và đổi body; chỉ observer đọc metadata. */
            observe(c, "response_received", root, NULL);
            accepted = handle_net_response(c, root);
        } else if (c->transport == CONNECTED && json_string_equals(root, "kind", "event")) {
            accepted = handle_net_event(c, root);
        }
        if (!accepted) {
            disconnect(c, "LOCAL_CONNECTION_LOST", "NETWORK_ERROR");
        }
    }
    cJSON_Delete(root);
}

/** @brief Đọc một stream trong budget, giữ timestamp phần dư từ lần read đầu tiên.
 * @note Không đóng theo POLLHUP trước khi drain byte đã đọc; RX sở hữu frame dở,
 *       handle_received_frame chỉ borrow output trong lời gọi, rồi hàm này free output.
 */
static void read_stream(Client *c, Stream *stream, int fd, bool ipc) {
    size_t bytes = 0, frames = 0;
    unsigned interrupts = 0;
    while (!c->failed && !c->closing && bytes < IO_BYTES && frames < FRAME_BUDGET) {
        if (stream->used == stream->length) {
            stream->used = 0;
            stream->length = 0;
            ssize_t got = read(fd, stream->input, sizeof stream->input);
            if (got < 0) {
                if (errno == EINTR && ++interrupts < 8) {
                    continue;
                }
                if (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK) {
                    return;
                }
                if (ipc) {
                    c->failed = true;
                } else {
                    disconnect(c, "LOCAL_CONNECTION_LOST", "NETWORK_ERROR");
                }
                return;
            }
            interrupts = 0;
            if (got == 0) {
                bool clean = rx_finish(&stream->rx) == RX_CLEAN_EOF;
                if (ipc) {
                    if (clean) {
                        client_stop(c);
                    } else {
                        c->failed = true;
                    }
                } else {
                    disconnect(c, "LOCAL_CONNECTION_LOST", "NETWORK_ERROR");
                }
                return;
            }
            stream->length = (size_t)got;
            stream->input_at = now_ms(c);
            bytes += (size_t)got;
        }
        if (stream->rx.header_used == 0 && stream->rx.payload == NULL) {
            stream->partial_at = stream->input_at;
        }
        RxFrame output = {0};
        size_t previous = stream->used;
        RxResult result = rx_feed(&stream->rx, stream->input + stream->used,
                                  stream->length - stream->used, &output, 1);
        /* RX đã copy byte cần giữ; staging không giữ lại password/token đã dùng. */
        sodium_memzero(stream->input + previous, result.consumed);
        stream->used += result.consumed;
        if (result.frame_count) {
            frames++;
            stream->partial_at = 0;
            handle_received_frame(c, &output, ipc);
            sodium_memzero(output.data, output.len);
            rx_frame_free(&output);
            if (!ipc && c->socket_fd != fd) {
                return;
            }
        }
        if (result.status == RX_LENGTH_ERROR || result.status == RX_NO_MEMORY) {
            if (ipc) {
                c->failed = true;
            } else {
                disconnect(c, "LOCAL_CONNECTION_LOST", "NETWORK_ERROR");
            }
            return;
        }
    }
}

/**
 * @brief Xử lý các hạn kết nối, resume, frame dở, request và heartbeat trong một lượt loop.
 * @param[in,out] c State client sở hữu timer/deadline; không tạo thread/timer riêng cho từng request.
 * @note Retry/byte lẻ không gia hạn budget. Timeout request còn trong queue phải đóng stream
 *       để không gửi muộn; disconnect vẫn phân loại NONE/UNKNOWN theo trạng thái đã forward.
 */
static void process_client_timers(Client *c) {
    uint64_t now = now_ms(c);

    /* Bước 1: Hạn reconnect/hello/resume quyết định vòng đời kết nối hiện tại. */
    if (c->reconnect_until && now >= c->reconnect_until) {
        stop_reconnect(c);
        disconnect(c, "LOCAL_TIMEOUT", "TIMEOUT");
    }
    if (c->transport == RECONNECTING && now >= c->reconnect_at) {
        start_connection(c);
    }
    if (c->resume_pending && now >= c->resume_until) {
        disconnect(c, "LOCAL_TIMEOUT", "TIMEOUT");
    }
    if ((c->transport == CONNECTING && now >= c->connect_until) ||
        (c->transport == HANDSHAKING && now >= c->hello_until)) {
        disconnect(c, "LOCAL_TIMEOUT", "TIMEOUT");
    }

    /* Bước 2: Frame hoặc phần dư quá hạn không được giữ vô hạn trong RX buffer. */
    if ((c->ipc.partial_at && now - c->ipc.partial_at >= PARTIAL_MS) ||
        (c->ipc.used < c->ipc.length && now - c->ipc.input_at >= PARTIAL_MS)) {
        c->failed = true;
    }
    if ((c->net.partial_at && now - c->net.partial_at >= PARTIAL_MS) ||
        (c->net.used < c->net.length && now - c->net.input_at >= PARTIAL_MS)) {
        disconnect(c, "LOCAL_TIMEOUT", "TIMEOUT");
    }
    /* Reconnect hoặc NET timeout ở trên có thể vừa cập nhật mốc progress. */
    now = now_ms(c);
    if ((tx_pending(&c->to_main) && now - c->ipc_progress >= SLOW_MS)) {
        c->failed = true;
    }
    if (tx_pending(&c->to_server) && now - c->net_progress >= SLOW_MS) {
        disconnect(c, "LOCAL_TIMEOUT", "TIMEOUT");
    }
    for (size_t i = 0; i < ACTIVE_LIMIT; i++) {
        Pending *p = &c->pending[i];
        if (!p->active) {
            continue;
        }
        if (now >= p->deadline) {
            disconnect(c, "LOCAL_TIMEOUT", "TIMEOUT");
            break;
        }
        if (!p->awaiting && now >= p->retry_at) {
            if (!send_pending(c, p, p->retry_request)) {
                emit_ipc_reply(c, &p->ipc, NULL, "LOCAL_QUEUE_FULL", "NONE");
                release_pending(c, p);
            }
        }
    }
    if (c->transport != CONNECTED || c->closing) {
        return;
    }
    if (now - c->last_valid >= IDLE_MS) {
        disconnect(c, "LOCAL_TIMEOUT", "TIMEOUT");
        return;
    }
    if (now >= c->next_ping && !c->ping_pending) {
        cJSON *body = cJSON_CreateObject();
        generate_random_id(c->nonce);
        if (!body || !cJSON_AddStringToObject(body, "nonce", c->nonce) ||
            !send_control(c, "sys.ping", body, c->ping_id)) {
            disconnect(c, "LOCAL_QUEUE_FULL", "NETWORK_ERROR");
        } else {
            c->ping_pending = true;
            c->next_ping = now + PING_MS;
        }
        cJSON_Delete(body);
    }
}

/** @brief Tạo một state client, queue/RX dùng module đã có; phát ready đầu tiên.
 * @param[in] config Cấu hình V03 đã validate.
 * @param[in] input_fd Pipe main→C borrowed, đặt nonblocking.
 * @param[in] output_fd Pipe C→main borrowed, đặt nonblocking.
 * @param[in] hooks Clock test tùy chọn, context borrowed suốt vòng đời.
 * @return Client owned hoặc NULL; caller vẫn sở hữu hai fd kể cả thất bại.
 */
Client *client_create(const ClientConfig *config, int input_fd, int output_fd, ClientHooks hooks) {
    if (!set_nonblocking(input_fd) || !set_nonblocking(output_fd)) {
        return NULL;
    }
    Client *c = calloc(1, sizeof *c);
    if (!c) {
        return NULL;
    }
    c->config = *config;
    c->hooks = hooks;
    c->input_fd = input_fd;
    c->output_fd = output_fd;
    c->socket_fd = -1;
    c->ipc.rx = rx_init(RX_NET_IPC);
    c->net.rx = rx_init(RX_NET_IPC);
    /* IPC dùng chung toàn cap; chỉ NET có vùng byte dành cho control theo hợp đồng. */
    c->to_main = tx_queue_init(IPC_FRAMES, config->ipc_tx_max_bytes, 0);
    c->to_server = tx_queue_init(NET_FRAMES, COMMAND_BYTES, NET_CONTROL_BYTES);
    cJSON *body = cJSON_CreateObject();
    if (!body || !cJSON_AddStringToObject(body, "client_version", EXAM_VERSION) ||
        !cJSON_AddNumberToObject(body, "protocol_version", 1)) {
        c->failed = true;
    } else {
        emit_ipc_event(c, "local.ready", body);
    }
    cJSON_Delete(body);
    auth_event(c, "PROCESS_START");
    if (c->failed) {
        client_free(c);
        return NULL;
    }
    return c;
}

/** @brief Poll ba descriptor công bằng; check timer sau poll trước dispatch để không nhận hello/ACK quá hạn.
 * @param[in,out] c Client owned bởi caller, chỉ gọi trên một luồng.
 * @param[in] max_wait_ms Cận trên thời gian poll; loop còn giới hạn 50ms để xét timer.
 * @return Trạng thái chạy, dừng sạch hoặc lỗi bridge; không thoát process tại đây.
 */
ClientResult client_step(Client *c, int max_wait_ms) {
    process_client_timers(c);
    if (c->failed) {
        return CLIENT_ERROR;
    }
    if (c->closing && (!tx_pending(&c->to_main) || now_ms(c) >= c->close_until)) {
        return CLIENT_DONE;
    }
    /* Bước 1: Chọn descriptor cần theo dõi theo trạng thái hiện tại. Khi đang
     * connect, POLLOUT giúp kiểm kết quả dù queue gửi TCP còn rỗng. */
    int input = c->input_fd;
    if (c->closing) {
        input = -1;
    }
    struct pollfd fds[] = {
        {.fd = input, .events = POLLIN},
        {.fd = c->output_fd},
        {.fd = c->socket_fd, .events = POLLIN}
    };
    if (tx_pending(&c->to_main)) {
        fds[1].events = POLLOUT;
    }
    if (c->transport == CONNECTING || tx_pending(&c->to_server)) {
        fds[2].events |= POLLOUT;
    }
    int wait = max_wait_ms;
    if (wait > 50) {
        wait = 50;
    }
    if (c->ipc.used < c->ipc.length || c->net.used < c->net.length) {
        wait = 0;
    }
    uint64_t socket_generation = c->socket_generation;
    int result = poll(fds, 3, wait);
    if (result < 0 && errno != EINTR) {
        c->failed = true;
    }
    process_client_timers(c);
    if (fds[1].revents & (POLLERR | POLLHUP | POLLNVAL)) {
        c->failed = true;
    }
    if (c->failed) {
        return CLIENT_ERROR;
    }
    /* Bước 2: Đối chiếu generation vì timer/IPC có thể đã thay socket.
     * SO_ERROR mới cho biết connect nonblocking đã thành công hay thất bại. */
    int socket_fd = fds[2].fd;
    if (socket_fd >= 0 && c->socket_fd == socket_fd && c->socket_generation == socket_generation &&
        c->transport == CONNECTING &&
        (fds[2].revents & (POLLOUT | POLLIN | POLLHUP | POLLERR | POLLNVAL))) {
        int error = 0;
        socklen_t size = sizeof error;
        if (getsockopt(socket_fd, SOL_SOCKET, SO_ERROR, &error, &size) != 0 || error != 0 ||
            (fds[2].revents & POLLNVAL)) {
            disconnect(c, "LOCAL_CONNECTION_LOST", "NETWORK_ERROR");
        } else {
            start_hello(c);
        }
    }
    if (!c->closing && ((fds[0].revents & (POLLIN | POLLHUP | POLLERR | POLLNVAL)) ||
        c->ipc.used < c->ipc.length)) {
        read_stream(c, &c->ipc, c->input_fd, true);
    }
    if (!c->closing && socket_fd >= 0 && c->socket_fd == socket_fd &&
        c->socket_generation == socket_generation && c->transport != CONNECTING &&
        ((fds[2].revents & (POLLIN | POLLHUP | POLLERR | POLLNVAL)) || c->net.used < c->net.length)) {
        read_stream(c, &c->net, socket_fd, false);
    }
    /* Bước 3: Đẩy dữ liệu đang chờ trên cả hai kênh trong budget của lượt.
     * Số byte đã ghi vào TCP còn dùng để phân loại NONE/UNKNOWN khi mất mạng. */
    if (!c->failed && c->socket_fd >= 0 && c->transport != CONNECTING && tx_pending(&c->to_server)) {
        TxDrainResult sent = tx_drain(&c->to_server, c->socket_fd, IO_BYTES);
        c->net_written += sent.sent;
        if (sent.sent) {
            c->net_progress = now_ms(c);
        }
        if (sent.status == TX_PEER_ERROR) {
            disconnect(c, "LOCAL_CONNECTION_LOST", "NETWORK_ERROR");
        }
    }
    if (!c->failed && tx_pending(&c->to_main)) {
        TxDrainResult sent = tx_drain(&c->to_main, c->output_fd, IO_BYTES);
        if (sent.sent) {
            c->ipc_progress = now_ms(c);
        }
        if (sent.status == TX_PEER_ERROR) {
            c->failed = true;
        }
    }
    if (c->failed) {
        return CLIENT_ERROR;
    }
    return CLIENT_RUNNING;
}

/** @brief Dừng lifecycle local; bỏ NET chưa gửi thay vì tự phát leave/logout/submit.
 * @param[in,out] c Client đang chạy; gọi lặp không gia hạn deadline flush.
 */
void client_stop(Client *c) {
    if (!c->closing) {
        c->closing = true;
        stop_reconnect(c);
        c->close_until = now_ms(c) + CLOSE_MS;
        disconnect(c, "LOCAL_BRIDGE_CLOSED", "STOPPED");
    }
}

/** @brief Dọn bộ nhớ/descriptor owned; không free lại frame đã giao TX/RX.
 * @param[in,out] c Client hoặc NULL. Hai fd pipe borrowed được caller đóng.
 */
void client_free(Client *c) {
    if (!c) {
        return;
    }
    if (c->socket_fd >= 0) {
        close(c->socket_fd);
    }
    rx_clear(&c->ipc.rx);
    rx_clear(&c->net.rx);
    tx_clear(&c->to_main);
    tx_clear(&c->to_server);
    for (size_t i = 0; i < ACTIVE_LIMIT; i++) {
        cJSON_Delete(c->pending[i].retry_request);
    }
    forget_auth(c);
    free(c->net_event_seq);
    free(c);
}
