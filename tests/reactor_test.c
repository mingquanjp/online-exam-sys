/** @file reactor_test.c
 * @brief TCP loopback thật, clock điều khiển chỉ dùng cho ca timeout/rate.
 */
/* Chỉ test cần mkdtemp, như config_test trên SDK macOS. */
#define _DARWIN_C_SOURCE
#include "reactor.h"
#include "bp_router.h"
#include "exam/rx.h"
#include "exam/tx.h"
#include "exam/validation.h"
#include "log.h"

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <netinet/tcp.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <sys/socket.h>
#include <unistd.h>
#include <sys/wait.h>

#define CHECK(expr)                                                                           \
    do {                                                                                      \
        if (!(expr)) {                                                                        \
            fprintf(stderr, "FAIL %s:%d: %s (errno=%d)\n", __FILE__, __LINE__, #expr, errno); \
            exit(1);                                                                          \
        }                                                                                     \
    } while (0)
#define INSTANCE "abcdefabcdefabcdefabcdefabcdefab"

typedef struct {
    Reactor *r;
    BpRouter *router;
    uint64_t now;
    uint16_t port;
    int clients[150];
    size_t clients_count, opened, closed, requests;
    ReactorTarget targets[256];
    char reasons[256][65];
    cJSON *last_request;
    bool busy, reject_open;
    LogWriter *log;
    LogStderr log_reader;
    int stderr_fd;
} Fixture;

/** @brief Hook không giả lập socket; chỉ cấp thời gian logic để test các ngưỡng thật. */
static uint64_t test_clock(void *context) { return ((Fixture *)context)->now; }

/** @brief Ghi identity/IP của connection thật, để đối chiếu generation và caps. */
static bool opened(void *context, ReactorTarget target, const char *ip) {
    Fixture *f = context;
    unsigned char address[16];
    CHECK(inet_pton(AF_INET, ip, address) == 1 || inet_pton(AF_INET6, ip, address) == 1);
    CHECK(f->opened < 256);
    f->targets[f->opened++] = target;
    return !f->reject_open;
}

/** @brief Consumer kiểm thử copy request trước ACCEPTED, không xử lý nghiệp vụ. */
static ReactorAdmission request(void *context, ReactorTarget target, const cJSON *root) {
    Fixture *f = context;
    CHECK(target.connection_id > 0);
    if (f->busy) {
        return REACTOR_BUSY;
    }
    f->requests++;
    cJSON_Delete(f->last_request);
    f->last_request = cJSON_Duplicate(root, true);
    CHECK(f->last_request);
    return REACTOR_ACCEPTED;
}

/** @brief Ghi lý do close và dọn mirror BP trong fixture.
 * @param[in,out] context Fixture đang theo dõi các kết nối thật.
 * @param[in] target Định danh kết nối vừa đóng.
 * @param[in] reason Lý do mượn từ reactor, sao chép trước khi callback trả về.
 */
static void closed(void *context, ReactorTarget target, const char *reason) {
    Fixture *f = context;
    CHECK(target.connection_id > 0 && f->closed < 256);
    snprintf(f->reasons[f->closed++], 65, "%s", reason);
    if (f->router) {
        bp_router_peer_closed(f->router, target);
    }
}

/** @brief Chạy một lượt nonblocking, để test tự điều phối socket và pipe. */
static void step(Fixture *f) {
    if (f->log && !f->log_reader.eof) {
        struct pollfd stderr_poll = {.fd = f->stderr_fd, .events = POLLIN};
        CHECK(reactor_step(f->r, &stderr_poll, 1, 1) == 0);
        if (stderr_poll.revents & (POLLIN | POLLHUP | POLLERR)) {
            log_stderr_drain(&f->log_reader, f->stderr_fd, f->log);
        }
    } else {
        CHECK(reactor_step(f->r, NULL, 0, 1) == 0);
    }
}

/** @brief Chọn cổng tạm bằng kernel; chỉ test đóng socket giữ cổng trước bind reactor. */
static uint16_t unused_port(void) {
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    CHECK(fd >= 0);
    struct sockaddr_in a = {.sin_family = AF_INET, .sin_addr = {0}};
    CHECK(inet_pton(AF_INET, "127.0.0.1", &a.sin_addr) == 1);
    CHECK(bind(fd, (struct sockaddr *)&a, sizeof a) == 0);
    socklen_t length = sizeof a;
    CHECK(getsockname(fd, (struct sockaddr *)&a, &length) == 0);
    uint16_t port = ntohs(a.sin_port);
    close(fd);
    return port;
}

/** @brief Tạo fixture bằng loader V03 thật; không mở DB/Node hoặc sửa config production. */
static void setup(Fixture *f, bool real_clock) {
    *f = (Fixture){.now = 100000};
    char input[256];
    f->port = unused_port();
    snprintf(input, sizeof input, "{\"bind_host\":\"127.0.0.1\",\"port\":%u,\"database_path\":\"test.db\",\"log_directory\":\"logs\"}", f->port);
    ServerConfig config;
    ConfigError error;
    CHECK(config_server_parse(input, strlen(input), "/tmp/reactor-test.json", &config, &error));
    ReactorHooks hooks = {.context = f, .opened = opened, .request = request, .closed = closed, .monotonic_ms = real_clock ? NULL : test_clock};
    f->r = reactor_create(&config, INSTANCE, hooks);
    CHECK(f->r);
    /* State trước ready/listen không phục vụ TCP. */
    CHECK(reactor_step(f->r, NULL, 0, 0) == -1);
    CHECK(reactor_listen(f->r));
}

/** @brief Dọn fixture; client/test trees và reactor có ownership độc lập. */
static void teardown(Fixture *f) {
    reactor_free(f->r);
    for (size_t i = 0; i < f->clients_count; i++) {
        if (f->clients[i] >= 0) {
            close(f->clients[i]);
        }
    }
    cJSON_Delete(f->last_request);
}

/** @brief Kết nối TCP loopback; client cũng nonblocking sau connect để test không treo. */
static int connect_client(Fixture *f) {
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    CHECK(fd >= 0 && f->clients_count < 150);
    struct sockaddr_in a = {.sin_family = AF_INET, .sin_port = htons(f->port), .sin_addr = {0}};
    CHECK(inet_pton(AF_INET, "127.0.0.1", &a.sin_addr) == 1);
    CHECK(connect(fd, (struct sockaddr *)&a, sizeof a) == 0);
    CHECK(fcntl(fd, F_SETFL, O_NONBLOCK) == 0);
    int no_delay = 1;
    CHECK(setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &no_delay, sizeof no_delay) == 0);
    f->clients[f->clients_count++] = fd;
    step(f);
    return fd;
}

/** @brief Gửi byte test thật; EAGAIN nhường cho reactor, giới hạn vòng để phát hiện treo. */
static void send_bytes(Fixture *f, int fd, const void *bytes, size_t length) {
    const unsigned char *input = bytes;
    for (unsigned loops = 0; length && loops < 2000; loops++) {
        ssize_t n = send(fd, input, length, 0);
        if (n > 0) {
            input += n;
            length -= (size_t)n;
        } else {
            CHECK(n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR));
        }
        step(f);
    }
    CHECK(length == 0);
}

/** @brief Encode request bằng TX chung, test không tự viết byte-order/framing. */
static TxFrame make_request(unsigned id, const char *type, const char *body) {
    char *json = malloc(66000);
    CHECK(json);
    int length = snprintf(json, 66000, "{\"v\":1,\"kind\":\"request\",\"request_id\":\"%032x\",\"type\":\"%s\",\"operation_id\":null,\"body\":%s}", id, type, body);
    CHECK(length > 0 && length < 66000);
    TxFrame frame = {0};
    CHECK(tx_encode(&frame, TX_NET_IPC, json, (size_t)length) == TX_ENCODED);
    free(json);
    return frame;
}

/** @brief Gửi request đầy đủ trên socket rồi nhường reactor xử lý RX. */
static void send_request(Fixture *f, int fd, unsigned id, const char *type, const char *body) {
    TxFrame frame = make_request(id, type, body);
    send_bytes(f, fd, frame.data, frame.len);
    tx_frame_free(&frame);
}

