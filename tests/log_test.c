/** @file log_test.c
 * @brief Pipe/file/pthread thật; pause worker chỉ để kiểm cap không phụ thuộc tốc độ disk.
 */
/* Như config_test: SDK macOS khai báo mkdtemp trong nhóm Darwin. */
#define _DARWIN_C_SOURCE
#include "log.h"
#include "exam/validation.h"
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#define CHECK(expr) do { \
    if (!(expr)) { \
        fprintf(stderr, "FAIL %s:%d %s errno=%d\n", __FILE__, __LINE__, #expr, errno); \
        exit(1); \
    } \
} while (0)

static const char node_line[] = "{\"timestamp\":\"2026-12-08T01:02:03.004Z\",\"severity\":\"INFO\",\"source\":\"Node\",\"event\":\"request_finished\",\"connection_id\":\"9007199254740993\",\"generation\":2,\"request_id\":\"11111111111111111111111111111111\",\"operation_id\":\"22222222222222222222222222222222\"}";

/* Chỉ fixture syscall: không thay logger/validator/queue/worker bằng mock. */
static struct {
    char bytes[LOG_DRAIN_BYTES + LOG_LINE_BYTES];
    size_t length, offset, calls, last_requested;
    bool interrupt_boundary;
} budget_input;

/** @brief Tái lập read đầu 4095 byte, sau đó short read/EOF hoặc EINTR sát hạn budget. */
static ssize_t budget_read(int fd, void *bytes, size_t count) {
    (void)fd;
    budget_input.calls++;
    budget_input.last_requested = count;
    if (budget_input.interrupt_boundary && budget_input.offset == LOG_DRAIN_BYTES - 1) {
        budget_input.interrupt_boundary = false;
        errno = EINTR;
        return -1;
    }
    size_t length = count;
    if (budget_input.calls == 1 && length > 4095) {
        length = 4095;
    }
    if (length > budget_input.length - budget_input.offset) {
        length = budget_input.length - budget_input.offset;
    }
    memcpy(bytes, budget_input.bytes + budget_input.offset, length);
    budget_input.offset += length;
    return (ssize_t)length;
}

/** @brief Chờ worker đạt điều kiện, timeout để test không che lỗi treo. */
static LogStats idle(LogWriter *writer) {
    for (unsigned i = 0; i < 5000; i++) {
        LogStats stats = log_writer_stats(writer);
        if (stats.held_records == 0) {
            return stats;
        }
        struct timespec delay = {.tv_nsec = 1000000};
        nanosleep(&delay, NULL);
    }
    CHECK(false);
    return (LogStats){0};
}

/** @brief Tạo pipe nonblocking ở đầu đọc như launcher; caller đóng cả hai fd. */
static void pipe_reader(int fds[2]) {
    CHECK(pipe(fds) == 0);
    CHECK(fcntl(fds[0], F_SETFL, O_NONBLOCK) == 0);
}

/** @brief Ghi input nhỏ vào pipe thật rồi drain một lượt. */
static void feed(LogStderr *reader, int fd[2], LogWriter *writer, const char *bytes, size_t length) {
    CHECK(write(fd[1], bytes, length) == (ssize_t)length);
    log_stderr_drain(reader, fd[0], writer);
}

