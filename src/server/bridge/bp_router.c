/** @file bp_router.c
 * @brief Đối chiếu vé BP, định tuyến kết quả vào TCP và trả credit.
 */
#include "bp_router.h"
#include "exam/validation.h"

#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* 03 §18.4: control có vùng riêng, phần thường dùng cho cả response và event. */
enum {
    HEADER_BYTES = 4, RESPONSE_BYTES = 69632 + HEADER_BYTES,
    ORDINARY_FRAMES = 960, ORDINARY_BYTES = 7864320, EVENT_FRAMES = 16,
    TICKET_LIMIT = ORDINARY_BYTES / RESPONSE_BYTES, PEER_LIMIT = 128
};

typedef struct {
    ReactorTarget target;
    size_t bytes;
    char request_id[33], type[65], operation_id[33];
} BpTicket;

typedef struct {
    ReactorTarget target;
    uint64_t epoch, event_seq;
    bool authenticated, close_after_ack;
} BpPeer;

struct BpRouter {
    Reactor *reactor;
    BpTicket tickets[TICKET_LIMIT];
    BpPeer peers[PEER_LIMIT];
    size_t command_bytes, response_frames, event_frames, event_bytes;
};

/** @brief Đọc string sau validate; trường nullable dùng chuỗi rỗng khi so ID.
 * @param[in] root Object JSON đã qua validator, chỉ mượn trong lời gọi.
 * @param[in] key Tên trường cần đọc.
 * @return Chuỗi mượn từ root, hoặc chuỗi rỗng nếu trường không là string.
 */
static const char *field_text(const cJSON *root, const char *key) {
    const char *value = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(root, key));
    if (!value) {
        return "";
    }
    return value;
}

/** @brief So đồng thời hai phần identity; không dựa vào số fd.
 * @param[in] left Định danh kết nối thứ nhất.
 * @param[in] right Định danh kết nối thứ hai.
 * @return true khi cả connection_id và generation trùng nhau.
 */
static bool same_target(ReactorTarget left, ReactorTarget right) {
    return left.connection_id == right.connection_id && left.generation == right.generation;
}

/** @brief Tìm vé theo target và request_id; bytes bằng 0 đánh dấu slot trống.
 * @param[in,out] router Router sở hữu bảng vé; con trỏ trả về chỉ dùng nội bộ.
 * @param[in] target Định danh đích của request.
 * @param[in] request_id ID request cần tìm.
 * @return Vé đang giữ hoặc NULL nếu không tìm thấy.
 */
static BpTicket *find_ticket(BpRouter *router, ReactorTarget target, const char *request_id) {
    for (size_t i = 0; i < TICKET_LIMIT; i++) {
        BpTicket *ticket = &router->tickets[i];
        if (ticket->bytes && same_target(ticket->target, target) &&
            strcmp(ticket->request_id, request_id) == 0) {
            return ticket;
        }
    }
    return NULL;
}

/** @brief Tìm mirror theo target, hoặc một slot trống nếu đang xử lý binding mới.
 * @param[in,out] router Router sở hữu các slot mirror.
 * @param[in] target Định danh của TCP peer.
 * @param[in] allocate true nếu caller có thể dùng slot trống cho binding mới.
 * @return Mirror đã có, slot trống nếu được phép, hoặc NULL.
 */
static BpPeer *find_mirror(BpRouter *router, ReactorTarget target, bool allocate) {
    BpPeer *empty = NULL;
    for (size_t i = 0; i < PEER_LIMIT; i++) {
        BpPeer *peer = &router->peers[i];
        if (same_target(peer->target, target)) {
            return peer;
        }
        if (!peer->target.connection_id && !empty) {
            empty = peer;
        }
    }
    if (allocate) {
        return empty;
    }
    return NULL;
}

/** @brief Tạo trạng thái BP với reactor mượn cùng luồng.
 * @param[in] reactor Reactor do caller sở hữu và giữ sống trong thời gian dùng router.
 * @return Router thuộc caller, cần dọn bằng bp_router_free; NULL nếu thiếu bộ nhớ.
 */
BpRouter *bp_router_create(Reactor *reactor) {
    BpRouter *router = calloc(1, sizeof *router);
    if (router) {
        router->reactor = reactor;
    }
    return router;
}

/** @brief Dọn toàn bộ vé và grant khi phiên BP kết thúc; reactor vẫn do caller sở hữu.
 * @param[in] router Router cần giải phóng khi phiên BP đã dừng.
 */
