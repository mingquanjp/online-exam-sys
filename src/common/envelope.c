/** @file envelope.c
 * @brief Kiểm tra schema của envelope theo kênh và chiều truyền trước khi chuyển cho bên xử lý.
 */

#include "exam/validation.h"

#include <arpa/inet.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>

static const char *write_types[] = {
    "room.create", "room.configure", "room.join", "room.leave", "room.cancel", "room.start", "room.end",
    "admin.topic.create", "admin.topic.update", "admin.question.create", "admin.question.update",
    "practice.start", "answer.save", "attempt.submit"
};
static const char *read_types[] = {
    "state.get", "operation.get", "room.list", "room.get", "catalog.list", "admin.topic.list",
    "admin.question.list", "attempt.get", "attempt.items", "result.get", "result.items",
    "room.results", "history.list", "auth.register", "auth.login", "auth.logout"
};
static const char *local_types[] = {"local.connect", "local.status", "local.shutdown"};

/** @brief So literal sau kiểm kiểu; không dereference valuestring của number/null. */
static bool literal(const cJSON *value, const char *expected) {
    return cJSON_IsString(value) && strcmp(value->valuestring, expected) == 0;
}

/** @brief Kiểm whitelist tĩnh, không ánh xạ type input thành tên hàm để gọi tùy ý. */
static bool contains(const char *value, const char *const *list, size_t length) {
    for (size_t i = 0; i < length; i++) {
        if (strcmp(value, list[i]) == 0) {
            return true;
        }
    }
    return false;
}

/** @brief Trả lỗi boundary với field hằng; schema body được handler kiểm riêng. */
static ValidationError invalid(const char *field) {
    return (ValidationError){VALID_ENVELOPE, field};
}

/**
 * @brief Tra whitelist dùng cho validation và lọc tên lệnh log, không cấp quyền nghiệp vụ.
 * @param[in] type Chuỗi NUL-terminated đã kiểm, không NULL; caller sở hữu.
 * @param[in] channel Kênh NET hoặc IPC để chọn nhóm lệnh control/local.
 * @return true nếu type đã biết; NET chưa biết vẫn có thể nhận INVALID_ARGUMENT.
 */
bool json_known_type(const char *type, ValidationChannel channel) {
    if (contains(type, write_types, sizeof(write_types) / sizeof(write_types[0])) ||
        contains(type, read_types, sizeof(read_types) / sizeof(read_types[0]))) {
        return true;
    }
    return channel == VALID_IPC ? contains(type, local_types, 3) :
        strcmp(type, "auth.resume") == 0 || strcmp(type, "sys.hello") == 0 || strcmp(type, "sys.ping") == 0;
}

/** @brief cJSON serialize số vô hạn thành null; chặn trước khi làm đổi dữ liệu qua BP.
 * @note Chỉ kiểm khả năng biểu diễn số, không kiểm schema body thay handler TS.
 */
static bool finite_numbers(const cJSON *value) {
    if (cJSON_IsNumber(value) && !isfinite(value->valuedouble)) {
        return false;
    }
    const cJSON *child;
    cJSON_ArrayForEach(child, value) {
        if (!finite_numbers(child)) {
            return false;
        }
    }
    return true;
}