/** @brief Kiểm split/ghép, line cap tính newline, raw secret/duplicate/EOF không dispatch. */
static void test_stderr(const char *directory) {
    LogWriter *writer = log_writer_create(directory);
    CHECK(writer);
    log_test_pause(writer, true);
    LogStderr reader = {0};
    int fds[2];
    pipe_reader(fds);
    feed(&reader, fds, writer, node_line, 10);
    CHECK(reader.used == 10 && log_writer_stats(writer).held_records == 0);
    feed(&reader, fds, writer, node_line + 10, strlen(node_line) - 10);
    feed(&reader, fds, writer, "\n", 1);
    char padded[LOG_LINE_BYTES + 1];
    memset(padded, ' ', sizeof padded);
    memcpy(padded, node_line, strlen(node_line));
    padded[LOG_LINE_BYTES - 1] = '\n';
    feed(&reader, fds, writer, padded, LOG_LINE_BYTES);
    padded[LOG_LINE_BYTES - 1] = ' ';
    padded[LOG_LINE_BYTES] = '\n';
    feed(&reader, fds, writer, padded, sizeof padded);
    feed(&reader, fds, writer, node_line, strlen(node_line));
    feed(&reader, fds, writer, "\n", 1);
    const char *invalid[] = {
        "password=SECRET token=SECRET answer=SECRET\n",
        "{\"timestamp\":\"2026-12-08T01:02:03.004Z\",\"severity\":\"INFO\",\"source\":\"Node\",\"event\":\"SECRET\"}\n",
        "{\"timestamp\":\"2026-12-08T01:02:03.004Z\",\"severity\":\"INFO\",\"source\":\"Node\",\"event\":\"business_error\",\"password\":\"SECRET\"}\n",
        "{\"event\":1,\"ev\\u0065nt\":2}\n", "\xff\n", "\n"
    };
    for (size_t i = 0; i < sizeof invalid / sizeof *invalid; i++) {
        feed(&reader, fds, writer, invalid[i], strlen(invalid[i]));
    }
    feed(&reader, fds, writer, node_line, strlen(node_line));
    close(fds[1]);
    log_stderr_drain(&reader, fds[0], writer);
    CHECK(reader.eof && reader.used == 0 && reader.oversized_lines == 1 && reader.invalid_lines == 7);
    CHECK(log_writer_stats(writer).held_records == 3);
    close(fds[0]);
    LogStats stats;
    log_writer_close(writer, &stats);
    CHECK(stats.written == 3 && stats.dropped_log == 8 && stats.held_bytes == 0);
    char path[512];
    snprintf(path, sizeof path, "%s/exam.log", directory);
    FILE *file = fopen(path, "r");
    CHECK(file);
    char line[LOG_LINE_BYTES + 1];
    size_t lines = 0;
    while (fgets(line, sizeof line, file)) {
        CHECK(strlen(line) <= LOG_LINE_BYTES && strchr(line, '\n') && !strstr(line, "SECRET"));
        cJSON *root = NULL;
        CHECK(json_decode(line, strlen(line), LOG_LINE_BYTES, 2, &root) == VALID_OK);
        CHECK(strcmp(cJSON_GetObjectItemCaseSensitive(root, "connection_id")->valuestring, "9007199254740993") == 0);
        cJSON_Delete(root);
        lines++;
    }
    CHECK(lines == 3);
    fclose(file);
    CHECK(unlink(path) == 0);
    puts("PASS: stderr split/cap/UTF-8/duplicate/secret/EOF + correlation IDs");
}

