/** @file validation.c
 * @brief Kiểm dữ liệu JSON ở mức byte và cung cấp accessor dùng chung cho schema C.
 */

#include "exam/validation.h"

#include <math.h>
#include <stdlib.h>
#include <string.h>

/** @brief Nhận đúng bốn whitespace của JSON, không phụ thuộc locale tiến trình. */
static bool whitespace(unsigned char byte) {
    return byte == ' ' || byte == '\t' || byte == '\r' || byte == '\n';
}

/** @brief Kiểm UTF-8 scalar bằng các khoảng byte; không decode/copy chuỗi hay đổi locale. */
static bool utf8(const unsigned char *bytes, size_t length) {
    for (size_t i = 0; i < length;) {
        unsigned char first = bytes[i++];
        if (first < 0x80) {
            continue;
        }
        size_t rest;
        unsigned char low = 0x80, high = 0xbf;
        if (first >= 0xc2 && first <= 0xdf) {
            rest = 1;
        } else if (first >= 0xe0 && first <= 0xef) {
            rest = 2;
            if (first == 0xe0) {
                low = 0xa0;
            }
            if (first == 0xed) {
                high = 0x9f; /* Không nhận surrogate encode trực tiếp. */
            }
        } else if (first >= 0xf0 && first <= 0xf4) {
            rest = 3;
            if (first == 0xf0) {
                low = 0x90;
            }
            if (first == 0xf4) {
                high = 0x8f;
            }
        } else {
            return false;
        }
        if (length - i < rest || bytes[i] < low || bytes[i] > high) {
            return false;
        }
        i++;
        for (size_t j = 1; j < rest; j++, i++) {
            if (bytes[i] < 0x80 || bytes[i] > 0xbf) {
                return false;
            }
        }
    }
    return true;
}

/** @brief Đọc bốn hex đã có đủ byte, dùng để chặn NUL/surrogate trước cJSON. */
static bool hex4(const unsigned char *bytes, unsigned *value) {
    char token[5];
    memcpy(token, bytes, 4);
    token[4] = '\0';
    if (strspn(token, "0123456789abcdefABCDEF") != 4) {
        return false;
    }
    *value = (unsigned)strtoul(token, NULL, 16); /* Bốn hex đã kiểm, không thể tràn unsigned. */
    return true;
}

/** @brief Guard token string; cJSON vẫn chịu trách nhiệm tạo/decode chuỗi.
 * @param[in,out] offset Bắt đầu tại quote, kết thúc ngay sau quote đóng.
 * @return Lỗi JSON hoặc escape; không trả dữ liệu bí mật trong diagnostic.
 */
static ValidationStatus string_token(const unsigned char *bytes, size_t length, size_t *offset) {
    (*offset)++;
    while (*offset < length) {
        unsigned char byte = bytes[(*offset)++];
        if (byte == '"') {
            return VALID_OK;
        }
        if (byte < 0x20) {
            return VALID_JSON;
        }
        if (byte != '\\') {
            continue;
        }
        if (*offset == length) {
            return VALID_JSON;
        }
        byte = bytes[(*offset)++];
        if (byte != 'u') {
            if (byte == 0 || strchr("\"\\/bfnrt", byte) == NULL) {
                return VALID_JSON;
            }
            continue;
        }
        unsigned code;
        if (length - *offset < 4 || !hex4(bytes + *offset, &code)) {
            return VALID_JSON;
        }
        *offset += 4;
        if (code == 0 || (code >= 0xdc00 && code <= 0xdfff)) {
            return VALID_STRING_ESCAPE;
        }
        if (code < 0xd800 || code > 0xdbff) {
            continue;
        }
        unsigned low;
        if (length - *offset < 6 || bytes[*offset] != '\\' || bytes[*offset + 1] != 'u' ||
            !hex4(bytes + *offset + 2, &low) || low < 0xdc00 || low > 0xdfff) {
            return VALID_STRING_ESCAPE;
        }
        *offset += 6;
    }
    return VALID_JSON;
}

/** @brief Nhận digit ASCII cho grammar số JSON; không dùng strtod thay kiểm cú pháp. */
static bool digit(unsigned char byte) { return byte >= '0' && byte <= '9'; }

/** @brief Chặn số permissive của cJSON (01, 1., 1e+); vẫn nhận 1.0/1e0 theo giá trị. */
static bool number_token(const unsigned char *bytes, size_t length, size_t *offset) {
    size_t i = *offset;
    if (bytes[i] == '-') {
        i++;
    }
    if (i == length || !digit(bytes[i])) {
        return false;
    }
    if (bytes[i++] == '0') {
        if (i < length && digit(bytes[i])) {
            return false;
        }
    } else {
        while (i < length && digit(bytes[i])) {
            i++;
        }
    }
    if (i < length && bytes[i] == '.') {
        i++;
        if (i == length || !digit(bytes[i])) {
            return false;
        }
        while (i < length && digit(bytes[i])) i++;
    }
    if (i < length && (bytes[i] == 'e' || bytes[i] == 'E')) {
        i++;
        if (i < length && (bytes[i] == '+' || bytes[i] == '-')) {
            i++;
        }
        if (i == length || !digit(bytes[i])) {
            return false;
        }
        while (i < length && digit(bytes[i])) i++;
    }
    if (i < length && !whitespace(bytes[i]) && strchr(",]}:", bytes[i]) == NULL) {
        return false;
    }
    *offset = i;
    return true;
}

