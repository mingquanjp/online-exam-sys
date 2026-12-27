/** @file launcher.c
 * @brief Launcher POSIX: một vòng poll cho TCP/BP, một child Node, một khóa DB.
 */
#define _XOPEN_SOURCE 700
#define _DARWIN_C_SOURCE
#include "launcher.h"
#include "bp_router.h"
#include "log.h"
#include "exam/rx.h"
#include "exam/tx.h"
#include "exam/validation.h"

#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

extern char **environ;
enum {
    BP_FRAMES = 1024, BP_BYTES = 8388608, CONTROL_FRAMES = 64, CONTROL_BYTES = 524288,
    IO_BYTES = 65536, FRAME_BUDGET = 16, BP_STALL_MS = 15000, POLL_MS = 50,
    TERMINATE_MS = 1000, KILL_REAP_MS = 1000, INIT_BYTES = 4096
};

typedef struct {
    ServerConfig config;
    char config_path[CONFIG_PATH_BYTES + 1], instance[33];
    int lock_fd, input_fd, output_fd, error_fd;
    pid_t child;
    bool ready, stopping, stopped, failed, reaped, output_eof, cleaning;
    int child_status;
    uint64_t write_progress, frame_started;
    TxQueue tx;
    RxState rx;
    uint8_t input[4096];
    size_t input_used, input_length;
    Reactor *reactor;
    BpRouter *router;
    LogWriter *log;
    LogStderr stderr_reader;
    const char *load_run_id;
    size_t bp_peak, tcp_peak;
    uint64_t last_metric_ms;
} Launcher;

static volatile sig_atomic_t stop_requested;

/** @brief Signal handler chỉ đặt cờ; vòng I/O làm cleanup và waitpid.
 * @param[in] signal_number SIGINT/SIGTERM, cùng yêu cầu một luồng shutdown.
 */
static void request_stop(int signal_number) {
    (void)signal_number;
    stop_requested = 1;
}

/** @brief Đọc monotonic để timeout không phụ thuộc chỉnh giờ hệ thống.
 * @return Mốc milliseconds; lỗi clock là lỗi hệ thống không thể tiếp tục.
 */
static uint64_t monotonic_ms(void) {
    struct timespec value;
    if (clock_gettime(CLOCK_MONOTONIC, &value) != 0) {
        abort();
    }
    return (uint64_t)value.tv_sec * 1000 + (uint64_t)value.tv_nsec / 1000000;
}

/** @brief Ghi metadata đo test bằng logger có bound; lỗi log không sửa kết quả request.
 * @param[in,out] context Launcher sở hữu logger; chỉ bật khi có run ID hex hợp lệ.
 * @param[in] target Identity nội bộ, không lấy user/role từ request.
 * @param[in] root NET borrowed đã validate, không serialize body/token.
 * @param[in] stage Literal nội bộ, được logger kiểm allowlist.
 * @param[in] queue_peak_bytes Peak buffer từng TCP, không là tổng RSS/credit BP.
 */
static void observe_load(void *context, ReactorTarget target, const cJSON *root,
                         const char *stage, size_t queue_peak_bytes) {
    Launcher *l = context;
    if (!l->load_run_id) {
        return;
    }
    char connection[21];
    snprintf(connection, sizeof connection, "%" PRIu64, target.connection_id);
    struct timespec now;
    if (clock_gettime(CLOCK_MONOTONIC, &now) != 0) {
        return;
    }
    LogRecord record = {.severity = LOG_INFO, .event = LOG_LOAD_METRIC,
        .run_id = l->load_run_id, .stage = stage,
        .mono_us = (uint64_t)now.tv_sec * 1000000 + (uint64_t)now.tv_nsec / 1000};
    if (target.connection_id) {
        record.connection_id = connection;
        record.generation = target.generation;
    }
    if (root) {
        record.request_id = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(root, "request_id"));
        record.operation_id = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(root, "operation_id"));
    }
    log_emit(l->log, &record);
    size_t peak = l->tx.peak_bytes;
    if (peak > l->bp_peak) {
        l->bp_peak = peak;
        record.stage = "bp_tx_bytes";
        record.value = peak;
        log_emit(l->log, &record);
    }
    if (queue_peak_bytes > l->tcp_peak) {
        l->tcp_peak = queue_peak_bytes;
        record.stage = "tcp_tx_bytes";
        record.value = queue_peak_bytes;
        log_emit(l->log, &record);
    }
}

/**
 * @brief Ghi mốc NET thực tế bằng logger có sẵn; chỉ copy metadata, không body/message/token.
 * @param[in,out] context Launcher sở hữu logger và metric tùy chọn.
 * @param[in] target Identity kết nối do reactor cấp, không lấy từ client.
 * @param[in] root Envelope borrowed còn sống trong callback.
 * @param[in] stage Mốc nội bộ: nhận frame, nhận kết quả Node hoặc enqueue TCP.
 * @param[in] queue_peak_bytes Số đo test; không dùng để suy client đã nhận.
 * @param[in] username Tên tài khoản mượn trong callback; rỗng khi chưa xác thực.
 */
