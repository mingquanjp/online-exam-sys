# C–Node bridge

A sở hữu spawn/exec, pipe nonblocking, startup/init/ready, request/control,
connection identity và shutdown. B sở hữu response/event/control decoding, TX
routing, byte credit và slow-reader integration. Hợp đồng BP ở tài liệu 03 §18.

Pipe tham gia cùng poll loop TCP. apps/business sở hữu trạng thái nghiệp vụ.
Launcher nối các module này; Node dispatcher sản phẩm đã có ở SCRUM-39.

## Launcher — SCRUM-17

`exam-server --config <server.json>` chọn một absolute config path, giữ thư mục
của đường file được chọn (không đổi gốc relative path khi file config là symlink).
Đọc/validate V03 → kiểm entry/init metadata → lấy khóa DB → tạo logger và spawn
Node → gửi init → nhận ready hợp lệ → cấp event credit → bind/listen.

- Spawn bằng `posix_spawnp`, không shell; `node` tìm qua PATH hoặc dùng absolute
  executable. Argv bàn giao: `node <entry> --serve --config <absolute-config-path>`.
  C/Node phải đọc cùng file và Node so path của init với argv đã chọn.
- Child stdin/stdout/stderr lần lượt là pipe BP vào/BP ra/log. File actions đưa
  nguồn fd >=4 vào 0/1/2/3 rồi đóng đầu pipe thừa. Chỉ đầu parent được C đặt
  nonblocking. Mọi fd C tạo đều CLOEXEC, riêng bản dup child fd3 sống qua exec.
- Thư mục cha DB/log phải được operator tạo trước; launcher chỉ tạo thư mục log
  cuối bằng mode 0700 nếu thiếu, không tự tạo cây thư mục hoặc đổi quyền đã có.
  Entry phải là regular file đọc được; Node executable được OS kiểm khi spawn.
- Khóa `<canonical database_path>.lock`, mode 0600 khi tạo, dùng
  `flock(LOCK_EX | LOCK_NB)`. DB đã có dùng `realpath`; DB mới dùng canonical
  thư mục cha + tên file. Symlink DB đã tồn tại dùng cùng khóa target; từ chối
  hardlink DB và dangling symlink vì không có identity SQLite/WAL ổn định.
  Không unlink/recreate/LOCK_UN. Parent giữ fd tới child exit; Node giữ fd3 tới
  sau khi đóng DB, kể cả khi parent chết. File `.lock` còn tồn tại là bình thường.
- Hook opened/request/closed copy vào cùng TX FIFO. Request giữ router reservation
  trước enqueue; enqueue lỗi mới rollback. TCP close giữ request đang gửi dở,
  tiếp tục frame rồi closed. Node output đi qua RX/validator/router hiện có.
  Control có hard cap riêng 64 frame/512 KiB tới write cuối; queue tổng
  1024 frame/8 MiB. Grant ban đầu 16 event frame, 16×69636 byte; cấp lại sau route.
- Một lượt BP tối đa 64 KiB đọc/ghi và 16 frame; staging read 4 KiB, RX giữ một
  payload tối đa 69632 byte và header 4 byte. Buffer control RX được giải phóng
  ngay sau xử lý đồng bộ. Các buffer này không là số đo RSS.
- Startup/shutdown dùng V03 (mặc định 10s). Frame dở dùng RX timeout V03; TX BP
  còn bytes pending mà không write tiến triển 15s thì fail-stop. Stderr được
  drain cùng poll nhưng không làm mới các deadline BP. Startup xét lại deadline
  sau lượt I/O cuối, trước listen; ready đến trễ không mở cổng.

SIGINT/SIGTERM chỉ đặt cờ. Vòng chính quiesce reactor (đóng listener, ngừng RX
mới, vẫn giữ pending/TX), enqueue shutdown sau các command đã nhận, tiếp tục
route/flush output. Không gửi closed mới sau shutdown; Node tự dọn toàn context.
Chỉ thành công khi nhận stopped, stdout EOF sạch, child exit 0 đã waitpid,
stderr đã drain tới EOF và TCP TX hết. stopped một mình không chứng minh child đã thoát.
Trong phase này, child đóng stdin khi TX sang Node đã rỗng chỉ kết thúc chiều
ghi; C tiếp tục drain stdout và flush TCP trong thời hạn graceful. Nếu vẫn còn
command chưa ghi hết, pipe lỗi vẫn fail-stop. EOF stdout thiếu stopped vẫn là lỗi.
Operator dừng bình thường sau khi các ca đang thi đã kết thúc theo 02 §11;
launcher không tự chấm/chốt bài hoặc sửa trạng thái DB khi nhận signal.