/** @brief Pause writer để full queue thật, producer drop thay vì chờ disk. */
static void test_queue(const char *directory) {
    LogWriter *writer = log_writer_create(directory);
    CHECK(writer);
    log_test_pause(writer, true);
    const LogRecord record = {.severity = LOG_INFO, .event = LOG_REQUEST_FINISHED,
        .connection_id = "9007199254740993", .generation = 4,
        .request_id = "11111111111111111111111111111111",
        .operation_id = "22222222222222222222222222222222", .has_queue_bytes = true, .queue_bytes = 123};
    for (unsigned i = 0; i < 2000; i++) {
        log_emit(writer, &record);
    }
    LogStats before = log_writer_stats(writer);
    CHECK(before.held_records == 1024 && before.held_bytes <= LOG_QUEUE_BYTES && before.dropped_log == 976);
    LogRecord invalid = record;
    invalid.request_id = "SECRET";
    CHECK(!log_emit(writer, &invalid));
    invalid = record;
    invalid.connection_id = NULL;
    CHECK(!log_emit(writer, &invalid));
    int fds[2];
    pipe_reader(fds);
    LogStderr reader = {0};
    feed(&reader, fds, writer, node_line, strlen(node_line));
    feed(&reader, fds, writer, "\n", 1);
    close(fds[1]);
    log_stderr_drain(&reader, fds[0], writer);
    close(fds[0]);
    CHECK(reader.eof && reader.invalid_lines == 0 && log_writer_stats(writer).held_records == 1024);
    CHECK(log_writer_stats(writer).dropped_log == before.dropped_log + 3);
    log_test_pause(writer, false);
    CHECK(idle(writer).written == 1024);
    LogStats stats;
    log_writer_close(writer, &stats);
    CHECK(stats.held_bytes == 0 && stats.held_records == 0 && stats.sink_errors == 0);
    char path[512];
    snprintf(path, sizeof path, "%s/exam.log", directory);
    FILE *file = fopen(path, "r");
    CHECK(file);
    char line[LOG_LINE_BYTES + 1];
    CHECK(fgets(line, sizeof line, file));
    CHECK(strstr(line, "\"source\":\"C\"") && strstr(line, "9007199254740993") && !strstr(line, "SECRET"));
    fclose(file);
    CHECK(unlink(path) == 0);
    puts("PASS: paused writer bounded queue/drop + C metadata + drain/join");
}

/** @brief Prefill đúng cap thật để rotate sáu lần mà không phải phát hàng triệu record. */
static void test_rotation(const char *directory) {
    char path[512];
    snprintf(path, sizeof path, "%s/exam.log", directory);
    for (unsigned i = 0; i < 6; i++) {
        int fd = open(path, O_WRONLY | O_CREAT, 0600);
        CHECK(fd >= 0 && ftruncate(fd, LOG_FILE_BYTES) == 0);
        close(fd);
        LogWriter *writer = log_writer_create(directory);
        CHECK(writer);
        const LogRecord record = {.severity = LOG_WARN, .event = LOG_QUEUE_PRESSURE};
        CHECK(log_emit(writer, &record));
        LogStats stats;
        log_writer_close(writer, &stats);
        CHECK(stats.written == 1 && stats.dropped_log == 0 && stats.sink_errors == 0);
    }
    for (size_t i = 0; i < LOG_FILE_COUNT; i++) {
        if (i == 0) {
            snprintf(path, sizeof path, "%s/exam.log", directory);
        } else {
            snprintf(path, sizeof path, "%s/exam.log.%zu", directory, i);
        }
        struct stat info;
        CHECK(stat(path, &info) == 0 && info.st_size <= LOG_FILE_BYTES);
        CHECK(unlink(path) == 0);
    }
    snprintf(path, sizeof path, "%s/exam.log.5", directory);
    CHECK(access(path, F_OK) != 0);
    puts("PASS: rotation 5 files total, each <= 10 MiB");
}

/** @brief Sink không mở được chỉ báo một lần; vẫn đọc hết stderr, không log đệ quy. */
static void test_sink_failure(void) {
    LogWriter *writer = log_writer_create("/no-such-exam-log-directory/logs");
    CHECK(writer);
    LogStderr reader = {0};
    int fds[2];
    pipe_reader(fds);
    for (unsigned i = 0; i < 100; i++) {
        feed(&reader, fds, writer, node_line, strlen(node_line));
        feed(&reader, fds, writer, "\n", 1);
    }
    close(fds[1]);
    log_stderr_drain(&reader, fds[0], writer);
    CHECK(reader.eof && reader.invalid_lines == 0);
    close(fds[0]);
    LogStats stats;
    log_writer_close(writer, &stats);
    CHECK(stats.sink_failed && stats.sink_errors == 1 && stats.dropped_log == 100 && stats.written == 0);
    puts("PASS: failed sink counted once, stderr continues draining");
}