/** @brief Request đủ envelope giữ body nguyên trạng; unknown NET type để dispatcher trả lỗi tương quan. */
static ValidationError request(const cJSON *root, ValidationChannel channel) {
    const char *required[] = {"v", "kind", "request_id", "type", "operation_id", "body"};
    ValidationError error;
    if (!json_exact_keys(root, required, 6, NULL, 0, &error)) {
        return invalid(error.field);
    }
    const cJSON *version = cJSON_GetObjectItemCaseSensitive(root, "v");
    const cJSON *type = cJSON_GetObjectItemCaseSensitive(root, "type");
    const cJSON *operation = cJSON_GetObjectItemCaseSensitive(root, "operation_id");
    if (!json_integer(version, 1, 2147483647)) {
        return invalid("v");
    }
    if (!json_hex_id(cJSON_GetObjectItemCaseSensitive(root, "request_id"))) {
        return invalid("request_id");
    }
    if (!json_text(type, 1, 64)) {
        return invalid("type");
    }
    if (!cJSON_IsNull(operation) && !json_hex_id(operation)) {
        return invalid("operation_id");
    }
    bool write = contains(type->valuestring, write_types, sizeof(write_types) / sizeof(write_types[0]));
    bool has_operation = !cJSON_IsNull(operation);
    if ((json_known_type(type->valuestring, VALID_NET) || json_known_type(type->valuestring, VALID_IPC)) &&
        write != has_operation) {
        return invalid("operation_id");
    }
    if (version->valuedouble != 1) {
        return (ValidationError){VALID_UNSUPPORTED_VERSION, "v"};
    }
    if (channel == VALID_IPC && !json_known_type(type->valuestring, channel)) {
        return (ValidationError){VALID_BODY, "type"};
    }
    if (!finite_numbers(cJSON_GetObjectItemCaseSensitive(root, "body"))) {
        return (ValidationError){VALID_BODY, "body"};
    }
    return (ValidationError){VALID_OK, NULL};
}

/** @brief Kiểm error base; nội dung details và code cụ thể do owner handler quyết định. */
static bool error_dto(const cJSON *value) {
    const char *required[] = {"code", "message", "retry_after_ms", "details"};
    ValidationError error;
    if (!json_exact_keys(value, required, 4, NULL, 0, &error)) {
        return false;
    }
    const cJSON *code = cJSON_GetObjectItemCaseSensitive(value, "code");
    const cJSON *retry = cJSON_GetObjectItemCaseSensitive(value, "retry_after_ms");
    if (!json_text(code, 1, 64)) {
        return false;
    }
    const char *text = code->valuestring;
    if (text[0] < 'A' || text[0] > 'Z' || strspn(text, "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_") != strlen(text)) {
        return false;
    }
    return json_text(cJSON_GetObjectItemCaseSensitive(value, "message"), 1, 65536) &&
        (cJSON_IsNull(retry) || json_integer(retry, 0, 9007199254740991.0)) &&
        cJSON_IsObject(cJSON_GetObjectItemCaseSensitive(value, "details"));
}

/** @brief Response lỗi type NET/IPC giữ tương quan; LOCAL_* chỉ hợp lệ trên IPC. */
static ValidationError response(const cJSON *root, ValidationChannel channel) {
    const char *required[] = {"v", "kind", "request_id", "type", "operation_id", "ok", "effect", "replayed", "body", "error"};
    ValidationError error;
    if (!json_exact_keys(root, required, 10, NULL, 0, &error)) {
        return invalid(error.field);
    }
    if (!json_integer(cJSON_GetObjectItemCaseSensitive(root, "v"), 1, 1)) {
        return invalid("v");
    }
    if (!json_hex_id(cJSON_GetObjectItemCaseSensitive(root, "request_id"))) {
        return invalid("request_id");
    }
    const cJSON *type = cJSON_GetObjectItemCaseSensitive(root, "type");
    const cJSON *operation = cJSON_GetObjectItemCaseSensitive(root, "operation_id");
    const cJSON *ok = cJSON_GetObjectItemCaseSensitive(root, "ok");
    const cJSON *effect = cJSON_GetObjectItemCaseSensitive(root, "effect");
    const cJSON *body = cJSON_GetObjectItemCaseSensitive(root, "body");
    const cJSON *failure = cJSON_GetObjectItemCaseSensitive(root, "error");
    if (!json_text(type, 1, 64)) {
        return invalid("type");
    }
    if (!cJSON_IsNull(operation) && !json_hex_id(operation)) {
        return invalid("operation_id");
    }
    if (!cJSON_IsBool(ok)) {
        return invalid("ok");
    }
    if (!cJSON_IsBool(cJSON_GetObjectItemCaseSensitive(root, "replayed"))) {
        return invalid("replayed");
    }
    if (!literal(effect, "NONE") && !literal(effect, "APPLIED") && !literal(effect, "UNKNOWN")) {
        return invalid("effect");
    }
    bool unsupported_type_error = false;
    if (cJSON_IsTrue(ok)) {
        if (!cJSON_IsObject(body) || !cJSON_IsNull(failure)) {
            return invalid("body");
        }
    } else {
        if (!cJSON_IsNull(body) || !error_dto(failure)) {
            return invalid("error");
        }
        const cJSON *code = cJSON_GetObjectItemCaseSensitive(failure, "code");
        if (channel != VALID_IPC && strncmp(code->valuestring, "LOCAL_", 6) == 0) {
            return invalid("code");
        }
        unsupported_type_error = literal(code, "INVALID_ARGUMENT");
    }
    if (!unsupported_type_error && !json_known_type(type->valuestring, channel)) {
        return invalid("type");
    }
    if (!finite_numbers(root)) {
        return invalid("body");
    }
    return (ValidationError){VALID_OK, NULL};
}