static void observe_net(void *context, ReactorTarget target, const cJSON *root,
                        const char *stage, size_t queue_peak_bytes, const char *username) {
    Launcher *l = context;
    observe_load(context, target, root, stage, queue_peak_bytes);
    const char *kind = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(root, "kind"));
    if (!kind || (strcmp(kind, "request") != 0 && strcmp(kind, "response") != 0)) {
        return;
    }
    LogEvent event;
    if (strcmp(stage, "net_frame") == 0) {
        event = LOG_REQUEST_RECEIVED;
    } else if (strcmp(stage, "bp_response") == 0) {
        event = LOG_REQUEST_FINISHED;
    } else if (strcmp(stage, "tcp_enqueue") == 0) {
        event = LOG_RESPONSE_QUEUED;
    } else {
        return;
    }
    char connection[21];
    snprintf(connection, sizeof connection, "%" PRIu64, target.connection_id);
    const char *type = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(root, "type"));
    const cJSON *ok = cJSON_GetObjectItemCaseSensitive(root, "ok");
    const cJSON *error = cJSON_GetObjectItemCaseSensitive(root, "error");
    LogRecord record = {.severity = LOG_INFO, .event = event,
        .connection_id = connection, .generation = target.generation,
        .request_id = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(root, "request_id")),
        .operation_id = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(root, "operation_id")),
        .has_ok = cJSON_IsBool(ok), .ok = cJSON_IsTrue(ok),
        .error_code = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(error, "code"))};
    if (*username) {
        record.username = username;
    }
    record.type = "unknown";
    if (type && json_known_type(type, VALID_NET)) {
        record.type = type;
    }
    if (record.has_ok && !record.ok) {
        record.severity = LOG_WARN;
        if (record.error_code && strcmp(record.error_code, "INTERNAL_ERROR") == 0) {
            record.severity = LOG_ERROR;
        }
    }
    log_emit(l->log, &record);
}

/**
 * @brief Ghi vòng đời TCP, không ghi địa chỉ IP hoặc dữ liệu người dùng.
 * @param[in,out] l Launcher sở hữu writer.
 * @param[in] target Identity của kết nối được mở/đóng.
 * @param[in] event Literal transport_opened/transport_closed.
 */
static void log_transport(Launcher *l, ReactorTarget target, LogEvent event) {
    char connection[21];
    snprintf(connection, sizeof connection, "%" PRIu64, target.connection_id);
    LogRecord record = {.severity = LOG_INFO, .event = event,
        .connection_id = connection, .generation = target.generation};
    log_emit(l->log, &record);
}

/** @brief TX gọi sau byte cuối của BP request; không thay ownership frame hoặc credit. */
static void observe_bp_sent(void *context, const TxFrame *frame) {
    cJSON *root = cJSON_ParseWithLength((const char *)frame->data + 4, frame->len - 4);
    if (root) {
        const char *kind = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(root, "kind"));
        if (kind && strcmp(kind, "request") == 0) {
            const char *connection = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(root, "connection_id"));
            const cJSON *generation = cJSON_GetObjectItemCaseSensitive(root, "generation");
            if (connection && generation) {
                ReactorTarget target = {strtoumax(connection, NULL, 10), (uint32_t)generation->valueint};
                observe_load(context, target, cJSON_GetObjectItemCaseSensitive(root, "payload"), "bp_sent", 0);
            }
        }
        cJSON_Delete(root);
    }
}

/** @brief Đóng descriptor thuộc launcher và bỏ nó khỏi các lượt poll sau.
 * @param[in,out] fd Descriptor sở hữu, -1 nếu đã đóng.
 */
static void close_fd(int *fd) {
    if (*fd >= 0) {
        close(*fd);
        *fd = -1;
    }
}

/** @brief Đặt nonblocking cho đúng đầu pipe parent, không thay stdio child.
 * @param[in] fd Đầu pipe thuộc parent.
 * @return true nếu đọc/ghi không chặn vòng reactor.
 */
static bool nonblocking(int fd) {
    int flags = fcntl(fd, F_GETFL);
    return flags >= 0 && fcntl(fd, F_SETFL, flags | O_NONBLOCK) == 0;
}

/** @brief Tạo pipe với các nguồn fd >=4, CLOEXEC, tránh đè nguồn khi dup2 vào 0..3.
 * @param[out] ends Hai descriptor thuộc caller; đóng cả hai khi không dùng.
 * @return false đã dọn những đầu vừa tạo.
 */
static bool private_pipe(int ends[2]) {
    int raw[2];
    ends[0] = -1;
    ends[1] = -1;
    if (pipe(raw) != 0) {
        return false;
    }
    ends[0] = fcntl(raw[0], F_DUPFD_CLOEXEC, 4);
    ends[1] = fcntl(raw[1], F_DUPFD_CLOEXEC, 4);
    close(raw[0]);
    close(raw[1]);
    if (ends[0] < 0 || ends[1] < 0) {
        close_fd(&ends[0]);
        close_fd(&ends[1]);
        return false;
    }
    return true;
}

/** @brief Resolve thư mục bằng realpath, giữ tên file cuối (kể cả symlink config).
 * @param[in] path Đường file CLI hoặc config, thư mục cha phải tồn tại.
 * @param[out] out Absolute path; chỉ dùng khi trả true.
 * @return false nếu path rỗng/quá dài hoặc không resolve được thư mục.
 */