/** @brief C và Node dùng chung vectors metadata; chỉ timestamp/source do producer cấp. */
static void test_shared_vectors(const char *directory) {
    FILE *file = fopen("tests/fixtures/log/records.json", "r");
    CHECK(file);
    char bytes[8192];
    size_t length = fread(bytes, 1, sizeof bytes - 1, file);
    CHECK(feof(file));
    fclose(file);
    bytes[length] = '\0';
    cJSON *fixture = cJSON_Parse(bytes);
    CHECK(fixture);
    LogWriter *writer = log_writer_create(directory);
    CHECK(writer);
    log_test_pause(writer, true);
    LogStderr reader = {0};
    int fds[2];
    pipe_reader(fds);
    size_t accepted = 0, rejected = 0;
    cJSON *item;
    cJSON_ArrayForEach(item, cJSON_GetObjectItemCaseSensitive(fixture, "cases")) {
        cJSON *record = cJSON_Duplicate(cJSON_GetObjectItemCaseSensitive(item, "metadata"), true);
        CHECK(record);
        CHECK(cJSON_AddStringToObject(record, "timestamp", "2026-12-08T01:02:03.004Z"));
        CHECK(cJSON_AddStringToObject(record, "source", "Node"));
        CHECK(cJSON_AddItemToObject(record, "event", cJSON_Duplicate(cJSON_GetObjectItemCaseSensitive(item, "event"), true)));
        CHECK(cJSON_AddItemToObject(record, "severity", cJSON_Duplicate(cJSON_GetObjectItemCaseSensitive(item, "severity"), true)));
        char *line = cJSON_PrintUnformatted(record);
        CHECK(line);
        uint64_t before = reader.invalid_lines;
        feed(&reader, fds, writer, line, strlen(line));
        feed(&reader, fds, writer, "\n", 1);
        if (cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(item, "valid"))) {
            CHECK(reader.invalid_lines == before);
            accepted++;
        } else {
            CHECK(reader.invalid_lines == before + 1);
            rejected++;
        }
        free(line);
        cJSON_Delete(record);
    }
    close(fds[1]);
    log_stderr_drain(&reader, fds[0], writer);
    close(fds[0]);
    CHECK(accepted == 4 && rejected == 16);
    LogStats stats;
    log_writer_close(writer, &stats);
    CHECK(stats.written == accepted && stats.dropped_log == rejected);
    cJSON_Delete(fixture);
    char path[512];
    snprintf(path, sizeof path, "%s/exam.log", directory);
    CHECK(unlink(path) == 0);
    puts("PASS: 20 shared C/TS log schema vectors");
}

/** @brief Short read không vượt 64 KiB; dòng cắt ngang budget/EINTR được đọc tiếp đúng một lần. */
static void test_read_budget(const char *directory) {
    for (unsigned interrupted = 0; interrupted < 2; interrupted++) {
        memset(&budget_input, 0, sizeof budget_input);
        budget_input.interrupt_boundary = interrupted != 0;
        /* Dòng quá dài kết thúc ngay trước budget, rồi tới dòng Node hợp lệ. */
        memset(budget_input.bytes, 'x', LOG_DRAIN_BYTES - 2);
        budget_input.bytes[LOG_DRAIN_BYTES - 2] = '\n';
        memcpy(budget_input.bytes + LOG_DRAIN_BYTES - 1, node_line, strlen(node_line));
        budget_input.length = LOG_DRAIN_BYTES - 1 + strlen(node_line);
        budget_input.bytes[budget_input.length++] = '\n';
        LogWriter *writer = log_writer_create(directory);
        CHECK(writer);
        log_test_pause(writer, true);
        LogStderr reader = {0};
        log_test_read_with(budget_read);
        log_stderr_drain(&reader, -1, writer);
        CHECK(budget_input.last_requested == 1);
        CHECK(!reader.eof && reader.oversized_lines == 1 && reader.invalid_lines == 0);
        if (interrupted) {
            CHECK(budget_input.offset == LOG_DRAIN_BYTES - 1 && reader.used == 0);
        } else {
            CHECK(budget_input.offset == LOG_DRAIN_BYTES && reader.used == 1 && reader.line[0] == '{');
        }
        CHECK(log_writer_stats(writer).held_records == 0);
        log_stderr_drain(&reader, -1, writer);
        log_test_read_with(NULL);
        CHECK(reader.eof && reader.used == 0 && budget_input.offset == budget_input.length);
        CHECK(reader.invalid_lines == 0 && reader.read_errors == 0);
        LogStats stats;
        log_writer_close(writer, &stats);
        CHECK(stats.written == 1 && stats.dropped_log == 1 && stats.sink_errors == 0);
        char path[512];
        snprintf(path, sizeof path, "%s/exam.log", directory);
        CHECK(unlink(path) == 0);
    }
    puts("PASS: short-read budget <= 64 KiB, boundary EINTR and next-turn remainder");
}

