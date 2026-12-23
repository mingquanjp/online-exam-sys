/** @file client_test.c
 * @brief Pipe/TCP thật, clock fixture cho timeout/retry; peer điều khiển và reactor sản phẩm.
 */
#include "client.h"
#include "reactor.h"
#include "exam/rx.h"
#include "exam/tx.h"
#include "exam/validation.h"

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/tcp.h>
#include <sodium.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

#define CHECK(value) do { \
    if (!(value)) { \
        fprintf(stderr, "FAIL %s:%d: %s (errno=%d)\n", __FILE__, __LINE__, #value, errno); \
        exit(1); \
    } \
} while (0)
#define INSTANCE "abcdefabcdefabcdefabcdefabcdefab"
#define USER "{\"user_id\":\"9223372036854775807\",\"username\":\"minhquan\",\"display_name\":\"Minh Quân\",\"role\":\"USER\"}"
#define TOKEN "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

typedef struct {
    Client *client;
    uint64_t now;
    bool ticking;
    int input[2], output[2], listener, peer;
    uint16_t port;
    RxState main_rx, peer_rx;
    cJSON *out[256];
    size_t out_count;
} Fixture;

/** @brief Chỉ thay clock, mọi descriptor/framing đều thật. */
static uint64_t clock_hook(void *context) {
    Fixture *fixture = context;
    uint64_t now = fixture->now;
    if (fixture->ticking) {
        fixture->now++;
    }
    return now;
}

/** @brief Đặt fd fixture nonblocking để ca lỗi không treo vô hạn. */
static void prepare(int fd) {
    int flags = fcntl(fd, F_GETFL);
    CHECK(flags >= 0 && fcntl(fd, F_SETFL, flags | O_NONBLOCK) == 0);
}

/** @brief Literal trong tree fixture đã biết schema. */
static const char *text(const cJSON *root, const char *key) {
    return cJSON_GetObjectItemCaseSensitive(root, key)->valuestring;
}

/** @brief Tạo fixture pipe và listener TCP loopback, chưa có connect giả lập. */
static void setup(Fixture *f) {
    *f = (Fixture){.now = 1000, .peer = -1, .main_rx = rx_init(RX_NET_IPC), .peer_rx = rx_init(RX_NET_IPC)};
    CHECK(pipe(f->input) == 0 && pipe(f->output) == 0);
    prepare(f->output[0]);
    f->listener = socket(AF_INET, SOCK_STREAM, 0);
    CHECK(f->listener >= 0);
    struct sockaddr_in address = {.sin_family = AF_INET};
    CHECK(inet_pton(AF_INET, "127.0.0.1", &address.sin_addr) == 1);
    CHECK(bind(f->listener, (struct sockaddr *)&address, sizeof address) == 0);
    socklen_t size = sizeof address;
    CHECK(getsockname(f->listener, (struct sockaddr *)&address, &size) == 0);
    f->port = ntohs(address.sin_port);
    CHECK(listen(f->listener, 4) == 0);
    prepare(f->listener);
    ClientConfig config;
    ConfigError error;
    CHECK(config_client_load("config/client.example.json", &config, &error));
    config.server_port = f->port;
    f->client = client_create(&config, f->input[0], f->output[1], (ClientHooks){.context = f, .monotonic_ms = clock_hook});
    CHECK(f->client);
}

/** @brief Free output owned và toàn bộ tài nguyên fixture, không chạm dữ liệu thật. */
static void cleanup(Fixture *f) {
    client_free(f->client);
    rx_clear(&f->main_rx);
    rx_clear(&f->peer_rx);
    for (size_t i = 0; i < f->out_count; i++) {
        cJSON_Delete(f->out[i]);
    }
    close(f->input[0]);
    if (f->input[1] >= 0) {
        close(f->input[1]);
    }
    close(f->output[0]);
    close(f->output[1]);
    if (f->listener >= 0) {
        close(f->listener);
    }
    if (f->peer >= 0) {
        close(f->peer);
    }
}

/** @brief Đọc frame thật bằng RX; dùng từng byte để giữ input fixture ngắn, không là code sản phẩm. */
static cJSON *receive(int fd, RxState *rx) {
    unsigned char byte;
    while (read(fd, &byte, 1) == 1) {
        RxFrame frame = {0};
        RxResult result = rx_feed(rx, &byte, 1, &frame, 1);
        CHECK(result.status != RX_LENGTH_ERROR && result.status != RX_NO_MEMORY);
        if (result.frame_count) {
            cJSON *root = NULL;
            CHECK(json_decode_channel(frame.data, frame.len, VALID_IPC, &root) == VALID_OK);
            rx_frame_free(&frame);
            return root;
        }
    }
    return NULL;
}

/** @brief Giữ mọi output IPC để kiểm chỉ có một ACK và không lộ token. */
static void collect(Fixture *f) {
    cJSON *root;
    while ((root = receive(f->output[0], &f->main_rx)) != NULL) {
        ValidationError checked = validate_envelope(root, VALID_IPC);
        if (checked.status != VALID_OK) {
            fprintf(stderr, "IPC output invalid: type=%s field=%s\n", text(root, "type"), checked.field);
        }
        CHECK(checked.status == VALID_OK);
        char *json = cJSON_PrintUnformatted(root);
        CHECK(json && strstr(json, TOKEN) == NULL && strstr(json, "password") == NULL && strstr(json, "resume_token") == NULL);
        cJSON_free(json);
        CHECK(f->out_count < 256);
        f->out[f->out_count++] = root;
    }
}

/** @brief Chạy loop rồi drain output main, không giả trả kết quả client. */
static ClientResult step(Fixture *f) {
    ClientResult result = client_step(f->client, 0);
    collect(f);
    return result;
}

/** @brief Pump hữu hạn cho readiness kernel; clock logical không tự tăng. */
static void pump(Fixture *f) {
    for (int i = 0; i < 12; i++) {
        CHECK(step(f) == CLIENT_RUNNING);
    }
}

/** @brief Gửi raw JSON dưới framing chung, có thể chia header/payload thành từng byte. */
static void send_json(Fixture *f, int fd, const char *json, bool split) {
    TxFrame frame = {0};
    CHECK(tx_encode(&frame, TX_NET_IPC, json, strlen(json)) == TX_ENCODED);
    size_t offset = 0;
    while (offset < frame.len) {
        size_t bytes = frame.len - offset;
        if (split) {
            bytes = 1;
        }
        ssize_t sent = write(fd, frame.data + offset, bytes);
        CHECK(sent > 0);
        offset += (size_t)sent;
        if (split) {
            CHECK(step(f) == CLIENT_RUNNING);
        }
    }
    tx_frame_free(&frame);
}

