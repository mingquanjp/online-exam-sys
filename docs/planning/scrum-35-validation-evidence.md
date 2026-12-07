# SCRUM-35 — Validator C (EXAM-T44)

Nguồn: 03 §2.4/3.1/4/9/18, shared-interface-contracts §3 và EXAM-T44.
Nhánh: feature/SCRUM-35-c-validation, base origin/main f93d432.
Worktree riêng; phạm vi thay đổi chỉ SCRUM-35, giữ nguyên checkout và thay đổi
SCRUM-38. Trạng thái review/merge theo PR; Jira không được cập nhật tự động.

## Đầu ra và phạm vi

- `validation.c`: guard raw bytes + cJSON parser, root/end-pointer/depth/key
  trùng, helper exact keys/text/integer/nullable ID/hex ID.
- `envelope.c`: request/response/event NET/IPC và các kind BP hiện hành; kiểm
  payload NET/metadata riêng, phân loại lỗi body và boundary.
- `validation.h`: ownership và trách nhiệm consumer. Parse giao tree hoặc NULL;
  validate envelope không sở hữu tree, không đóng socket hay chạy handler.
- 35 wire + 12 schema vectors cũ được chạy trong C; thêm 49 envelope vectors
  chạy cùng trên C và TS. Không sửa TS production để làm hai bên cùng PASS.
- RX→validator dùng rx_feed thật, free payload rồi dùng tree, kiểm body lỗi và
  duplicate decoded key sau khi nhận frame hoàn chỉnh.

Guard không tạo AST hoặc decode chuỗi thay cJSON. Nó chỉ bổ sung phần cJSON chưa
bảo đảm: UTF-8 scalar, JSON whitespace/control, grammar số, NUL/surrogate và depth
trước cấp phát cây. Parser cJSON tiếp tục kiểm grammar object/array/literal và
decode chuỗi. Các guard/helper không nhận credential/config/key thật.

## Tái sử dụng và thiết kế vừa đủ

Đã đọc implementation cJSON 1.7.19 tại dependency pin trong build:
`parse_number`, `parse_string`, `utf16_literal_to_utf8`, `ParseWithLengthOpts`.

- Parse với cJSON_ParseWithLengthOpts/end-pointer, không dùng global error pointer.
- Token hex: memcpy/strspn/strtoul, không tự viết thuật toán đổi hex.
- Duplicate: qsort + strcmp trên tên đã decode; không hash table mới, không
  đổi thứ tự object input. Bộ nhớ tạm chỉ sống trong lời gọi.
- IP: inet_pton; đo JSON byte: cJSON_PrintUnformatted/cJSON_free; metadata tham
  chiếu subtree qua API cJSON, không copy payload lớn hoặc tự viết serializer.
- C không có API UTF-8 validation phù hợp trong stack hiện hành; guard nhỏ dùng
  khoảng byte, không phụ thuộc/set locale và không thêm thư viện Unicode.
- Chặn số không hữu hạn trước chuyển BP vì cJSON serialize thành null, có thể
  làm `topic_id:1e400` bị đổi thành nullable ID. Request đủ envelope nhận
  VALID_BODY; body schema/range/default vẫn thuộc handler TS.

Không thêm CRC, protocol mới, dependency, dispatcher, socket hoặc schema nghiệp
vụ. Chưa ghép validator vào SCRUM-38 ở checkout cũ trong task này.

## Kiểm chứng ngày 06/12/2026

macOS arm64, AppleClang 21, cJSON 1.7.19; Node **24.15.0** cho kiểm TS chính thức.
Worktree shell mặc định dùng Node 26; đã chạy lại các kiểm TS với PATH Node 24.
Dependencies Node tái sử dụng từ checkout cũ qua link trong node_modules ignored,
không npm install, không thay lockfile. CMake tải dependency theo pin/checksum cũ.

| Lệnh | Kết quả |
| --- | --- |
| cmake --preset dev | PASS |
| cmake --build --preset dev | PASS, warnings-as-errors |
| ctest --preset dev | 5/5 PASS (validation, RX, TX và hai version smoke) |
| ./build/dev/bin/exam-validation-test | 35 wire + 12 schema + 49 envelope PASS; RX/biên PASS |
| npm run test:validation --workspace @exam/business | 50/50 PASS, gồm cùng 49 envelope vectors |
| npm run check | PASS typecheck/build desktop/business |
| npm run test:validation --workspace @exam/desktop | 6/6 PASS |

Các lệnh npm chạy với PATH có Node 24.15.0 đứng đầu:

```sh
export PATH=/Users/quanjp/.nvm/versions/node/v24.15.0/bin:$PATH
node --version
npm run test:validation --workspace @exam/business
npm run check
npm run test:validation --workspace @exam/desktop
```

Sanitizer, từ worktree root:

```sh
cc -std=c11 -D_POSIX_C_SOURCE=200809L -Wall -Wextra -Wpedantic -Werror \
  -fsanitize=address,undefined -g -I src/common/include \
  -I build/dev/_deps/cjson_source-src tests/validation_test.c \
  src/common/validation.c src/common/envelope.c src/common/rx.c \
  build/dev/_deps/cjson_source-src/cJSON.c -lm \
  -o /tmp/exam-scrum35-validation-sanitize
/tmp/exam-scrum35-validation-sanitize
```

PASS, không phát hiện lỗi AddressSanitizer/UBSan trong các ca đã chạy.
C kiểm raw JSON permissive của cJSON (01, 1., 1e+, +1, .1, control/escape lỗi),
cap đúng biên và vượt 1 byte, BP metadata 4096, NET subtree depth/byte cap,
unknown type, LOCAL_* và lỗi body. Schema vectors kiểm missing/null/default,
1.0/1e0, ID trên 2^53/overflow mà không qua double.

## Giới hạn và bàn giao

Đây là nghiệm thu thành phần theo ticket, chưa là human review hoặc Done.
Reactor/client/BP consumer cần gọi validator thật và áp đóng kênh/phản hồi tương
ứng. PT-01/02/13/24 chỉ có bằng chứng thành phần liên quan, chưa nhận toàn bài
hoặc canonical T45 PASS. Linux runtime, server/LAN, tải 50 người và C config file
loader T47 chưa chạy ở đây. Không chạy DB/migration/seed hoặc thay dữ liệu thật.

Cây parse và buffers được caller dọn như header; không giữ con trỏ vào input RX.
Các API nhận con trỏ/capacity và channel hợp lệ từ caller nội bộ. Không thay
hooks/locale để test allocation failure; các ca đó chưa được fault-inject.
