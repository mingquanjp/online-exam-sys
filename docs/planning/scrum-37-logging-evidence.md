# SCRUM-37 — Log có giới hạn và drain stderr

Ngày tự kiểm: 08/12/2026. Nguồn: [EXAM-T46](sprint-1-tickets.md#exam-t46),
02 §5/10, 03 §16.4/18, 04 §5.3; AC-17/18, PT-03/04 theo phần logging.
Base `main`: `8d5bbe2`; nhánh `feature/SCRUM-37-bounded-logging`.
Minh Quân triển khai; cần Hoàng Quân review chéo trước merge.

Lưu ý lịch sử: bản SCRUM-37 dưới đây dùng trylock. Khi kiểm tải SCRUM-62,
Minh Quân đồng ý đổi sang `pthread_mutex_lock` cho queue RAM để tránh mất trace
do tranh chấp mutex; cap và worker ghi file giữ nguyên. Xem hành vi hiện tại
tại [bridge README](../../src/server/bridge/README.md#log-và-stderr--scrum-37).

## Đầu ra và lựa chọn kỹ thuật

- [Logger C](../../src/server/bridge/log.c) dùng một pthread cho file I/O và
  rotation; reactor chỉ dựng metadata/enqueue. Ring copy theo FIFO, trylock
  bận/đầy thì drop và đếm, không giữ mutex lúc worker chạm disk. Slot đang ghi
  vẫn thuộc queue tới khi worker hoàn tất; close join trước free.
- [Stderr drain](../../src/server/bridge/log.h) mượn fd nonblocking của launcher,
  giữ dòng dở và bỏ dòng quá dài tới LF. Budget 64 KiB/lượt, gồm retry EINTR;
  queue/sink lỗi vẫn đọc tiếp. EOF/read lỗi chỉ terminal cho reader này.
- [Node logger](../../apps/business/src/bridge/log.ts) dùng JSON.stringify và
  Writable callback/drain; không sửa `BpOutputQueue` hoặc dùng BP credit cho
  log. Chỉ nhận event cố định và metadata an toàn; không có raw message/body.
- Tái sử dụng `reactor_step` poll bridge hiện có, `json_decode`/schema helper
  C của SCRUM-35 và schema TypeScript của SCRUM-12. Dùng cJSON, clock_gettime,
  gmtime_r/strftime, pthread, open/write/rename, Date và Writable chuẩn. Không
  thêm package, framework, vòng poll hoặc parser JSON.

Một thread writer là quyết định nhóm đã duyệt trong chat: tránh file I/O chặn
reactor mà không thêm thread theo client. `O_NONBLOCK` không làm regular-file
write thành async. Node stderr phải là pipe riêng do C đọc, vì write ra file/TTY
có thể đồng bộ. Nguồn:
[Linux open(2)](https://man7.org/linux/man-pages/man2/open.2.html),
[Node 24.15.0 process I/O](https://nodejs.org/download/release/v24.15.0/docs/api/process.html#A_note_on_process_IO).

Line cap 1 KiB gồm LF; mỗi đầu C/Node tối đa 1024 record / 1 MiB byte dòng,
tính cả write đang bay. Hai đầu có thể giữ tổng 2 MiB byte dòng, chưa gồm
metadata/thread stack/kernel pipe. File active + 4 archive, mỗi file ≤10 MiB.
Không thêm các cap này vào V03 hoặc đổi config mẫu. Chi tiết ownership,
diagnostic và cách dùng tại [bridge README](../../src/server/bridge/README.md#log-và-stderr--scrum-37).

## Kiểm tra thực chạy

Môi trường macOS arm64, Apple Clang 21, Node **24.15.0**, cJSON **1.7.19**,
libsodium **1.0.22**. Chỉ thư mục/file tạm do test tạo, pipe và TCP loopback;
không đọc hoặc đổi DB/config ứng dụng, credential hay dữ liệu ngân hàng thật.

| Lệnh | Kết quả |
| --- | --- |
| `npm run configure:native`, `npm run build:native` | **PASS**, gồm library logging dùng Threads::Threads hệ thống. |
| `npm run check:native` | **8/8 PASS**; thêm logging.bounded và stderr flood trong transport.reactor. |
| `npm run test:logging --workspace @exam/business` | **6/6 PASS**, gồm shared vectors, stream chậm/lỗi và Node child thật. |
| `node --test apps/business/tests/*.test.mjs` | **182/182 PASS**, không skip; gồm regression DB/config/validation/auth/timer/BP. |
| `npm run check` | **PASS** typecheck và build desktop/business; không là UI đã chạy. |
| CMake build riêng với `-fsanitize=address,undefined`, rồi `ctest --test-dir /tmp/exam-scrum37-asan --output-on-failure` | **8/8 PASS**, không phát hiện lỗi ASan/UBSan. Dùng source cJSON đã tải trong build/dev, không thêm dependency dự án. |
| `git diff --check`; kiểm whitespace/final newline cả file mới và đường dẫn Markdown cục bộ | **PASS**. |

Ca quan trọng:

- Stderr split nhiều chunk, nhiều dòng cùng lượt, dòng đúng 1024 byte tính LF,
  vượt cap và phục hồi dòng kế tiếp; UTF-8/decoded duplicate key/raw text/EOF
  giữa dòng bị loại, không ghi lại chuỗi secret giả trong input test.
- Regression budget: read đầu 4095 byte rồi các chunk 4096, lần cuối chỉ được
  yêu cầu 1 byte để dừng đúng 65.536 byte. Dòng JSON cắt ngang mốc đó được giữ
  và phát đúng một lần ở lượt sau. Biến thể `EINTR` ở lần đọc 1 byte còn lại
  cũng dừng lượt hiện tại và giữ dữ liệu cho lượt sau. Test mới **FAIL trên
  code cũ**, **PASS sau sửa**. Hook thay duy nhất read trong bản test, không
  có indirection/test API ở bản production; parser/queue/worker vẫn chạy thật.
- Worker được pause bằng hook chỉ compile cho test: ring đầy 1024 record,
  producer drop và reader vẫn drain tới EOF. Không dùng sleep để giả disk nhanh.
- Sink không mở được: lỗi đếm một lần, 100 dòng sau vẫn drain/drop; không lặp
  diagnostic, không tự reopen. Đây là lỗi open thực, chưa mô phỏng disk-full.
- Rotation sáu lần qua cap thật 10 MiB bằng prefill ftruncate trong directory
  tạm: chỉ active + bốn archive và không file nào vượt cap. Prefill kiểm cơ chế
  size/rename, không phải throughput benchmark 60 MiB log nghiệp vụ.
- [14 vectors chung](../../tests/fixtures/log/records.json): C và TS cùng nhận
  ba metadata hợp lệ và từ chối 11 ca sai; giữ ID >2^53 dạng string, kiểm
  int64/generation, hex ID, key lạ/null và bound queue_bytes.
- Child C phát **20.000 dòng stderr** qua pipe thật, parent drain qua cùng
  reactor poll; TCP hello và 10 ping nhận response hợp lệ, queue giữ cap và
  `written + dropped_log = 20.000` sau join. Child ở ca này là producer test,
  chưa là launcher Node sản phẩm.
- Child Node thật dùng `LogQueue` trên stderr và `BpOutputQueue` trên stdout:
  stdout khớp trọn frame `stopped` qua validator BP hiện có, stderr chỉ có dòng
  metadata; log chứa field secret giả bị loại.

Test quota TCP cũ có một lần EAGAIN vì kiểm recv ngay sau close. Sửa riêng test
bằng poll tối đa 100 ms chờ FIN trước hai assertion quota; giữ nguyên assertion
và code reactor. Sau sửa suite native và ASan/UBSan đều PASS.

## Giới hạn và bàn giao

T09/launcher nhận logger, cấu hình directory, poll/drain và shutdown ownership;
T40/T48 gắn metadata/counter theo context thật. Chưa nối vào entry point server
hoặc dispatcher, chưa thay behavior `--version` và chưa viết startup/DB lock.
Kiểm trên Linux, LAN, tải 50 thí sinh có nghiệp vụ và tích hợp launcher thật:
**NOT_RUN**. Không nhận toàn AC-17/18, PT-03/04 hoặc FR-13 từ test logger.

Lỗi logger không đổi quyền, deadline, transaction hoặc ACK. Không có fsync/log
durability và không dùng log thay receipt. Worker join có thể chờ disk/kernel;
không cancel thread rồi free buffer, không hứa hard timeout cho syscall disk.
Đọc diagnostic qua counter hữu hạn, không dump raw stderr/payload khi có lỗi.

Khi bảo vệ: giải thích vì sao pipe stderr không đọc có thể làm child ngừng ghi;
vì sao stdout phải dành cho BP; ai giữ slot đang write; vì sao queue đầy vẫn
drain; và vì sao file I/O cần tách khỏi luồng reactor.