/** @brief Nhận đúng một frame qua RX thật, validate response; test luôn đọc tuần tự. */
static cJSON *receive(Fixture *f, int fd) {
    RxState rx = rx_init(RX_NET_IPC);
    for (unsigned loops = 0; loops < 100000; loops++) {
        unsigned char byte;
        ssize_t n = recv(fd, &byte, 1, 0);
        if (n < 0) {
            CHECK(errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR);
            step(f);
            continue;
        }
        CHECK(n == 1);
        RxFrame frame = {0};
        RxResult result = rx_feed(&rx, &byte, 1, &frame, 1);
        CHECK(result.status != RX_LENGTH_ERROR && result.status != RX_NO_MEMORY);
        if (result.frame_count) {
            cJSON *root = NULL;
            CHECK(json_decode_channel(frame.data, frame.len, VALID_NET, &root) == VALID_OK);
            CHECK(validate_envelope(root, VALID_NET).status == VALID_OK);
            rx_frame_free(&frame);
            rx_clear(&rx);
            return root;
        }
    }
    CHECK(false);
    return NULL;
}

/** @brief Kiểm success hoặc code từ response thật; không suy PASS chỉ từ số callback. */
static void expect_response(Fixture *f, int fd, const char *code) {
    cJSON *root = receive(f, fd);
    const cJSON *ok = cJSON_GetObjectItemCaseSensitive(root, "ok");
    CHECK(code ? cJSON_IsFalse(ok) : cJSON_IsTrue(ok));
    if (code) {
        CHECK(strcmp(cJSON_GetObjectItemCaseSensitive(cJSON_GetObjectItemCaseSensitive(root, "error"), "code")->valuestring, code) == 0);
    }
    cJSON_Delete(root);
}

/** @brief Handshake test và kiểm instance/limits thật trên wire. */
static void hello(Fixture *f, int fd) {
    send_request(f, fd, 1, "sys.hello", "{\"client_name\":\"test\",\"client_version\":\"1\"}");
    cJSON *root = receive(f, fd);
    const cJSON *body = cJSON_GetObjectItemCaseSensitive(root, "body");
    CHECK(cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(root, "ok")));
    CHECK(strcmp(cJSON_GetObjectItemCaseSensitive(body, "server_instance_id")->valuestring, INSTANCE) == 0);
    CHECK(cJSON_GetObjectItemCaseSensitive(body, "max_payload_bytes")->valueint == 65536);
    CHECK(cJSON_GetObjectItemCaseSensitive(body, "heartbeat_interval_ms")->valueint == 10000);
    CHECK(cJSON_GetObjectItemCaseSensitive(body, "idle_timeout_ms")->valueint == 35000);
    cJSON_Delete(root);
}

/** @brief Ping test dùng nonce hex và đọc echo, không coi là ACK nghiệp vụ. */
static void ping(Fixture *f, int fd, unsigned id) {
    send_request(f, fd, id, "sys.ping", "{\"nonce\":\"11111111111111111111111111111111\"}");
    cJSON *root = receive(f, fd);
    const cJSON *body = cJSON_GetObjectItemCaseSensitive(root, "body");
    CHECK(cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(root, "ok")));
    CHECK(strcmp(cJSON_GetObjectItemCaseSensitive(body, "nonce")->valuestring, "11111111111111111111111111111111") == 0);
    CHECK(cJSON_IsNumber(cJSON_GetObjectItemCaseSensitive(body, "server_time_ms")));
    cJSON_Delete(root);
}

/** @brief Kiểm socket đóng và lý do qua callback; EOF có thể tới sau TCP flush. */
static void expect_closed(Fixture *f, int fd, const char *reason) {
    bool found = false;
    for (unsigned wait = 0; wait < 20 && !found; wait++) {
        step(f);
        for (size_t i = 0; i < f->closed; i++) {
            if (strcmp(f->reasons[i], reason) == 0) {
                found = true;
            }
        }
    }
    if (!found) {
        fprintf(stderr, "expected close %s; observed:", reason);
        for (size_t i = 0; i < f->closed; i++) {
            fprintf(stderr, " %s", f->reasons[i]);
        }
        fprintf(stderr, "\n");
    }
    CHECK(found);
    for (unsigned i = 0; i < 100; i++) {
        unsigned char buffer[4096];
        ssize_t n = recv(fd, buffer, sizeof buffer, 0);
        if (n == 0 || (n < 0 && errno == ECONNRESET)) {
            return;
        }
        CHECK(n >= 0 || errno == EAGAIN || errno == EWOULDBLOCK);
        step(f);
    }
    CHECK(false);
}

/** @brief Response từ consumer test; chưa giả lập auth/transaction/authority BP. */
static cJSON *response(const cJSON *request_root) {
    cJSON *out = cJSON_CreateObject();
    CHECK(out && cJSON_AddNumberToObject(out, "v", 1) && cJSON_AddStringToObject(out, "kind", "response"));
    CHECK(cJSON_AddStringToObject(out, "request_id", cJSON_GetObjectItemCaseSensitive(request_root, "request_id")->valuestring));
    CHECK(cJSON_AddStringToObject(out, "type", cJSON_GetObjectItemCaseSensitive(request_root, "type")->valuestring));
    CHECK(cJSON_AddItemToObject(out, "operation_id", cJSON_Duplicate(cJSON_GetObjectItemCaseSensitive(request_root, "operation_id"), true)) && cJSON_AddBoolToObject(out, "ok", true));
    CHECK(cJSON_AddStringToObject(out, "effect", "NONE") && cJSON_AddBoolToObject(out, "replayed", false));
    CHECK(cJSON_AddObjectToObject(out, "body") && cJSON_AddNullToObject(out, "error"));
    return out;
}

/** @brief 50 TCP hello/ping, chưa là 50 thí sinh chạy nghiệp vụ/DB. */
static void test_fifty_clients(void) {
    Fixture f;
    setup(&f, false);
    for (unsigned i = 0; i < 50; i++) { int fd = connect_client(&f); hello(&f, fd); }
    CHECK(f.opened == 50);
    for (unsigned i = 0; i < 50; i++) ping(&f, f.clients[i], 2);
    CHECK(f.closed == 0 && f.requests == 0);
    teardown(&f);
    puts("PASS: 50 TCP hello/ping + ready instance/limits");
}

/** @brief Split header/payload và coalesced >16 frame vẫn giữ thứ tự và input dư. */
static void test_stream_and_fairness(void) {
    Fixture f;
    setup(&f, false);
    int a = connect_client(&f), b = connect_client(&f);
    TxFrame frame = make_request(1, "sys.hello", "{\"client_name\":\"test\",\"client_version\":\"1\"}");
    send_bytes(&f, a, frame.data, 1);
    struct pollfd p = {.fd = a, .events = POLLIN};
    CHECK(poll(&p, 1, 0) == 0);
    send_bytes(&f, a, frame.data + 1, 3);
    send_bytes(&f, a, frame.data + 4, 11);
    send_bytes(&f, a, frame.data + 15, frame.len - 15);
    tx_frame_free(&frame);
    expect_response(&f, a, NULL);
    hello(&f, b);
    /* BUSY do consumer, để gửi >8 command mà không giữ request; không hạ cap. */
    f.busy = true;
    unsigned char combined[8192];
    size_t used = 0;
    for (unsigned i = 0; i < 35; i++) {
        frame = make_request(10 + i, "state.get", "{}");
        memcpy(combined + used, frame.data, frame.len); used += frame.len;
        tx_frame_free(&frame);
    }
    send_bytes(&f, a, combined, used);
    ReactorPeerStats stats;
    CHECK(reactor_peer_stats(f.r, f.targets[0], &stats) && stats.tx_frames == 16);
    ping(&f, b, 2);
    for (unsigned i = 0; i < 35; i++) {
        cJSON *root = receive(&f, a);
        char id[33]; snprintf(id, sizeof id, "%032x", 10 + i);
        CHECK(strcmp(cJSON_GetObjectItemCaseSensitive(root, "request_id")->valuestring, id) == 0);
        cJSON_Delete(root);
    }
    CHECK(f.closed == 0);
    teardown(&f);
    puts("PASS: split/coalesced >16 frames, retained input, healthy peer fairness");
}