/** @brief Request ID IPC xác định cho assertion; production dùng random ID NET. */
static void request(Fixture *f, unsigned id, const char *type, const char *operation, const char *body) {
    char json[8192], op[40] = "null";
    if (operation) {
        snprintf(op, sizeof op, "\"%s\"", operation);
    }
    snprintf(json, sizeof json,
        "{\"v\":1,\"kind\":\"request\",\"request_id\":\"%032x\",\"type\":\"%s\",\"operation_id\":%s,\"body\":%s}",
        id, type, op, body);
    send_json(f, f->input[1], json, false);
}

/** @brief Tìm response IPC; ID phải chỉ xuất một lần trong toàn fixture. */
static cJSON *response(Fixture *f, unsigned id) {
    char expected[33];
    snprintf(expected, sizeof expected, "%032x", id);
    cJSON *found = NULL;
    for (size_t i = 0; i < f->out_count; i++) {
        cJSON *value = f->out[i];
        if (strcmp(text(value, "kind"), "response") == 0 && strcmp(text(value, "request_id"), expected) == 0) {
            CHECK(found == NULL);
            found = value;
        }
    }
    return found;
}

/** @brief Assertion lỗi local và độ chắc chắn của hiệu ứng. */
static void failure(Fixture *f, unsigned id, const char *code, const char *effect) {
    cJSON *root = response(f, id);
    CHECK(root && cJSON_IsFalse(cJSON_GetObjectItemCaseSensitive(root, "ok")));
    CHECK(strcmp(text(cJSON_GetObjectItemCaseSensitive(root, "error"), "code"), code) == 0);
    CHECK(strcmp(text(root, "effect"), effect) == 0);
}

/** @brief Peer trả response cùng NET identity, dùng body test công khai.
 * @return Số byte frame thực gửi, gồm header; dùng kiểm cap IPC khi ID được ánh xạ lại.
 */
static size_t answer(Fixture *f, const cJSON *req, const char *body, const char *code, const char *effect, int retry) {
    cJSON *root = cJSON_Duplicate(req, true);
    CHECK(root);
    CHECK(cJSON_ReplaceItemInObjectCaseSensitive(root, "kind", cJSON_CreateString("response")));
    CHECK(cJSON_ReplaceItemInObjectCaseSensitive(root, "body", cJSON_Parse(body)));
    CHECK(cJSON_AddBoolToObject(root, "ok", code == NULL));
    CHECK(cJSON_AddStringToObject(root, "effect", effect));
    CHECK(cJSON_AddBoolToObject(root, "replayed", false));
    if (code) {
        cJSON *error = cJSON_AddObjectToObject(root, "error");
        CHECK(error && cJSON_AddStringToObject(error, "code", code) && cJSON_AddStringToObject(error, "message", code));
        CHECK(cJSON_AddNumberToObject(error, "retry_after_ms", retry));
        CHECK(cJSON_AddObjectToObject(error, "details"));
    } else {
        CHECK(cJSON_AddNullToObject(root, "error"));
    }
    char *json = cJSON_PrintUnformatted(root);
    CHECK(json);
    size_t wire_bytes = strlen(json) + 4;
    send_json(f, f->peer, json, false);
    cJSON_free(json);
    cJSON_Delete(root);
    return wire_bytes;
}

/** @brief Nhận một request NET trong số lượt hữu hạn. */
static cJSON *net_request(Fixture *f) {
    for (int i = 0; i < 100; i++) {
        CHECK(step(f) == CLIENT_RUNNING);
        cJSON *root = receive(f->peer, &f->peer_rx);
        if (root) {
            CHECK(validate_envelope(root, VALID_NET).status == VALID_OK);
            return root;
        }
        struct timespec wait = {.tv_nsec = 1000000};
        nanosleep(&wait, NULL);
    }
    CHECK(false);
    return NULL;
}

/** @brief Khởi động TCP thật và bắt hello nhưng chưa trả handshake. */
static cJSON *connect_peer(Fixture *f) {
    char body[128];
    snprintf(body, sizeof body, "{\"host\":\"127.0.0.1\",\"port\":%u}", f->port);
    request(f, 1, "local.connect", NULL, body);
    for (int i = 0; i < 100 && f->peer < 0; i++) {
        CHECK(step(f) == CLIENT_RUNNING);
        f->peer = accept(f->listener, NULL, NULL);
    }
    CHECK(f->peer >= 0);
    prepare(f->peer);
    /* Peer fixture phát từng response nhỏ; bỏ Nagle để không phụ thuộc delayed ACK 40ms. */
    int enabled = 1;
    CHECK(setsockopt(f->peer, IPPROTO_TCP, TCP_NODELAY, &enabled, sizeof enabled) == 0);
    cJSON *hello = net_request(f);
    CHECK(strcmp(text(hello, "type"), "sys.hello") == 0);
    CHECK(response(f, 1) == NULL);
    return hello;
}

/** @brief Hello thành công có schema/cap đúng V03, không giả client đã connected trước reply. */
static void connected(Fixture *f) {
    cJSON *hello = connect_peer(f);
    answer(f, hello, "{\"server_instance_id\":\"" INSTANCE "\",\"protocol_version\":1,\"max_payload_bytes\":65536,\"heartbeat_interval_ms\":10000,\"idle_timeout_ms\":35000}", NULL, "NONE", 0);
    cJSON_Delete(hello);
    pump(f);
    CHECK(response(f, 1) && cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(response(f, 1), "ok")));
}

/** @brief Login NET có token, IPC chỉ còn user và event auth đã lọc. */
static void login(Fixture *f) {
    request(f, 2, "auth.login", NULL, "{\"username\":\"minhquan\",\"password\":\"secret-test\"}");
    cJSON *req = net_request(f);
    CHECK(strcmp(text(req, "type"), "auth.login") == 0);
    CHECK(strcmp(text(req, "request_id"), "00000000000000000000000000000002") != 0);
    answer(f, req, "{\"user\":" USER ",\"resume_token\":\"" TOKEN "\",\"idle_ttl_ms\":86400000}", NULL, "APPLIED", 0);
    cJSON_Delete(req);
    pump(f);
    cJSON *body = cJSON_GetObjectItemCaseSensitive(response(f, 2), "body");
    CHECK(cJSON_GetArraySize(body) == 1 && cJSON_GetObjectItemCaseSensitive(body, "user"));
}