/** @brief Guard raw bytes trước cấp phát cây; delimiter/grammar object vẫn do cJSON kiểm. */
static ValidationStatus tokens(const unsigned char *bytes, size_t length, size_t max_depth) {
    size_t depth = 0;
    for (size_t i = 0; i < length;) {
        unsigned char byte = bytes[i];
        if (byte == '"') {
            ValidationStatus status = string_token(bytes, length, &i);
            if (status != VALID_OK) {
                return status;
            }
            continue;
        }
        if (byte == '-' || digit(byte)) {
            if (!number_token(bytes, length, &i)) {
                return VALID_JSON;
            }
            continue;
        }
        if (byte < 0x20 && !whitespace(byte)) {
            return VALID_JSON;
        }
        if (byte == '[' || byte == '{') {
            if (++depth > max_depth) {
                return VALID_DEPTH;
            }
        } else if (byte == ']' || byte == '}') {
            if (depth == 0) {
                return VALID_JSON;
            }
            depth--;
        } else if (!whitespace(byte) && strchr(",:truefalsn", byte) == NULL) {
            return VALID_JSON;
        }
        i++;
    }
    return depth == 0 ? VALID_OK : VALID_JSON;
}

/** @brief Comparator qsort dùng key đã decode; so phân biệt hoa thường. */
static int compare_keys(const void *left, const void *right) {
    return strcmp(*(const char *const *)left, *(const char *const *)right);
}

/** @brief Chặn duplicate ở mọi object bằng qsort, không viết hash table hoặc sửa thứ tự cây. */
static ValidationStatus duplicate_keys(const cJSON *value) {
    if (cJSON_IsObject(value)) {
        size_t count = (size_t)cJSON_GetArraySize(value);
        if (count > 1) {
            const char **keys = malloc(count * sizeof(*keys));
            if (keys == NULL) {
                return VALID_NO_MEMORY;
            }
            size_t i = 0;
            const cJSON *child;
            cJSON_ArrayForEach(child, value) keys[i++] = child->string;
            qsort(keys, count, sizeof(*keys), compare_keys);
            bool duplicate = false;
            for (i = 1; i < count; i++) {
                if (strcmp(keys[i - 1], keys[i]) == 0) {
                    duplicate = true;
                }
            }
            free(keys);
            if (duplicate) {
                return VALID_DUPLICATE_KEY;
            }
        }
    }
    const cJSON *child;
    cJSON_ArrayForEach(child, value) {
        ValidationStatus status = duplicate_keys(child);
        if (status != VALID_OK) {
            return status;
        }
    }
    return VALID_OK;
}

/** @brief Parse buffer có length; chỉ giao ownership tree sau khi mọi guard thành công.
 * @param[in] input Buffer borrowed có ít nhất length byte, không cần NUL kết thúc.
 * @param[in] length Số byte thực nhận từ framer/file.
 * @param[in] max_bytes Cap do boundary nội bộ chọn.
 * @param[in] max_depth Số mức container tối đa, root được tính là 1.
 * @param[out] out Tree caller sở hữu khi OK, NULL khi lỗi; caller gọi cJSON_Delete.
 * @return Trạng thái guard/parse, không đóng descriptor hoặc dispatch command.
 */
ValidationStatus json_decode(const void *input, size_t length, size_t max_bytes, size_t max_depth, cJSON **out) {
    *out = NULL;
    if (length < 2 || length > max_bytes) {
        return VALID_LENGTH;
    }
    const unsigned char *bytes = input;
    if (!utf8(bytes, length)) {
        return VALID_UTF8;
    }
    ValidationStatus status = tokens(bytes, length, max_depth);
    if (status != VALID_OK) {
        return status;
    }
    const char *end = NULL;
    cJSON *root = cJSON_ParseWithLengthOpts(input, length, &end, false);
    if (root == NULL) {
        return VALID_JSON;
    }
    const unsigned char *remaining = (const unsigned char *)end;
    const unsigned char *limit = bytes + length;
    while (remaining < limit && whitespace(*remaining)) remaining++;
    if (remaining != limit) {
        status = VALID_JSON;
    } else if (!cJSON_IsObject(root)) {
        status = VALID_ROOT;
    } else {
        status = duplicate_keys(root);
    }
    if (status != VALID_OK) {
        cJSON_Delete(root);
    } else {
        *out = root;
    }
    return status;
}