Lỗi startup/BP/Node hoặc hết grace: đóng TCP/pipe, TERM, chờ tối đa 1s rồi KILL
và chờ reap tối đa 1s. Không tự restart/replay. Nếu kernel chưa cho child thoát,
trả lỗi; fd3 của child vẫn giữ khóa tới khi child thật sự đóng. Logger drain/join
vẫn có giới hạn filesystem đã ghi ở SCRUM-37 (không hứa hard timeout khi disk treo).

**Tích hợp SCRUM-39:** Node entry sản phẩm đã có `--serve`: kiểm pipe/fd3/argv/init,
giữ fd3, validate config, open/migrate/K07 trước ready, xử lý FIFO và đóng DB trước
stopped. `npm run test:business` kiểm entry thật và roundtrip lỗi nghiệp vụ qua C.
Không đổi config mẫu sang fixture. `npm run test:launcher` vẫn dùng child test
riêng cho ca lỗi lifecycle. `test:business` hiện còn có auth, phòng/bài/kết quả,
startup WAITING expiry và sao lưu; xem [bản đồ test](../../../tests/README.md).
Phạm vi từng ca không thay nghiệm thu LAN hoặc tải 50 người.

## Log và stderr — SCRUM-37

`log.h`/`log.c` bàn giao logger cho launcher T09 và instrumentation T40.
Launcher dùng logger này; bản thân module log không điều khiển startup/ready/shutdown BP.

Luồng: Node `LogQueue` → stderr pipe riêng → `log_stderr_drain` → ring chung
của C → một pthread ghi `exam.log`. C gọi `log_emit` vào cùng ring. Worker chỉ
chạm file/rotation, không gọi reactor, Node, SQLite hoặc handler. Reactor vẫn
một luồng và giữ nguyên RX/TX/validator.

### Hợp đồng sử dụng

1. Launcher tạo directory riêng bằng đường dẫn `ServerConfig.log_directory`
   đã resolve bởi loader V03; directory thuộc operator, không dùng chung cho
   hai server. Tạo một `log_writer_create(directory)` trước khi phục vụ TCP.
   Không fork rồi chạy logic ứng dụng trong child sau khi đã tạo thread: spawn
   Node bằng `posix_spawn` hoặc fork/exec đúng quy tắc syscall async-signal-safe.
2. Launcher giữ ownership fd stderr, đặt `O_NONBLOCK`; đưa fd vào mảng bridge
   của `reactor_step`. Khi có `POLLIN|POLLHUP|POLLERR`, gọi `log_stderr_drain`.
   Mỗi lượt đọc tối đa 64 KiB; gọi tiếp qua poll cho tới EOF. EOF/read lỗi: bỏ
   dòng dở, đánh `reader.eof`, bỏ fd khỏi poll rồi caller đóng fd.
   Mỗi `read` chỉ lấy tối đa budget còn lại; `EINTR` cũng tiêu đúng khoản đã
   dự trù cho lần đọc đó để không lặp vô hạn khi có nhiều signal.
3. C chỉ truyền `LogRecord` metadata; Node chỉ dùng `LogQueue.emit`. Các hàm
   emit/drain/stats thuộc luồng launcher/reactor. Input là context nội bộ,
   không phải DTO nguyên vẹn hoặc ID do client tự nhận quyền. `true` chỉ có
   nghĩa đã vào queue, không phải file durable hoặc DB commit.
4. Sau khi ngừng producer và drain stderr cần thiết, caller gọi
   `log_writer_close(writer, &final_stats)` để drain ring, join rồi free. Không
   đóng/free buffer trong khi worker còn sử dụng. Join có thể chờ syscall disk;
   không hứa hard timeout khi kernel/filesystem treo. Timeout tiến trình thuộc
   launcher; không dùng `pthread_cancel` để né ownership.

### Định dạng và giới hạn

Một dòng JSON UTF-8 kết thúc LF, tối đa **1024 byte tính cả LF**. Bắt buộc
`timestamp` UTC ISO có milliseconds, `severity` INFO/WARN/ERROR, `source` C/Node
và `event` cố định. Các event hiện có: `transport_opened`, `transport_closed`,
`request_finished`, `queue_pressure`, `business_error`, `process_started`,
`process_stopped`, `load_metric`, `request_received`, `response_queued`. Chỉ thêm event khi consumer thực sự cần; không dùng message
tự do để né allowlist.