/** @brief Ready đầu tiên, whitelist IPC, unknown field và lỗi offline đều không gửi NET. */
static void local_checks(void) {
    Fixture f;
    setup(&f);
    pump(&f);
    CHECK(strcmp(text(f.out[0], "type"), "local.ready") == 0);
    request(&f, 3, "local.status", NULL, "{}");
    request(&f, 4, "sys.ping", NULL, "{\"nonce\":\"00000000000000000000000000000000\"}");
    request(&f, 5, "auth.resume", NULL, "{\"resume_token\":\"forbidden\"}");
    request(&f, 6, "state.get", NULL, "{}");
    request(&f, 7, "local.connect", NULL, "{\"host\":\"0.0.0.0\",\"port\":1}");
    request(&f, 8, "local.status", NULL, "{\"token\":\"forbidden\"}");
    pump(&f);
    CHECK(strcmp(text(cJSON_GetObjectItemCaseSensitive(response(&f, 3), "body"), "transport"), "DISCONNECTED") == 0);
    failure(&f, 4, "INVALID_ARGUMENT", "NONE");
    failure(&f, 5, "INVALID_ARGUMENT", "NONE");
    failure(&f, 6, "LOCAL_NOT_CONNECTED", "NONE");
    failure(&f, 7, "INVALID_ARGUMENT", "NONE");
    failure(&f, 8, "INVALID_ARGUMENT", "NONE");
    request(&f, 10, "local.connect", NULL, "{\"host\":\"127.0.0.2\",\"port\":5550}");
    pump(&f);
    failure(&f, 10, "INVALID_ARGUMENT", "NONE");
    send_json(&f, f.input[1], "{\"v\":1,\"kind\":\"request\",\"request_id\":\"00000000000000000000000000000009\",\"type\":\"local.status\",\"operation_id\":null,\"body\":{}}", true);
    pump(&f);
    CHECK(response(&f, 9));
    cleanup(&f);
}

/** @brief POLLOUT với SO_ERROR=ECONNREFUSED không được báo connected thành công. */
static void refused_and_hello_timeout(void) {
    Fixture f;
    setup(&f);
    close(f.listener);
    f.listener = -1;
    char body[128];
    snprintf(body, sizeof body, "{\"host\":\"127.0.0.1\",\"port\":%u}", f.port);
    request(&f, 1, "local.connect", NULL, body);
    pump(&f);
    failure(&f, 1, "LOCAL_CONNECTION_LOST", "NONE");
    cleanup(&f);

    setup(&f);
    cJSON *hello = connect_peer(&f);
    f.now += 5000;
    pump(&f);
    failure(&f, 1, "LOCAL_TIMEOUT", "NONE");
    cJSON_Delete(hello);
    cleanup(&f);
}

/** @brief Mapping 8 request trả khác thứ tự; response trễ không sinh ACK lần hai. */
static void mapping_and_cap(void) {
    Fixture f;
    setup(&f);
    connected(&f);
    login(&f);
    cJSON *requests[8];
    for (unsigned i = 0; i < 8; i++) {
        request(&f, 10 + i, "state.get", NULL, "{}");
        requests[i] = net_request(&f);
    }
    request(&f, 18, "state.get", NULL, "{}");
    pump(&f);
    failure(&f, 18, "LOCAL_QUEUE_FULL", "NONE");
    for (int i = 7; i >= 0; i--) {
        answer(&f, requests[i], "{\"activity\":null}", NULL, "NONE", 0);
        pump(&f);
        CHECK(response(&f, 10 + (unsigned)i));
    }
    answer(&f, requests[0], "{\"activity\":null}", NULL, "NONE", 0);
    pump(&f);
    CHECK(response(&f, 10));
    for (int i = 0; i < 8; i++) {
        cJSON_Delete(requests[i]);
    }
    cleanup(&f);
}

/** @brief Retry W giữ op/body, đổi NET ID, tối đa 2 lần; timeout không phát mutation nền. */
static void retry_and_timeout(void) {
    Fixture f;
    setup(&f);
    connected(&f);
    login(&f);
    const char *op = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    request(&f, 10, "room.create", op, "{\"name\":\"Room\"}");
    cJSON *old = net_request(&f);
    for (int retry = 0; retry < 2; retry++) {
        answer(&f, old, "null", "BUSY", "NONE", 100);
        pump(&f);
        CHECK(response(&f, 10) == NULL);
        f.now += 121;
        cJSON *next = net_request(&f);
        CHECK(strcmp(text(next, "request_id"), text(old, "request_id")) != 0);
        CHECK(strcmp(text(next, "operation_id"), op) == 0);
        CHECK(cJSON_Compare(cJSON_GetObjectItemCaseSensitive(old, "body"), cJSON_GetObjectItemCaseSensitive(next, "body"), true));
        cJSON_Delete(old);
        old = next;
    }
    answer(&f, old, "null", "RATE_LIMITED", "NONE", 100);
    pump(&f);
    failure(&f, 10, "RATE_LIMITED", "NONE");
    cJSON_Delete(old);
    request(&f, 11, "room.create", op, "{\"name\":\"Room\"}");
    old = net_request(&f);
    f.now += 5000;
    pump(&f);
    failure(&f, 11, "LOCAL_TIMEOUT", "UNKNOWN");
    f.now += 10000;
    pump(&f);
    CHECK(receive(f.peer, &f.peer_rx) == NULL);
    cJSON_Delete(old);
    cleanup(&f);
}

/** @brief NONE từ peer không được biến thành UNKNOWN khi timeout ở khoảng chờ retry chưa gửi. */
static void retry_gap_and_no_retry_unknown(void) {
    Fixture f;
    setup(&f);
    connected(&f);
    login(&f);
    request(&f, 10, "attempt.submit", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "{\"attempt_id\":\"1\"}");
    cJSON *req = net_request(&f);
    answer(&f, req, "null", "BUSY", "NONE", 100);
    pump(&f);
    f.now += 5000;
    pump(&f);
    failure(&f, 10, "LOCAL_TIMEOUT", "NONE");
    cJSON_Delete(req);
    cleanup(&f);

    setup(&f);
    connected(&f);
    login(&f);
    request(&f, 10, "attempt.submit", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "{\"attempt_id\":\"1\"}");
    req = net_request(&f);
    answer(&f, req, "null", "BUSY", "UNKNOWN", 100);
    pump(&f);
    failure(&f, 10, "BUSY", "UNKNOWN");
    f.now += 500;
    pump(&f);
    CHECK(receive(f.peer, &f.peer_rx) == NULL);
    cJSON_Delete(req);
    cleanup(&f);
}

/** @brief Ping có slot riêng dù 8 request đang bay; idle không reset bởi byte frame dở. */
static void heartbeat_and_partial(void) {
    Fixture f;
    setup(&f);
    connected(&f);
    login(&f);
    f.now += 9000;
    cJSON *reads[8];
    for (unsigned i = 0; i < 8; i++) {
        request(&f, 30 + i, "state.get", NULL, "{}");
        reads[i] = net_request(&f);
    }
    f.now += 1000;
    cJSON *ping = net_request(&f);
    CHECK(strcmp(text(ping, "type"), "sys.ping") == 0);
    char body[160];
    snprintf(body, sizeof body, "{\"nonce\":\"%s\",\"server_time_ms\":1000}", text(cJSON_GetObjectItemCaseSensitive(ping, "body"), "nonce"));
    answer(&f, ping, body, NULL, "NONE", 0);
    pump(&f);
    cJSON_Delete(ping);
    for (int i = 0; i < 8; i++) {
        answer(&f, reads[i], "{}", NULL, "NONE", 0);
        cJSON_Delete(reads[i]);
        pump(&f);
    }
    f.now += 35000;
    pump(&f);
    request(&f, 20, "local.status", NULL, "{}");
    pump(&f);
    CHECK(strcmp(text(cJSON_GetObjectItemCaseSensitive(response(&f, 20), "body"), "transport"), "RECONNECTING") == 0);
    cleanup(&f);

    setup(&f);
    connected(&f);
    CHECK(write(f.peer, "\0", 1) == 1);
    pump(&f);
    f.now += 9999;
    CHECK(write(f.peer, "\0", 1) == 1);
    pump(&f);
    f.now++;
    pump(&f);
    request(&f, 20, "local.status", NULL, "{}");
    pump(&f);
    CHECK(strcmp(text(cJSON_GetObjectItemCaseSensitive(response(&f, 20), "body"), "transport"), "RECONNECTING") == 0);
    cleanup(&f);
}