static bool file_location(const char *path, char out[CONFIG_PATH_BYTES + 1]) {
    if (!*path || strlen(path) > CONFIG_PATH_BYTES) {
        return false;
    }
    char parent[CONFIG_PATH_BYTES + 1], directory[CONFIG_PATH_BYTES + 1];
    strcpy(parent, path);
    char *separator = strrchr(parent, '/');
    const char *name = path;
    if (separator) {
        name = path + (separator - parent) + 1;
        separator[1] = '\0';
    } else {
        strcpy(parent, ".");
    }
    if (!*name || !realpath(parent, directory)) {
        return false;
    }
    const char *join = "/";
    if (strcmp(directory, "/") == 0) {
        join = "";
    }
    int length = snprintf(out, CONFIG_PATH_BYTES + 1, "%s%s%s", directory, join, name);
    return length > 0 && length <= CONFIG_PATH_BYTES;
}

/** @brief Canonical dataset làm tên khóa chung; không dựa vào file .lock có tồn tại.
 * @param[in] database Đường DB đã resolve từ config. Parent directory phải tồn tại.
 * @param[in] minimum_fd Mốc dưới để descriptor chưa đụng fd đích của child.
 * @return Descriptor khóa CLOEXEC; caller chỉ close, không LOCK_UN.
 * @note Không nhận hardlink DB vì SQLite/WAL qua tên khác không phải hai dataset độc lập.
 */
static int lock_database(const char *database, int minimum_fd) {
    char canonical[CONFIG_PATH_BYTES + 1], lock_path[CONFIG_PATH_BYTES + 6];
    struct stat info;
    if (stat(database, &info) == 0) {
        if (!S_ISREG(info.st_mode) || info.st_nlink != 1 || !realpath(database, canonical)) {
            return -1;
        }
    } else {
        if (errno != ENOENT) {
            return -1;
        }
        /* Symlink trỏ tới DB chưa tồn tại chưa có canonical target ổn định. */
        if (lstat(database, &info) == 0) {
            return -1;
        }
        if (!file_location(database, canonical)) {
            return -1;
        }
    }
    snprintf(lock_path, sizeof lock_path, "%s.lock", canonical);
    int opened = open(lock_path, O_RDWR | O_CREAT | O_CLOEXEC | O_NOFOLLOW, 0600);
    if (opened < 0) {
        return -1;
    }
    int fd = fcntl(opened, F_DUPFD_CLOEXEC, minimum_fd);
    close(opened);
    if (fd >= 0 && (fstat(fd, &info) != 0 || !S_ISREG(info.st_mode) || info.st_nlink != 1 ||
                    flock(fd, LOCK_EX | LOCK_NB) != 0)) {
        close(fd);
        fd = -1;
    }
    return fd;
}

/** @brief Chạy lệnh Node offline bằng cùng config và khóa dữ liệu như server.
 * @param[in] config_path File config do operator chọn.
 * @param[in] command Lệnh offline đã kiểm trong main.
 * @param[in] operand Bộ seed hoặc đường archive, NULL khi tạo admin.
 * @return EXIT_FAILURE khi không lấy được khóa hoặc không exec được Node.
 * @note Node giữ fd3 cho dataset config và fd4 cho archive đến sau khi hoàn tất.
 */
int launcher_offline(const char *config_path, char *command, char *operand) {
    ServerConfig config;
    char absolute[CONFIG_PATH_BYTES + 1];
    ConfigError error = {0};
    if (!file_location(config_path, absolute) || !config_server_load(absolute, &config, &error)) {
        fprintf(stderr, "Offline error: server config\n");
        return EXIT_FAILURE;
    }
    int fd = lock_database(config.database_path, 4);
    if (fd < 0) {
        fprintf(stderr, "Offline error: database lock\n");
        return EXIT_FAILURE;
    }
    if (dup2(fd, 3) < 0) {
        close(fd);
        fprintf(stderr, "Offline error: database lock descriptor\n");
        return EXIT_FAILURE;
    }
    close(fd);
    bool archive = strcmp(command, "--backup") == 0 || strcmp(command, "--restore") == 0;
    if (archive) {
        int archive_fd = lock_database(operand, 5);
        if (archive_fd < 0 || dup2(archive_fd, 4) < 0) {
            if (archive_fd >= 0) {
                close(archive_fd);
            }
            close(3);
            fprintf(stderr, "Offline error: archive lock\n");
            return EXIT_FAILURE;
        }
        close(archive_fd);
    }
    char *argv[] = {config.node_executable, config.business_entry_path,
                    command, "--config", absolute, NULL, NULL};
    if (operand != NULL) {
        argv[3] = operand;
        argv[4] = "--config";
        argv[5] = absolute;
    }
    execvp(argv[0], argv);
    close(3);
    if (archive) {
        close(4);
    }
    fprintf(stderr, "Offline error: business entry\n");
    return EXIT_FAILURE;
}

/** @brief Spawn Node bằng argv, nối ba pipe và fd3; không chạy shell hoặc code sau fork.
 * @param[in,out] l Launcher giữ lock trước spawn, nhận các đầu pipe parent và pid.
 * @return true nếu spawn thành công; lỗi dọn pipe, caller vẫn sở hữu lock.
 */
