# SCRUM-16 — Reactor TCP

Ngày tự kiểm: 07/12/2026. Ticket nguồn [EXAM-T08](sprint-1-tickets.md#exam-t08).
Minh Quân triển khai; cần Hoàng Quân review chéo trước merge. Chưa cập nhật Jira.

## Phạm vi và nguồn

Base `origin/main` tại `c465e54` đã chứa SCRUM-38/PR #12. Nhánh riêng
`feature/SCRUM-16-server-reactor`, không đưa lại diff config và không sửa nhánh
SCRUM-38. Nguồn: 02 §5, 03 §6/12/16.4/18, shared-interface-contracts §2/4,
config V03 đã duyệt. Không đổi wire/default/bound, không thêm dependency.

Đầu ra: library `exam_server_transport`, header/API reactor, TCP component tests,
[hướng dẫn module](../../src/server/transport/README.md). FR-13, AC-17/18 và
PT-03/04 chỉ được kiểm phần transport trong phạm vi này; không đánh toàn FR đạt.

## Bằng chứng component

Môi trường: macOS arm64, Apple Clang 21.0.0, C11/POSIX; cJSON 1.7.19,
libsodium 1.0.22. CTest loopback cần quyền bind localhost; sandbox chặn bind
không phải kết quả lỗi sản phẩm. Test được chạy với quyền socket phù hợp.

| Lệnh | Kết quả |
| --- | --- |
| `npm run configure:native` | PASS |
| `npm run build:native` | PASS, `-Wall -Wextra -Wpedantic -Werror` |
| `npm run check:native` | PASS 7/7, gồm `transport.reactor` và RX/TX/validation/config/version |
| ASan/UBSan trên source reactor + common và cùng suite TCP | PASS; không có diagnostic sanitizer |
| `git diff --check` | PASS |

Suite reactor gồm:

- 50 TCP cùng hello/ping, kiểm instance/limits/nonce và UTC từ response thật.
- Header 1+3 byte, payload chia nhỏ, >16 frame gộp; sau lượt đầu chỉ 16 output
  chờ TX, byte dư được xử lý đúng ID/thứ tự; peer khỏe vẫn ping được.
- Regression: sau 16 frame, header/payload dở nằm trong input dư giữ mốc recv
  đầu tiên; hoàn tất lúc 9999 ms được nhận, tới 10000/10001 ms đóng FRAME_TIMEOUT
  ngay trong lượt đó, trước recv thêm. Frame đã nhận đầy đủ trong chunk cũ vẫn
  được xử lý sau nhường budget. Regression FAIL trên code cũ, PASS sau sửa.
- Trước hello, hello sai/lặp, version sai, body ping sai và ping quota.
- Length 0/1/65537, JSON/duplicate/UTF-8/envelope lỗi và EOF giữa frame;
  đóng đúng peer, không dispatch request dở.
- Biên hello 4999/5000 ms, frame 9999/10000 ms, idle 34999/35000 ms,
  unauth 59999/60000 ms; byte nhỏ giọt/ping không gia hạn sai.
- 8 inflight và 128 KiB payload pending; response phải khớp ID/type/op,
  không release hai lần; auth pending chặn request mới nhưng vẫn nhận ping.
- Command 20/s burst 40 và refill, consumer BUSY không giữ slot.
- 128 socket/64 unauth; mirror auth dùng hook test, không nhận là login thật.
  Tái sử dụng slot tăng generation; target cũ/sai generation không nhận output.
- Pipe BP readable/HUP trong cùng poll, caller vẫn sở hữu pipe.
- Quota unauth đầy vẫn cho terminal ACK được enqueue trước bounded close.
- Cap TX byte và 64 frame độc lập; non-reader tạo backpressure kernel thật,
  còn queue sau drain, trước ngưỡng 15s không đóng và sau hết hạn đóng đúng peer.
- Auth grace hữu hạn 65s, response muộn STALE; opened bị từ chối không phát
  closed cho context chưa được đăng ký. Clock mặc định thật và TCP RST khi TX
  còn output không làm chết server hoặc ảnh hưởng peer khỏe.

Timeout/rate dùng clock điều khiển; socket, accept/poll/recv/write, framing,
JSON validation, queue và caps chạy thật. T49/Node được thay bởi consumer test
copy request có bound; không dùng kết quả này chứng minh authority hoặc BP credit.

Lệnh sanitizer tái hiện từ root:

```sh
cc -std=c11 -D_POSIX_C_SOURCE=200809L -Wall -Wextra -Wpedantic -Werror \
  -fsanitize=address,undefined -g -I src/common/include -I src/server/transport \
  -I build/dev/_deps/cjson_source-src tests/reactor_test.c \
  src/server/transport/reactor.c src/common/rx.c src/common/tx.c \
  src/common/validation.c src/common/envelope.c src/common/config.c \
  build/dev/libexam_cjson.a -lm -o /tmp/exam-scrum16-reactor-sanitize
/tmp/exam-scrum16-reactor-sanitize
```

CJSON static library do CMake build, không instrument riêng. Lệnh sanitizer
trên máy phát triển có linker warning deployment target cJSON 26.7/main 26.0;
không lỗi link hoặc runtime. Không coi ASan là bằng chứng không thể có leak/lỗi.

## Tái sử dụng và bàn giao

- Không tự viết parser/framing/endian/TX. Dùng `rx_*`, `tx_*`, guard/envelope và
  schema helpers hiện có; resolve/IP/nonblocking/time bằng libc/POSIX.
- Tự viết state kết nối, token bucket, timer và điều phối budget vì đây là logic
  transport cần cho ticket, chưa có helper tương đương; không thêm framework.
- Launcher T09 nhận config/instance từ ready rồi gọi create/listen/step; truyền
  BP fd vào cùng poll. Node ready/DB lock/startup chưa được nghiệm thu ở đây.
- T49 phải giữ ticket/credit/epoch BP riêng, encode connection ID thành decimal
  string và drop response target dead đúng contract. Callback chỉ borrow input,
  ACCEPTED phải copy/giữ đủ reservation trước khi trả; không gọi lại reactor.
- `reactor_send` SENT chỉ kết thúc slot transport khi TX nhận output. TCP close
  không giải phóng BP reservation đã gửi. FULL/STALE giao consumer xử lý/drop.
- T46 dùng identity/reason/stats để nối log bounded; không log payload bí mật.

## Chưa kiểm và giới hạn

NOT_RUN: Linux, LAN, 50 người thi qua UI/Node/SQLite, auth/authority thật, BP
saturation/credit/restart và logger tích hợp. PT-04 kiểm hello/version và gate
transport AUTH_PENDING; quyền AUTH_REQUIRED tại Node còn ở handler tương ứng.
AC-18 chưa đầy đủ khi T46 chưa nối log. Binary vẫn `--version`, không mở listener
bỏ qua Node ready. Đây là đầu ra component chờ review/tích hợp, chưa tự nhận Done.
