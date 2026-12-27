/** @file log.c
 * @brief Ghi log JSONL có giới hạn; worker ghi file tách khỏi vòng poll của transport.
 */

#include "log.h"
#include "exam/validation.h"

#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#define LOG_SLOTS (LOG_QUEUE_BYTES / LOG_LINE_BYTES)

#ifdef EXAM_LOG_TESTING
static ssize_t (*test_read)(int, void *, size_t) = read;
#endif

typedef struct { char bytes[LOG_LINE_BYTES]; size_t length; } LogLine;
struct LogWriter {
    pthread_t thread;
    pthread_mutex_t mutex;
    pthread_cond_t wake;
    LogLine lines[LOG_SLOTS];
    size_t head, count, held_bytes;
    bool stopping;
#ifdef EXAM_LOG_TESTING
    bool paused, pause_ready;
#endif
    char *paths[LOG_FILE_COUNT];
    _Atomic uint64_t written, dropped, sink_errors;
    _Atomic bool failed;
};

static const char *const severities[] = {"INFO", "WARN", "ERROR"};
static const char *const events[] = {
    "transport_opened", "transport_closed", "request_finished", "queue_pressure",
    "business_error", "process_started", "process_stopped", "load_metric", "request_received", "response_queued"
};

/** @brief Kiểm enum cố định; không nhận message hoặc tên sự kiện từ payload. */
static bool one_of(const cJSON *value, const char *const *choices, size_t count) {
    if (!cJSON_IsString(value)) {
        return false;
    }
    for (size_t i = 0; i < count; i++) {
        if (strcmp(value->valuestring, choices[i]) == 0) {
            return true;
        }
    }
    return false;
}

/** @brief Kiểm timestamp ISO UTC chỉ chứa số và dấu cố định; không nhận chuỗi tự do. */
static bool timestamp(const cJSON *value) {
    if (!cJSON_IsString(value) || strlen(value->valuestring) != 24) {
        return false;
    }
    const char *s = value->valuestring;
    for (size_t i = 0; i < 24; i++) {
        char expected = 0;
        switch (i) {
            case 4: case 7: expected = '-'; break;
            case 10: expected = 'T'; break;
            case 13: case 16: expected = ':'; break;
            case 19: expected = '.'; break;
            case 23: expected = 'Z'; break;
            default: break;
        }
        if (expected) {
            if (s[i] != expected) {
                return false;
            }
        } else if (s[i] < '0' || s[i] > '9') {
            return false;
        }
    }
    return true;
}