static bool spawn_business(Launcher *l) {
    int pipes[3][2] = {{-1, -1}, {-1, -1}, {-1, -1}};
    posix_spawn_file_actions_t actions;
    bool initialized = false, ok = false;
    for (size_t i = 0; i < 3; i++) {
        if (!private_pipe(pipes[i])) {
            goto cleanup;
        }
    }
    if (!nonblocking(pipes[0][1]) || !nonblocking(pipes[1][0]) || !nonblocking(pipes[2][0]) ||
        posix_spawn_file_actions_init(&actions) != 0) {
        goto cleanup;
    }
    initialized = true;
    if (posix_spawn_file_actions_adddup2(&actions, pipes[0][0], STDIN_FILENO) != 0 ||
        posix_spawn_file_actions_adddup2(&actions, pipes[1][1], STDOUT_FILENO) != 0 ||
        posix_spawn_file_actions_adddup2(&actions, pipes[2][1], STDERR_FILENO) != 0 ||
        posix_spawn_file_actions_adddup2(&actions, l->lock_fd, 3) != 0 ||
        posix_spawn_file_actions_addclose(&actions, l->lock_fd) != 0) {
        goto cleanup;
    }
    for (size_t i = 0; i < 3; i++) {
        for (size_t j = 0; j < 2; j++) {
            if (posix_spawn_file_actions_addclose(&actions, pipes[i][j]) != 0) {
                goto cleanup;
            }
        }
    }
    char *argv[] = {l->config.node_executable, l->config.business_entry_path,
                    "--serve", "--config", l->config_path, NULL};
    int error = posix_spawnp(&l->child, argv[0], &actions, NULL, argv, environ);
    if (error != 0) {
        l->child = 0;
        goto cleanup;
    }
    l->input_fd = pipes[0][1];
    l->output_fd = pipes[1][0];
    l->error_fd = pipes[2][0];
    pipes[0][1] = pipes[1][0] = pipes[2][0] = -1;
    ok = true;
cleanup:
    if (initialized) {
        posix_spawn_file_actions_destroy(&actions);
    }
    for (size_t i = 0; i < 3; i++) {
        close_fd(&pipes[i][0]);
        close_fd(&pipes[i][1]);
    }
    return ok;
}

/** @brief Tạo envelope C→Node, có thể gắn target, caller sở hữu tree.
 * @param[in] kind Kind nội bộ, không nhận từ TCP.
 * @param[in] target NULL với lifecycle chung, hoặc identity reactor đã cấp.
 * @return Object thuộc caller, NULL nếu không đủ bộ nhớ.
 */
static cJSON *message(const char *kind, const ReactorTarget *target) {
    cJSON *root = cJSON_CreateObject();
    if (!root || !cJSON_AddNumberToObject(root, "bridge_v", 1) || !cJSON_AddStringToObject(root, "kind", kind)) {
        cJSON_Delete(root);
        return NULL;
    }
    if (target) {
        char id[21];
        snprintf(id, sizeof id, "%" PRIu64, target->connection_id);
        if (!cJSON_AddStringToObject(root, "connection_id", id) ||
            !cJSON_AddNumberToObject(root, "generation", target->generation)) {
            cJSON_Delete(root);
            return NULL;
        }
    }
    return root;
}

/** @brief Encode BP bằng TX hiện có; tree vẫn thuộc caller, frame mới thuộc caller.
 * @param[in] root Envelope đã dựng từ các trường nội bộ.
 * @param[out] frame Frame rỗng nhận header + JSON.
 * @return true nếu schema/size hợp lệ và cấp phát thành công.
 */
static bool encode(const cJSON *root, TxFrame *frame) {
    if (!root || validate_envelope(root, VALID_BP).status != VALID_OK) {
        return false;
    }
    char *json = cJSON_PrintUnformatted(root);
    if (!json) {
        return false;
    }
    bool ok = tx_encode(frame, TX_BP, json, strlen(json)) == TX_ENCODED;
    cJSON_free(json);
    return ok;
}

/** @brief Enqueue control có hard cap, giữ FIFO chung với request, không cấp credit thường.
 * @param[in,out] l Launcher sở hữu TX; đầy control là lỗi terminal.
 * @param[in] root Tree borrowed; hàm không delete.
 * @return true khi TX đã nhận buffer.
 */
static bool enqueue_control(Launcher *l, const cJSON *root) {
    TxFrame frame = {0};
    bool ok = encode(root, &frame);
    if (ok) {
        bool empty = !tx_pending(&l->tx);
        ok = tx_enqueue(&l->tx, &frame, TX_CONTROL) == TX_ACCEPTED;
        if (ok && empty) {
            l->write_progress = monotonic_ms();
        }
    }
    tx_frame_free(&frame);
    if (!ok) {
        l->failed = true;
    }
    return ok;
}

/** @brief Giữ event credit trước khi enqueue; rollback đúng grant nếu queue từ chối.
 * @param[in,out] l Launcher giữ router và FIFO cùng luồng.
 * @param[in] frames Số slot cấp thêm.
 * @param[in] bytes Số byte cấp thêm, gồm header.
 * @return true nếu grant và control đã được nhận.
 */
