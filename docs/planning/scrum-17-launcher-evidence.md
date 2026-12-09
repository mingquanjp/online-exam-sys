# SCRUM-17 — Launcher Node và khóa DB kế thừa

Ngày tự kiểm: 09/12/2026. Nhánh `feature/SCRUM-17-business-launcher`, base
`main` tại `9b527a8`. Nguồn: [EXAM-T09](sprint-1-tickets.md#exam-t09),
02 §5/11, 03 §18.1–18.4, V03 trong config/README; AC-28, PT-26/PT-28 theo
phần launcher. Hoàng Quân cần review chéo trước merge.

## Đầu ra và các lựa chọn cần hiểu

- [launcher.c](../../src/server/bridge/launcher.c) đọc config V03, lấy flock,
  spawn Node bằng argv/file actions, gửi init và chỉ listen sau ready hợp lệ.
  Dùng `posix_spawnp` thay shell hoặc tự tìm executable trong PATH. `realpath`
  xử lý identity dataset, `flock` giữ open-file-description chung qua fd3,
  `waitpid(WNOHANG)` thu child mà không chặn reactor.
- Dùng lại RX/TX/validator, BP router và logger; không thêm parser, queue thứ hai,
  framework, dependency dự án hoặc thread ngoài logger đã chốt. Helper launcher
  chỉ nối ownership/phase giữa các API này. BP TX/RX xử lý có budget.
- Bổ sung counter/control hard cap ngay trong TxQueue: buffer còn charge tới
  byte cuối, cap mặc định giữ semantics cũ, launcher đặt 64 frame/512 KiB.
  Bổ sung `reactor_quiesce` để ngừng accept/RX nhưng vẫn nhận phản hồi đã pending
  và flush TCP; không đóng peer sớm làm mất response khi shutdown.
- C giữ lock tới child exit, Node giữ fd3 tới sau DB close. Không unlink hoặc
  LOCK_UN. Khóa theo canonical DB, từ chối hardlink/dangling symlink; file config
  là symlink vẫn giữ gốc relative path của file được operator chọn.
- SIGINT/SIGTERM chỉ đặt cờ. Thứ tự dừng: quiesce → shutdown sau FIFO cũ →
  route/flush → stopped + EOF stdout/stderr + child exit 0/reap → cleanup.
  Nếu child đóng stdin sau khi TX sang Node đã rỗng, C vẫn drain stdout và
  flush TCP; không nhầm kết thúc chiều ghi với hết output. Startup xét lại
  deadline sau I/O, trước listen để không nhận ready trễ ở lượt poll cuối.
  Hết grace hoặc bridge lỗi: fail-stop, TERM/1s rồi KILL/reap tối đa 1s nữa,
  không tự restart/replay. Logger join vẫn có giới hạn disk/kernel ở SCRUM-37.
- Sửa nhỏ buffer timestamp logger từ 40 thành 64 byte để GCC không báo
  `-Werror=format-truncation` khi xét bound của `%03ld`. Giữ nguyên format,
  API `snprintf` và cảnh báo compiler; không viết formatter riêng.

Hợp đồng argv/fd/budget và hướng dẫn bàn giao chi tiết ở
[bridge README](../../src/server/bridge/README.md#launcher--scrum-17).
Tài liệu API được đối chiếu với [posix_spawn(3)](https://man7.org/linux/man-pages/man3/posix_spawn.3.html),
[flock(2)](https://man7.org/linux/man-pages/man2/flock.2.html),
[waitpid(2)](https://man7.org/linux/man-pages/man2/waitpid.2.html).
Chính sách alias phù hợp với [SQLite — multiple links](https://www.sqlite.org/howtocorrupt.html).

## Kiểm tra thực tế

macOS arm64, Apple Clang 21, CMake 4.4, libsodium 1.0.22, Node 24.15.0,
Python 3.9.6. Tất cả DB, config test, file log/lock nằm trong thư mục tạm.

| Lệnh | Kết quả |
| --- | --- |
| `npm run configure:native`; `npm run build:native` | PASS, giữ `-Wall -Wextra -Wpedantic -Werror`. |
| `npm run test:launcher` | **20/20 PASS**, Node child và SQLite/migration thật. |
| `npm run check:native` | **9/9 PASS**, gồm regression TX control cap, RX, validator, reactor, BP router và logger. |
| `npm run typecheck:business` | PASS; không đổi API TypeScript sản phẩm. |
| CMake build riêng ASan/UBSan; CTest và bộ launcher trên binary sanitizer | **9/9 CTest + 20/20 launcher PASS**, không có báo lỗi ASan/UBSan. |
| GCC/Linux Docker, Node 24.15.0 | **9/9 CTest + 20/20 launcher PASS**. |
| `git diff --check`, whitespace file mới và link nội bộ | PASS. |

Các ca launcher dùng [Node fixture](../../tests/fixtures/launcher/business.mjs)
qua [test runner](../../tests/launcher_test.py):

- Delay ready: DB thực đã mở nhưng TCP chưa listen; chỉ mở cổng sau ready.
- Init/argv cùng file; config tương đối, đổi cwd, symlink config, executable/entry
  có khoảng trắng/ký tự shell vẫn truyền đúng một argv element. `node` tìm qua PATH.
- Sai config/entry/exec, bad ready version, raw stdout, header dở, timeout startup,
  DB không hợp lệ: không listen, exit lỗi và nhả lock sau thu child.
- Hai launcher cùng DB và symlink alias bị khóa; DB hardlink/dangling symlink
  bị từ chối. Kill parent khi child còn giữ DB/fd3: launcher thứ hai vẫn bị chặn;
  sau child thoát khóa mới trống, file lock vẫn còn.
- Split BP header, response đi Node→router→TCP đúng request. TCP FIN khi pipe
  request còn dở vẫn cho Node nhận trọn opened→request→closed, không cắt frame;
  response của target chết được loại, kết nối mới vẫn nhận response.
- Shutdown giữa lúc đợi response: quiesce không làm mất output. Child không
  phản hồi shutdown hoặc gửi stopped rồi không thoát đều bị đánh abnormal,
  TERM/KILL/reap, không còn PID child sau launcher kết thúc.
- 20 peer, mỗi peer một auth request 60KB để tôn trọng quota: Node ngừng đọc,
  BP TX còn pending, ping C vẫn hoạt động; sau 15s không write progress launcher
  fail-stop và thu child. Đây là kiểm nghẽn BP, không là tải thi 20/50 người.
- Raw stderr flood không chặn TCP ping và không lọt nội dung vào stdout/log.
  Test TX riêng kiểm cap 64 control slots/512 KiB, charge giữ qua partial write
  và được trả đúng khi hết frame/clear.

Ba regression lifecycle được thêm vào cùng fixture/runner, không thêm hook
hoặc nhánh kiểm thử trong binary sản phẩm:

| Ca | Trước sửa trên Linux | Sau sửa trên macOS/Linux |
| --- | --- | --- |
| `test_shutdown_drains_burst_after_child_closes_stdin` | FAIL: TCP EOF trước response khi pipe ghi đã đóng mà output còn hơn budget 16 frame. | PASS: nhận đủ 17 response, exit 0, child đã reap và lock trống. |
| `test_ready_after_startup_deadline_never_listens` | FAIL: server vẫn chạy sau ready trễ, không thoát trong budget test 4s. | PASS: startup timeout 1000ms từ chối ready được hẹn khoảng 1020ms, exit 1 và không listen. |
| `test_shutdown_eof_without_stopped_remains_abnormal` | PASS: exit 1. | PASS: vẫn exit 1, không nới điều kiện shutdown sạch. |

Ca burst dùng SIGSTOP/SIGCONT chỉ ở fixture để buộc Node đóng stdin/ghi output
trước lượt drain tiếp theo của C; không phụ thuộc hai tiến trình tình cờ chạy
theo thứ tự nào. Mỗi trong 17 peer chỉ có một request pending. Ca ready trễ
phát một dòng stderr gần hạn để đánh thức poll, rồi gửi ready sau hạn trong
lượt poll cuối; logger vẫn không được gia hạn startup.

Linux dùng container arm64 từ `node:24.15.0-bookworm-slim`, compiler GCC
12.2.0, CMake 3.25.1, libsodium-dev `1.0.18-1+deb12u1`. Build image công cụ
cục bộ chỉ thêm `cmake build-essential libsodium-dev python3` bằng apt; không
thêm dependency vào project. Ca test chạy `--network none`, repo mount read-only,
binary/DB/config/log ở `/tmp` container. Lệnh trong container:

```sh
cmake -S /repo -B /tmp/build \
  -DFETCHCONTENT_SOURCE_DIR_CJSON_SOURCE=/repo/build/dev/_deps/cjson_source-src \
  -DCMAKE_BUILD_TYPE=Debug
cmake --build /tmp/build -j 4
ctest --test-dir /tmp/build --output-on-failure
python3 tests/launcher_test.py --binary /tmp/build/bin/exam-server --node /usr/local/bin/node -v
```

Source cJSON cache đã pin được dùng lại, không bỏ checksum hoặc hạ `-Werror`.
Build sanitizer macOS ở `/tmp/exam-scrum17-asan` dùng cùng source cache,
`-fsanitize=address,undefined -fno-omit-frame-pointer` cho compiler và
`-fsanitize=address,undefined` cho linker; chạy CTest và launcher runner tương tự.
Linux là container loopback, không thay kiểm máy LAN riêng.

## Giới hạn và bàn giao

**Node entry sản phẩm chưa có `--serve`; SCRUM-39/EXAM-T48 cung cấp dispatcher.**
Fixture gọi `loadServerConfig`, `openDatabase` (migration/readiness/K07) và
`encodeBpOutput` production; response domain là lỗi cố định để kiểm transport.
Không coi fixture là auth/quyền/handler thi thật hoặc sửa default config sang fixture.

SCRUM-39 nhận argv/init/fd3 và FIFO ở bridge README. Node phải kiểm launcher
context, giữ fd3, DB ready trước ready; đóng DB trước stopped rồi kết thúc pipe
và exit. Khởi chạy entry mặc định hiện dừng trước listen, không giả ready.
Tiện ích admin offline dùng lại chính sách khóa khi tới ticket tương ứng;
SCRUM-17 chưa thêm CLI admin.

Không thay V03/wire/phân công, không chạy DB thật, không nghiệm thu toàn FR-13,
AC-28/PT-26/PT-28, LAN hoặc 50 thí sinh. Chưa có kiểm kernel/disk treo hoặc
cam kết hard timeout cho các syscall filesystem; nếu child chưa thực sự thoát,
fd3 còn giữ lock và C báo lỗi.
