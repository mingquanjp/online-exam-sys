/** @file validation_test.c
 * @brief Đối chiếu guard byte và envelope C với vector giao thức dùng chung.
 */

#include "exam/validation.h"
#include "exam/rx.h"

#include <arpa/inet.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define CHECK(value)                                                 \
    do {                                                             \
        if (!(value)) {                                              \
            fprintf(stderr, "FAIL line %d: %s\n", __LINE__, #value); \
            exit(1);                                                 \
        }                                                            \
    } while (0)

/** @brief Đọc file fixture tin cậy; raw message vẫn giữ nguyên trong field raw/hex. */
static cJSON *fixtures(const char *path) {
    FILE *file = fopen(path, "rb"); CHECK(file != NULL);
    CHECK(fseek(file, 0, SEEK_END) == 0);
    long length = ftell(file); CHECK(length >= 0); rewind(file);
    char *buffer = malloc((size_t)length + 1); CHECK(buffer != NULL);
    CHECK(fread(buffer, 1, (size_t)length, file) == (size_t)length); CHECK(fclose(file) == 0);
    buffer[length] = '\0';
    cJSON *root = cJSON_ParseWithLengthOpts(buffer, (size_t)length + 1, NULL, true);
    free(buffer); CHECK(root != NULL); return root;
}

/** @brief Chọn kênh từ fixture, không cung cấp cap động từ message đang kiểm. */
static ValidationChannel channel(const cJSON *vector) {
    const char *name = cJSON_GetObjectItemCaseSensitive(vector, "channel")->valuestring;
    if (strcmp(name, "BP") == 0) {
        return VALID_BP;
    }
    if (strcmp(name, "IPC") == 0) {
        return VALID_IPC;
    }
    return VALID_NET;
}

/** @brief Chạy cùng 35 raw vectors với TS, bao gồm UTF-8 lỗi không biểu diễn được trong JSON string. */
static void wire_vectors(void) {
    cJSON *vectors = fixtures("tests/fixtures/validation/wire-vectors.json");
    const cJSON *vector;
    size_t count = 0;
    cJSON_ArrayForEach(vector, vectors) {
        const cJSON *raw = cJSON_GetObjectItemCaseSensitive(vector, "raw");
        const cJSON *hex = cJSON_GetObjectItemCaseSensitive(vector, "hex");
        unsigned char *owned = NULL;
        const void *bytes;
        size_t length;
        if (hex != NULL) {
            length = strlen(hex->valuestring) / 2;
            owned = malloc(length); CHECK(owned != NULL);
            for (size_t i = 0; i < length; i++) {
                unsigned value;
                CHECK(sscanf(hex->valuestring + 2 * i, "%2x", &value) == 1);
                owned[i] = (unsigned char)value;
            }
            bytes = owned;
        } else {
            bytes = raw->valuestring;
            length = strlen(raw->valuestring);
        }
        cJSON *out = NULL;
        ValidationStatus status = json_decode_channel(bytes, length, channel(vector), &out);
        const cJSON *expected = cJSON_GetObjectItemCaseSensitive(vector, "expected_reason");
        const char *reason = cJSON_IsNull(expected) ? "OK" : expected->valuestring;
        if (strcmp(reason, validation_reason(status)) != 0) {
            fprintf(stderr, "wire %s: expected %s, got %s\n", cJSON_GetObjectItemCaseSensitive(vector, "name")->valuestring, reason, validation_reason(status));
        }
        CHECK(strcmp(reason, validation_reason(status)) == 0);
        CHECK((out != NULL) == (status == VALID_OK));
        cJSON_Delete(out); free(owned); count++;
    }
    cJSON_Delete(vectors);
    printf("wire vectors: %zu PASS\n", count);
}

/** @brief Adapter page schema chung cho test; không thêm handler nghiệp vụ vào validator. */
static ValidationError page(const cJSON *root, const cJSON **after_id, unsigned *limit) {
    const char *required[] = {"after_id"}, *optional[] = {"limit"};
    ValidationError error;
    if (!json_exact_keys(root, required, 1, optional, 1, &error)) {
        return error;
    }
    *after_id = cJSON_GetObjectItemCaseSensitive(root, "after_id");
    if (!json_id(*after_id, true)) {
        return (ValidationError){VALID_BODY, "after_id"};
    }
    const cJSON *value = cJSON_GetObjectItemCaseSensitive(root, "limit");
    if (value != NULL && !json_integer(value, 1, 20)) {
        return (ValidationError){VALID_BODY, "limit"};
    }
    *limit = value == NULL ? 20 : (unsigned)value->valuedouble;
    return (ValidationError){VALID_OK, NULL};
}

/** @brief So required/null/default và ID >2^53 từ bộ schema vectors đã chốt. */
static void schema_vectors(void) {
    cJSON *vectors = fixtures("tests/fixtures/validation/schema-vectors.json");
    const cJSON *vector;
    size_t count = 0;
    cJSON_ArrayForEach(vector, vectors) {
        const char *raw = cJSON_GetObjectItemCaseSensitive(vector, "raw")->valuestring;
        cJSON *root = NULL;
        CHECK(json_decode_channel(raw, strlen(raw), VALID_NET, &root) == VALID_OK);
        const cJSON *after = NULL;
        unsigned limit = 0;
        ValidationError error = page(root, &after, &limit);
        const cJSON *field = cJSON_GetObjectItemCaseSensitive(vector, "error_field");
        if (field != NULL) {
            CHECK(error.status == VALID_BODY);
            CHECK(strcmp(error.field, field->valuestring) == 0);
        } else {
            CHECK(error.status == VALID_OK);
            const cJSON *expected = cJSON_GetObjectItemCaseSensitive(vector, "expected");
            CHECK(limit == cJSON_GetObjectItemCaseSensitive(expected, "limit")->valuedouble);
            CHECK(cJSON_Compare(after, cJSON_GetObjectItemCaseSensitive(expected, "after_id"), true));
        }
        cJSON_Delete(root); count++;
    }
    cJSON_Delete(vectors); printf("schema vectors: %zu PASS\n", count);
}

/** @brief So envelope vectors dùng chung C/TS; JSON lỗi không được đi tiếp vào envelope. */
static void envelope_vectors(void) {
    cJSON *vectors = fixtures("tests/fixtures/validation/envelope-vectors.json");
    const cJSON *vector;
    size_t count = 0;
    cJSON_ArrayForEach(vector, vectors) {
        const char *raw = cJSON_GetObjectItemCaseSensitive(vector, "raw")->valuestring;
        cJSON *root = NULL;
        ValidationStatus status = json_decode_channel(raw, strlen(raw), channel(vector), &root);
        if (status == VALID_OK) {
            status = validate_envelope(root, channel(vector)).status;
        }
        const char *expected = cJSON_GetObjectItemCaseSensitive(vector, "expected_status")->valuestring;
        if (strcmp(validation_reason(status), expected) != 0) {
            fprintf(stderr, "envelope %s: expected %s, got %s\n", cJSON_GetObjectItemCaseSensitive(vector, "name")->valuestring, expected, validation_reason(status));
        }
        CHECK(strcmp(validation_reason(status), expected) == 0);
        cJSON_Delete(root); count++;
    }
    cJSON_Delete(vectors); printf("envelope vectors: %zu PASS\n", count);
}

/** @brief Đưa frame thực qua rx_feed rồi validator: body sai không bị hiểu là hỏng stream. */
static void rx_integration(void) {
    const char *raw = "{\"v\":1,\"kind\":\"request\",\"request_id\":\"11111111111111111111111111111111\",\"type\":\"room.list\",\"operation_id\":null,\"body\":null}";
    uint32_t size = htonl((uint32_t)strlen(raw));
    RxState state = rx_init(RX_NET_IPC);
    RxFrame frame = {0};
    CHECK(rx_feed(&state, &size, 1, &frame, 1).status == RX_NEED_MORE);
    CHECK(rx_feed(&state, (const unsigned char *)&size + 1, 3, &frame, 1).status == RX_NEED_MORE);
    RxResult received = rx_feed(&state, raw, strlen(raw), &frame, 1);
    CHECK(received.frame_count == 1);
    cJSON *root = NULL;
    CHECK(json_decode_channel(frame.data, frame.len, VALID_NET, &root) == VALID_OK);
    rx_frame_free(&frame); /* Cây cJSON sở hữu dữ liệu riêng, không borrow payload RX. */
    CHECK(validate_envelope(root, VALID_NET).status == VALID_OK);
    const char *required[] = {"limit"};
    ValidationError error;
    CHECK(!json_exact_keys(cJSON_GetObjectItemCaseSensitive(root, "body"), required, 1, NULL, 0, &error));
    CHECK(error.status == VALID_BODY);
    cJSON_Delete(root); CHECK(rx_finish(&state) == RX_CLEAN_EOF);
    const char *overflow = "{\"v\":1,\"kind\":\"request\",\"request_id\":\"11111111111111111111111111111111\",\"type\":\"room.create\",\"operation_id\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"body\":{\"topic_id\":1e400}}";
    CHECK(json_decode_channel(overflow, strlen(overflow), VALID_NET, &root) == VALID_OK);
    CHECK(validate_envelope(root, VALID_NET).status == VALID_BODY);
    cJSON_Delete(root);
    const char *invalid = "{\"type\":1,\"\\u0074ype\":2}";
    size = htonl((uint32_t)strlen(invalid));
    CHECK(rx_feed(&state, &size, 4, &frame, 1).frame_count == 0);
    CHECK(rx_feed(&state, invalid, strlen(invalid), &frame, 1).frame_count == 1);
    CHECK(json_decode_channel(frame.data, frame.len, VALID_NET, &root) == VALID_DUPLICATE_KEY);
    CHECK(root == NULL); rx_frame_free(&frame); rx_clear(&state);
}

/** @brief Guard các khác biệt permissive của cJSON và cap sát biên. */
static void boundaries(void) {
    const char *bad[] = {"{\"x\":01}", "{\"x\":1.}", "{\"x\":1e+}", "{\"x\":+1}", "{\"x\":.1}", "{\"x\":true\v}", "{\"x\":\"a\nb\"}", "{\"x\":\"\\uZZZZ\"}", "{\"x\":\"\\q\"}"};
    for (size_t i = 0; i < sizeof(bad) / sizeof(bad[0]); i++) {
        cJSON *out = NULL;
        CHECK(json_decode_channel(bad[i], strlen(bad[i]), VALID_NET, &out) != VALID_OK);
        CHECK(out == NULL);
    }
    for (int channel_id = VALID_NET; channel_id <= VALID_BP; channel_id++) {
        size_t cap = channel_id == VALID_BP ? 69632 : 65536;
        char *raw = malloc(cap + 1); CHECK(raw != NULL);
        memcpy(raw, "{\"x\":\"", 6); memset(raw + 6, 'x', cap - 8); memcpy(raw + cap - 2, "\"}", 2);
        cJSON *root = NULL;
        CHECK(json_decode_channel(raw, cap, (ValidationChannel)channel_id, &root) == VALID_OK);
        cJSON_Delete(root); raw[cap] = ' ';
        CHECK(json_decode_channel(raw, cap + 1, (ValidationChannel)channel_id, &root) == VALID_LENGTH);
        CHECK(root == NULL); free(raw);
    }
    cJSON *root = NULL;
    CHECK(json_decode_channel("{", 1, VALID_NET, &root) == VALID_LENGTH);
    CHECK(json_decode_channel("{}", 2, VALID_NET, &root) == VALID_OK);
    CHECK(validate_envelope(root, VALID_NET).status == VALID_ENVELOPE); cJSON_Delete(root);
}

/** @brief Serialize tree fixture rồi đi qua boundary bytes thật trước kiểm envelope. */
static void check_encoded(const cJSON *input, ValidationChannel selected, ValidationStatus expected) {
    char *raw = cJSON_PrintUnformatted(input); CHECK(raw != NULL);
    cJSON *root = NULL;
    ValidationStatus status = json_decode_channel(raw, strlen(raw), selected, &root);
    if (status == VALID_OK) {
        status = validate_envelope(root, selected).status;
    }
    CHECK(status == expected);
    cJSON_Delete(root); cJSON_free(raw);
}

/** @brief Giữ riêng cap NET bên trong BP và metadata 4096, không chỉ kiểm cap outer frame. */
static void bridge_boundaries(void) {
    cJSON *bp = cJSON_Parse("{\"bridge_v\":1,\"kind\":\"request\",\"connection_id\":\"1\",\"generation\":1,\"payload\":{\"v\":1,\"kind\":\"request\",\"request_id\":\"11111111111111111111111111111111\",\"type\":\"room.list\",\"operation_id\":null,\"body\":{}}}");
    CHECK(bp != NULL);
    cJSON *payload = cJSON_GetObjectItemCaseSensitive(bp, "payload");
    cJSON *body = cJSON_GetObjectItemCaseSensitive(payload, "body");
    char *large = malloc(65537); CHECK(large != NULL);
    memset(large, 'x', 65536); large[65536] = '\0';
    CHECK(cJSON_AddStringToObject(body, "x", large) != NULL);
    check_encoded(bp, VALID_BP, VALID_LENGTH); cJSON_Delete(bp);

    bp = cJSON_Parse("{\"bridge_v\":1,\"kind\":\"event\",\"connection_id\":\"1\",\"generation\":1,\"authority_epoch\":\"1\",\"type\":\"room.changed\",\"body\":{}}");
    CHECK(bp != NULL);
    CHECK(cJSON_AddStringToObject(cJSON_GetObjectItemCaseSensitive(bp, "body"), "x", large) != NULL);
    check_encoded(bp, VALID_BP, VALID_LENGTH); cJSON_Delete(bp);

    bp = cJSON_Parse("{\"bridge_v\":1,\"kind\":\"init\",\"server_config_path\":\"/tmp/server.json\"}");
    CHECK(bp != NULL);
    /* Path riêng lẻ <=4096 byte nhưng metadata cộng tên field/envelope vượt cap. */
    large[0] = '/'; large[4095] = '\0';
    CHECK(cJSON_ReplaceItemInObjectCaseSensitive(bp, "server_config_path", cJSON_CreateString(large)));
    check_encoded(bp, VALID_BP, VALID_LENGTH); cJSON_Delete(bp); free(large);
}

/** @brief Các bộ kiểm thành phần thật, không tuyên bố chạy socket/server hoặc tải LAN. */
int main(void) {
    wire_vectors(); schema_vectors(); envelope_vectors(); rx_integration(); boundaries(); bridge_boundaries();
    puts("RX integration and boundaries: PASS");
    return 0;
}