static bool grant_events(Launcher *l, size_t frames, size_t bytes) {
    if (!bp_router_grant_events(l->router, frames, bytes)) {
        return false;
    }
    cJSON *root = message("event_credit", NULL);
    bool ok = root && cJSON_AddNumberToObject(root, "frames", (double)frames) &&
              cJSON_AddNumberToObject(root, "bytes", (double)bytes) && enqueue_control(l, root);
    cJSON_Delete(root);
    if (!ok) {
        bp_router_cancel_grant(l->router, frames, bytes);
        l->failed = true;
    }
    return ok;
}

/** @brief Hook accept: opened phải vào FIFO trước mọi request của target này.
 * @param[in,out] context Launcher mượn từ reactor.
 * @param[in] target Identity do reactor cấp.
 * @param[in] peer_ip IP số từ accept, borrowed trong callback.
 * @return true khi opened đã được copy vào queue.
 */
static bool peer_opened(void *context, ReactorTarget target, const char *peer_ip) {
    Launcher *l = context;
    cJSON *root = message("opened", &target);
    bool ok = root && cJSON_AddStringToObject(root, "peer_ip", peer_ip) && enqueue_control(l, root);
    cJSON_Delete(root);
    if (!ok) {
        l->failed = true;
    }
    if (ok) {
        log_transport(l, target, LOG_TRANSPORT_OPENED);
    }
    return ok;
}

/** @brief Hook request: encode → reserve → enqueue; không trả vé khi frame chỉ gửi dở.
 * @param[in,out] context Launcher sở hữu TX và router, không gọi lại reactor trong hook.
 * @param[in] target Identity đã thông báo opened.
 * @param[in] request NET borrowed tới khi callback trả về.
 * @return ACCEPTED chỉ khi giữ cả buffer và response reservation; BUSY không giữ chúng.
 */
static ReactorAdmission peer_request(void *context, ReactorTarget target, const cJSON *request) {
    Launcher *l = context;
    cJSON *root = message("request", &target);
    TxFrame frame = {0};
    bool reserved = false, accepted = false;
    if (!l->failed && root && cJSON_AddItemReferenceToObject(root, "payload", (cJSON *)request) && encode(root, &frame)) {
        reserved = bp_router_reserve(l->router, target, request, frame.len);
        if (reserved) {
            bool empty = !tx_pending(&l->tx);
            accepted = tx_enqueue(&l->tx, &frame, TX_NORMAL) == TX_ACCEPTED;
            if (accepted && empty) {
                l->write_progress = monotonic_ms();
            }
        }
    }
    if (reserved && !accepted) {
        bp_router_cancel_unsent(l->router, target,
            cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(request, "request_id")));
    }
    cJSON_Delete(root);
    tx_frame_free(&frame);
    if (accepted) {
        observe_load(l, target, request, "bp_enqueue", 0);
        return REACTOR_ACCEPTED;
    }
    return REACTOR_BUSY;
}

/** @brief Hook close xóa mirror; vé request vẫn giữ tới response hoặc cleanup toàn BP.
 * @param[in,out] context Launcher mượn cùng luồng reactor.
 * @param[in] target Identity vừa đóng.
 * @param[in] reason Chuỗi ngắn đã được reactor chọn, chỉ mượn trong callback.
 */
static void peer_closed(void *context, ReactorTarget target, const char *reason) {
    Launcher *l = context;
    log_transport(l, target, LOG_TRANSPORT_CLOSED);
    if (l->router) {
        bp_router_peer_closed(l->router, target);
    }
    /* Không phát thêm command sau shutdown; Node đang tự dọn toàn context. */
    if (l->stopping || l->failed || l->cleaning) {
        return;
    }
    cJSON *root = message("closed", &target);
    if (!root || !cJSON_AddStringToObject(root, "reason", reason) || !enqueue_control(l, root)) {
        l->failed = true;
    }
    cJSON_Delete(root);
}

/** @brief Nhận ready trước listen, sau đó chỉ route output Node→C hợp lệ.
 * @param[in,out] l Launcher giữ state phase và router.
 * @param[in] frame Payload BP do RX bàn giao, borrowed trong hàm.
 * @return false với frame sai chiều/phase/schema; caller dừng instance.
 */
static bool receive_frame(Launcher *l, const RxFrame *frame) {
    if (l->stopped) {
        return false;
    }
    if (!l->ready) {
        if (tx_pending(&l->tx)) {
            return false;
        }
        cJSON *root = NULL;
        bool ok = json_decode_channel(frame->data, frame->len, VALID_BP, &root) == VALID_OK;
        if (ok) {
            const char *kind = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(root, "kind"));
            ok = validate_envelope(root, VALID_BP).status == VALID_OK && kind && strcmp(kind, "ready") == 0;
        }
        if (ok) {
            strcpy(l->instance, cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(root, "server_instance_id")));
            ReactorHooks hooks = {.context = l, .opened = peer_opened, .request = peer_request, .closed = peer_closed};
            hooks.observe = observe_net;
            l->reactor = reactor_create(&l->config, l->instance, hooks);
            if (l->reactor) {
                l->router = bp_router_create(l->reactor);
            }
            ok = l->router != NULL;
            l->ready = ok;
        }
        cJSON_Delete(root);
        return ok;
    }
    BpRouteResult routed = bp_router_route(l->router, frame->data, frame->len);
    if (routed.status == BP_INVALID) {
        return false;
    }
    if (routed.status == BP_STOPPED) {
        if (!l->stopping || tx_pending(&l->tx)) {
            return false;
        }
        l->stopped = true;
    }
    if (routed.event_bytes && !l->stopping) {
        return grant_events(l, 1, routed.event_bytes);
    }
    return true;
}