/** @brief Áp cap cố định cho wire NET/IPC/BP, không nhận limit do peer tự khai.
 * @param[in] bytes Buffer borrowed từ RX, length byte.
 * @param[in] length Số byte payload, không gồm header.
 * @param[in] channel Kênh do caller chọn từ kết nối đang xử lý.
 * @param[out] out Tree owned caller khi OK; NULL khi lỗi.
 * @return Trạng thái json_decode sau khi áp cap của kênh.
 */
ValidationStatus json_decode_channel(const void *bytes, size_t length, ValidationChannel channel, cJSON **out) {
    return json_decode(bytes, length, channel == VALID_BP ? 69632 : 65536, channel == VALID_BP ? 18 : 16, out);
}

/** @brief Tên lỗi hằng cho test/diagnostic, không in raw input hoặc error pointer của parser. */
const char *validation_reason(ValidationStatus status) {
    static const char *names[] = {"OK", "LENGTH", "UTF8", "JSON", "STRING_ESCAPE", "DEPTH", "ROOT", "DUPLICATE_KEY", "NO_MEMORY", "ENVELOPE", "UNSUPPORTED_VERSION", "INVALID_ARGUMENT"};
    return (unsigned)status < sizeof(names) / sizeof(names[0]) ? names[status] : "ENVELOPE";
}

/** @brief Số nguyên hữu hạn, an toàn khi giao qua JS, chỉ kiểm giá trị trước cast. */
bool json_integer(const cJSON *value, double min, double max) {
    return cJSON_IsNumber(value) && isfinite(value->valuedouble) && floor(value->valuedouble) == value->valuedouble &&
        value->valuedouble >= min && value->valuedouble <= max;
}

/** @brief Kiểm string đã decode theo byte UTF-8 và cấm control ASCII. */
bool json_text(const cJSON *value, size_t min_bytes, size_t max_bytes) {
    if (!cJSON_IsString(value)) {
        return false;
    }
    size_t length = strlen(value->valuestring);
    if (length < min_bytes || length > max_bytes) {
        return false;
    }
    for (size_t i = 0; i < length; i++) {
        unsigned char byte = (unsigned char)value->valuestring[i];
        if (byte < 32 || byte == 127) {
            return false;
        }
    }
    return true;
}

/** @brief ID int64 giữ string, so bound lexical trước consumer dùng strtoll nếu cần. */
bool json_id(const cJSON *value, bool nullable) {
    if (nullable && cJSON_IsNull(value)) {
        return true;
    }
    if (!cJSON_IsString(value)) {
        return false;
    }
    const char *id = value->valuestring;
    size_t length = strlen(id);
    if (length == 0 || length > 19 || id[0] == '0' || strspn(id, "0123456789") != length) {
        return false;
    }
    return length < 19 || strcmp(id, "9223372036854775807") <= 0;
}

/** @brief ID thao tác/request/instance là đúng 32 hex thường. */
bool json_hex_id(const cJSON *value) {
    return cJSON_IsString(value) && strlen(value->valuestring) == 32 && strspn(value->valuestring, "0123456789abcdef") == 32;
}

/** @brief Object exact keys, không sửa tree; lỗi field chỉ lấy từ tên schema caller.
 * @param[in] value Object borrowed đã qua strict decode.
 * @param[in] required Danh sách tên bắt buộc, có required_count phần tử.
 * @param[in] required_count Số field bắt buộc.
 * @param[in] optional Danh sách tên tùy chọn; có thể NULL khi optional_count=0.
 * @param[in] optional_count Số field tùy chọn.
 * @param[out] error Lỗi body với tên schema hằng, không phản chiếu key input.
 * @return true khi đúng tập khóa và đủ field; null vẫn là field hiện diện.
 */
bool json_exact_keys(const cJSON *value, const char *const *required, size_t required_count,
                     const char *const *optional, size_t optional_count, ValidationError *error) {
    *error = (ValidationError){VALID_BODY, "body"};
    if (!cJSON_IsObject(value)) {
        return false;
    }
    const cJSON *child;
    cJSON_ArrayForEach(child, value) {
        bool found = false;
        for (size_t i = 0; i < required_count; i++) {
            if (strcmp(child->string, required[i]) == 0) {
                found = true;
            }
        }
        for (size_t i = 0; i < optional_count; i++) {
            if (strcmp(child->string, optional[i]) == 0) {
                found = true;
            }
        }
        if (!found) {
            return false;
        }
    }
    for (size_t i = 0; i < required_count; i++) {
        if (cJSON_GetObjectItemCaseSensitive(value, required[i]) == NULL) {
            error->field = required[i];
            return false;
        }
    }
    *error = (ValidationError){VALID_OK, NULL};
    return true;
}
