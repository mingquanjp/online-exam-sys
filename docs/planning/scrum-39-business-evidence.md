# SCRUM-39 — BP input, dispatcher và readiness Node

## Phạm vi

EXAM-T48 / FR-13; đối chiếu AC-28 và phần liên quan PT-26/PT-28.
Nguồn: 02 §5/11, 03 §18, V03, hợp đồng SCRUM-9 và launcher SCRUM-17.
Kiểm trên nhánh `feature/SCRUM-39-business-dispatcher`, xuất phát từ main `ad56738`.
Chờ review chéo; chưa nghiệm thu toàn bộ FR/PT/LAN/tải.

## Đầu ra và cách tự kiểm

- `BpInput`: pull từ Readable, header uint32 BE bằng Buffer API, kiểm length
  trước cấp phát, một frame dở, FIFO, budget 64 KiB/16 frame và validator có sẵn.
- `BusinessDispatcher`: một command/setImmediate, timer trước command/yield,
  input counter control/thường riêng, context đúng generation và ticket response
  một lần. Hook hash completion quay về dispatcher, không áp kết quả sau closed/
  shutdown. Hook backgroundIdle dùng count provider khi hủy logic nhưng scrypt
  còn chạy. Event chỉ nhận khi đủ grant slot/byte encoded thực, không thêm ACK.
- Entry `--serve --config`: kiểm pipe/fd3/init, loader và SQLite wrapper thật,
  ready sau migration/K07; đóng DB trước stopped, drain có hạn, EOF/pipe lỗi
  không báo sạch. `--version` giữ nguyên. Giữ C làm owner TCP/socket/flock.

Tái sử dụng `Buffer.readUInt32BE`, `Readable.read`, `setImmediate`, `setTimeout`,
`crypto.randomBytes`, strict guard/envelope, `openDatabase/withTransaction`,
`DeadlineTimers`, `PasswordQueue` trong test hook, `BpOutputQueue` và `LogQueue`.
Không sửa RX/TX C hoặc thuật toán crypto, không thêm dependency/DB runner/queue
output thứ hai. State header/payload, FIFO và pending identity là phần còn thiếu
cần để giữ stream framing, giới hạn bộ nhớ và callback đúng target.

## Lệnh và kết quả — 09/12/2026

macOS arm64, Node 24.15.0, SQLite 3.51.3, Apple Clang 21, CMake 4.4:

```sh
npm run check
npm run check:business
npm run test:bridge --workspace @exam/business
node --test apps/business/tests/*.test.mjs
cmake --preset dev
cmake --build --preset dev --parallel
ctest --preset dev --output-on-failure
npm run test:business
npm run test:launcher
```

Dùng Node 24.15.0 trên PATH. Configure native dùng cache cJSON hiện có qua
`-DFETCHCONTENT_SOURCE_DIR_CJSON_SOURCE=<repo>/build/dev/_deps/cjson_source-src`,
không tải/thay dependency. Kết quả:

| Kiểm tra | Kết quả thực chạy |
| --- | --- |
| Typecheck desktop/business và build | PASS (`npm run check`) |
| Business build/runtime --version | PASS, stdout không chứa version/log |
| BP input/dispatcher/output | 21/21 PASS (13 test mới, 8 test output có sẵn) |
| Toàn bộ business | 199/199 PASS, 0 skip |
| Native CTest | 10/10 PASS |
| Entry sản phẩm / C–Node–TCP | 9/9 PASS |
| Hồi quy launcher fixture | 20/20 PASS |
| Whitespace | `git diff --check` PASS |

Các ca mới gồm header 1+3/payload chia/gộp, nửa header dư, payload sát 69632,
length 0/1/quá cap, UTF-8/JSON/key trùng/chiều BP sai, EOF thiếu frame, nhường
sau 16 frame, FIFO/control byte-slot cap, generation/duplicate/per-context pending,
rollback và output ngoài transaction, timer idle, completion cũ, event credit và
hash workspace sau hủy logic. Hook dùng PasswordQueue thật với runner kiểm soát
được, không lấy nó làm bằng chứng auth/crypto benchmark mới.

Process test dùng entry sản phẩm để kiểm init/config/fd3 sai không ready,
startup timeout khi stdin vẫn mở, SQLite K07/schema lỗi, instance mới, 17 response
FIFO trước stopped khi shutdown/EOF gộp, stdout EPIPE, đóng DB và startup lại.
Một ca launcher C thật kiểm hello/ping, roundtrip lỗi auth chưa có handler,
shutdown sạch và lock có thể lấy lại. Chỉ tạo DB/config/log tạm.

### Linux

Image đã có `exam-scrum17-linux-check:local`, Node 24.15.0 / SQLite 3.51.3,
GCC 12.2, CMake 3.25, libsodium 1.0.18. Mount repo chỉ đọc, `--network none`;
DB/build trong `/tmp` container. Không thêm dependency dự án.

```sh
docker run --rm --network none --user 65534:65534 \
  --mount type=bind,src="$PWD",dst=/repo,readonly \
  --workdir /repo exam-scrum17-linux-check:local sh -ec '
    cmake -S /repo -B /tmp/build \
      -DFETCHCONTENT_SOURCE_DIR_CJSON_SOURCE=/repo/build/dev/_deps/cjson_source-src \
      -DCMAKE_BUILD_TYPE=Debug
    cmake --build /tmp/build -j4
    node --test apps/business/tests/*.test.mjs
    python3 tests/business_test.py --binary /tmp/build/bin/exam-server \
      --node /usr/local/bin/node -v
  '
```

Build JS trước trên host bằng Node/TypeScript đã pin; runtime TS build chỉ dùng
API Node có sẵn. Business **199/199 PASS, 0 skip** với user không phải root để ca
quyền file read-only thực chạy (lượt root ban đầu skip ca đó). Entry/C–Node–TCP
**9/9 PASS** với user này. Native CTest Linux **10/10 PASS** ở lượt build đầu;
không có thay đổi source C trong SCRUM-39.

## Giới hạn và bàn giao

- Default production dispatcher chưa nối auth/domain: type khai báo nhưng chưa
  có handler trả INTERNAL_ERROR/NONE; type lạ trả INVALID_ARGUMENT. Không có
  phiên, quyền, create/start/save/submit thành công giả.
- Auth owner nối hooks request/closed/shutdown/backgroundIdle, kiểm lại authority/
  phiên/account version sau hash; enqueue binding trước terminal auth ACK.
  Handler phải validate body, dùng transaction/receipt và không trả Promise.
- T53 nối startup WAITING expiry/restore trước ready. Không tự cấp lại 30 phút
  hoặc mở rộng thành resume ca OPEN/RUNNING sau crash.
- Fixture callback/event không chứng minh quyền/binding/receipt thật. Hook output
  đang dùng encoder/queue thật; auth epoch và domain handlers phải có test tích
  hợp riêng khi nối. Chưa nghiệm thu toàn bộ PT-26/27/28, AC-15/16 hoặc 50 người.
- Giữ config mẫu dùng entry sản phẩm, không đưa dữ liệu runtime/secret vào Git.
  Trạng thái Done theo AC, review chéo và merge; bằng chứng này không thay các bước đó.