/** @brief Đọc BP với budget, giữ input dư khi hết 16 frame; RX giữ frame đang dở.
 * @param[in,out] l Launcher sở hữu staging/RX, giải phóng từng frame sau route.
 * @return true nếu còn hợp lệ; EOF chỉ bình thường sau stopped ở phase shutdown.
 */
static bool read_output(Launcher *l) {
    size_t bytes = 0, frames = 0;
    while (bytes < IO_BYTES && frames < FRAME_BUDGET) {
        if (l->input_used == l->input_length) {
            l->input_used = l->input_length = 0;
            size_t wanted = sizeof l->input;
            if (wanted > IO_BYTES - bytes) {
                wanted = IO_BYTES - bytes;
            }
            ssize_t n = read(l->output_fd, l->input, wanted);
            if (n < 0) {
                if (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR) {
                    return true;
                }
                return false;
            }
            if (n == 0) {
                l->output_eof = true;
                close_fd(&l->output_fd);
                return rx_finish(&l->rx) == RX_CLEAN_EOF && l->stopped;
            }
            bytes += (size_t)n;
            l->input_length = (size_t)n;
        }
        if (!l->frame_started) {
            l->frame_started = monotonic_ms();
        }
        RxFrame frame = {0};
        RxResult result = rx_feed(&l->rx, l->input + l->input_used,
                                 l->input_length - l->input_used, &frame, 1);
        l->input_used += result.consumed;
        if (result.frame_count) {
            bool ok = receive_frame(l, &frame);
            rx_frame_free(&frame);
            frames++;
            l->frame_started = 0;
            if (!ok) {
                return false;
            }
        }
        if (result.status == RX_LENGTH_ERROR || result.status == RX_NO_MEMORY) {
            return false;
        }
    }
    /* Byte kế tiếp đã ở staging: hết budget không được làm mất mốc timeout. */
    if (l->input_used < l->input_length && !l->frame_started) {
        l->frame_started = monotonic_ms();
    }
    return true;
}

/** @brief Thu trạng thái child không chặn; không nhầm stopped với child đã thoát.
 * @param[in,out] l Launcher là bên duy nhất waitpid child.
 * @return false nếu waitpid lỗi; reaped/status chỉ đổi khi đã thu child.
 */
static bool reap_child(Launcher *l) {
    if (l->reaped || l->child <= 0) {
        return true;
    }
    pid_t result = waitpid(l->child, &l->child_status, WNOHANG);
    if (result == l->child) {
        l->reaped = true;
    }
    return result >= 0 || errno == EINTR;
}

/** @brief Một lượt poll chung TCP và ba pipe; stderr không làm mới timeout BP.
 * @param[in,out] l Launcher sở hữu descriptors, TX/RX và reactor.
 * @return false khi pipe/child/timeout BP lỗi terminal.
 */
static bool io_step(Launcher *l) {
    struct pollfd fds[3] = {{.fd = l->input_fd}, {.fd = l->output_fd, .events = POLLIN},
                          {.fd = l->error_fd, .events = POLLIN}};
    if (tx_pending(&l->tx)) {
        fds[0].events = POLLOUT;
    }
    int wait = POLL_MS;
    if (l->input_used < l->input_length) {
        wait = 0;
    }
    int result;
    if (l->reactor && l->ready) {
        result = reactor_step(l->reactor, fds, 3, wait);
    } else {
        result = poll(fds, 3, wait);
    }
    if (result < 0 && errno != EINTR) {
        return false;
    }
    uint64_t now = monotonic_ms();
    if (l->load_run_id && now - l->last_metric_ms >= 1000) {
        l->last_metric_ms = now;
        LogStats stats = log_writer_stats(l->log);
        LogRecord metric = {.severity = LOG_INFO, .event = LOG_LOAD_METRIC,
            .run_id = l->load_run_id, .stage = "log_dropped", .mono_us = now * 1000,
            .value = stats.dropped_log};
        log_emit(l->log, &metric);
    }
    if ((tx_pending(&l->tx) && now - l->write_progress >= BP_STALL_MS) ||
        (l->frame_started && now - l->frame_started >= l->config.rx_frame_timeout_ms)) {
        return false;
    }
    if (fds[2].revents & (POLLIN | POLLHUP | POLLERR)) {
        log_stderr_drain(&l->stderr_reader, l->error_fd, l->log);
        if (l->stderr_reader.eof) {
            close_fd(&l->error_fd);
        }
    }
    if (fds[0].revents & POLLOUT) {
        TxDrainResult sent = tx_drain(&l->tx, l->input_fd, IO_BYTES);
        if (sent.sent) {
            l->write_progress = monotonic_ms();
        }
        if (sent.status == TX_PEER_ERROR) {
            return false;
        }
    }
    if ((fds[1].revents & (POLLIN | POLLHUP | POLLERR)) || l->input_used < l->input_length) {
        if (!read_output(l)) {
            return false;
        }
    }
    if (fds[0].revents & POLLNVAL) {
        return false;
    }
    if (fds[0].revents & (POLLERR | POLLHUP)) {
        /* Child có thể đóng stdin trước khi C đọc hết stdout/stopped.
         * Chỉ tiếp tục drain nếu shutdown đã gửi hết, không bỏ command pending. */
        if (!l->stopping || tx_pending(&l->tx)) {
            return false;
        }
        close_fd(&l->input_fd);
    }
    if (!reap_child(l)) {
        return false;
    }
    if (l->reaped && l->output_eof && (!l->stopped || !WIFEXITED(l->child_status) || WEXITSTATUS(l->child_status) != 0)) {
        return false;
    }
    return !l->failed;
}