void bp_router_free(BpRouter *router) {
    free(router);
}

/** @brief Giữ command bytes và một response reservation trước khi request vào BP FIFO.
 * @param[in,out] router Router giữ vé và ngân sách BP.
 * @param[in] target Định danh TCP peer đã nhận request.
 * @param[in] request NET request đã qua validator; chỉ mượn, router sao chép ba trường đối chiếu.
 * @param[in] bp_bytes Kích thước frame request BP đã encode, gồm header.
 * @return true nếu giữ đủ hai khoản; false giữ nguyên ngân sách.
 */
bool bp_router_reserve(BpRouter *router, ReactorTarget target, const cJSON *request, size_t bp_bytes) {
    if (bp_bytes <= HEADER_BYTES || bp_bytes > RESPONSE_BYTES ||
        bp_bytes > ORDINARY_BYTES - router->command_bytes ||
        router->response_frames + router->event_frames >= ORDINARY_FRAMES ||
        router->response_frames >= (ORDINARY_BYTES - router->event_bytes) / RESPONSE_BYTES) {
        return false;
    }
    BpPeer *peer = find_mirror(router, target, false);
    const char *request_id = field_text(request, "request_id");
    if ((peer && peer->close_after_ack) || find_ticket(router, target, request_id)) {
        return false;
    }
    for (size_t i = 0; i < TICKET_LIMIT; i++) {
        BpTicket *ticket = &router->tickets[i];
        if (!ticket->bytes) {
            ticket->target = target;
            ticket->bytes = bp_bytes;
            /* NET validator đã giới hạn chiều dài cả ba trường. */
            strcpy(ticket->request_id, request_id);
            strcpy(ticket->type, field_text(request, "type"));
            strcpy(ticket->operation_id, field_text(request, "operation_id"));
            router->command_bytes += bp_bytes;
            router->response_frames++;
            return true;
        }
    }
    return false;
}

/** @brief Trả hai khoản giữ cùng lúc, và làm trống slot để không thể trả lần hai.
 * @param[in,out] router Router giữ bộ đếm command và response.
 * @param[in,out] ticket Vé đang giữ thuộc router; slot trống sau lời gọi.
 */
static void release_ticket(BpRouter *router, BpTicket *ticket) {
    router->command_bytes -= ticket->bytes;
    router->response_frames--;
    ticket->bytes = 0;
}

/** @brief Hoàn tác vé khi frame chắc chắn chưa ghi vào pipe và đã được gỡ khỏi FIFO.
 * @param[in,out] router Router đang giữ vé.
 * @param[in] target Định danh kết nối của request đã gỡ.
 * @param[in] request_id ID request đã gỡ, caller chỉ mượn chuỗi trong lời gọi.
 * @return true nếu tìm thấy và trả vé; false nếu vé đã vắng.
 */
bool bp_router_cancel_unsent(BpRouter *router, ReactorTarget target, const char *request_id) {
    BpTicket *ticket = find_ticket(router, target, request_id);
    if (!ticket) {
        return false;
    }
    release_ticket(router, ticket);
    return true;
}

/** @brief Xóa mirror khi đóng TCP; giữ vé để đối chiếu response kể cả khi fd được tái sử dụng.
 * @param[in,out] router Router giữ mirror và vé request.
 * @param[in] target Định danh kết nối vừa đóng.
 */
void bp_router_peer_closed(BpRouter *router, ReactorTarget target) {
    BpPeer *peer = find_mirror(router, target, false);
    if (peer) {
        *peer = (BpPeer){0};
    }
}

/** @brief Trừ ngân sách còn trống trước khi caller enqueue event_credit.
 * @param[in,out] router Router giữ ngân sách completion.
 * @param[in] frames Số slot event cấp thêm.
 * @param[in] bytes Số byte frame event cấp thêm, tính cả header.
 * @return true nếu giữ đủ grant; false giữ nguyên ngân sách.
 */
bool bp_router_grant_events(BpRouter *router, size_t frames, size_t bytes) {
    if (frames > EVENT_FRAMES - router->event_frames ||
        frames > ORDINARY_FRAMES - router->event_frames - router->response_frames ||
        bytes > ORDINARY_BYTES - router->event_bytes - router->response_frames * RESPONSE_BYTES) {
        return false;
    }
    router->event_frames += frames;
    router->event_bytes += bytes;
    return true;
}

