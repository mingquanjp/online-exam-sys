/** @file reactor.h
 * @brief Reactor TCP một luồng; launcher/BP giữ quyền nghiệp vụ và credit.
 */
#ifndef EXAM_REACTOR_H
#define EXAM_REACTOR_H

#include "exam/config.h"
#include <stdint.h>
#include <poll.h>

typedef struct Reactor Reactor;
typedef struct { uint64_t connection_id; uint32_t generation; } ReactorTarget;
typedef enum { REACTOR_ACCEPTED, REACTOR_BUSY } ReactorAdmission;
typedef enum { REACTOR_SENT, REACTOR_STALE, REACTOR_FULL, REACTOR_INVALID } ReactorSend;
/* Số đo cục bộ cho logger/test; không phải BP reservation hoặc RSS của tiến trình. */
typedef struct { size_t pending_requests, pending_bytes, tx_frames, tx_bytes; } ReactorPeerStats;

/* Callback chạy đồng bộ trên luồng reactor, không được chặn hoặc gọi lại API reactor.
 * request/root/IP/reason chỉ borrowed trong callback. Consumer phải copy vào BP
 * queue có bound trước khi trả ACCEPTED. BUSY không giữ request hoặc BP credit.
 * opened phải enqueue trước request; closed đánh target dead, KHÔNG tự trả BP
 * reservation của request đã ghi sang pipe. T49 sở hữu ticket/epoch/credit BP.
 */
typedef struct {
    void *context;
    bool (*opened)(void *context, ReactorTarget target, const char *peer_ip);
    ReactorAdmission (*request)(void *context, ReactorTarget target, const cJSON *root);
    void (*closed)(void *context, ReactorTarget target, const char *reason);
    /* NULL dùng CLOCK_MONOTONIC. Hook chỉ phục vụ test deadline không phải chờ thật. */
    uint64_t (*monotonic_ms)(void *context);
    /* Diagnostic/metric; root borrowed, không gọi lại reactor hoặc thay hành vi dispatch. */
    void (*observe)(void *context, ReactorTarget target, const cJSON *root,
                    const char *stage, size_t queue_peak_bytes, const char *username);
} ReactorHooks;

/* Caller cấp ServerConfig đã validate và instance 32 hex từ Node ready thật.
 * Chỉ tạo state; chưa bind/listen. Reactor sở hữu socket/RX/TX, caller free cuối.
 * Các API dưới đây chỉ được gọi trên cùng luồng; không thêm mutex/thread.
 */
Reactor *reactor_create(const ServerConfig *config, const char *ready_instance, ReactorHooks hooks);
/* Resolve/bind/listen chỉ sau ready; port lấy từ config. false giữ state để free.
 * Listener chọn địa chỉ đầu tiên bind được trong getaddrinfo; không hứa dual stack.
 */
bool reactor_listen(Reactor *reactor);
/* Dừng accept/RX mới, giữ pending và TCP TX để nhận/flush output BP đã nhận.
 * Sau quiesce vẫn được step/send; launcher free sau child exit hoặc timeout. */
void reactor_quiesce(Reactor *reactor);
/* Chỉ đo TX cục bộ, không khẳng định Node đã xử lý xong command. */
bool reactor_tx_pending(const Reactor *reactor);
/* BP stdin/stdout/stderr (0..3 pollfd borrowed) cùng tham gia một poll với TCP.
 * Caller nhận revents rồi xử lý BP trên cùng luồng trước lượt tiếp theo.
 * Timeout bị chặn bởi deadline/input dư; -1 khi lỗi hệ thống, 0 khi thành công.
 */
int reactor_step(Reactor *reactor, struct pollfd *bridge_fds, size_t bridge_count, int max_wait_ms);
/* Output đã được T49 kiểm schema, authority/epoch và event_seq. Borrow root,
 * serialize/copy vào TX; chỉ SENT mới kết thúc slot request của transport.
 * FULL đóng đúng peer để không âm thầm bỏ response; caller vẫn sở hữu root và
 * phải kết thúc/drop ticket BP theo contract. STALE không chạm socket tái dùng.
 */
ReactorSend reactor_send(Reactor *reactor, ReactorTarget target, const cJSON *root);
/* Hoàn tất pending transport khi T49 loại response đúng vé do epoch cũ. Root đã validate.
 * REACTOR_SENT báo đã giải phóng slot; API này không đưa byte nào vào TCP TX.
 */
ReactorSend reactor_discard_response(Reactor *reactor, ReactorTarget target, const cJSON *root);
/* Mirror từ binding control đã validate; không xác thực hoặc cấp quyền tại C.
 * false do quota unauth: không đổi mirror/đóng sớm. T49 chặn domain theo epoch
 * Node, enqueue terminal ACK nếu có rồi close_after_flush (hoặc close khi lỗi).
 */
bool reactor_set_authenticated(Reactor *reactor, ReactorTarget target, bool authenticated);
/* Snapshot số đo theo đúng target; không trả fd hoặc pointer vào state nội bộ. */
bool reactor_peer_stats(Reactor *reactor, ReactorTarget target, ReactorPeerStats *out);
/* Đóng ngay, notify closed một lần, giải phóng socket/RX/TX và slot cục bộ. */
void reactor_close(Reactor *reactor, ReactorTarget target, const char *reason);
/* Gọi SAU khi enqueue terminal ACK/event, dừng RX và flush tối đa 2s.
 * reason là literal nội bộ sống tới close; không truyền pointer vào JSON tạm.
 */
void reactor_close_after_flush(Reactor *reactor, ReactorTarget target, const char *reason);
void reactor_free(Reactor *reactor);

#endif