/** @brief Auth budget 65s khác request 5s; main không được nhận token qua local.status. */
static void auth_budget_and_logout(void) {
    Fixture f;
    setup(&f);
    connected(&f);
    request(&f, 2, "auth.login", NULL, "{\"username\":\"minhquan\",\"password\":\"secret-test\"}");
    cJSON *req = net_request(&f);
    f.now += 5001;
    pump(&f);
    CHECK(response(&f, 2) == NULL);
    answer(&f, req, "{\"user\":" USER ",\"resume_token\":\"" TOKEN "\",\"idle_ttl_ms\":86400000}", NULL, "APPLIED", 0);
    pump(&f);
    cJSON_Delete(req);
    request(&f, 3, "local.status", NULL, "{}");
    pump(&f);
    CHECK(strcmp(text(cJSON_GetObjectItemCaseSensitive(response(&f, 3), "body"), "auth"), "AUTHENTICATED") == 0);
    request(&f, 4, "auth.logout", NULL, "{}");
    req = net_request(&f);
    request(&f, 5, "state.get", NULL, "{}");
    pump(&f);
    failure(&f, 5, "LOCAL_AUTH_REQUIRED", "NONE");
    answer(&f, req, "{\"logged_out\":true}", NULL, "APPLIED", 0);
    pump(&f);
    CHECK(response(&f, 4) && cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(response(&f, 4), "ok")));
    request(&f, 6, "auth.logout", NULL, "{}");
    request(&f, 7, "local.status", NULL, "{}");
    pump(&f);
    failure(&f, 6, "LOCAL_NOT_CONNECTED", "NONE");
    CHECK(cJSON_IsNull(cJSON_GetObjectItemCaseSensitive(cJSON_GetObjectItemCaseSensitive(response(&f, 7), "body"), "user")));
    cJSON_Delete(req);
    cleanup(&f);

    setup(&f);
    connected(&f);
    login(&f);
    request(&f, 4, "auth.logout", NULL, "{}");
    req = net_request(&f);
    cJSON_Delete(req);
    f.now += 5000;
    pump(&f);
    failure(&f, 4, "LOCAL_TIMEOUT", "UNKNOWN");
    request(&f, 7, "local.status", NULL, "{}");
    pump(&f);
    CHECK(strcmp(text(cJSON_GetObjectItemCaseSensitive(response(&f, 7), "body"), "auth"), "UNAUTHENTICATED") == 0);
    CHECK(strcmp(text(cJSON_GetObjectItemCaseSensitive(response(&f, 7), "body"), "transport"), "DISCONNECTED") == 0);
    cleanup(&f);
}

/** @brief Frame chia từng byte và event seq mới; revoked không lọt NET event/token vào IPC. */
static void events_and_split(void) {
    Fixture f;
    setup(&f);
    connected(&f);
    login(&f);
    send_json(&f, f.peer, "{\"v\":1,\"kind\":\"event\",\"type\":\"room.changed\",\"event_seq\":\"1\",\"body\":{\"room_id\":\"9223372036854775807\",\"reason\":\"STARTED\"}}", true);
    pump(&f);
    bool seen = false;
    for (size_t i = 0; i < f.out_count; i++) {
        if (strcmp(text(f.out[i], "type"), "room.changed") == 0) {
            seen = true;
            CHECK(strcmp(text(f.out[i], "event_seq"), "1") != 0);
        }
    }
    CHECK(seen);
    send_json(&f, f.peer, "{\"v\":1,\"kind\":\"event\",\"type\":\"session.revoked\",\"event_seq\":\"2\",\"body\":{\"reason\":\"NEW_LOGIN\"}}", false);
    pump(&f);
    request(&f, 4, "local.status", NULL, "{}");
    pump(&f);
    CHECK(strcmp(text(cJSON_GetObjectItemCaseSensitive(response(&f, 4), "body"), "auth"), "REAUTH_REQUIRED") == 0);
    cleanup(&f);

    setup(&f);
    connected(&f);
    login(&f);
    request(&f, 10, "state.get", NULL, "{}");
    cJSON *req = net_request(&f);
    answer(&f, req, "null", "SESSION_REPLACED", "NONE", 0);
    pump(&f);
    failure(&f, 10, "SESSION_REPLACED", "NONE");
    request(&f, 11, "local.status", NULL, "{}");
    pump(&f);
    CHECK(strcmp(text(cJSON_GetObjectItemCaseSensitive(response(&f, 11), "body"), "auth"), "REAUTH_REQUIRED") == 0);
    cJSON_Delete(req);
    close(f.peer);
    f.peer = -1;
    rx_clear(&f.peer_rx);
    char endpoint[128];
    snprintf(endpoint, sizeof endpoint, "{\"host\":\"127.0.0.1\",\"port\":%u}", f.port);
    request(&f, 30, "local.connect", NULL, endpoint);
    for (int i = 0; i < 100 && f.peer < 0; i++) {
        CHECK(step(&f) == CLIENT_RUNNING);
        f.peer = accept(f.listener, NULL, NULL);
    }
    CHECK(f.peer >= 0);
    prepare(f.peer);
    req = net_request(&f);
    answer(&f, req, "{\"server_instance_id\":\"11111111111111111111111111111111\",\"protocol_version\":1,\"max_payload_bytes\":65536,\"heartbeat_interval_ms\":10000,\"idle_timeout_ms\":35000}", NULL, "NONE", 0);
    cJSON_Delete(req);
    pump(&f);
    CHECK(response(&f, 30));
    request(&f, 31, "local.status", NULL, "{}");
    pump(&f);
    CHECK(strcmp(text(cJSON_GetObjectItemCaseSensitive(response(&f, 31), "body"), "auth"), "REAUTH_REQUIRED") == 0);
    CHECK(strcmp(text(cJSON_GetObjectItemCaseSensitive(response(&f, 31), "body"), "server_instance_id"), "11111111111111111111111111111111") == 0);
    CHECK(receive(f.peer, &f.peer_rx) == NULL);
    cleanup(&f);
}