/** @brief Whitelist chung cho log C/Node, dùng lại helper ID/number của SCRUM-35. */
static bool safe_record(const cJSON *root, const char *source) {
    static const char *const required[] = {"timestamp", "severity", "source", "event"};
    static const char *const optional[] = {"connection_id", "generation", "request_id", "operation_id", "queue_bytes",
        "run_id", "stage", "mono_us", "value", "type", "ok", "error_code", "username"};
    ValidationError error;
    if (!json_exact_keys(root, required, 4, optional, sizeof optional / sizeof *optional, &error) ||
        !timestamp(cJSON_GetObjectItemCaseSensitive(root, "timestamp")) ||
        !one_of(cJSON_GetObjectItemCaseSensitive(root, "severity"), severities, 3) ||
        !one_of(cJSON_GetObjectItemCaseSensitive(root, "event"), events, sizeof events / sizeof *events)) {
        return false;
    }
    const cJSON *origin = cJSON_GetObjectItemCaseSensitive(root, "source");
    if (!cJSON_IsString(origin) || strcmp(origin->valuestring, source) != 0) {
        return false;
    }
    const cJSON *connection = cJSON_GetObjectItemCaseSensitive(root, "connection_id");
    const cJSON *generation = cJSON_GetObjectItemCaseSensitive(root, "generation");
    if ((connection == NULL) != (generation == NULL)) {
        return false;
    }
    if (connection && (!json_id(connection, false) || !json_integer(generation, 1, UINT32_MAX))) {
        return false;
    }
    const cJSON *username = cJSON_GetObjectItemCaseSensitive(root, "username");
    if (username && (strcmp(source, "C") != 0 || !connection || !json_text(username, 3, 32) ||
        strspn(username->valuestring, "abcdefghijklmnopqrstuvwxyz0123456789_") != strlen(username->valuestring))) {
        return false;
    }
    const char *ids[] = {"request_id", "operation_id"};
    for (size_t i = 0; i < 2; i++) {
        const cJSON *id = cJSON_GetObjectItemCaseSensitive(root, ids[i]);
        if (id && !json_hex_id(id)) {
            return false;
        }
    }
    const cJSON *type = cJSON_GetObjectItemCaseSensitive(root, "type");
    const cJSON *ok = cJSON_GetObjectItemCaseSensitive(root, "ok");
    const cJSON *code = cJSON_GetObjectItemCaseSensitive(root, "error_code");
    if (type && (!cJSON_IsString(type) ||
        (!json_known_type(type->valuestring, VALID_NET) && strcmp(type->valuestring, "unknown") != 0))) {
        return false;
    }
    if (ok && !cJSON_IsBool(ok)) {
        return false;
    }
    if (code && (!json_text(code, 1, 64) ||
        strspn(code->valuestring, "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_") != strlen(code->valuestring))) {
        return false;
    }
    const cJSON *queued = cJSON_GetObjectItemCaseSensitive(root, "queue_bytes");
    if (queued && !json_integer(queued, 0, 8 * 1024 * 1024)) {
        return false;
    }
    const cJSON *event = cJSON_GetObjectItemCaseSensitive(root, "event");
    const cJSON *run = cJSON_GetObjectItemCaseSensitive(root, "run_id");
    const cJSON *stage = cJSON_GetObjectItemCaseSensitive(root, "stage");
    const cJSON *mono = cJSON_GetObjectItemCaseSensitive(root, "mono_us");
    const cJSON *value = cJSON_GetObjectItemCaseSensitive(root, "value");
    if (strcmp(event->valuestring, "load_metric") == 0) {
        static const char *const stages[] = {
            "net_frame", "bp_enqueue", "bp_sent", "node_dispatch", "commit_done",
            "node_response", "bp_response", "tcp_enqueue", "bp_tx_bytes", "tcp_tx_bytes",
            "node_input_bytes", "node_output_bytes", "auth_waiting", "auth_running",
            "event_loop_lag_us", "log_dropped", "deadline_commit"
        };
        return json_hex_id(run) && one_of(stage, stages, sizeof stages / sizeof *stages) &&
            json_integer(mono, 0, 9007199254740991.0) && json_integer(value, 0, 9007199254740991.0);
    }
    return !run && !stage && !mono && !value;
}

/** @brief Copy dòng đã kiểm vào ring dưới mutex; không bỏ log chỉ vì worker đang cập nhật queue.
 * @note Có thể chờ mutex RAM; worker không giữ mutex khi làm I/O file.
 * Slot worker đang ghi vẫn nằm trong count/held_bytes cho tới write xong.
 */
static bool enqueue(LogWriter *writer, const char *bytes, size_t length) {
    if (atomic_load(&writer->failed) || pthread_mutex_lock(&writer->mutex) != 0) {
        atomic_fetch_add(&writer->dropped, 1);
        return false;
    }
    bool accepted = false;
    if (!writer->stopping && writer->count < LOG_SLOTS && writer->held_bytes + length <= LOG_QUEUE_BYTES) {
        size_t tail = (writer->head + writer->count) % LOG_SLOTS;
        memcpy(writer->lines[tail].bytes, bytes, length);
        writer->lines[tail].length = length;
        writer->count++;
        writer->held_bytes += length;
        accepted = true;
        bool wake = writer->count == 1;
#ifdef EXAM_LOG_TESTING
        wake = wake && !writer->paused;
#endif
        if (wake) {
            pthread_cond_signal(&writer->wake);
        }
    } else {
        atomic_fetch_add(&writer->dropped, 1);
    }
    pthread_mutex_unlock(&writer->mutex);
    return accepted;
}