/** @brief Đợi child trong giới hạn, vẫn drain stderr để child không kẹt vì pipe log.
 * @param[in,out] l Launcher giữ lock tới khi reap hoặc tới khi tiến trình C thoát lỗi.
 * @param[in] milliseconds Thời hạn tối đa của phase terminate/kill.
 */
static void wait_terminated(Launcher *l, unsigned milliseconds) {
    uint64_t until = monotonic_ms() + milliseconds;
    while (!l->reaped && monotonic_ms() < until) {
        reap_child(l);
        if (l->reaped) {
            break;
        }
        struct pollfd fd = {.fd = l->error_fd, .events = POLLIN};
        poll(&fd, 1, POLL_MS);
        if (fd.revents & (POLLIN | POLLHUP | POLLERR)) {
            log_stderr_drain(&l->stderr_reader, l->error_fd, l->log);
            if (l->stderr_reader.eof) {
                close_fd(&l->error_fd);
            }
        }
    }
}

/** @brief Dọn theo ownership: ngừng TCP → đóng pipe → TERM/KILL/reap → close khóa.
 * @param[in,out] l Launcher giữ mọi tài nguyên đã tạo, kể cả startup dở.
 * @note Không LOCK_UN/unlink. Nếu kernel chưa cho child thoát, fd3 vẫn giữ khóa;
 *       trả lỗi thay vì báo dừng sạch. Logger join có giới hạn filesystem riêng ở SCRUM-37.
 */
static void cleanup(Launcher *l) {
    l->cleaning = true;
    if (l->reactor) {
        reactor_free(l->reactor);
    }
    bp_router_free(l->router);
    close_fd(&l->input_fd);
    close_fd(&l->output_fd);
    if (l->child > 0 && !l->reaped) {
        kill(l->child, SIGTERM);
        wait_terminated(l, TERMINATE_MS);
        if (!l->reaped) {
            kill(l->child, SIGKILL);
            wait_terminated(l, KILL_REAP_MS);
        }
    }
    close_fd(&l->error_fd);
    close_fd(&l->lock_fd);
    tx_clear(&l->tx);
    rx_clear(&l->rx);
    if (l->log) {
        LogRecord record = {.severity = LOG_ERROR, .event = LOG_PROCESS_STOPPED};
        if (!l->failed && l->stopped && l->reaped) {
            record.severity = LOG_INFO;
        }
        log_emit(l->log, &record);
        log_writer_close(l->log, NULL);
    }
}

/** @brief Chỉ coi shutdown hoàn tất sau child exit và drain cả stdout/stderr/TCP.
 * @param[in] l Launcher đang stopping, reactor còn sống.
 * @return true khi không còn output phải chuyển hoặc log pipe phải đọc.
 */
static bool shutdown_complete(const Launcher *l) {
    return l->stopped && l->reaped && WIFEXITED(l->child_status) && WEXITSTATUS(l->child_status) == 0 &&
           l->output_eof && l->error_fd < 0 && !tx_pending(&l->tx) && !reactor_tx_pending(l->reactor);
}

/** @brief Khởi động và phục vụ một instance; lifecycle lỗi không tự restart/replay mutation.
 * @param[in] config_path File config do CLI chọn, không nhận từ request mạng.
 * @return EXIT_SUCCESS chỉ khi shutdown hợp lệ, DB stopped và child exit 0 đã reap.
 */
