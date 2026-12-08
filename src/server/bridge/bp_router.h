/** @file bp_router.h
 * @brief Định tuyến output BP và giữ credit giữa reactor TCP và launcher.
 */
#ifndef EXAM_BP_ROUTER_H
#define EXAM_BP_ROUTER_H

#include "reactor.h"

typedef struct BpRouter BpRouter;
typedef enum { BP_SENT, BP_DROPPED, BP_CONTROL, BP_STOPPED, BP_INVALID } BpRouteStatus;
/* event_bytes khác 0 cho event đã route/drop; caller có thể cấp lại 1 slot và số byte này. */
typedef struct { BpRouteStatus status; size_t event_bytes; } BpRouteResult;

/* Mượn reactor cùng luồng; NULL nếu thiếu bộ nhớ. free thu hồi cả vé đang giữ. */
BpRouter *bp_router_create(Reactor *reactor);
void bp_router_free(BpRouter *router);

/* Hook request: input NET đã validate. bp_bytes gồm header. Giữ command và response cùng lúc. */
bool bp_router_reserve(BpRouter *router, ReactorTarget target, const cJSON *request, size_t bp_bytes);
/* Chỉ gọi nếu launcher đã gỡ request khỏi FIFO trước khi ghi byte đầu tiên, hoặc enqueue thất bại. */
bool bp_router_cancel_unsent(BpRouter *router, ReactorTarget target, const char *request_id);
/* Hook closed: dọn mirror; vẫn giữ các vé đã chuyển sang Node. */
void bp_router_peer_closed(BpRouter *router, ReactorTarget target);
/* Giữ grant trước enqueue event_credit; dùng (0,0) thì không thay đổi số dư. */
bool bp_router_grant_events(BpRouter *router, size_t frames, size_t bytes);
/* Hoàn tác đúng grant chưa enqueue khi enqueue control thất bại. */
void bp_router_cancel_grant(BpRouter *router, size_t frames, size_t bytes);

/* Nhận một payload BP từ RX_BP, chưa gồm header. Gọi sau reactor_step, ngoài callback.
 * BP_INVALID là lỗi terminal; caller dừng instance. Launcher nhận ready trước khi tạo reactor,
 * và xử lý BP_STOPPED trong phase shutdown.
 */
BpRouteResult bp_router_route(BpRouter *router, const void *payload, size_t length);

#endif