/** @brief Frame dở nằm sau budget 16 vẫn tính hạn từ lần recv đầu tiên.
 * @note TCP/framer thật; clock điều khiển kiểm trước/đúng/sau hạn. Frame đã nhận
 * đầy đủ trong chunk cũ không bị coi là frame dở chỉ vì chờ lượt xử lý tiếp.
 */
static void test_remainder_frame_timeout(void) {
    const struct { size_t prefix; uint64_t delay; bool expires; } cases[] = {
        {1, 9999, false}, {1, 10000, true}, {3, 10001, true}, {12, 10000, true},
        {0, 10000, false} /* prefix=0: giữ cả frame hoàn chỉnh sau budget. */
    };
    for (size_t c = 0; c < sizeof cases / sizeof cases[0]; c++) {
        Fixture f;
        setup(&f, false);
        int fd = connect_client(&f); hello(&f, fd);
        int good = connect_client(&f); hello(&f, good);
        f.busy = true;
        unsigned char combined[4096];
        size_t used = 0;
        for (unsigned i = 0; i < 16; i++) {
            TxFrame frame = make_request(10 + i, "state.get", "{}");
            CHECK(frame.len <= sizeof combined - used);
            memcpy(combined + used, frame.data, frame.len);
            used += frame.len;
            tx_frame_free(&frame);
        }
        TxFrame next = make_request(100, "state.get", "{}");
        size_t prefix = cases[c].prefix ? cases[c].prefix : next.len;
        CHECK(prefix <= next.len && prefix <= sizeof combined - used);
        memcpy(combined + used, next.data, prefix);
        send_bytes(&f, fd, combined, used + prefix);
        ReactorPeerStats stats;
        CHECK(reactor_peer_stats(f.r, f.targets[0], &stats) && stats.tx_frames == 16);
        f.now += cases[c].delay;
        if (prefix < next.len) {
            send_bytes(&f, fd, next.data + prefix, next.len - prefix);
        } else {
            step(&f);
        }
        if (cases[c].expires) {
            /* Không pump thêm lượt: lượt đầu đã tới hạn phải đóng trước nhận tiếp. */
            CHECK(f.closed == 1);
            expect_closed(&f, fd, "FRAME_TIMEOUT");
            CHECK(!reactor_peer_stats(f.r, f.targets[0], &stats));
        } else {
            CHECK(reactor_peer_stats(f.r, f.targets[0], &stats) && f.closed == 0);
            for (unsigned i = 0; i < 17; i++) {
                cJSON *out = receive(&f, fd);
                char id[33]; snprintf(id, sizeof id, "%032x", i == 16 ? 100 : 10 + i);
                CHECK(strcmp(cJSON_GetObjectItemCaseSensitive(out, "request_id")->valuestring, id) == 0);
                cJSON_Delete(out);
            }
        }
        ping(&f, good, 2);
        tx_frame_free(&next);
        teardown(&f);
    }
    puts("PASS: residual header/payload timeout at 10s, pre-deadline and complete buffered frames preserved");
}

/** @brief Handshake/schema lỗi chỉ đóng peer lỗi; sai body trả lỗi tương quan. */
static void test_protocol(void) {
    Fixture f;
    setup(&f, false);
    int healthy = connect_client(&f); hello(&f, healthy);
    int bad = connect_client(&f);
    send_request(&f, bad, 1, "state.get", "{}");
    expect_response(&f, bad, "HANDSHAKE_REQUIRED");
    step(&f); expect_closed(&f, bad, "HANDSHAKE_REQUIRED");
    bad = connect_client(&f);
    send_request(&f, bad, 1, "sys.hello", "{\"client_name\":\"test\",\"client_version\":\"1\",\"extra\":1}");
    expect_response(&f, bad, "INVALID_ARGUMENT");
    step(&f); expect_closed(&f, bad, "INVALID_ARGUMENT");
    bad = connect_client(&f); hello(&f, bad);
    send_request(&f, bad, 2, "sys.hello", "{\"client_name\":\"test\",\"client_version\":\"1\"}");
    expect_response(&f, bad, "INVALID_ARGUMENT"); step(&f);
    send_request(&f, healthy, 2, "sys.ping", "{\"nonce\":null}");
    expect_response(&f, healthy, "INVALID_ARGUMENT");
    ping(&f, healthy, 3);
    send_request(&f, healthy, 4, "sys.ping", "{\"nonce\":\"11111111111111111111111111111111\"}");
    expect_response(&f, healthy, "RATE_LIMITED");
    f.now += 1000; ping(&f, healthy, 5);
    teardown(&f);
    puts("PASS: pre-hello, invalid/repeated hello, bad ping and ping quota");
}

/** @brief Lỗi raw JSON/frame/version/EOF giữ nguyên boundary của RX/validator C. */
static void test_bad_frames(void) {
    Fixture f;
    setup(&f, false);
    int good = connect_client(&f); hello(&f, good);
    unsigned lengths[] = {0, 1, 65537};
    for (size_t i = 0; i < 3; i++) {
        int fd = connect_client(&f);
        uint32_t length = htonl(lengths[i]);
        send_bytes(&f, fd, &length, 4);
        expect_closed(&f, fd, "INVALID_FRAME");
    }
    const char *invalid[] = {"{bad}", "{\"v\":1,\"v\":1}", "{}", "{\"x\":\"\xff\"}"};
    for (size_t i = 0; i < 4; i++) {
        int fd = connect_client(&f);
        TxFrame frame = {0};
        CHECK(tx_encode(&frame, TX_NET_IPC, invalid[i], strlen(invalid[i])) == TX_ENCODED);
        send_bytes(&f, fd, frame.data, frame.len);
        tx_frame_free(&frame);
        expect_closed(&f, fd, i == 2 ? "INVALID_ENVELOPE" : "INVALID_JSON");
    }
    int fd = connect_client(&f);
    TxFrame frame = make_request(1, "sys.hello", "{\"client_name\":\"t\",\"client_version\":\"1\"}");
    /* Mutate version trong JSON raw đã tạo, không thay schema guard production. */
    CHECK(frame.data[9] == '1'); frame.data[9] = '2';
    send_bytes(&f, fd, frame.data, frame.len);
    expect_response(&f, fd, "UNSUPPORTED_VERSION"); step(&f);
    tx_frame_free(&frame);
    fd = connect_client(&f);
    unsigned char half = 0;
    send_bytes(&f, fd, &half, 1);
    CHECK(shutdown(fd, SHUT_WR) == 0); step(&f);
    expect_closed(&f, fd, "TRUNCATED_FRAME");
    ping(&f, good, 2);
    teardown(&f);
    puts("PASS: bad lengths/JSON/UTF-8/envelope/version + truncated EOF isolation");
}

/** @brief Kiểm chính xác biên deadline, byte nhỏ giọt không reset frame timeout. */
static void test_timeouts(void) {
    Fixture f;
    setup(&f, false);
    int silent = connect_client(&f);
    f.now += 4999; step(&f); CHECK(f.closed == 0);
    f.now++; step(&f); expect_closed(&f, silent, "HELLO_TIMEOUT");
    int partial = connect_client(&f); hello(&f, partial);
    unsigned char byte = 0;
    send_bytes(&f, partial, &byte, 1);
    f.now += 9999; send_bytes(&f, partial, &byte, 1); CHECK(f.closed == 1);
    f.now++; step(&f); expect_closed(&f, partial, "FRAME_TIMEOUT");
    int idle = connect_client(&f); hello(&f, idle);
    f.now += 34999; step(&f); CHECK(f.closed == 2);
    f.now++; step(&f); expect_closed(&f, idle, "IDLE_TIMEOUT");
    int unauth = connect_client(&f); hello(&f, unauth);
    for (unsigned i = 0; i < 5; i++) { f.now += 10000; ping(&f, unauth, 10 + i); }
    f.now += 9999; step(&f); CHECK(f.closed == 3);
    f.now++; step(&f); expect_closed(&f, unauth, "UNAUTH_TIMEOUT");
    teardown(&f);
    puts("PASS: hello 5s/frame 10s/idle 35s/unauth 60s boundary, no drip/ping extension");
}

