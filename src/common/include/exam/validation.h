/** @file validation.h
 * @brief Guard JSON, helper schema và envelope C theo C09.
 */
#ifndef EXAM_VALIDATION_H
#define EXAM_VALIDATION_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <cJSON.h>

typedef enum { VALID_NET, VALID_IPC, VALID_BP } ValidationChannel;
typedef enum {
    VALID_OK, VALID_LENGTH, VALID_UTF8, VALID_JSON, VALID_STRING_ESCAPE,
    VALID_DEPTH, VALID_ROOT, VALID_DUPLICATE_KEY, VALID_NO_MEMORY,
    VALID_ENVELOPE, VALID_UNSUPPORTED_VERSION, VALID_BODY
} ValidationStatus;

typedef struct {
    ValidationStatus status;
    const char *field; /* Tên schema hằng, không chứa dữ liệu input. */
} ValidationError;

/* Input là con trỏ hợp lệ cho length byte, out khác NULL; không cần NUL kết thúc. Thành công: caller sở hữu *out và gọi
 * cJSON_Delete. Thất bại: *out=NULL. Config dùng schema riêng sau json_decode;
 * max_bytes/depth do boundary nội bộ chọn, không lấy từ peer.
 */
ValidationStatus json_decode(const void *bytes, size_t length, size_t max_bytes,
                             size_t max_depth, cJSON **out);
ValidationStatus json_decode_channel(const void *bytes, size_t length, ValidationChannel channel, cJSON **out);
const char *validation_reason(ValidationStatus status);

/* Schema helpers nhận tree đã qua json_decode, không sửa/sở hữu tree. field trỏ tên hằng do caller cung cấp.
 * Integer kiểm double hữu hạn/nguyên/khoảng trước cast. ID giữ string, không
 * chuyển qua double. Các số schema giới hạn trong safe integer JS.
 */
bool json_exact_keys(const cJSON *value, const char *const *required, size_t required_count,
                     const char *const *optional, size_t optional_count, ValidationError *error);
bool json_integer(const cJSON *value, double min, double max);
bool json_text(const cJSON *value, size_t min_bytes, size_t max_bytes);
bool json_id(const cJSON *value, bool nullable);
bool json_hex_id(const cJSON *value);

/* Root đã qua json_decode_channel. Không kiểm schema body nghiệp vụ, authority,
 * correlation hoặc thực thi lệnh. VALID_BODY: envelope đủ tin cậy, handler trả
 * INVALID_ARGUMENT; VERSION: phản hồi UNSUPPORTED_VERSION nếu có thể rồi đóng;
 * lỗi còn lại đóng kênh. Caller luôn giữ ownership root.
 */
/** @brief Tra whitelist type hiện có; dùng lọc tên lệnh diagnostic, không cấp quyền nghiệp vụ. */
bool json_known_type(const char *type, ValidationChannel channel);

ValidationError validate_envelope(const cJSON *root, ValidationChannel channel);
#endif