/** @brief Hoàn tác grant do caller vừa giữ nhưng chưa đưa vào FIFO control.
 * @param[in,out] router Router đã giữ grant.
 * @param[in] frames Số slot của grant chưa enqueue.
 * @param[in] bytes Số byte của chính grant đó.
 */
void bp_router_cancel_grant(BpRouter *router, size_t frames, size_t bytes) {
    router->event_frames -= frames;
    router->event_bytes -= bytes;
}

/** @brief Áp quyền mới ngay; nếu quota unauth đầy thì giữ socket tới ACK logout hoặc close.
 * @param[in,out] router Router cập nhật mirror và quota qua reactor.
 * @param[in] target Định danh peer nhận binding.
 * @param[in] root BP binding đã validate, chỉ mượn trong lời gọi.
 * @return BP_CONTROL khi áp binding, BP_DROPPED nếu peer cũ, BP_INVALID khi sai contract.
 */
static BpRouteStatus apply_binding(BpRouter *router, ReactorTarget target, const cJSON *root) {
    uint64_t epoch = strtoumax(field_text(root, "binding_epoch"), NULL, 10);
    bool authenticated = cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(root, "authenticated"));
    bool has_user = *field_text(root, "user_id") != '\0';
    if (authenticated != has_user || (authenticated && epoch == 0)) {
        return BP_INVALID;
    }
    ReactorPeerStats stats;
    if (!reactor_peer_stats(router->reactor, target, &stats)) {
        return BP_DROPPED;
    }
    BpPeer *peer = find_mirror(router, target, true);
    if (!peer) {
        return BP_INVALID;
    }
    peer->target = target;
    peer->epoch = epoch;
    peer->authenticated = authenticated;
    peer->close_after_ack = !reactor_set_authenticated(router->reactor, target, authenticated);
    return BP_CONTROL;
}

/** @brief Kiểm đủ metadata vé trước khi gửi hoặc loại response, rồi thu hồi credit đúng một lần.
 * @param[in,out] router Router giữ vé và dùng reactor để gửi hoặc loại response.
 * @param[in] target Định danh kết nối của response.
 * @param[in] root BP response đã validate, caller vẫn sở hữu tree.
 * @param[in] epoch Authority epoch của response; 0 tương ứng null.
 * @return BP_SENT, BP_DROPPED hoặc BP_INVALID khi vé hay response sai contract.
 */
static BpRouteStatus route_response(BpRouter *router, ReactorTarget target, const cJSON *root, uint64_t epoch) {
    const cJSON *payload = cJSON_GetObjectItemCaseSensitive(root, "payload");
    /* Bước 1: Tìm đúng vé qua target và request_id, rồi kiểm type và operation_id. */
    BpTicket *ticket = find_ticket(router, target, field_text(payload, "request_id"));
    if (!ticket || strcmp(ticket->type, field_text(payload, "type")) != 0 ||
        strcmp(ticket->operation_id, field_text(payload, "operation_id")) != 0) {
        return BP_INVALID;
    }
    bool terminal = cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(root, "terminal_auth"));
    bool logout = strcmp(ticket->type, "auth.logout") == 0;
    if (terminal && (!cJSON_IsTrue(cJSON_GetObjectItemCaseSensitive(payload, "ok")) ||
        (!logout && strcmp(ticket->type, "auth.login") != 0 && strcmp(ticket->type, "auth.resume") != 0))) {
        return BP_INVALID;
    }
    BpPeer *peer = find_mirror(router, target, false);
    bool close_after_ack = peer && peer->close_after_ack;
    uint64_t current_epoch = 0;
    if (peer) {
        current_epoch = peer->epoch;
    }
    /* Bước 2: Lọc response theo phiên hiện tại. ACK đổi phiên đi theo diện terminal
     * vì binding có thể đã chuyển epoch trước khi ACK tới. */
    bool deliver = terminal || (epoch == current_epoch && !close_after_ack);
    ReactorSend result;
    if (deliver) {
        result = reactor_send(router->reactor, target, payload);
    } else {
        result = reactor_discard_response(router->reactor, target, payload);
    }
    if (result == REACTOR_INVALID) {
        return BP_INVALID;
    }
    release_ticket(router, ticket);
    /* Bước 3: Trả credit kể cả khi bỏ response. Nếu cần đóng sau logout,
     * chờ TCP đẩy ACK đã xếp hàng rồi mới đóng socket. */
    if (result == REACTOR_SENT && deliver && terminal && logout && close_after_ack) {
        reactor_close_after_flush(router->reactor, target, "UNAUTH_LIMIT");
    }
    if (result == REACTOR_SENT && deliver) {
        return BP_SENT;
    }
    return BP_DROPPED;
}