/** @brief EOF partial/key JSON trùng là lỗi bridge; ID đang bay trùng có một lỗi rồi đóng. */
static void bad_streams(void) {
    Fixture f;
    setup(&f);
    CHECK(write(f.input[1], "\0", 1) == 1);
    close(f.input[1]);
    f.input[1] = -1;
    CHECK(step(&f) == CLIENT_ERROR);
    cleanup(&f);
    setup(&f);
    send_json(&f, f.input[1], "{\"v\":1,\"v\":1}", false);
    CHECK(step(&f) == CLIENT_ERROR);
    cleanup(&f);
    setup(&f);
    connected(&f);
    login(&f);
    request(&f, 10, "state.get", NULL, "{}");
    request(&f, 10, "state.get", NULL, "{}");
    CHECK(step(&f) == CLIENT_RUNNING);
    CHECK(step(&f) == CLIENT_DONE);
    failure(&f, 10, "INVALID_ARGUMENT", "NONE");
    cleanup(&f);
}

/** @brief Shutdown ACK NONE, không tự gửi logout/leave/submit; EOF sạch cũng dừng. */
static void shutdown_checks(void) {
    Fixture f;
    setup(&f);
    connected(&f);
    login(&f);
    request(&f, 10, "local.shutdown", NULL, "{}");
    CHECK(step(&f) == CLIENT_RUNNING);
    CHECK(step(&f) == CLIENT_DONE);
    CHECK(response(&f, 10) && strcmp(text(response(&f, 10), "effect"), "NONE") == 0);
    CHECK(receive(f.peer, &f.peer_rx) == NULL);
    cleanup(&f);
    setup(&f);
    connected(&f);
    login(&f);
    request(&f, 10, "state.get", NULL, "{}");
    cJSON *pending = net_request(&f);
    cJSON_Delete(pending);
    close(f.input[1]);
    f.input[1] = -1;
    CHECK(step(&f) == CLIENT_RUNNING);
    CHECK(step(&f) == CLIENT_DONE);
    failure(&f, 10, "LOCAL_BRIDGE_CLOSED", "UNKNOWN");
    CHECK(receive(f.peer, &f.peer_rx) == NULL);
    cleanup(&f);
    setup(&f);
    close(f.input[1]);
    f.input[1] = -1;
    CHECK(step(&f) == CLIENT_RUNNING);
    CHECK(step(&f) == CLIENT_DONE);
    cleanup(&f);
}

/** @brief Peer sai correlation/body/phiên bản không được cấp auth hoặc connected giả. */
static void invalid_replies(void) {
    Fixture f;
    setup(&f);
    cJSON *hello = connect_peer(&f);
    answer(&f, hello, "{\"protocol_version\":2}", NULL, "NONE", 0);
    pump(&f);
    failure(&f, 1, "LOCAL_CONNECTION_LOST", "NONE");
    cJSON_Delete(hello);
    cleanup(&f);

    setup(&f);
    connected(&f);
    request(&f, 2, "auth.login", NULL, "{}");
    cJSON *req = net_request(&f);
    answer(&f, req, "{\"user\":" USER ",\"resume_token\":\"bad\",\"idle_ttl_ms\":86400000}", NULL, "APPLIED", 0);
    pump(&f);
    failure(&f, 2, "LOCAL_CONNECTION_LOST", "UNKNOWN");
    cJSON_Delete(req);
    cleanup(&f);

    setup(&f);
    connected(&f);
    login(&f);
    request(&f, 10, "room.create", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "{}");
    req = net_request(&f);
    CHECK(cJSON_ReplaceItemInObjectCaseSensitive(req, "operation_id", cJSON_CreateString("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")));
    answer(&f, req, "{}", NULL, "APPLIED", 0);
    pump(&f);
    failure(&f, 10, "LOCAL_CONNECTION_LOST", "UNKNOWN");
    cJSON_Delete(req);
    cleanup(&f);

    setup(&f);
    send_json(&f, f.input[1], "{\"v\":2,\"kind\":\"request\",\"request_id\":\"00000000000000000000000000000001\",\"type\":\"local.status\",\"operation_id\":null,\"body\":{}}", false);
    CHECK(step(&f) == CLIENT_RUNNING);
    CHECK(step(&f) == CLIENT_DONE);
    failure(&f, 1, "UNSUPPORTED_VERSION", "NONE");
    cleanup(&f);
}

/** @brief IPC nhận response lớn tới cap chung; vượt cap vẫn dừng bridge.
 * @note Body fixture là dữ liệu opaque ở tầng transport, không nghiệm thu schema nghiệp vụ.
 */
static void ipc_byte_cap(void) {
    enum { PADDING_BYTES = 65000, IPC_CAP_BYTES = 256 * 1024, OLD_IPC_RESERVE_BYTES = 8192 };
    for (unsigned count = 4; count <= 5; count++) {
        Fixture f;
        setup(&f);
        connected(&f);
        login(&f);
        cJSON *requests[5] = {0};
        for (unsigned i = 0; i < count; i++) {
            request(&f, 30 + i, "state.get", NULL, "{}");
            requests[i] = net_request(&f);
        }
        /* Làm đầy pipe kernel để không frame nào được gửi hết và trả charge của queue. */
        unsigned char filler[65536] = {0};
        size_t filled = 0;
        ssize_t written;
        while ((written = write(f.output[1], filler, sizeof filler)) > 0) {
            filled += (size_t)written;
        }
        CHECK(filled > 0 && (errno == EAGAIN || errno == EWOULDBLOCK));
        /* Bốn response nằm dưới cap chung nhưng vượt cap cũ bị trừ reserve. */
        char *padding = malloc(PADDING_BYTES + 1);
        CHECK(padding);
        memset(padding, 'x', PADDING_BYTES);
        padding[PADDING_BYTES] = '\0';
        cJSON *large_body = cJSON_CreateObject();
        CHECK(large_body && cJSON_AddStringToObject(large_body, "fixture_payload", padding));
        char *body = cJSON_PrintUnformatted(large_body);
        CHECK(body);
        cJSON_Delete(large_body);
        free(padding);
        size_t total = 0;
        ClientResult result = CLIENT_RUNNING;
        for (unsigned i = 0; i < count; i++) {
            total += answer(&f, requests[i], body, NULL, "NONE", 0);
            for (int tick = 0; tick < 50 && result == CLIENT_RUNNING; tick++) {
                /* Main chưa đọc output; poll thật đợi TCP, clock fixture không đổi. */
                result = client_step(f.client, 1);
            }
        }
        if (count == 4) {
            CHECK(total > IPC_CAP_BYTES - OLD_IPC_RESERVE_BYTES && total <= IPC_CAP_BYTES);
            CHECK(result == CLIENT_RUNNING);
            while (filled > 0) {
                size_t bytes = filled;
                if (bytes > sizeof filler) {
                    bytes = sizeof filler;
                }
                ssize_t got = read(f.output[0], filler, bytes);
                CHECK(got > 0);
                filled -= (size_t)got;
            }
            for (int tick = 0; tick < 100; tick++) {
                CHECK(step(&f) == CLIENT_RUNNING);
            }
            for (unsigned i = 0; i < count; i++) {
                CHECK(response(&f, 30 + i));
            }
            printf("IPC cap: %zu bytes / 4 frames accepted and drained\n", total);
        } else {
            CHECK(total > IPC_CAP_BYTES);
            CHECK(result == CLIENT_ERROR);
            printf("IPC cap: %zu bytes / 5 frames rejected\n", total);
        }
        cJSON_free(body);
        for (unsigned i = 0; i < count; i++) {
            cJSON_Delete(requests[i]);
        }
        cleanup(&f);
    }
}