/** @brief Event base theo whitelist; event_seq giữ decimal string không mất chính xác. */
static ValidationError event(const cJSON *root, ValidationChannel channel) {
    const char *required[] = {"v", "kind", "type", "event_seq", "body"};
    ValidationError error;
    if (!json_exact_keys(root, required, 5, NULL, 0, &error)) {
        return invalid(error.field);
    }
    const cJSON *type = cJSON_GetObjectItemCaseSensitive(root, "type");
    const cJSON *seq = cJSON_GetObjectItemCaseSensitive(root, "event_seq");
    if (!json_integer(cJSON_GetObjectItemCaseSensitive(root, "v"), 1, 1)) {
        return invalid("v");
    }
    bool common = literal(type, "room.changed") || literal(type, "attempt.changed");
    bool specific = channel == VALID_IPC ? literal(type, "local.ready") || literal(type, "local.connection_changed") || literal(type, "local.auth_changed") : literal(type, "session.revoked");
    if (!common && !specific) {
        return invalid("type");
    }
    if (!json_text(seq, 1, 65536)) {
        return invalid("event_seq");
    }
    size_t length = strlen(seq->valuestring);
    if ((length > 1 && seq->valuestring[0] == '0') || strspn(seq->valuestring, "0123456789") != length) {
        return invalid("event_seq");
    }
    if (!cJSON_IsObject(cJSON_GetObjectItemCaseSensitive(root, "body")) ||
        !finite_numbers(cJSON_GetObjectItemCaseSensitive(root, "body"))) {
        return invalid("body");
    }
    return (ValidationError){VALID_OK, NULL};
}

/** @brief Kiểm subtree depth trước serialize, root payload NET được tính lại từ 1. */
static bool depth_ok(const cJSON *value, size_t depth, size_t max_depth) {
    if (!cJSON_IsArray(value) && !cJSON_IsObject(value)) {
        return true;
    }
    if (++depth > max_depth) {
        return false;
    }
    const cJSON *child;
    cJSON_ArrayForEach(child, value) {
        if (!depth_ok(child, depth, max_depth)) {
            return false;
        }
    }
    return true;
}

/** @brief Dùng serializer cJSON thật để kiểm byte output; giải phóng ngay buffer tạm. */
static ValidationStatus encoded_size(const cJSON *value, size_t max_bytes) {
    char *encoded = cJSON_PrintUnformatted(value);
    if (encoded == NULL) {
        return VALID_NO_MEMORY;
    }
    bool fits = strlen(encoded) <= max_bytes;
    cJSON_free(encoded);
    return fits ? VALID_OK : VALID_LENGTH;
}

/** @brief Kiểm kích thước NET event tối thiểu bằng serializer có sẵn; consumer vẫn kiểm event_seq thật. */
static ValidationStatus event_size(const cJSON *type, const cJSON *body) {
    cJSON *wire = cJSON_CreateObject();
    if (wire == NULL) {
        return VALID_NO_MEMORY;
    }
    bool built = cJSON_AddNumberToObject(wire, "v", 1) != NULL &&
        cJSON_AddStringToObject(wire, "kind", "event") != NULL &&
        cJSON_AddStringToObject(wire, "type", type->valuestring) != NULL &&
        cJSON_AddStringToObject(wire, "event_seq", "1") != NULL &&
        cJSON_AddItemReferenceToObject(wire, "body", (cJSON *)body);
    ValidationStatus status = built ? encoded_size(wire, 65536) : VALID_NO_MEMORY;
    cJSON_Delete(wire);
    return status;
}