/** @brief Dựng NET event cho binding hiện tại; trừ credit sau khi TX nhận hoặc đã loại target.
 * @param[in,out] router Router giữ grant và sequence theo kết nối.
 * @param[in] target Định danh kết nối nhận event.
 * @param[in] root BP event đã validate; body mượn tới khi reactor encode xong.
 * @param[in] epoch Authority epoch của event.
 * @param[in] frame_bytes Số byte thực tế của BP event, gồm header.
 * @return Kết quả route và số byte event có thể cấp lại sau khi gửi hoặc loại.
 */
static BpRouteResult route_event(BpRouter *router, ReactorTarget target, const cJSON *root, uint64_t epoch,
                                 size_t frame_bytes) {
    if (!router->event_frames || frame_bytes > router->event_bytes) {
        return (BpRouteResult){BP_INVALID, 0};
    }
    BpRouteStatus status = BP_DROPPED;
    BpPeer *peer = find_mirror(router, target, false);
    if (peer && peer->authenticated && peer->epoch == epoch) {
        if (peer->event_seq == UINT64_MAX) {
            return (BpRouteResult){BP_INVALID, 0};
        }
        char seq[21];
        snprintf(seq, sizeof seq, "%" PRIu64, ++peer->event_seq);
        cJSON *event = cJSON_CreateObject();
        if (!event || !cJSON_AddNumberToObject(event, "v", 1) ||
            !cJSON_AddStringToObject(event, "kind", "event") ||
            !cJSON_AddStringToObject(event, "type", field_text(root, "type")) ||
            !cJSON_AddStringToObject(event, "event_seq", seq) ||
            !cJSON_AddItemReferenceToObject(event, "body", cJSON_GetObjectItemCaseSensitive(root, "body"))) {
            cJSON_Delete(event);
            return (BpRouteResult){BP_INVALID, 0};
        }
        ReactorSend result = reactor_send(router->reactor, target, event);
        cJSON_Delete(event);
        if (result == REACTOR_INVALID) {
            return (BpRouteResult){BP_INVALID, 0};
        }
        if (result == REACTOR_SENT) {
            status = BP_SENT;
        }
    }
    router->event_frames--;
    router->event_bytes -= frame_bytes;
    return (BpRouteResult){status, frame_bytes};
}

/** @brief Validate một payload BP, xử lý đồng bộ rồi dọn tree; không giữ queue control RX riêng.
 * @param[in,out] router Router cập nhật mirror, vé hoặc grant trên luồng reactor.
 * @param[in] payload Buffer JSON mượn từ RX_BP, không gồm header.
 * @param[in] length Số byte của payload.
 * @return Kết quả route; BP_INVALID yêu cầu launcher dừng phiên BP.
 */
BpRouteResult bp_router_route(BpRouter *router, const void *payload, size_t length) {
    cJSON *root = NULL;
    BpRouteResult result = {BP_INVALID, 0};
    if (json_decode_channel(payload, length, VALID_BP, &root) != VALID_OK) {
        return result;
    }
    if (validate_envelope(root, VALID_BP).status == VALID_OK) {
        const char *kind = field_text(root, "kind");
        ReactorTarget target = {0};
        const cJSON *generation = cJSON_GetObjectItemCaseSensitive(root, "generation");
        if (generation) {
            target.connection_id = strtoumax(field_text(root, "connection_id"), NULL, 10);
            target.generation = (uint32_t)generation->valueint;
        }
        uint64_t epoch = strtoumax(field_text(root, "authority_epoch"), NULL, 10);
        if (strcmp(kind, "binding") == 0) {
            result.status = apply_binding(router, target, root);
        } else if (strcmp(kind, "response") == 0) {
            result.status = route_response(router, target, root, epoch);
        } else if (strcmp(kind, "event") == 0) {
            result = route_event(router, target, root, epoch, length + HEADER_BYTES);
        } else if (strcmp(kind, "close") == 0) {
            reactor_close(router->reactor, target, field_text(root, "reason"));
            bp_router_peer_closed(router, target);
            result.status = BP_CONTROL;
        } else if (strcmp(kind, "stopped") == 0) {
            result.status = BP_STOPPED;
        }
    }
    cJSON_Delete(root);
    return result;
}