typedef struct {
    LogWriter *writer;
    int notify_fd;
} ContendedEmit;

/**
 * @brief Báo đã bắt đầu rồi gọi producer thật; Y/N cho biết enqueue có nhận dòng.
 * @param[in] context Input borrowed tới khi caller join, không đóng notify_fd tại đây.
 * @return NULL sau khi gửi kết quả enqueue qua pipe.
 */
static void *emit_contended(void *context) {
    ContendedEmit *input = context;
    CHECK(write(input->notify_fd, "S", 1) == 1);
    const LogRecord record = {.severity = LOG_INFO, .event = LOG_REQUEST_FINISHED};
    char result = 'N';
    if (log_emit(input->writer, &record)) {
        result = 'Y';
    }
    CHECK(write(input->notify_fd, &result, 1) == 1);
    return NULL;
}

/** @brief Queue còn chỗ: producer chờ mutex rồi nhận log, không drop do tranh chấp RAM. */
static void test_queue_contention(const char *directory) {
    LogWriter *writer = log_writer_create(directory);
    CHECK(writer);
    log_test_pause(writer, true);
    pthread_mutex_t *mutex = log_test_queue_mutex(writer);
    CHECK(pthread_mutex_lock(mutex) == 0);
    int fds[2];
    CHECK(pipe(fds) == 0);
    ContendedEmit input = {.writer = writer, .notify_fd = fds[1]};
    pthread_t producer;
    CHECK(pthread_create(&producer, NULL, emit_contended, &input) == 0);
    char result;
    CHECK(read(fds[0], &result, 1) == 1 && result == 'S');
    /* Với trylock cũ, producer trả N ngay dù queue rỗng. Mutex mới phải chờ. */
    struct pollfd notification = {.fd = fds[0], .events = POLLIN};
    int completed_while_locked = poll(&notification, 1, 100);
    CHECK(pthread_mutex_unlock(mutex) == 0);
    CHECK(pthread_join(producer, NULL) == 0);
    CHECK(completed_while_locked == 0);
    CHECK(read(fds[0], &result, 1) == 1 && result == 'Y');
    close(fds[0]);
    close(fds[1]);
    LogStats stats;
    log_writer_close(writer, &stats);
    CHECK(stats.written == 1 && stats.dropped_log == 0 && stats.sink_errors == 0);
    CHECK(stats.held_records == 0 && stats.held_bytes == 0);
    char path[512];
    snprintf(path, sizeof path, "%s/exam.log", directory);
    CHECK(unlink(path) == 0);
    puts("PASS: contended RAM queue waits, accepts once and drains without drops");
}

/** @brief Dữ liệu file/pipe chỉ ở thư mục thử, không đụng config/DB thật. */
int main(void) {
    char directory[] = "/tmp/exam-log-test-XXXXXX";
    CHECK(mkdtemp(directory));
    test_stderr(directory);
    test_queue(directory);
    test_rotation(directory);
    test_sink_failure();
    test_shared_vectors(directory);
    test_read_budget(directory);
    test_queue_contention(directory);
    CHECK(rmdir(directory) == 0);
    return 0;
}