/** @brief Pending giữ tới TX nhận response, auth pending và duplicate không vượt quota. */
static void test_pending(void) {
    Fixture f;
    setup(&f, false);
    int fd = connect_client(&f); hello(&f, fd);
    for (unsigned i = 0; i < 8; i++) send_request(&f, fd, 10 + i, "state.get", "{}");
    CHECK(f.requests == 8);
    send_request(&f, fd, 20, "state.get", "{}"); expect_response(&f, fd, "BUSY");
    cJSON *out = response(f.last_request);
    cJSON_ReplaceItemInObjectCaseSensitive(out, "request_id", cJSON_CreateString("000000000000000000000000000000ff"));
    CHECK(reactor_send(f.r, f.targets[0], out) == REACTOR_INVALID);
    cJSON_ReplaceItemInObjectCaseSensitive(out, "request_id", cJSON_CreateString("00000000000000000000000000000011"));
    CHECK(reactor_send(f.r, f.targets[0], out) == REACTOR_SENT);
    CHECK(reactor_send(f.r, f.targets[0], out) == REACTOR_INVALID);
    expect_response(&f, fd, NULL); cJSON_Delete(out);
    send_request(&f, fd, 21, "state.get", "{}"); CHECK(f.requests == 9);
    send_request(&f, fd, 21, "state.get", "{}"); expect_response(&f, fd, "INVALID_ARGUMENT");
    step(&f); expect_closed(&f, fd, "INVALID_ARGUMENT");
    fd = connect_client(&f); hello(&f, fd);
    send_request(&f, fd, 2, "auth.login", "{}"); CHECK(f.requests == 10);
    send_request(&f, fd, 3, "auth.resume", "{}"); expect_response(&f, fd, "AUTH_IN_PROGRESS");
    send_request(&f, fd, 4, "state.get", "{}"); expect_response(&f, fd, "AUTH_IN_PROGRESS");
    ping(&f, fd, 5);
    out = response(f.last_request);
    CHECK(reactor_set_authenticated(f.r, f.targets[1], true));
    CHECK(reactor_send(f.r, f.targets[1], out) == REACTOR_SENT);
    cJSON_Delete(out); expect_response(&f, fd, NULL);
    send_request(&f, fd, 6, "state.get", "{}"); CHECK(f.requests == 11);
    teardown(&f);
    puts("PASS: inflight 8, response correlation/one completion, auth-pending/ping");
}

/** @brief Response sai type/op không lấy mất slot của mutation đang chờ. */
static void test_mutation_correlation(void) {
    Fixture f;
    setup(&f, false);
    int fd = connect_client(&f); hello(&f, fd);
    const char *json = "{\"v\":1,\"kind\":\"request\",\"request_id\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"type\":\"answer.save\",\"operation_id\":\"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\",\"body\":{}}";
    TxFrame wire = {0};
    CHECK(tx_encode(&wire, TX_NET_IPC, json, strlen(json)) == TX_ENCODED);
    send_bytes(&f, fd, wire.data, wire.len); tx_frame_free(&wire);
    CHECK(f.requests == 1);
    cJSON *out = response(f.last_request);
    CHECK(cJSON_ReplaceItemInObjectCaseSensitive(out, "operation_id", cJSON_CreateString("cccccccccccccccccccccccccccccccc")));
    CHECK(reactor_send(f.r, f.targets[0], out) == REACTOR_INVALID);
    CHECK(cJSON_ReplaceItemInObjectCaseSensitive(out, "operation_id", cJSON_CreateString("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")));
    CHECK(cJSON_ReplaceItemInObjectCaseSensitive(out, "type", cJSON_CreateString("attempt.submit")));
    CHECK(reactor_send(f.r, f.targets[0], out) == REACTOR_INVALID);
    ReactorPeerStats stats;
    CHECK(reactor_peer_stats(f.r, f.targets[0], &stats) && stats.pending_requests == 1);
    CHECK(cJSON_ReplaceItemInObjectCaseSensitive(out, "type", cJSON_CreateString("answer.save")));
    CHECK(reactor_send(f.r, f.targets[0], out) == REACTOR_SENT);
    CHECK(reactor_peer_stats(f.r, f.targets[0], &stats) && stats.pending_requests == 0);
    expect_response(&f, fd, NULL);
    cJSON_Delete(out);
    teardown(&f);
    puts("PASS: mutation response matches type/operation_id before releasing slot");
}

/** @brief Giới hạn byte command và rate độc lập slot; schema nghiệp vụ thuộc consumer. */
static void test_bytes_and_rate(void) {
    Fixture f;
    setup(&f, false);
    int fd = connect_client(&f); hello(&f, fd);
    char *body = malloc(50100);
    CHECK(body);
    memcpy(body, "{\"padding\":\"", 12);
    memset(body + 12, 'x', 50000); strcpy(body + 50012, "\"}");
    for (unsigned i = 0; i < 2; i++) send_request(&f, fd, 10 + i, "state.get", body);
    CHECK(f.requests == 2);
    send_request(&f, fd, 12, "state.get", body); expect_response(&f, fd, "BUSY");
    CHECK(f.requests == 2); free(body);
    f.busy = true;
    for (unsigned i = 0; i < 37; i++) {
        send_request(&f, fd, 30 + i, "state.get", "{}"); expect_response(&f, fd, "BUSY");
    }
    send_request(&f, fd, 80, "state.get", "{}"); expect_response(&f, fd, "RATE_LIMITED");
    f.now += 50;
    send_request(&f, fd, 81, "state.get", "{}"); expect_response(&f, fd, "BUSY");
    teardown(&f);
    puts("PASS: 128KiB pending bytes + 20/s burst40 rate/refill");
}

/** @brief 128 socket/64 unauth thật; auth mirror do consumer test, chưa là login thật. */
static void test_caps_and_generation(void) {
    Fixture f;
    setup(&f, false);
    for (unsigned i = 0; i < 64; i++) connect_client(&f);
    CHECK(f.opened == 64);
    int rejected = connect_client(&f);
    CHECK(f.opened == 64);
    unsigned char byte;
    /* close ở server không bảo đảm FIN đã tới fd nonblocking ngay trong cùng lượt. */
    struct pollfd rejected_poll = {.fd = rejected, .events = POLLIN};
    CHECK(poll(&rejected_poll, 1, 100) == 1);
    CHECK(recv(rejected, &byte, 1, 0) == 0);
    for (unsigned i = 0; i < 64; i++) CHECK(reactor_set_authenticated(f.r, f.targets[i], true));
    for (unsigned i = 0; i < 64; i++) connect_client(&f);
    CHECK(f.opened == 128);
    rejected = connect_client(&f); CHECK(f.opened == 128);
    rejected_poll = (struct pollfd){.fd = rejected, .events = POLLIN};
    CHECK(poll(&rejected_poll, 1, 100) == 1);
    CHECK(recv(rejected, &byte, 1, 0) == 0);
    ReactorTarget old = f.targets[0];
    reactor_close(f.r, old, "TEST_CLOSE");
    CHECK(!reactor_set_authenticated(f.r, old, true));
    /* Unaith đang đầy nên chuyển một binding thật về auth trước khi thêm peer. */
    CHECK(reactor_set_authenticated(f.r, f.targets[64], true));
    int fd = connect_client(&f); CHECK(f.opened == 129);
    ReactorTarget fresh = f.targets[128];
    CHECK(fresh.connection_id > old.connection_id && fresh.generation > old.generation);
    hello(&f, fd);
    cJSON *event = cJSON_Parse("{\"v\":1,\"kind\":\"event\",\"type\":\"room.changed\",\"event_seq\":\"1\",\"body\":{}}");
    CHECK(event && reactor_send(f.r, old, event) == REACTOR_STALE);
    ReactorTarget wrong = fresh; wrong.generation--;
    CHECK(reactor_send(f.r, wrong, event) == REACTOR_STALE);
    CHECK(reactor_send(f.r, fresh, event) == REACTOR_SENT);
    cJSON_Delete(event); cJSON_Delete(receive(&f, fd));
    teardown(&f);
    puts("PASS: 128/64 caps + closed/reused slot and stale generation isolation");
}