Optional: `connection_id` (ID string theo protocol) đi cùng `generation`
1..UINT32_MAX; `request_id`/`operation_id` là 32 hex thường; `queue_bytes` là số
nguyên 0..8 MiB để ghi số đo các queue hiện có. Log NET thêm `type` theo whitelist
(hoặc `unknown`), `ok` boolean và `error_code` mã chữ hoa giới hạn 64 byte.
`request_received` chạy sau ghép/kiểm envelope; `request_finished` khi kết quả
Node về C; `response_queued` sau enqueue TCP, không phải ACK nhận tại client.
Log NET của C có thêm `username` đã chuẩn hóa sau khi login hoặc resume thành công.
Khi binding hết hiệu lực, các dòng tiếp theo chỉ dùng định danh kết nối.
Không nhận null, key lạ,
password/token, đề/key/lựa chọn, raw frame hoặc Error.message/stack. ID phải
được lấy đúng context tương ứng; allowlist không biến token thành request ID
an toàn nếu caller cố gán sai. C dùng lại `json_decode` và helper SCRUM-35 để
kiểm dòng Node, không viết parser JSON hoặc dùng framing BP cho JSONL.

Ring C giữ tối đa **1024 record / 1 MiB byte dòng**, tính cả slot worker đang
ghi. Payload storage cấp cố định 1 MiB, thêm khoảng 8 KiB metadata slot và state;
không gọi đó là tổng RSS. Worker nhả mutex trước open/write/rename/close.
Producer dùng `pthread_mutex_lock` cho thao tác queue trong RAM: có thể chờ
worker nhả mutex, không bỏ log chỉ vì mutex bận. Đây không phải enqueue hoàn
toàn nonblocking hoặc cam kết thời gian chờ cố định. Queue đầy hoặc sink lỗi
vẫn bỏ log và tăng `dropped_log`; không tăng cap hoặc chờ disk trong vùng khóa.
Thứ tự giữ FIFO cho các dòng đã được nhận. Minh Quân xác nhận điều chỉnh này
khi kiểm tải SCRUM-62 vì trylock làm thiếu trace dù queue còn chỗ.

Node có cap riêng cùng mức 1024 record / 1 MiB, gồm buffer còn trong Writable;
chỉ một write đang bay và chờ `drain` khi write(false). Tổng hai đầu tối đa
**2 MiB byte dòng**, chưa tính metadata JS, thread stack và kernel pipe buffer.
Không mượn BP reservation/credit và không tuyên bố toàn pipeline chỉ 1 MiB.

File active `exam.log` + archive `.1`..`.4`, tổng **5 file**, mỗi file tối đa
10 MiB; rotate trước dòng làm vượt cap, append khi restart. Sink hiện hữu lớn
hơn cap hoặc không phải regular file bị từ chối, không tự truncate dữ liệu.
File mới mode 0600, không tự đổi quyền file/directory hiện hữu. Chỉ worker làm
I/O file; `O_NONBLOCK` trên regular file không thay thế thread ghi.

Sink lỗi dừng ghi, `sink_errors` tăng một lần, `sink_failed=true`; log tiếp theo
bị bỏ và đếm. Không tự retry/reopen vô hạn hoặc log lỗi logger vào chính queue.
Stderr không hợp lệ chỉ tăng `invalid_lines`/`oversized_lines` và `dropped_log`,
không copy raw text. `read_errors` ghi lỗi đọc terminal. Launcher/đo tải đọc các
counter này để chẩn đoán; không ACK giả, không đổi kết quả nghiệp vụ vì log lỗi.

Kiểm thử: `npm run check:native` gồm `logging.bounded` và stderr flood trong
`transport.reactor`. Các test chỉ dùng thư mục tạm, file/pipe và TCP loopback.

## Kiểm lỗi bridge trên Linux — SCRUM-61

Tái sử dụng các suite hiện có; chỉ chạy trên port, process và DB tạm:

```sh
npm run configure:native
npm run build:native
npm run check:native
npm run test:launcher
npm run test:business
node --test apps/business/tests/bp-input.test.mjs apps/business/tests/bp-output.test.mjs apps/business/tests/dispatcher.test.mjs apps/business/tests/auth-service.test.mjs
npm run test:recovery-ui --workspace @exam/desktop
```

- `transport.reactor`: cap byte/frame, slow reader, timeout **15 giây thật** và
  ping của peer khỏe; clock điều khiển vẫn dùng cho kiểm biên chính xác.
- `transport.bp-routing`: pool 112 response reservation, close không trả vé
  sớm, response cũ không sang target mới, trả vé một lần, terminal ACK sau revoke.
- Launcher: pipe đầy vẫn ping được; mở lại đầu đọc bằng SIGUSR1 chỉ trong fixture,
  giữ correlation; BP malformed/EOF/length vượt cap sau ready dừng cả instance.
  Client C thật nhận `UNKNOWN` khi request đã gửi nhưng BP hỏng trước phản hồi.
  Sau đó chấp nhận `DISCONNECTED` hoặc `RECONNECTING`; khi shutdown chỉ cho phép
  một event `local.connection_changed` với reason `STOPPED` còn lại sau ACK,
  vẫn kiểm cleanup và kết quả thoát.