/** @brief Mở file append chỉ trong worker; không nhận FIFO/device làm sink.
 * @note O_NONBLOCK chỉ tránh kẹt open trên FIFO trước fstat, không làm regular-file I/O bất đồng bộ.
 */
static int open_sink(const char *path, size_t *size) {
    int fd = open(path, O_WRONLY | O_CREAT | O_APPEND | O_NONBLOCK | O_CLOEXEC, 0600);
    if (fd < 0) {
        return -1;
    }
    struct stat info;
    if (fstat(fd, &info) != 0 || !S_ISREG(info.st_mode) || info.st_size < 0 || info.st_size > LOG_FILE_BYTES) {
        close(fd);
        return -1;
    }
    *size = (size_t)info.st_size;
    return fd;
}

/** @brief Rotate trước dòng vượt 10 MiB; active cộng bốn archive, không cắt giữa JSONL. */
static int rotate(LogWriter *writer, int fd, size_t *size) {
    close(fd);
    for (size_t i = LOG_FILE_COUNT - 1; i > 0; i--) {
        if (rename(writer->paths[i - 1], writer->paths[i]) != 0 && errno != ENOENT) {
            return -1;
        }
    }
    *size = 0;
    return open_sink(writer->paths[0], size);
}

/** @brief Ghi hết dòng, retry EINTR; lỗi thật dừng sink thay vì lặp diagnostic. */
static bool write_line(int fd, const LogLine *line) {
    size_t offset = 0;
    while (offset < line->length) {
        ssize_t n = write(fd, line->bytes + offset, line->length - offset);
        if (n < 0 && errno == EINTR) {
            continue;
        }
        if (n <= 0) {
            return false;
        }
        offset += (size_t)n;
    }
    return true;
}

/** @brief Worker duy nhất chạm sink; nhả mutex trước mọi syscall file.
 * @note failed/sink_errors là diagnostic hữu hạn; không tự log lỗi của logger.
 */
static void *write_logs(void *context) {
    LogWriter *writer = context;
    size_t size = 0;
    int fd = open_sink(writer->paths[0], &size);
    if (fd < 0) {
        atomic_store(&writer->failed, true);
        atomic_fetch_add(&writer->sink_errors, 1);
    }
    pthread_mutex_lock(&writer->mutex);
    for (;;) {
        bool wait = writer->count == 0;
#ifdef EXAM_LOG_TESTING
        wait = wait || writer->paused;
        if (writer->paused) {
            writer->pause_ready = true;
            pthread_cond_broadcast(&writer->wake);
        }
#endif
        if (wait && !writer->stopping) {
            pthread_cond_wait(&writer->wake, &writer->mutex);
            continue;
        }
        if (writer->count == 0 && writer->stopping) {
            break;
        }
        LogLine *line = &writer->lines[writer->head];
        pthread_mutex_unlock(&writer->mutex);
        if (fd >= 0 && size + line->length > LOG_FILE_BYTES) {
            fd = rotate(writer, fd, &size);
        }
        if (!atomic_load(&writer->failed) && (fd < 0 || !write_line(fd, line))) {
            atomic_store(&writer->failed, true);
            atomic_fetch_add(&writer->sink_errors, 1);
        }
        if (atomic_load(&writer->failed)) {
            atomic_fetch_add(&writer->dropped, 1);
        } else {
            size += line->length;
            atomic_fetch_add(&writer->written, 1);
        }
        pthread_mutex_lock(&writer->mutex);
        writer->held_bytes -= line->length;
        writer->head = (writer->head + 1) % LOG_SLOTS;
        writer->count--;
    }
    pthread_mutex_unlock(&writer->mutex);
    if (fd >= 0) {
        close(fd);
    }
    return NULL;
}