int launcher_run(const char *config_path) {
    /* Bước 1: Đọc cấu hình, giữ khóa DB và chuẩn bị kênh BP trước khi chạy Node. */
    Launcher l = {.lock_fd = -1, .input_fd = -1, .output_fd = -1, .error_fd = -1};
    l.tx = tx_queue_init(BP_FRAMES, BP_BYTES, CONTROL_BYTES);
    l.tx.max_control_frames = CONTROL_FRAMES;
    l.tx.max_control_bytes = CONTROL_BYTES;
    l.rx = rx_init(RX_BP);
    ConfigError error = {0};
    /* Chọn một absolute config file cho cả C/Node trước khi resolve các path bên trong. */
    if (!file_location(config_path, l.config_path) || !config_server_load(l.config_path, &l.config, &error)) {
        const char *category = "read";
        if (error.category) {
            category = error.category;
        }
        fprintf(stderr, "Config error: %s %s\n", category, error.field);
        return EXIT_FAILURE;
    }
    cJSON *init = message("init", NULL);
    TxFrame init_frame = {0};
    bool valid_init = init && cJSON_AddStringToObject(init, "server_config_path", l.config_path) &&
                      encode(init, &init_frame) && init_frame.len <= INIT_BYTES + 4;
    cJSON_Delete(init);
    struct stat entry;
    bool executable_ok = strcmp(l.config.node_executable, "node") == 0 || access(l.config.node_executable, X_OK) == 0;
    if (!valid_init || !executable_ok || stat(l.config.business_entry_path, &entry) != 0 ||
        !S_ISREG(entry.st_mode) || access(l.config.business_entry_path, R_OK) != 0 || tx_ignore_sigpipe() != 0) {
        tx_frame_free(&init_frame);
        fprintf(stderr, "Startup error: init or business entry\n");
        return EXIT_FAILURE;
    }
    l.lock_fd = lock_database(l.config.database_path, 4);
    if (l.lock_fd < 0) {
        tx_frame_free(&init_frame);
        fprintf(stderr, "Startup error: database lock\n");
        return EXIT_FAILURE;
    }
    struct stat directory;
    bool log_directory_ok = mkdir(l.config.log_directory, 0700) == 0 ||
        (errno == EEXIST && stat(l.config.log_directory, &directory) == 0 && S_ISDIR(directory.st_mode));
    if (!log_directory_ok) {
        tx_frame_free(&init_frame);
        close_fd(&l.lock_fd);
        fprintf(stderr, "Startup error: database lock or log directory\n");
        return EXIT_FAILURE;
    }
    l.log = log_writer_create(l.config.log_directory);
    const char *run_id = getenv("EXAM_LOAD_RUN_ID");
    const char *run_text = "";
    if (run_id && strnlen(run_id, 33) == 32) {
        run_text = run_id;
    }
    cJSON *run = cJSON_CreateString(run_text);
    if (json_hex_id(run)) {
        l.load_run_id = run_id;
        l.tx.sent_frame = observe_bp_sent;
        l.tx.sent_context = &l;
    }
    cJSON_Delete(run);
    struct sigaction action = {.sa_handler = request_stop}, old_int, old_term;
    sigemptyset(&action.sa_mask);
    stop_requested = 0;
    bool int_set = sigaction(SIGINT, &action, &old_int) == 0;
    bool term_set = sigaction(SIGTERM, &action, &old_term) == 0;
    if (!l.log || !int_set || !term_set || !spawn_business(&l) ||
        tx_enqueue(&l.tx, &init_frame, TX_CONTROL) != TX_ACCEPTED) {
        l.failed = true;
    }
    tx_frame_free(&init_frame);
    /* Bước 2: Chờ BP ready. Chưa listen để client không gửi lệnh khi DB chưa sẵn sàng. */
    uint64_t startup_until = monotonic_ms() + l.config.business_startup_timeout_ms;
    l.write_progress = monotonic_ms();
    while (!l.failed && !l.ready && !stop_requested && monotonic_ms() < startup_until) {
        if (!io_step(&l)) {
            l.failed = true;
        }
    }
    /* poll có thể trả ready sau hạn ở lượt cuối; không cho mở cổng trong ca đó. */
    if (monotonic_ms() >= startup_until) {
        l.failed = true;
    }
    if (!l.ready || l.failed || stop_requested || !grant_events(&l, 16, 16 * 69636) || !reactor_listen(l.reactor)) {
        l.failed = true;
    }
    if (!l.failed) {
        LogRecord started = {.severity = LOG_INFO, .event = LOG_PROCESS_STARTED};
        log_emit(l.log, &started);
    }
    /* Bước 3: Phục vụ bình thường sau khi cấp credit ban đầu và mở cổng TCP. */
    while (!l.failed && !stop_requested) {
        if (!io_step(&l)) {
            l.failed = true;
        }
    }
    if (!l.failed) {
        /* Bước 4: Ngừng nhận lệnh mới, cho Node và các hàng gửi cơ hội kết thúc. */
        l.stopping = true;
        reactor_quiesce(l.reactor);
        cJSON *shutdown = message("shutdown", NULL);
        enqueue_control(&l, shutdown);
        cJSON_Delete(shutdown);
        uint64_t until = monotonic_ms() + l.config.business_shutdown_timeout_ms;
        while (!l.failed && monotonic_ms() < until) {
            if (!io_step(&l)) {
                l.failed = true;
                break;
            }
            if (shutdown_complete(&l)) {
                break;
            }
        }
        if (!shutdown_complete(&l)) {
            l.failed = true;
        }
    }
    cleanup(&l);
    if (int_set) {
        sigaction(SIGINT, &old_int, NULL);
    }
    if (term_set) {
        sigaction(SIGTERM, &old_term, NULL);
    }
    if (l.failed) {
        fprintf(stderr, "Server stopped abnormally; unacknowledged operations remain unknown.\n");
        return EXIT_FAILURE;
    }
    return EXIT_SUCCESS;
}