/** @brief Queue IPC có cap thật; main ngừng đọc làm bridge lỗi thay vì tăng RAM vô hạn. */
static void slow_main(void) {
    Fixture f;
    setup(&f);
    ClientResult result = CLIENT_RUNNING;
    for (unsigned i = 0; i < 2000 && result == CLIENT_RUNNING; i++) {
        request(&f, 100 + i, "local.status", NULL, "{}");
        result = client_step(f.client, 0);
    }
    CHECK(result == CLIENT_ERROR);
    cleanup(&f);

    setup(&f);
    pump(&f);
    close(f.output[0]);
    /* macOS có thể chỉ báo EPIPE ở lần write sau; không hứa poll luôn báo khi events=0. */
    request(&f, 9, "local.status", NULL, "{}");
    CHECK(client_step(f.client, 0) == CLIENT_ERROR);
    f.output[0] = -1;
    cleanup(&f);
}

/** @brief Auth giữ liveness bằng ping nhưng hết đúng 65s vẫn trả UNKNOWN và dừng. */
static void auth_deadline(void) {
    Fixture f;
    setup(&f);
    connected(&f);
    request(&f, 2, "auth.login", NULL, "{\"username\":\"minhquan\",\"password\":\"secret-test\"}");
    cJSON *req = net_request(&f);
    cJSON_Delete(req);
    for (int i = 0; i < 6; i++) {
        f.now += 10000;
        cJSON *ping = net_request(&f);
        CHECK(strcmp(text(ping, "type"), "sys.ping") == 0);
        char body[160];
        snprintf(body, sizeof body, "{\"nonce\":\"%s\",\"server_time_ms\":1000}", text(cJSON_GetObjectItemCaseSensitive(ping, "body"), "nonce"));
        answer(&f, ping, body, NULL, "NONE", 0);
        cJSON_Delete(ping);
        pump(&f);
        CHECK(response(&f, 2) == NULL);
    }
    f.now += 4999;
    pump(&f);
    CHECK(response(&f, 2) == NULL);
    f.now++;
    pump(&f);
    failure(&f, 2, "LOCAL_TIMEOUT", "UNKNOWN");
    cleanup(&f);
}

/** @brief Hết budget 16 frame không được cấp lại 10s cho header đã nằm trong input dư. */
static void buffered_partial_deadline(void) {
    Fixture f;
    setup(&f);
    connected(&f);
    unsigned char batch[4096];
    size_t length = 0;
    for (unsigned i = 1; i <= 16; i++) {
        char json[256];
        snprintf(json, sizeof json, "{\"v\":1,\"kind\":\"event\",\"type\":\"room.changed\",\"event_seq\":\"%u\",\"body\":{\"room_id\":\"1\",\"reason\":\"PRESENCE\"}}", i);
        TxFrame frame = {0};
        CHECK(tx_encode(&frame, TX_NET_IPC, json, strlen(json)) == TX_ENCODED);
        CHECK(length + frame.len + 1 < sizeof batch);
        memcpy(batch + length, frame.data, frame.len);
        length += frame.len;
        tx_frame_free(&frame);
    }
    batch[length++] = 0;
    CHECK(write(f.peer, batch, length) == (ssize_t)length);
    struct timespec settled = {.tv_nsec = 10000000};
    nanosleep(&settled, NULL);
    CHECK(step(&f) == CLIENT_RUNNING);
    size_t count = 0;
    for (size_t i = 0; i < f.out_count; i++) {
        if (strcmp(text(f.out[i], "type"), "room.changed") == 0) {
            count++;
        }
    }
    CHECK(count == 16);
    f.now += 10000;
    pump(&f);
    request(&f, 20, "local.status", NULL, "{}");
    pump(&f);
    CHECK(strcmp(text(cJSON_GetObjectItemCaseSensitive(response(&f, 20), "body"), "transport"), "RECONNECTING") == 0);
    cleanup(&f);
}

/** @brief Ngắt peer thật và dọn RX của fixture trước khi nhận TCP mới. */
static void drop_peer(Fixture *f) {
    CHECK(close(f->peer) == 0);
    f->peer = -1;
    rx_clear(&f->peer_rx);
    pump(f);
}

/** @brief Nhận TCP của lần tự nối; clock do test tăng trước, không gọi local.connect lần hai. */
static cJSON *accept_reconnect(Fixture *f) {
    for (int i = 0; i < 100 && f->peer < 0; i++) {
        CHECK(step(f) == CLIENT_RUNNING);
        f->peer = accept(f->listener, NULL, NULL);
    }
    CHECK(f->peer >= 0);
    prepare(f->peer);
    int enabled = 1;
    CHECK(setsockopt(f->peer, IPPROTO_TCP, TCP_NODELAY, &enabled, sizeof enabled) == 0);
    cJSON *hello = net_request(f);
    CHECK(strcmp(text(hello, "type"), "sys.hello") == 0);
    return hello;
}

/** @brief Trả hello cho lần tự nối, instance test có thể thay để kiểm hàng rào token. */
static void reconnect_hello(Fixture *f, const cJSON *hello, const char *instance) {
    char body[256];
    snprintf(body, sizeof body, "{\"server_instance_id\":\"%s\",\"protocol_version\":1,"
             "\"max_payload_bytes\":65536,\"heartbeat_interval_ms\":10000,\"idle_timeout_ms\":35000}", instance);
    answer(f, hello, body, NULL, "NONE", 0);
    pump(f);
}

/** @brief Kiểm snapshot đúng cả auth lẫn transport mà không đọc state riêng của client. */
static void status_is(Fixture *f, unsigned id, const char *transport, const char *auth) {
    request(f, id, "local.status", NULL, "{}");
    pump(f);
    const cJSON *body = cJSON_GetObjectItemCaseSensitive(response(f, id), "body");
    CHECK(strcmp(text(body, "transport"), transport) == 0);
    CHECK(strcmp(text(body, "auth"), auth) == 0);
}