/**
 * @brief Tạo một ring cố định và một pthread; caller sở hữu kết quả tới close.
 * @param[in] directory Directory riêng đã tạo, lấy từ config đã validate/resolve.
 * @return Writer mới hoặc NULL khi không tạo được state/thread; lỗi file báo qua stats.
 */
LogWriter *log_writer_create(const char *directory) {
    LogWriter *writer = calloc(1, sizeof *writer);
    if (!writer) {
        return NULL;
    }
    atomic_init(&writer->written, 0);
    atomic_init(&writer->dropped, 0);
    atomic_init(&writer->sink_errors, 0);
    atomic_init(&writer->failed, false);
    size_t length = strlen(directory) + 20;
    for (size_t i = 0; i < LOG_FILE_COUNT; i++) {
        writer->paths[i] = malloc(length);
        if (!writer->paths[i]) {
            goto fail_paths;
        }
        if (i == 0) {
            snprintf(writer->paths[i], length, "%s/exam.log", directory);
        } else {
            snprintf(writer->paths[i], length, "%s/exam.log.%zu", directory, i);
        }
    }
    if (pthread_mutex_init(&writer->mutex, NULL) != 0) {
        goto fail_paths;
    }
    if (pthread_cond_init(&writer->wake, NULL) != 0) {
        pthread_mutex_destroy(&writer->mutex);
        goto fail_paths;
    }
    if (pthread_create(&writer->thread, NULL, write_logs, writer) == 0) {
        return writer;
    }
    pthread_cond_destroy(&writer->wake);
    pthread_mutex_destroy(&writer->mutex);
fail_paths:
    for (size_t i = 0; i < LOG_FILE_COUNT; i++) {
        free(writer->paths[i]);
    }
    free(writer);
    return NULL;
}

/**
 * @brief Dựng metadata JSONL bằng cJSON/UTC chuẩn; không serialize DTO nghiệp vụ.
 * @param[in,out] writer Queue chung, gọi trên luồng producer.
 * @param[in] record Metadata borrowed, không giữ pointer sau khi trả về.
 * @return true nếu đã copy vào ring; false nếu sai metadata/đầy/sink lỗi hoặc lỗi mutex.
 */