/** @brief Quota unauth đầy không làm mất terminal ACK trước khi caller đóng.
 * @note Đây là kiểm interface transport; không gọi login/logout handler thật.
 */
static void test_terminal_flush(void) {
    Fixture f;
    setup(&f, false);
    int host = connect_client(&f); hello(&f, host);
    CHECK(reactor_set_authenticated(f.r, f.targets[0], true));
    for (unsigned i = 0; i < 64; i++) connect_client(&f);
    send_request(&f, host, 2, "auth.logout", "{}");
    CHECK(f.requests == 1);
    CHECK(!reactor_set_authenticated(f.r, f.targets[0], false));
    cJSON *out = response(f.last_request);
    CHECK(reactor_send(f.r, f.targets[0], out) == REACTOR_SENT);
    cJSON_Delete(out);
    reactor_close_after_flush(f.r, f.targets[0], "UNAUTH_LIMIT");
    expect_response(&f, host, NULL);
    expect_closed(&f, host, "UNAUTH_LIMIT");
    teardown(&f);
    puts("PASS: unauth quota full still permits terminal ACK then bounded close");
}

/** @brief Pipe BP và TCP cùng poll; caller vẫn sở hữu fd pipe và đọc sau step. */
static void test_bridge_poll(void) {
    Fixture f;
    setup(&f, false);
    int pipes[2]; CHECK(pipe(pipes) == 0);
    CHECK(write(pipes[1], "x", 1) == 1);
    struct pollfd bp = {.fd = pipes[0], .events = POLLIN};
    CHECK(reactor_step(f.r, &bp, 1, 1000) == 0 && (bp.revents & POLLIN));
    char byte; CHECK(read(pipes[0], &byte, 1) == 1 && byte == 'x');
    close(pipes[1]); bp.revents = 0;
    CHECK(reactor_step(f.r, &bp, 1, 1000) == 0 && (bp.revents & POLLHUP));
    close(pipes[0]);
    int fd = connect_client(&f); hello(&f, fd); ping(&f, fd, 2);
    teardown(&f);
    puts("PASS: BP pipe readable/EOF shares TCP poll, no ownership transfer");
}

/** @brief Child ghi dồn stderr qua pipe thật; cùng poll vẫn handshake/ping TCP được. */
static void test_stderr_flood(void) {
    Fixture f;
    setup(&f, false);
    char directory[] = "/tmp/exam-reactor-log-XXXXXX";
    CHECK(mkdtemp(directory));
    int fds[2];
    CHECK(pipe(fds) == 0 && fcntl(fds[0], F_SETFL, O_NONBLOCK) == 0);
    static const char line[] = "{\"timestamp\":\"2026-12-08T01:02:03.004Z\",\"severity\":\"INFO\",\"source\":\"Node\",\"event\":\"process_started\"}\n";
    pid_t child = fork();
    CHECK(child >= 0);
    if (child == 0) {
        close(fds[0]);
        /* Sau fork chỉ dùng syscall async-signal-safe, không gọi logger/pthread/cJSON. */
        for (unsigned i = 0; i < 20000; i++) {
            size_t offset = 0;
            while (offset < sizeof line - 1) {
                ssize_t n = write(fds[1], line + offset, sizeof line - 1 - offset);
                if (n < 0 && errno == EINTR) {
                    continue;
                }
                if (n <= 0) {
                    _exit(2);
                }
                offset += (size_t)n;
            }
        }
        close(fds[1]);
        _exit(0);
    }
    close(fds[1]);
    f.stderr_fd = fds[0];
    f.log = log_writer_create(directory);
    CHECK(f.log);
    int fd = connect_client(&f);
    hello(&f, fd);
    for (unsigned i = 0; i < 10; i++) {
        f.now += 1000;
        ping(&f, fd, i + 2);
        CHECK(log_writer_stats(f.log).held_bytes <= LOG_QUEUE_BYTES);
    }
    for (unsigned i = 0; i < 5000 && !f.log_reader.eof; i++) {
        step(&f);
    }
    CHECK(f.log_reader.eof && f.log_reader.invalid_lines == 0 && f.log_reader.read_errors == 0);
    int status;
    CHECK(waitpid(child, &status, 0) == child && WIFEXITED(status) && WEXITSTATUS(status) == 0);
    LogStats stats;
    log_writer_close(f.log, &stats);
    f.log = NULL;
    CHECK(stats.written + stats.dropped_log == 20000 && stats.sink_errors == 0);
    close(fds[0]);
    teardown(&f);
    char path[512];
    snprintf(path, sizeof path, "%s/exam.log", directory);
    CHECK(unlink(path) == 0 && rmdir(directory) == 0);
    puts("PASS: child stderr flood 20000 lines + concurrent TCP hello/ping + bounded log");
}

/** @brief Peer không đọc: giữ TX bounded, đóng peer đầy, peer khỏe vẫn ping được. */
static void test_slow_peer(void) {
    Fixture f;
    setup(&f, false);
    int slow = connect_client(&f); hello(&f, slow);
    int healthy = connect_client(&f); hello(&f, healthy);
    int small = 1024; CHECK(setsockopt(slow, SOL_SOCKET, SO_RCVBUF, &small, sizeof small) == 0);
    cJSON *event = cJSON_Parse("{\"v\":1,\"kind\":\"event\",\"type\":\"room.changed\",\"event_seq\":\"1\",\"body\":{}}");
    char padding[60001]; memset(padding, 'x', sizeof padding - 1); padding[60000] = 0;
    CHECK(event && cJSON_AddStringToObject(cJSON_GetObjectItemCaseSensitive(event, "body"), "padding", padding));
    /* Hai frame normal vừa cap, frame thứ ba vượt cap dù còn control reserve. */
    CHECK(reactor_send(f.r, f.targets[0], event) == REACTOR_SENT);
    CHECK(reactor_send(f.r, f.targets[0], event) == REACTOR_SENT);
    CHECK(reactor_send(f.r, f.targets[0], event) == REACTOR_FULL);
    expect_closed(&f, slow, "TX_FULL");
    ping(&f, healthy, 2);
    cJSON_Delete(event);
    teardown(&f);
    puts("PASS: TX byte cap closes only slow peer, healthy TCP continues");
}

/** @brief Bơm từng event qua TCP thật tới khi kernel không nhận hết một frame.
 * @return Snapshot queue còn giữ frame sau tx_drain; không cố enqueue tới FULL.
 */
static ReactorPeerStats fill_socket(Fixture *f, ReactorTarget target, const cJSON *event) {
    ReactorPeerStats stats;
    for (unsigned i = 0; i < 2000; i++) {
        CHECK(reactor_send(f->r, target, event) == REACTOR_SENT);
        step(f);
        CHECK(reactor_peer_stats(f->r, target, &stats));
        if (stats.tx_bytes) {
            return stats;
        }
    }
    CHECK(false);
    return (ReactorPeerStats){0};
}

/** @brief Kernel socket đầy thật + clock test: timeout 15s đóng riêng non-reader.
 * @note Byte/frame cap và partial I/O dùng TX thật; chỉ thời gian được rút ngắn.
 */