/** @brief Mất TCP trả UNKNOWN một lần; resume dùng token cũ, không replay mutation hoặc local.connect ACK. */
static void reconnect_resume(void) {
    Fixture f;
    setup(&f);
    connected(&f);
    login(&f);
    request(&f, 10, "attempt.submit", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "{\"attempt_id\":\"1\"}");
    cJSON *mutation = net_request(&f);
    CHECK(strcmp(text(mutation, "type"), "attempt.submit") == 0);
    /* Header NET dở cũng phải bị dọn cùng stream cũ. */
    CHECK(write(f.peer, "\0\0", 2) == 2);
    pump(&f);
    drop_peer(&f);
    failure(&f, 10, "LOCAL_CONNECTION_LOST", "UNKNOWN");
    status_is(&f, 20, "RECONNECTING", "UNAUTHENTICATED");
    request(&f, 21, "state.get", NULL, "{}");
    pump(&f);
    failure(&f, 21, "LOCAL_NOT_CONNECTED", "NONE");
    f.now += 600;
    cJSON *hello = accept_reconnect(&f);
    reconnect_hello(&f, hello, INSTANCE);
    cJSON_Delete(hello);
    cJSON *resume = net_request(&f);
    CHECK(strcmp(text(resume, "type"), "auth.resume") == 0);
    CHECK(strcmp(text(cJSON_GetObjectItemCaseSensitive(resume, "body"), "resume_token"), TOKEN) == 0);
    status_is(&f, 22, "CONNECTED", "PENDING");
    request(&f, 23, "state.get", NULL, "{}");
    pump(&f);
    failure(&f, 23, "AUTH_IN_PROGRESS", "NONE");
    /* Mất ACK resume: token không rotate; lần sau gửi cùng token, ID NET mới. */
    drop_peer(&f);
    f.now += 1200;
    hello = accept_reconnect(&f);
    reconnect_hello(&f, hello, INSTANCE);
    cJSON_Delete(hello);
    cJSON *again = net_request(&f);
    CHECK(strcmp(text(again, "type"), "auth.resume") == 0);
    CHECK(strcmp(text(cJSON_GetObjectItemCaseSensitive(again, "body"), "resume_token"), TOKEN) == 0);
    CHECK(strcmp(text(resume, "request_id"), text(again, "request_id")) != 0);
    /* ACK của attempt resume cũ không được xác thực stream mới. */
    answer(&f, resume, "{\"user\":" USER ",\"idle_ttl_ms\":86400000}", NULL, "APPLIED", 0);
    pump(&f);
    status_is(&f, 25, "CONNECTED", "PENDING");
    answer(&f, again, "{\"user\":" USER ",\"idle_ttl_ms\":86400000}", NULL, "APPLIED", 0);
    pump(&f);
    status_is(&f, 24, "CONNECTED", "AUTHENTICATED");
    bool resumed = false;
    for (size_t i = 0; i < f.out_count; i++) {
        if (strcmp(text(f.out[i], "type"), "local.auth_changed") == 0 &&
            strcmp(text(cJSON_GetObjectItemCaseSensitive(f.out[i], "body"), "reason"), "RESUME") == 0) {
            resumed = true;
        }
    }
    CHECK(resumed && response(&f, 1) && response(&f, 10));
    CHECK(receive(f.peer, &f.peer_rx) == NULL);
    cJSON_Delete(mutation);
    cJSON_Delete(resume);
    cJSON_Delete(again);
    cleanup(&f);
}

/** @brief Backoff có jitter đúng từng khoảng và không gia hạn đợt hai phút khi hello liên tục lỗi. */
static void reconnect_budget(void) {
    Fixture f;
    setup(&f);
    connected(&f);
    drop_peer(&f);
    uint64_t began = f.now;
    const unsigned delays[] = {500, 1000, 2000, 4000, 8000, 10000, 10000};
    for (size_t i = 0; i < sizeof delays / sizeof delays[0]; i++) {
        unsigned spread = delays[i] / 5;
        f.now += delays[i] - spread - 1;
        pump(&f);
        CHECK(accept(f.listener, NULL, NULL) < 0 && (errno == EAGAIN || errno == EWOULDBLOCK));
        f.now += 2 * spread + 1;
        cJSON *hello = accept_reconnect(&f);
        cJSON_Delete(hello);
        /* Không trả hello; cùng budget reconnect phải tiếp tục thay vì reset. */
        f.now += 5000;
        pump(&f);
        drop_peer(&f);
    }
    f.now = began + 120000;
    pump(&f);
    status_is(&f, 90, "DISCONNECTED", "UNAUTHENTICATED");
    f.now += 60000;
    pump(&f);
    CHECK(accept(f.listener, NULL, NULL) < 0 && (errno == EAGAIN || errno == EWOULDBLOCK));
    /* Người dùng chủ động thử lại sau khi hết budget. */
    char body[128];
    snprintf(body, sizeof body, "{\"host\":\"127.0.0.1\",\"port\":%u}", f.port);
    request(&f, 91, "local.connect", NULL, body);
    cJSON *hello = accept_reconnect(&f);
    reconnect_hello(&f, hello, INSTANCE);
    cJSON_Delete(hello);
    CHECK(cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(response(&f, 91), "ok")));
    cleanup(&f);
}

/** @brief Resume timeout và BUSY chỉ dùng budget còn lại; body sai không được xác thực user. */
static void resume_errors(void) {
    Fixture f;
    setup(&f);
    connected(&f);
    login(&f);
    drop_peer(&f);
    uint64_t began = f.now;
    f.now += 600;
    cJSON *hello = accept_reconnect(&f);
    reconnect_hello(&f, hello, INSTANCE);
    cJSON_Delete(hello);
    cJSON *resume = net_request(&f);
    f.now += 5000;
    pump(&f);
    status_is(&f, 20, "RECONNECTING", "UNAUTHENTICATED");
    drop_peer(&f);
    f.now += 1200;
    hello = accept_reconnect(&f);
    reconnect_hello(&f, hello, INSTANCE);
    cJSON_Delete(hello);
    cJSON *again = net_request(&f);
    answer(&f, again, "null", "RATE_LIMITED", "NONE", 3000);
    pump(&f);
    drop_peer(&f);
    f.now += 2999;
    pump(&f);
    CHECK(accept(f.listener, NULL, NULL) < 0 && (errno == EAGAIN || errno == EWOULDBLOCK));
    f.now++;
    hello = accept_reconnect(&f);
    reconnect_hello(&f, hello, INSTANCE);
    cJSON_Delete(hello);
    cJSON *malformed = net_request(&f);
    answer(&f, malformed, "{\"user\":" USER ",\"idle_ttl_ms\":86400000,\"resume_token\":\"" TOKEN "\"}",
           NULL, "APPLIED", 0);
    pump(&f);
    status_is(&f, 21, "RECONNECTING", "UNAUTHENTICATED");
    f.now = began + 120000;
    pump(&f);
    status_is(&f, 22, "DISCONNECTED", "UNAUTHENTICATED");
    cJSON_Delete(resume);
    cJSON_Delete(again);
    cJSON_Delete(malformed);
    cleanup(&f);

    setup(&f);
    connected(&f);
    login(&f);
    drop_peer(&f);
    f.now += 600;
    hello = accept_reconnect(&f);
    reconnect_hello(&f, hello, INSTANCE);
    cJSON_Delete(hello);
    resume = net_request(&f);
    /* Logout trong lúc đang resume phải thắng; ACK muộn không được hồi sinh phiên. */
    request(&f, 20, "auth.logout", NULL, "{}");
    pump(&f);
    failure(&f, 20, "AUTH_IN_PROGRESS", "NONE");
    f.now += 60000;
    pump(&f);
    status_is(&f, 21, "DISCONNECTED", "UNAUTHENTICATED");
    CHECK(accept(f.listener, NULL, NULL) < 0 && (errno == EAGAIN || errno == EWOULDBLOCK));
    cJSON_Delete(resume);
    cleanup(&f);
}