bool log_emit(LogWriter *writer, const LogRecord *record) {
    /* Chặn chuỗi quá dài trước cJSON_AddString để caller không gây cấp phát theo payload. */
    if ((unsigned)record->severity >= 3 || (unsigned)record->event >= sizeof events / sizeof *events ||
        (!record->connection_id && record->generation != 0) ||
        (record->connection_id && strnlen(record->connection_id, 20) > 19) ||
        (record->username && strnlen(record->username, 33) > 32) ||
        (record->request_id && strnlen(record->request_id, 33) > 32) ||
        (record->operation_id && strnlen(record->operation_id, 33) > 32) ||
        (record->type && strnlen(record->type, 65) > 64) ||
        (record->error_code && strnlen(record->error_code, 65) > 64) ||
        (record->run_id && strnlen(record->run_id, 33) > 32) ||
        (record->stage && strnlen(record->stage, 32) > 31)) {
        atomic_fetch_add(&writer->dropped, 1);
        return false;
    }
    struct timespec now;
    struct tm utc;
    /* Đủ cho cả bound long mà GCC xét ở %03ld; không truncate timestamp. */
    char date[32], stamp[64];
    if (clock_gettime(CLOCK_REALTIME, &now) != 0 || !gmtime_r(&now.tv_sec, &utc) ||
        strftime(date, sizeof date, "%Y-%m-%dT%H:%M:%S", &utc) == 0) {
        atomic_fetch_add(&writer->dropped, 1);
        return false;
    }
    snprintf(stamp, sizeof stamp, "%s.%03ldZ", date, now.tv_nsec / 1000000);
    cJSON *root = cJSON_CreateObject();
    bool built = root && cJSON_AddStringToObject(root, "timestamp", stamp) &&
        cJSON_AddStringToObject(root, "severity", severities[record->severity]) &&
        cJSON_AddStringToObject(root, "source", "C") &&
        cJSON_AddStringToObject(root, "event", events[record->event]);
    if (built && record->connection_id) {
        built = cJSON_AddStringToObject(root, "connection_id", record->connection_id) &&
            cJSON_AddNumberToObject(root, "generation", record->generation);
    }
    if (built && record->username) {
        built = cJSON_AddStringToObject(root, "username", record->username) != NULL;
    }
    if (built && record->request_id) {
        built = cJSON_AddStringToObject(root, "request_id", record->request_id);
    }
    if (built && record->operation_id) {
        built = cJSON_AddStringToObject(root, "operation_id", record->operation_id);
    }
    if (built && record->type) {
        built = cJSON_AddStringToObject(root, "type", record->type) != NULL;
    }
    if (built && record->has_ok) {
        built = cJSON_AddBoolToObject(root, "ok", record->ok) != NULL;
    }
    if (built && record->error_code) {
        built = cJSON_AddStringToObject(root, "error_code", record->error_code) != NULL;
    }
    if (built && record->has_queue_bytes) {
        built = cJSON_AddNumberToObject(root, "queue_bytes", (double)record->queue_bytes);
    }
    if (built && record->event == LOG_LOAD_METRIC) {
        built = record->run_id && record->stage &&
            cJSON_AddStringToObject(root, "run_id", record->run_id) &&
            cJSON_AddStringToObject(root, "stage", record->stage) &&
            cJSON_AddNumberToObject(root, "mono_us", (double)record->mono_us) &&
            cJSON_AddNumberToObject(root, "value", (double)record->value);
    }
    char line[LOG_LINE_BYTES];
    bool valid = built && safe_record(root, "C") && cJSON_PrintPreallocated(root, line, sizeof line - 1, false);
    cJSON_Delete(root);
    if (!valid) {
        atomic_fetch_add(&writer->dropped, 1);
        return false;
    }
    size_t length = strlen(line);
    line[length++] = '\n';
    return enqueue(writer, line, length);
}

/**
 * @brief Snapshot queue; mutex không bao giờ được giữ lúc worker ghi disk.
 * @param[in,out] writer State còn sống, không gọi sau close.
 * @return Số đo queue dưới mutex và các counter atomic; không là bằng chứng durable.
 */
LogStats log_writer_stats(LogWriter *writer) {
    pthread_mutex_lock(&writer->mutex);
    LogStats stats = {.held_bytes = writer->held_bytes, .held_records = writer->count,
        .written = atomic_load(&writer->written), .dropped_log = atomic_load(&writer->dropped),
        .sink_errors = atomic_load(&writer->sink_errors), .sink_failed = atomic_load(&writer->failed)};
    pthread_mutex_unlock(&writer->mutex);
    return stats;
}

/**
 * @brief Ngừng producer trước khi gọi; join bảo đảm không free slot worker đang dùng.
 * @param[in,out] writer Writer được tiêu thụ và free, caller không dùng lại.
 * @param[out] out Nhận counter cuối nếu khác NULL.
 * @note Chỉ drain/join worker ở shutdown; reactor không gọi close trong lúc phục vụ.
 */
void log_writer_close(LogWriter *writer, LogStats *out) {
    pthread_mutex_lock(&writer->mutex);
    writer->stopping = true;
    pthread_cond_signal(&writer->wake);
    pthread_mutex_unlock(&writer->mutex);
    pthread_join(writer->thread, NULL);
    if (out) {
        *out = log_writer_stats(writer);
    }
    pthread_cond_destroy(&writer->wake);
    pthread_mutex_destroy(&writer->mutex);
    for (size_t i = 0; i < LOG_FILE_COUNT; i++) {
        free(writer->paths[i]);
    }
    free(writer);
}