/** @brief BP fields phẳng theo từng kind, không thêm routing/authority hoặc dispatcher ở validator. */
static ValidationError bridge(const cJSON *root) {
    const cJSON *kind = cJSON_GetObjectItemCaseSensitive(root, "kind");
    if (!json_text(kind, 1, 64)) {
        return invalid("kind");
    }
    const char *required[9] = {"bridge_v", "kind"};
    size_t count = 2;
    if (literal(kind, "init")) {
        required[count++] = "server_config_path";
    } else if (literal(kind, "ready")) {
        required[count++] = "server_instance_id";
        required[count++] = "protocol_version";
        required[count++] = "bridge_max_payload_bytes";
    } else if (literal(kind, "event_credit")) {
        required[count++] = "frames";
        required[count++] = "bytes";
    } else if (literal(kind, "shutdown") || literal(kind, "stopped")) { /* Không có field ngoài version/kind. */
    } else {
        required[count++] = "connection_id"; required[count++] = "generation";
        if (literal(kind, "opened")) {
            required[count++] = "peer_ip";
        } else if (literal(kind, "request")) {
            required[count++] = "payload";
        } else if (literal(kind, "response")) {
            required[count++] = "authority_epoch";
            required[count++] = "terminal_auth";
            required[count++] = "payload";
        } else if (literal(kind, "closed") || literal(kind, "close")) {
            required[count++] = "reason";
        } else if (literal(kind, "binding")) {
            required[count++] = "user_id";
            required[count++] = "binding_epoch";
            required[count++] = "authenticated";
        } else if (literal(kind, "event")) {
            required[count++] = "authority_epoch";
            required[count++] = "type";
            required[count++] = "body";
        } else {
            return invalid("kind");
        }
    }
    ValidationError error;
    if (!json_exact_keys(root, required, count, NULL, 0, &error)) {
        return invalid(error.field);
    }
    if (!json_integer(cJSON_GetObjectItemCaseSensitive(root, "bridge_v"), 1, 1)) {
        return invalid("bridge_v");
    }
    const cJSON *connection = cJSON_GetObjectItemCaseSensitive(root, "connection_id");
    const cJSON *generation = cJSON_GetObjectItemCaseSensitive(root, "generation");
    const cJSON *epoch = cJSON_GetObjectItemCaseSensitive(root, "authority_epoch");
    if (connection != NULL && !json_id(connection, false)) {
        return invalid("connection_id");
    }
    if (generation != NULL && !json_integer(generation, 1, 2147483647)) {
        return invalid("generation");
    }
    if (epoch != NULL && !json_id(epoch, true)) {
        return invalid("authority_epoch");
    }
    const cJSON *reason = cJSON_GetObjectItemCaseSensitive(root, "reason");
    if (reason != NULL && !json_text(reason, 1, 64)) {
        return invalid("reason");
    }
    if (literal(kind, "init")) {
        const cJSON *path = cJSON_GetObjectItemCaseSensitive(root, "server_config_path");
        if (!json_text(path, 1, 4096) || path->valuestring[0] != '/') {
            return invalid("server_config_path");
        }
    } else if (literal(kind, "ready")) {
        if (!json_hex_id(cJSON_GetObjectItemCaseSensitive(root, "server_instance_id")) ||
            !json_integer(cJSON_GetObjectItemCaseSensitive(root, "protocol_version"), 1, 1) ||
            !json_integer(cJSON_GetObjectItemCaseSensitive(root, "bridge_max_payload_bytes"), 69632, 69632)) {
            return invalid("ready");
        }
    } else if (literal(kind, "event_credit")) {
        if (!json_integer(cJSON_GetObjectItemCaseSensitive(root, "frames"), 0, 960) ||
            !json_integer(cJSON_GetObjectItemCaseSensitive(root, "bytes"), 0, 7864320)) {
            return invalid("event_credit");
        }
    } else if (literal(kind, "opened")) {
        const cJSON *ip = cJSON_GetObjectItemCaseSensitive(root, "peer_ip");
        unsigned char address[16];
        if (!json_text(ip, 1, 45) || (inet_pton(AF_INET, ip->valuestring, address) != 1 && inet_pton(AF_INET6, ip->valuestring, address) != 1)) {
            return invalid("peer_ip");
        }
    } else if (literal(kind, "binding")) {
        if (!json_id(cJSON_GetObjectItemCaseSensitive(root, "user_id"), true) ||
            !json_id(cJSON_GetObjectItemCaseSensitive(root, "binding_epoch"), true) ||
            !cJSON_IsBool(cJSON_GetObjectItemCaseSensitive(root, "authenticated"))) {
            return invalid("binding");
        }
    } else if (literal(kind, "request") || literal(kind, "response")) {
        const cJSON *payload = cJSON_GetObjectItemCaseSensitive(root, "payload");
        if (!depth_ok(payload, 0, 16)) {
            return (ValidationError){VALID_DEPTH, "payload"};
        }
        if (literal(kind, "request")) {
            if (!literal(cJSON_GetObjectItemCaseSensitive(payload, "kind"), "request")) {
                return invalid("payload");
            }
            error = request(payload, VALID_NET);
            const cJSON *type = cJSON_GetObjectItemCaseSensitive(payload, "type");
            if (literal(type, "sys.hello") || literal(type, "sys.ping")) {
                return invalid("type");
            }
        } else {
            if (!cJSON_IsBool(cJSON_GetObjectItemCaseSensitive(root, "terminal_auth")) ||
                !literal(cJSON_GetObjectItemCaseSensitive(payload, "kind"), "response")) {
                return invalid("payload");
            }
            error = response(payload, VALID_NET);
        }
        if (error.status != VALID_OK) {
            return error;
        }
        ValidationStatus size = encoded_size(payload, 65536);
        if (size != VALID_OK) {
            return (ValidationError){size, "payload"};
        }
    } else if (literal(kind, "event")) {
        const cJSON *type = cJSON_GetObjectItemCaseSensitive(root, "type");
        const cJSON *body = cJSON_GetObjectItemCaseSensitive(root, "body");
        if (!json_id(epoch, false) || (!literal(type, "room.changed") && !literal(type, "attempt.changed")) || !cJSON_IsObject(body) || !finite_numbers(body)) {
            return invalid("event");
        }
        if (!depth_ok(body, 1, 16)) {
            return (ValidationError){VALID_DEPTH, "body"};
        }
        ValidationStatus size = event_size(type, body);
        if (size != VALID_OK) {
            return (ValidationError){size, "body"};
        }
    }
    /* Metadata không tính payload/body: dùng references của cJSON, không copy cây lớn. */
    cJSON *metadata = cJSON_CreateObject();
    if (metadata == NULL) {
        return (ValidationError){VALID_NO_MEMORY, NULL};
    }
    const cJSON *child;
    cJSON_ArrayForEach(child, root) {
        if (strcmp(child->string, "payload") == 0 || strcmp(child->string, "body") == 0) {
            continue;
        }
        if (!cJSON_AddItemReferenceToObject(metadata, child->string, (cJSON *)child)) {
            cJSON_Delete(metadata);
            return (ValidationError){VALID_NO_MEMORY, NULL};
        }
    }
    ValidationStatus status = encoded_size(metadata, 4096);
    cJSON_Delete(metadata);
    return (ValidationError){status, status == VALID_OK ? NULL : "metadata"};
}

/** @brief Dispatch validator theo kênh/kind, không đọc socket hoặc chạy handler.
 * @param[in] root Tree borrowed đã qua json_decode_channel của đúng kênh.
 * @param[in] channel Kênh NET/IPC/BP do caller nội bộ xác định.
 * @return Trạng thái và field hằng; caller vẫn sở hữu root kể cả khi lỗi.
 */
ValidationError validate_envelope(const cJSON *root, ValidationChannel channel) {
    if (!cJSON_IsObject(root)) {
        return invalid("envelope");
    }
    if (channel == VALID_BP) {
        return bridge(root);
    }
    const cJSON *kind = cJSON_GetObjectItemCaseSensitive(root, "kind");
    if (literal(kind, "request")) {
        return request(root, channel);
    }
    if (literal(kind, "response")) {
        return response(root, channel);
    }
    if (literal(kind, "event")) {
        return event(root, channel);
    }
    return invalid("kind");
}