static void test_tx_timeout_and_frame_cap(void) {
    Fixture f;
    setup(&f, false);
    int slow = connect_client(&f); hello(&f, slow);
    int good = connect_client(&f); hello(&f, good);
    int small = 1024;
    CHECK(setsockopt(slow, SOL_SOCKET, SO_RCVBUF, &small, sizeof small) == 0);
    cJSON *event = cJSON_Parse("{\"v\":1,\"kind\":\"event\",\"type\":\"room.changed\",\"event_seq\":\"1\",\"body\":{}}");
    char padding[60001]; memset(padding, 'x', 60000); padding[60000] = 0;
    CHECK(event && cJSON_AddStringToObject(cJSON_GetObjectItemCaseSensitive(event, "body"), "padding", padding));
    ReactorPeerStats stats = fill_socket(&f, f.targets[0], event);
    CHECK(stats.tx_bytes <= 131072 && stats.tx_frames <= 64);
    f.now += 14999;
    step(&f);
    CHECK(reactor_peer_stats(f.r, f.targets[0], &stats));
    /* Kernel có thể vừa nhận thêm byte; lấp lại nếu frame đã gửi xong. */
    if (!stats.tx_bytes) {
        fill_socket(&f, f.targets[0], event);
    }
    f.now += 15000;
    step(&f);
    bool timed_out = false;
    for (size_t i = 0; i < f.closed; i++) {
        if (strcmp(f.reasons[i], "TX_TIMEOUT") == 0) {
            timed_out = true;
        }
    }
    CHECK(timed_out && !reactor_peer_stats(f.r, f.targets[0], &stats));
    ping(&f, good, 2);
    cJSON_Delete(event);
    teardown(&f);

    setup(&f, false);
    int fd = connect_client(&f); hello(&f, fd);
    event = cJSON_Parse("{\"v\":1,\"kind\":\"event\",\"type\":\"room.changed\",\"event_seq\":\"1\",\"body\":{}}");
    for (unsigned i = 0; i < 64; i++) CHECK(reactor_send(f.r, f.targets[0], event) == REACTOR_SENT);
    CHECK(reactor_peer_stats(f.r, f.targets[0], &stats) && stats.tx_frames == 64 && stats.tx_bytes < 8192);
    CHECK(reactor_send(f.r, f.targets[0], event) == REACTOR_FULL);
    expect_closed(&f, fd, "TX_FULL");
    cJSON_Delete(event);
    teardown(&f);
    puts("PASS: real socket backpressure + 15s TX timeout, independent 64-frame cap");
}

/** @brief Non-reader qua socket/clock thật hết hạn 15s, peer khỏe vẫn ping được.
 * @note Chỉ body event là fixture; dùng nguyên TX/cap/timeout của reactor, không đổi ngưỡng.
 */
static void test_real_slow_peer_timeout(void) {
    Fixture f;
    setup(&f, true);
    int slow = connect_client(&f);
    hello(&f, slow);
    int healthy = connect_client(&f);
    hello(&f, healthy);
    int small = 1024;
    CHECK(setsockopt(slow, SOL_SOCKET, SO_RCVBUF, &small, sizeof small) == 0);
    cJSON *event = cJSON_Parse("{\"v\":1,\"kind\":\"event\",\"type\":\"room.changed\",\"event_seq\":\"1\",\"body\":{}}");
    char padding[60001];
    memset(padding, 'x', sizeof padding - 1);
    padding[60000] = '\0';
    CHECK(event && cJSON_AddStringToObject(cJSON_GetObjectItemCaseSensitive(event, "body"), "padding", padding));
    fill_socket(&f, f.targets[0], event);
    struct timespec now;
    CHECK(clock_gettime(CLOCK_MONOTONIC, &now) == 0);
    uint64_t started = (uint64_t)now.tv_sec * 1000 + (uint64_t)now.tv_nsec / 1000000;
    uint64_t elapsed = 0, next_ping = 0;
    unsigned request_id = 2;
    ReactorPeerStats stats;
    while (reactor_peer_stats(f.r, f.targets[0], &stats)) {
        CHECK(clock_gettime(CLOCK_MONOTONIC, &now) == 0);
        elapsed = (uint64_t)now.tv_sec * 1000 + (uint64_t)now.tv_nsec / 1000000 - started;
        CHECK(elapsed < 22000);
        CHECK(stats.tx_bytes <= 131072 && stats.tx_frames <= 64);
        if (!stats.tx_bytes) {
            CHECK(reactor_send(f.r, f.targets[0], event) == REACTOR_SENT);
        }
        if (elapsed >= next_ping) {
            ping(&f, healthy, request_id++);
            next_ping = elapsed + 2000;
        }
        step(&f);
        poll(NULL, 0, 10);
    }
    CHECK(elapsed >= 14990 && f.closed == 1);
    CHECK(strcmp(f.reasons[0], "TX_TIMEOUT") == 0);
    CHECK(reactor_peer_stats(f.r, f.targets[1], &stats));
    cJSON_Delete(event);
    teardown(&f);
    puts("PASS: real 15s slow-peer timeout, bounded queue and healthy ping throughout");
}

/** @brief Auth job có grace hữu hạn; ping không biến pending thành xác thực. */
static void test_auth_deadline_and_open_rejection(void) {
    Fixture f;
    setup(&f, false);
    int fd = connect_client(&f); hello(&f, fd);
    send_request(&f, fd, 2, "auth.login", "{}");
    for (unsigned i = 0; i < 6; i++) { f.now += 10000; ping(&f, fd, 10 + i); }
    CHECK(f.closed == 0);
    f.now += 4999; step(&f); CHECK(f.closed == 0);
    f.now++; step(&f); expect_closed(&f, fd, "UNAUTH_TIMEOUT");
    cJSON *out = response(f.last_request);
    CHECK(reactor_send(f.r, f.targets[0], out) == REACTOR_STALE);
    cJSON_Delete(out);
    teardown(&f);

    setup(&f, false); f.reject_open = true;
    fd = connect_client(&f);
    unsigned char byte;
    struct pollfd poll_fd = {.fd = fd, .events = POLLIN};
    CHECK(poll(&poll_fd, 1, 100) == 1);
    CHECK(recv(fd, &byte, 1, 0) == 0 && f.requests == 0 && f.closed == 0);
    f.reject_open = false;
    int good = connect_client(&f); hello(&f, good); ping(&f, good, 2);
    teardown(&f);
    puts("PASS: finite auth grace + late output dropped, rejected opened not published");
}

/** @brief Smoke clock mặc định thật và peer RST khi output còn trong TX.
 * @note TX unit test kiểm write/EPIPE; reactor kiểm cleanup/target và peer khỏe.
 */
static void test_real_clock_and_reset(void) {
    Fixture f;
    setup(&f, true);
    int bad = connect_client(&f); hello(&f, bad);
    int good = connect_client(&f); hello(&f, good);
    cJSON *event = cJSON_Parse("{\"v\":1,\"kind\":\"event\",\"type\":\"room.changed\",\"event_seq\":\"1\",\"body\":{}}");
    CHECK(event && reactor_send(f.r, f.targets[0], event) == REACTOR_SENT);
    struct linger reset = {.l_onoff = 1, .l_linger = 0};
    CHECK(setsockopt(bad, SOL_SOCKET, SO_LINGER, &reset, sizeof reset) == 0);
    close(bad); f.clients[0] = -1;
    for (unsigned i = 0; i < 100 && !f.closed; i++) step(&f);
    CHECK(f.closed == 1 && reactor_send(f.r, f.targets[0], event) == REACTOR_STALE);
    ping(&f, good, 2);
    cJSON_Delete(event);
    teardown(&f);
    puts("PASS: real monotonic clock + TCP reset with queued output, peer isolation");
}

/** @brief Dựng completion BP từ request mà reactor vừa nhận qua TCP.
 * @param[in] f Fixture giữ request gốc.
 * @param[in] target Định danh TCP peer của completion.
 * @param[in] terminal Cờ ngoại lệ epoch dành cho ACK auth.
 * @param[in] epoch Epoch dạng thập phân, NULL biểu diễn null trên wire.
 * @return Tree JSON mới, caller giải phóng bằng cJSON_Delete.
 */