/** @brief Instance mới/phiên terminal/logout đều ngăn gửi lại token; shutdown dừng cả đợt retry. */
static void reconnect_fences(void) {
    const char *codes[] = {"SESSION_INVALID", "SESSION_EXPIRED", "SESSION_REPLACED"};
    for (size_t i = 0; i < 4; i++) {
        Fixture f;
        setup(&f);
        connected(&f);
        login(&f);
        drop_peer(&f);
        f.now += 600;
        cJSON *hello = accept_reconnect(&f);
        if (i == 3) {
            reconnect_hello(&f, hello, "11111111111111111111111111111111");
            CHECK(receive(f.peer, &f.peer_rx) == NULL);
            status_is(&f, 20, "CONNECTED", "REAUTH_REQUIRED");
            /* Token đã bị xóa nên lần mất mạng kế tiếp chỉ hello, không resume. */
            drop_peer(&f);
            f.now += 600;
            cJSON *next = accept_reconnect(&f);
            reconnect_hello(&f, next, "11111111111111111111111111111111");
            cJSON_Delete(next);
            CHECK(receive(f.peer, &f.peer_rx) == NULL);
        } else {
            reconnect_hello(&f, hello, INSTANCE);
            cJSON *resume = net_request(&f);
            answer(&f, resume, "null", codes[i], "NONE", 0);
            cJSON_Delete(resume);
            pump(&f);
            status_is(&f, 20, "DISCONNECTED", "REAUTH_REQUIRED");
            f.now += 60000;
            pump(&f);
            CHECK(accept(f.listener, NULL, NULL) < 0 && (errno == EAGAIN || errno == EWOULDBLOCK));
        }
        cJSON_Delete(hello);
        cleanup(&f);
    }
    Fixture f;
    setup(&f);
    connected(&f);
    login(&f);
    drop_peer(&f);
    request(&f, 20, "auth.logout", NULL, "{}");
    pump(&f);
    failure(&f, 20, "LOCAL_NOT_CONNECTED", "NONE");
    f.now += 60000;
    pump(&f);
    status_is(&f, 21, "DISCONNECTED", "UNAUTHENTICATED");
    CHECK(accept(f.listener, NULL, NULL) < 0 && (errno == EAGAIN || errno == EWOULDBLOCK));
    cleanup(&f);
    setup(&f);
    connected(&f);
    drop_peer(&f);
    client_stop(f.client);
    CHECK(step(&f) != CLIENT_ERROR);
    f.now += 60000;
    CHECK(step(&f) == CLIENT_DONE);
    CHECK(accept(f.listener, NULL, NULL) < 0 && (errno == EAGAIN || errno == EWOULDBLOCK));
    cleanup(&f);
}

/** @brief Ghép client thật với reactor sản phẩm, không thay hello/ping bằng mock. */
static void real_reactor(void) {
    Fixture f;
    setup(&f);
    close(f.listener);
    f.listener = -1;
    ServerConfig config;
    ConfigError error;
    CHECK(config_server_load("config/server.example.json", &config, &error));
    snprintf(config.bind_host, sizeof config.bind_host, "127.0.0.1");
    config.port = f.port;
    Reactor *reactor = reactor_create(&config, INSTANCE, (ReactorHooks){.context = &f, .monotonic_ms = clock_hook});
    CHECK(reactor && reactor_listen(reactor));
    char body[128];
    snprintf(body, sizeof body, "{\"host\":\"127.0.0.1\",\"port\":%u}", f.port);
    request(&f, 1, "local.connect", NULL, body);
    for (int i = 0; i < 100; i++) {
        CHECK(step(&f) == CLIENT_RUNNING);
        CHECK(reactor_step(reactor, NULL, 0, 0) == 0);
    }
    CHECK(response(&f, 1) && cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(response(&f, 1), "ok")));
    f.now += 10000;
    for (int i = 0; i < 100; i++) {
        CHECK(step(&f) == CLIENT_RUNNING);
        CHECK(reactor_step(reactor, NULL, 0, 0) == 0);
    }
    request(&f, 2, "local.status", NULL, "{}");
    pump(&f);
    CHECK(strcmp(text(cJSON_GetObjectItemCaseSensitive(response(&f, 2), "body"), "transport"), "CONNECTED") == 0);
    reactor_free(reactor);
    cleanup(&f);
}

/** @brief Reconnect sang mili giây mới không làm queue IPC vừa tạo bị coi là treo. */
static void reconnect_progress_clock(void) {
    Fixture f;
    setup(&f);
    connected(&f);
    drop_peer(&f);
    f.now += 600;
    f.ticking = true;
    CHECK(step(&f) == CLIENT_RUNNING);
    cleanup(&f);
}

/** @brief NET frame hết hạn có thể phát event IPC sau thời điểm vào hàm timer. */
static void partial_timeout_progress_clock(void) {
    Fixture f;
    setup(&f);
    connected(&f);
    CHECK(write(f.peer, "\0\0", 2) == 2);
    pump(&f);
    f.now += 10000;
    f.ticking = true;
    CHECK(step(&f) == CLIENT_RUNNING);
    cleanup(&f);
}

/** @brief Chạy các nhóm test độc lập; assertion luôn bật trong mọi build. */
int main(void) {
    CHECK(sodium_init() >= 0 && tx_ignore_sigpipe() == 0);
    local_checks();
    refused_and_hello_timeout();
    mapping_and_cap();
    retry_and_timeout();
    retry_gap_and_no_retry_unknown();
    heartbeat_and_partial();
    auth_budget_and_logout();
    events_and_split();
    bad_streams();
    shutdown_checks();
    invalid_replies();
    ipc_byte_cap();
    slow_main();
    auth_deadline();
    buffered_partial_deadline();
    reconnect_resume();
    reconnect_budget();
    reconnect_fences();
    resume_errors();
    real_reactor();
    reconnect_progress_clock();
    partial_timeout_progress_clock();
    puts("client: 22 groups PASS (real pipe/TCP, logical deadlines, production reactor)");
    return 0;
}
