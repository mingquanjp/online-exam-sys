/** @file log.h
 * @brief Log JSONL có giới hạn; chỉ thread writer được chạm file.
 */
#ifndef EXAM_LOG_H
#define EXAM_LOG_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define LOG_LINE_BYTES 1024u
#define LOG_QUEUE_BYTES (1024u * 1024u)
#define LOG_FILE_BYTES (10u * 1024u * 1024u)
#define LOG_FILE_COUNT 5u
#define LOG_DRAIN_BYTES (64u * 1024u)

typedef struct LogWriter LogWriter;
typedef enum { LOG_INFO, LOG_WARN, LOG_ERROR } LogSeverity;
typedef enum {
    LOG_TRANSPORT_OPENED, LOG_TRANSPORT_CLOSED, LOG_REQUEST_FINISHED,
    LOG_QUEUE_PRESSURE, LOG_BUSINESS_ERROR, LOG_PROCESS_STARTED, LOG_PROCESS_STOPPED, LOG_LOAD_METRIC,
    LOG_REQUEST_RECEIVED, LOG_RESPONSE_QUEUED
} LogEvent;

/* Caller chỉ cấp metadata, không truyền body, Error.message hoặc chuỗi tự do.
 * ID là chuỗi theo protocol; NULL nghĩa là không có. generation đi cùng connection_id.
 */
typedef struct {
    LogSeverity severity;
    LogEvent event;
    const char *connection_id;
    uint32_t generation;
    const char *request_id;
    const char *operation_id;
    const char *type, *error_code, *username;
    bool has_ok, ok;
    /* Chỉ EXAM_LOAD_RUN_ID hợp lệ mới bật metric; metadata không mang body. */
    const char *run_id, *stage;
    uint64_t mono_us, value;
    bool has_queue_bytes;
    size_t queue_bytes;
} LogRecord;

typedef struct {
    size_t held_bytes, held_records;
    uint64_t written, dropped_log, sink_errors;
    bool sink_failed;
} LogStats;

/* Tạo ở startup với log_directory đã resolve bởi config loader và đã mkdir.
 * Một writer chung cho cả C/Node; chỉ mở exam.log và exam.log.1..4.
 * Lỗi pthread/cấp phát trả NULL. Lỗi sink được báo qua stats, không qua stdout.
 * Không chạy đồng thời hai writer vào cùng directory. Emit/drain/close thuộc
 * cùng luồng producer (launcher/reactor); worker không gọi lại reactor/DB.
 * Enqueue có thể chờ mutex RAM; mutex không được giữ trong I/O file.
 */
LogWriter *log_writer_create(const char *directory);
bool log_emit(LogWriter *writer, const LogRecord *record);
LogStats log_writer_stats(LogWriter *writer);
/* Chỉ gọi sau khi ngừng producer/reactor. Drain và join thread trước free.
 * Không cancel thread đang syscall. Kernel/disk treo có thể làm shutdown chờ;
 * launcher sở hữu timeout tiến trình, không free khi thread còn dùng buffer.
 * out có thể NULL; nhận số đo cuối sau drain nếu khác NULL.
 */
void log_writer_close(LogWriter *writer, LogStats *out);

/* Một state cho mỗi stderr child. Không sở hữu/đóng fd hoặc writer.
 * Dùng fd O_NONBLOCK của launcher, sau reactor_step trả POLLIN/HUP/ERR.
 */
typedef struct {
    char line[LOG_LINE_BYTES];
    size_t used;
    bool discarding, eof;
    uint64_t invalid_lines, oversized_lines, read_errors;
} LogStderr;

/* Tối đa 64 KiB/lượt, kể cả khi queue đầy; không dùng RX length framing cho JSONL.
 * EOF giữa dòng không dispatch; raw stderr lạ chỉ đếm, không copy vào log.
 */
void log_stderr_drain(LogStderr *reader, int fd, LogWriter *writer);

#ifdef EXAM_LOG_TESTING
#include <pthread.h>
#include <sys/types.h>
/* Chỉ test: mutex borrowed; giữ writer sống và unlock trước close. */
pthread_mutex_t *log_test_queue_mutex(LogWriter *writer);
/* Chỉ test: dừng worker trước syscall, để kiểm cap khi sink chưa tiến triển. */
void log_test_pause(LogWriter *writer, bool paused);
/* Chỉ test: điều khiển short read/EINTR; NULL khôi phục read hệ thống. */
void log_test_read_with(ssize_t (*read_fn)(int, void *, size_t));
#endif
#endif