static cJSON *bp_reply(Fixture *f, ReactorTarget target, bool terminal, const char *epoch) {
    cJSON *root = response(f->last_request);
    char id[32];
    snprintf(id, sizeof id, "%llu", (unsigned long long)target.connection_id);
    cJSON *wrapper = cJSON_CreateObject();
    CHECK(wrapper && cJSON_AddNumberToObject(wrapper, "bridge_v", 1));
    CHECK(cJSON_AddStringToObject(wrapper, "kind", "response"));
    CHECK(cJSON_AddStringToObject(wrapper, "connection_id", id));
    CHECK(cJSON_AddNumberToObject(wrapper, "generation", target.generation));
    CHECK(cJSON_AddBoolToObject(wrapper, "terminal_auth", terminal));
    cJSON *authority;
    if (epoch) {
        authority = cJSON_CreateString(epoch);
    } else {
        authority = cJSON_CreateNull();
    }
    CHECK(authority && cJSON_AddItemToObject(wrapper, "authority_epoch", authority));
    CHECK(cJSON_AddItemToObject(wrapper, "payload", root));
    return wrapper;
}

/** @brief Đưa output fixture qua JSON bytes và validator BP của router.
 * @param[in,out] router Router nhận và xử lý payload.
 * @param[in] message Tree mượn từ test; test giữ quyền giải phóng.
 * @return Kết quả route của module BP.
 */
static BpRouteResult route(BpRouter *router, cJSON *message) {
    char *wire = cJSON_PrintUnformatted(message);
    CHECK(wire);
    BpRouteResult result = bp_router_route(router, wire, strlen(wire));
    cJSON_free(wire);
    return result;
}

/** @brief Kiểm correlation, epoch, đóng socket cũ và trả vé đúng một lần. */
static void test_bp_route(void) {
    Fixture f;
    setup(&f, false);
    BpRouter *router = bp_router_create(f.r);
    CHECK(router);
    f.router = router;
    int fd = connect_client(&f);
    hello(&f, fd);
    ReactorTarget target = f.targets[0];
    send_request(&f, fd, 2, "catalog.list", "{\"after_id\":null}");
    CHECK(bp_router_reserve(router, target, f.last_request, 300));
    cJSON *completion = bp_reply(&f, target, false, "1");
    CHECK(route(router, completion).status == BP_DROPPED);
    CHECK(route(router, completion).status == BP_INVALID);
    cJSON_Delete(completion);
    ReactorPeerStats stats;
    CHECK(reactor_peer_stats(f.r, target, &stats) && stats.pending_requests == 0);

    send_request(&f, fd, 3, "catalog.list", "{\"after_id\":null}");
    CHECK(bp_router_reserve(router, target, f.last_request, 300));
    completion = bp_reply(&f, target, false, NULL);
    cJSON *wrong = cJSON_Duplicate(completion, true);
    CHECK(wrong && cJSON_ReplaceItemInObjectCaseSensitive(wrong, "generation", cJSON_CreateNumber(target.generation + 1)));
    CHECK(route(router, wrong).status == BP_INVALID);
    cJSON_Delete(wrong);
    wrong = cJSON_Duplicate(completion, true);
    cJSON *wrong_payload = cJSON_GetObjectItemCaseSensitive(wrong, "payload");
    CHECK(wrong_payload && cJSON_ReplaceItemInObjectCaseSensitive(wrong_payload, "type", cJSON_CreateString("room.get")));
    CHECK(route(router, wrong).status == BP_INVALID);
    CHECK(cJSON_ReplaceItemInObjectCaseSensitive(wrong_payload, "type", cJSON_CreateString("catalog.list")));
    CHECK(cJSON_ReplaceItemInObjectCaseSensitive(wrong_payload, "operation_id", cJSON_CreateString(INSTANCE)));
    CHECK(route(router, wrong).status == BP_INVALID);
    cJSON_Delete(wrong);
    wrong = bp_reply(&f, target, true, NULL);
    CHECK(route(router, wrong).status == BP_INVALID);
    cJSON_Delete(wrong);
    CHECK(route(router, completion).status == BP_SENT);
    expect_response(&f, fd, NULL);
    CHECK(route(router, completion).status == BP_INVALID);
    cJSON_Delete(completion);

    send_request(&f, fd, 4, "catalog.list", "{\"after_id\":null}");
    CHECK(bp_router_reserve(router, target, f.last_request, 300));
    const char *request_id = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(f.last_request, "request_id"));
    CHECK(bp_router_cancel_unsent(router, target, request_id));
    CHECK(!bp_router_cancel_unsent(router, target, request_id));
    CHECK(bp_router_reserve(router, target, f.last_request, 300));
    completion = bp_reply(&f, target, false, NULL);
    reactor_close(f.r, target, "TEST_CLOSE");
    int replacement = connect_client(&f);
    hello(&f, replacement);
    CHECK(route(router, completion).status == BP_DROPPED);
    CHECK(route(router, completion).status == BP_INVALID);
    CHECK(recv(replacement, &(char){0}, 1, 0) == -1 && errno == EAGAIN);
    cJSON_Delete(completion);
    teardown(&f);
    bp_router_free(router);
}

/** @brief Áp binding fixture theo identity TCP thật.
 * @param[in,out] router Router đang giữ mirror.
 * @param[in] target Định danh TCP peer cần áp binding.
 * @param[in] authenticated true để gắn user/epoch fixture, false để revoke.
 */
static void apply_test_binding(BpRouter *router, ReactorTarget target, bool authenticated) {
    char json[256];
    const char *binding = "null";
    const char *auth = "false";
    if (authenticated) {
        binding = "\"7\"";
        auth = "true";
    }
    int count = snprintf(json, sizeof json, "{\"bridge_v\":1,\"kind\":\"binding\","
        "\"connection_id\":\"%llu\",\"generation\":%u,\"user_id\":%s,\"binding_epoch\":%s,\"authenticated\":%s}",
        (unsigned long long)target.connection_id, target.generation, binding, binding, auth);
    CHECK(count > 0 && (size_t)count < sizeof json);
    CHECK(bp_router_route(router, json, (size_t)count).status == BP_CONTROL);
}