/** @brief Kiểm dòng Node bằng guard hiện có, không đưa raw diagnostic vào sink. */
static void stderr_line(LogStderr *reader, LogWriter *writer) {
    cJSON *root = NULL;
    bool valid = json_decode(reader->line, reader->used, LOG_LINE_BYTES - 1, 2, &root) == VALID_OK &&
        safe_record(root, "Node");
    cJSON_Delete(root);
    if (valid) {
        reader->line[reader->used++] = '\n';
        enqueue(writer, reader->line, reader->used);
    } else {
        reader->invalid_lines++;
        atomic_fetch_add(&writer->dropped, 1);
    }
    reader->used = 0;
}

/**
 * @brief Đọc stderr theo budget hữu hạn; giữ dòng dở, bỏ dòng dài tới newline tiếp theo.
 * @param[in,out] reader State zero-init của đúng một child, caller giữ tới EOF.
 * @param[in] fd Đầu đọc O_NONBLOCK borrowed, caller sở hữu và đóng sau EOF/lỗi.
 * @param[in,out] writer Queue chung nhận bản copy dòng hợp lệ, hoặc đếm drop.
 */
void log_stderr_drain(LogStderr *reader, int fd, LogWriter *writer) {
    char bytes[4096];
    size_t total = 0;
    while (!reader->eof && total < LOG_DRAIN_BYTES) {
        /* Short read có thể làm total lệch kích thước buffer; không đọc lấn lượt sau. */
        size_t wanted = LOG_DRAIN_BYTES - total;
        if (wanted > sizeof bytes) {
            wanted = sizeof bytes;
        }
#ifdef EXAM_LOG_TESTING
        ssize_t n = test_read(fd, bytes, wanted);
#else
        ssize_t n = read(fd, bytes, wanted);
#endif
        if (n < 0 && errno == EINTR) {
            /* EINTR cũng tiêu budget để một chuỗi signal không chiếm mãi lượt reactor. */
            total += wanted;
            continue;
        }
        if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
            return;
        }
        if (n <= 0) {
            reader->eof = true;
            if (n < 0) {
                reader->read_errors++;
            }
            if (reader->used > 0) {
                reader->invalid_lines++;
                atomic_fetch_add(&writer->dropped, 1);
            }
            reader->used = 0;
            return;
        }
        total += (size_t)n;
        for (ssize_t i = 0; i < n; i++) {
            if (bytes[i] == '\n') {
                if (!reader->discarding) {
                    stderr_line(reader, writer);
                }
                reader->used = 0;
                reader->discarding = false;
            } else if (!reader->discarding) {
                if (reader->used == LOG_LINE_BYTES - 1) {
                    reader->discarding = true;
                    reader->oversized_lines++;
                    reader->used = 0;
                    atomic_fetch_add(&writer->dropped, 1);
                } else {
                    reader->line[reader->used++] = bytes[i];
                }
            }
        }
    }
}

#ifdef EXAM_LOG_TESTING
/**
 * @brief Cho test giữ mutex queue để tái hiện tranh chấp.
 * @param[in] writer Writer còn sống, không đóng khi mutex đang được mượn.
 * @return Mutex borrowed; caller lock/unlock cùng thread và trả trước close.
 */
pthread_mutex_t *log_test_queue_mutex(LogWriter *writer) {
    return &writer->mutex;
}

/** @brief Thay syscall chỉ trong test, không thêm indirection vào bản production. */
void log_test_read_with(ssize_t (*read_fn)(int, void *, size_t)) {
    if (read_fn) {
        test_read = read_fn;
    } else {
        test_read = read;
    }
}

/** @brief Test chủ động giữ worker chậm; close luôn nhả pause và drain trước join. */
void log_test_pause(LogWriter *writer, bool paused) {
    pthread_mutex_lock(&writer->mutex);
    writer->paused = paused;
    writer->pause_ready = false;
    pthread_cond_signal(&writer->wake);
    while (paused && !writer->pause_ready) {
        pthread_cond_wait(&writer->wake, &writer->mutex);
    }
    pthread_mutex_unlock(&writer->mutex);
}
#endif