- Lifecycle: parent crash khi child còn DB, launcher thứ hai bị khóa; sau cleanup
  giữ nguyên inode lockfile. Ca này in PID/PPID/RSS/CPU time của đúng C và Node
  trước crash. Đây là một snapshot, không phải RSS peak hoặc benchmark CPU.
  Các ca shutdown/kill kiểm child đã được launcher wait/reap và khóa được thả.
- Business: BP input/output và dispatcher kiểm control cap, partial/EOF,
  transaction kết thúc trước drain, timer/control vẫn chạy khi stdout đang chờ.
  Auth test điều khiển callback hash để kiểm kết quả muộn; auth qua TCP dùng
  entry Node/scrypt/SQLite thật trong `test:business`.

Phạm vi có thêm một sửa lỗi client C phát hiện khi ghép recovery: đọc lại clock
trước kiểm tra queue treo, sau các nhánh reconnect/NET timeout có thể cập nhật
progress. Tránh phép trừ unsigned bị tràn và đóng bridge nhầm; giữ nguyên hạn
15 giây. Hai regression dùng clock hook hiện có tăng giữa các lần đọc, với
pipe/TCP thật. Test Electron chờ nút đăng nhập thực sự được bật sau đổi instance,
thay vì suy trạng thái renderer từ status của main; không tăng timeout hay tự
thử lại thao tác. Vì vậy SCRUM-61 gồm kiểm lỗi bridge và sửa timer này, không
còn là thay đổi chỉ có test.

Các response cố định, padding, stream chặn callback và tín hiệu mở cổng đọc là
fixture kiểm ranh giới; không thay nghiệm thu nghiệp vụ hoặc tải 49/50 người.
Không hứa timer tiếp tục khi Node chết: instance dừng theo 03 §18.4.
Đối soát lỗi commit/crash/receipt tổng quát thuộc T34; recovery Electron và
instance fence được kiểm qua suite recovery cùng T27/T62 đã merge. Các ca này
không thay kiểm tải/recovery 50 người hoặc nghiệm thu toàn bộ LT-13/LT-14.
Tự kiểm sau tích hợp trên Node 24.15.0: macOS arm64 và Linux aarch64 (Docker)
đều đạt native 10/10, launcher 23/23 và business 21/21; bridge/auth trên Linux
đạt 42/42. Electron recovery đạt 3/3 lượt trên macOS. Chưa chạy Electron trên
Linux vì image test hiện có không chứa runtime Electron/display; không lấy
kết quả Docker loopback làm kết quả LAN.

## Bàn giao routing và credit (SCRUM-40)

- Launcher nhận `ready` trước khi tạo reactor. Sau mỗi `reactor_step`,
  launcher dùng `rx_feed` với `RX_BP`, rồi đưa từng payload vào
  `bp_router_route` theo FIFO. Router dùng lại validator và `reactor_send`;
  `BP_INVALID` yêu cầu dừng phiên BP. Launcher xử lý `BP_STOPPED` và EOF
  theo phase shutdown. Control RX được xử lý ngay và giải phóng cùng lượt;
  launcher giữ phần reserve control của FIFO ghi pipe theo 03 §18.4.
- Trong hook request, dùng `bp_router_reserve` với số byte BP đã encode,
  gồm cả header, trước khi enqueue. Nếu enqueue thất bại hoặc đã gỡ frame
  trước byte đầu tiên, dùng `bp_router_cancel_unsent`. Hook closed gọi
  `bp_router_peer_closed` để xóa mirror và giữ vé đã chuyển sang Node.
- Router đối chiếu vé và epoch trước khi gửi. TCP TX nhận thành công hoặc
  response bị loại đúng target thì trả command và response reservation một lần.
  Khi bỏ response cũ trên TCP còn sống, router cũng giải phóng slot của reactor.
- Gọi `bp_router_grant_events` trước khi enqueue `event_credit`. Hoàn tác
  grant nếu enqueue thất bại. Khi route trả `event_bytes` khác 0, caller có
  thể cấp lại một slot và số byte đó. Callback ghi pipe không trả credit này.

Chạy `ctest --preset dev -R transport.bp-routing --output-on-failure` sau
khi build. Fixture dùng TCP loopback và payload BP tạo trong test. Roundtrip
qua Node và pipe thật có trong `npm run test:business`, gồm auth/epoch và các
handler nghiệp vụ sản phẩm. Đối chiếu `tests/business_test.py` để chọn đúng ca;
không lấy fixture routing làm bằng chứng toàn bộ luồng thi.