/** @brief Kiểm credit event, sequence, giữ ACK lúc revoke và TX đầy đóng đúng peer. */
static void test_bp_binding_and_event(void) {
    Fixture f;
    setup(&f, false);
    f.router = bp_router_create(f.r);
    CHECK(f.router);
    int fd = connect_client(&f);
    hello(&f, fd);
    ReactorTarget target = f.targets[0];
    apply_test_binding(f.router, target, true);
    char event[256];
    int count = snprintf(event, sizeof event, "{\"bridge_v\":1,\"kind\":\"event\","
        "\"connection_id\":\"%llu\",\"generation\":%u,\"authority_epoch\":\"7\",\"type\":\"room.changed\",\"body\":{}}",
        (unsigned long long)target.connection_id, target.generation);
    CHECK(count > 0 && (size_t)count < sizeof event);
    size_t bytes = (size_t)count + 4;
    CHECK(bp_router_route(f.router, event, (size_t)count).status == BP_INVALID);
    CHECK(bp_router_grant_events(f.router, 1, bytes - 1));
    CHECK(bp_router_route(f.router, event, (size_t)count).status == BP_INVALID);
    CHECK(bp_router_grant_events(f.router, 0, 1));
    BpRouteResult result = bp_router_route(f.router, event, (size_t)count);
    CHECK(result.status == BP_SENT && result.event_bytes == bytes);
    cJSON *received = receive(&f, fd);
    CHECK(strcmp(cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(received, "event_seq")), "1") == 0);
    cJSON_Delete(received);

    send_request(&f, fd, 2, "auth.logout", "{}");
    CHECK(bp_router_reserve(f.router, target, f.last_request, 300));
    cJSON *completion = bp_reply(&f, target, true, "7");
    apply_test_binding(f.router, target, false);
    CHECK(bp_router_grant_events(f.router, 1, bytes));
    result = bp_router_route(f.router, event, (size_t)count);
    CHECK(result.status == BP_DROPPED && result.event_bytes == bytes);
    CHECK(bp_router_route(f.router, event, (size_t)count).status == BP_INVALID);
    CHECK(route(f.router, completion).status == BP_SENT);
    expect_response(&f, fd, NULL);
    cJSON_Delete(completion);

    apply_test_binding(f.router, target, true);
    send_request(&f, fd, 3, "catalog.list", "{\"after_id\":null}");
    CHECK(bp_router_reserve(f.router, target, f.last_request, 300));
    completion = bp_reply(&f, target, false, "7");
    cJSON *payload = cJSON_GetObjectItemCaseSensitive(completion, "payload");
    char *large = malloc(64001);
    CHECK(large);
    memset(large, 'x', 64000);
    large[64000] = '\0';
    cJSON *large_body = cJSON_CreateObject();
    CHECK(large_body && cJSON_AddStringToObject(large_body, "value", large));
    free(large);
    CHECK(cJSON_ReplaceItemInObjectCaseSensitive(payload, "body", large_body));
    send_request(&f, fd, 4, "catalog.list", "{\"after_id\":null}");
    CHECK(bp_router_reserve(f.router, target, f.last_request, 300));
    cJSON *second = cJSON_Duplicate(completion, true);
    CHECK(second && cJSON_ReplaceItemInObjectCaseSensitive(cJSON_GetObjectItemCaseSensitive(second, "payload"),
        "request_id", cJSON_Duplicate(cJSON_GetObjectItemCaseSensitive(f.last_request, "request_id"), true)));
    CHECK(route(f.router, completion).status == BP_SENT);
    CHECK(route(f.router, second).status == BP_DROPPED);
    CHECK(route(f.router, second).status == BP_INVALID);
    CHECK(f.closed == 1 && strcmp(f.reasons[0], "TX_FULL") == 0);
    cJSON_Delete(second);
    cJSON_Delete(completion);
    teardown(&f);
    bp_router_free(f.router);
}

/** @brief 50 auth request giữ vé đồng thời trong pool thường và trả sau khi route. */
static void test_bp_fifty_auth(void) {
    Fixture f;
    setup(&f, false);
    f.router = bp_router_create(f.r);
    CHECK(f.router);
    cJSON *responses[50];
    for (size_t i = 0; i < 50; i++) {
        int fd = connect_client(&f);
        hello(&f, fd);
        send_request(&f, fd, 2, "auth.login", "{}");
        CHECK(bp_router_reserve(f.router, f.targets[i], f.last_request, 300));
        responses[i] = bp_reply(&f, f.targets[i], true, "7");
    }
    CHECK(!bp_router_grant_events(f.router, 1, 7864320 - 50 * 69636 + 1));
    CHECK(bp_router_grant_events(f.router, 16, 7864320 - 50 * 69636));
    CHECK(!bp_router_grant_events(f.router, 1, 0));
    bp_router_cancel_grant(f.router, 16, 7864320 - 50 * 69636);
    for (size_t i = 0; i < 50; i++) {
        apply_test_binding(f.router, f.targets[i], true);
        CHECK(route(f.router, responses[i]).status == BP_SENT);
        expect_response(&f, f.clients[i], NULL);
        cJSON_Delete(responses[i]);
    }
    CHECK(bp_router_grant_events(f.router, 16, 7864320));
    teardown(&f);
    bp_router_free(f.router);
}

/** @brief Đầy 112 reservation: close không trả vé sớm, drop/route trả đúng một lần.
 * @note Dùng router/TCP thật; completion fixture không thay handler Node.
 */
static void test_bp_full_pool_close_and_recover(void) {
    enum { RESPONSE_BYTES = 69636, POOL_BYTES = 7864320, REQUESTS = 112 };
    Fixture f;
    setup(&f, false);
    f.router = bp_router_create(f.r);
    CHECK(f.router);
    cJSON *responses[REQUESTS];
    for (size_t peer = 0; peer < 14; peer++) {
        int fd = connect_client(&f);
        hello(&f, fd);
        apply_test_binding(f.router, f.targets[peer], true);
        for (size_t request_index = 0; request_index < 8; request_index++) {
            send_request(&f, fd, request_index + 2, "catalog.list", "{\"after_id\":null}");
            CHECK(bp_router_reserve(f.router, f.targets[peer], f.last_request, 300));
            responses[peer * 8 + request_index] = bp_reply(&f, f.targets[peer], false, "7");
        }
    }
    size_t remaining = POOL_BYTES - REQUESTS * RESPONSE_BYTES;
    CHECK(!bp_router_grant_events(f.router, 1, remaining + 1));
    reactor_close(f.r, f.targets[0], "TEST_CLOSE");
    CHECK(!bp_router_grant_events(f.router, 1, remaining + 1));
    int replacement = connect_client(&f);
    hello(&f, replacement);
    for (size_t i = 0; i < REQUESTS; i++) {
        BpRouteStatus expected = BP_SENT;
        if (i < 8) {
            expected = BP_DROPPED;
        }
        CHECK(route(f.router, responses[i]).status == expected);
        CHECK(route(f.router, responses[i]).status == BP_INVALID);
        cJSON_Delete(responses[i]);
    }
    CHECK(recv(replacement, &(char){0}, 1, 0) == -1 && errno == EAGAIN);
    /* Giữ trọn pool chỉ thành công khi mọi response reservation đã được trả. */
    CHECK(bp_router_grant_events(f.router, 16, POOL_BYTES));
    CHECK(!bp_router_grant_events(f.router, 1, 0));
    bp_router_cancel_grant(f.router, 16, POOL_BYTES);
    teardown(&f);
    bp_router_free(f.router);
    puts("PASS: full BP response pool, close/stale target, single release and pool recovery");
}

/** @brief Khi quota unauth đầy, logout vẫn nhận ACK trước khi đóng socket. */
static void test_bp_logout_at_unauth_limit(void) {
    Fixture f;
    setup(&f, false);
    f.router = bp_router_create(f.r);
    CHECK(f.router);
    int fd = connect_client(&f);
    hello(&f, fd);
    ReactorTarget target = f.targets[0];
    apply_test_binding(f.router, target, true);
    for (size_t i = 0; i < 64; i++) {
        connect_client(&f);
    }
    send_request(&f, fd, 2, "auth.logout", "{}");
    CHECK(bp_router_reserve(f.router, target, f.last_request, 300));
    cJSON *completion = bp_reply(&f, target, true, "7");
    apply_test_binding(f.router, target, false);
    CHECK(route(f.router, completion).status == BP_SENT);
    expect_response(&f, fd, NULL);
    expect_closed(&f, fd, "UNAUTH_LIMIT");
    CHECK(route(f.router, completion).status == BP_INVALID);
    cJSON_Delete(completion);
    teardown(&f);
    bp_router_free(f.router);
}

/** @brief Chạy test reactor mặc định hoặc test routing BP với --bp.
 * @param[in] argc Số đối số dòng lệnh.
 * @param[in] argv Danh sách đối số dòng lệnh.
 * @return 0 nếu nhóm test đã chọn hoàn tất.
 */
int main(int argc, char **argv) {
    if (argc == 2 && strcmp(argv[1], "--bp") == 0) {
        test_bp_route();
        test_bp_binding_and_event();
        test_bp_fifty_auth();
        test_bp_full_pool_close_and_recover();
        test_bp_logout_at_unauth_limit();
        return 0;
    }
    test_fifty_clients();
    test_stream_and_fairness();
    test_remainder_frame_timeout();
    test_protocol();
    test_bad_frames();
    test_timeouts();
    test_pending();
    test_mutation_correlation();
    test_bytes_and_rate();
    test_caps_and_generation();
    test_bridge_poll();
    test_stderr_flood();
    test_terminal_flush();
    test_slow_peer();
    test_tx_timeout_and_frame_cap();
    test_real_slow_peer_timeout();
    test_auth_deadline_and_open_rejection();
    test_real_clock_and_reset();
    puts("PASS: reactor component suite");
    return 0;
}
