# bridge

A quản lý startup/đọc request/control. B quản lý response/event encoder và byte credit. Cả hai đối chiếu hợp đồng BP ở tài liệu 03 §18.

`bp-output.ts` bàn giao phần Node → C của SCRUM-18:

- `encodeBpOutput(message)` dùng validator BP hiện có và trả một frame chứa
  header 4 byte cùng payload UTF-8. Dùng `frame.buffer.length` khi tính credit.
- `BpOutputQueue` giữ FIFO chung cho response, event và control. Hai ngân sách
  thường/control tính cả buffer còn trong `Writable`. `write(false)` dừng lấy
  frame kế tiếp tới `drain`, còn write callback mới trả số slot/byte cục bộ.
- Dispatcher enqueue sau khi transaction đã kết thúc, enqueue binding trước
  terminal ACK và sở hữu response reservation/event credit. Với `full`, caller
  vẫn giữ frame để xử lý theo chính sách admission. Control đầy hoặc lỗi pipe
  gọi `onFailure` để dispatcher fail-stop. Queue mượn stdout, không tự đóng nó.

Khi shutdown bình thường, dispatcher ngừng nhận việc mới, hoàn tất việc đã nhận,
đóng DB rồi enqueue `stopped`. Chờ `pendingFrames === 0` để cả FIFO và các lần
ghi đang chờ trong `Writable` hoàn tất. Sau đó gọi `queue.stop()` rồi mới gọi
`stdout.end()` hoặc thoát. Bước `stop()` đánh dấu queue đã dừng để sự kiện `close`
sau đó không gọi `onFailure`. Khi pipe lỗi, `stop()` bỏ các frame còn chờ.

Kiểm thử encoder và backpressure bằng Node `Writable` trên WSL:

```bash
npm run build:business
node --test apps/business/tests/bp-output.test.mjs
```

Dispatcher đã được nối trong `runtime.ts`; binding đi trước terminal ACK,
response nghiệp vụ chỉ enqueue sau transaction. `npm run test:business` kiểm
điểm nối qua pipe/TCP thật; router C trong SCRUM-40 quản lý trả credit.

## Log metadata — SCRUM-37

`log.ts` xuất `encodeLog` và `LogQueue`. Dispatcher tạo một
`new LogQueue(process.stderr)` khi stderr là **pipe riêng do C parent đọc**.
Không chuyển logger này sang file/TTY trong serve: Node có thể ghi đồng bộ vào
những destination đó. File và rotation do thread C sở hữu, xem
[hợp đồng logger C](../../../../src/server/bridge/README.md#log-và-stderr--scrum-37).

Gọi `log.emit('INFO', 'request_finished', {connection_id, generation, request_id,
operation_id})` bằng các trường có thực trong context; bỏ field không có thay vì
gán undefined/null. Không truyền body, password/token, đáp án/đề hoặc Error.message.
Allowlist event/field giống C; các sai sót chỉ tăng dropped counter an toàn.
`true` nghĩa là nhận vào queue, không xác nhận write thành công hoặc DB commit.

Queue giữ tối đa 1024 record / 1 MiB tại Node, tính cả buffer đang write; không
ghi tiếp khi Writable báo backpressure. Khi pipe lỗi, dừng queue và đếm lỗi một
lần, không ghi diagnostic ngược vào stderr/stdout. Node và C giữ buffer riêng,
phải cộng cả hai khi đo RAM. `stats` trả held_bytes/held_records/dropped_log/
sink_errors; đây không là BP credit hoặc counter commit.

Shutdown sạch: ngừng emit, chờ `stats.held_records===0` trong vòng shutdown hiện
có rồi `stop()` trước end stderr. Không tạo vòng chờ mới không có timeout.
`stop()` bỏ các log chưa write; buffer Writable đang giữ vẫn được tính đến khi
callback hoàn tất. Queue mượn stream, không gọi end/destroy. Launcher/dispatcher
đã tích hợp trong `serveBusiness`; logger không thay quyết định nghiệp vụ.

`npm run test:logging --workspace @exam/business` kiểm FIFO, cap, stream lỗi,
14 vectors chung C/TS và child Node thật tách stderr khỏi frame stdout.

## BP input và dispatcher — SCRUM-39

Nguồn: EXAM-T48, 02 §5/11, 03 §18, V03 và hợp đồng launcher SCRUM-17.
`main.ts --serve --config <absolute-path>` chỉ dùng qua launcher C. C giữ flock;
Node kiểm stdin/stdout/stderr là pipe (hoặc Unix socket trong test), fd3 là file
và init trùng đường config argv. Kiểm descriptor không chứng minh chống một
chương trình local cố ý giả launcher. Không mở khóa lại hoặc unlink file lock.

Luồng sản phẩm: `init` → `loadServerConfig` / `openDatabase` (migration, WAL/FULL/FK,
K07) → `ready` với `crypto.randomBytes(16)` → dispatcher FIFO. Node xét lại hạn
startup sau DB đồng bộ, không chỉ trông vào callback timer. `--version` giữ hành
vi cũ; stdout trong serve chỉ frame BP. Log dùng lại `LogQueue` trên stderr riêng.

- `BpInput` dùng `Readable.read`, `Buffer.readUInt32BE` và validator hiện có.
  Header 4 byte, kiểm 2..69632 trước cấp phát, một payload dở; mỗi lượt tối đa
  64 KiB/16 frame rồi `setImmediate`. Stream Node còn có highWaterMark/buffer
  riêng; đây không phải cam kết tổng RSS chỉ bằng kích thước một frame.
  Object đã decode chuyển sang dispatcher, raw payload được xóa sau callback.
  JSON tạo string/object JS nên không hứa xóa tuyệt đối mọi bản sao bộ nhớ.
- `BusinessDispatcher.accept(message, bytes)` nhận object đã validate, byte
  **raw gồm header** do reader cấp. FIFO giữ cả control/request/completion,
  xử lý một công việc mỗi lượt. Control RX có cap 64/512 KiB tới xử lý xong;
  request RX có cap 960/7.5 MiB tới kết thúc request. C vẫn sở hữu credit
  end-to-end; các counter Node không tự trả credit C khi parse/write xong.
- Context có `connection_id/generation/peer_ip` từ C, ban đầu chưa xác thực.
  `closed` bỏ context kết nối, không sửa roster/activity/bài. Pending giữ target
  gốc đến response. Per-context tối đa 8 pending; tổng tối đa 112 theo response
  reservation 69636 byte của pool thường. Response và event còn chịu cap output
  của `BpOutputQueue`, không dùng vùng control để giữ response auth.
- Mỗi lượt gọi `DeadlineTimers.runDue` trước command và trước yield; idle wake
  quay về cùng dispatcher. Không await/hash/socket/drain trong transaction.
  Handler/completion phải đồng bộ và kết thúc transaction trước trả quyền.

### Điểm nối handler hiện tại

`new BusinessDispatcher(db, output, maxConnections, hooks)` mượn DB/output.
`hooks.request(pending, dispatcher)` nhận ticket và context, không tự tin user
trong body. Owner bổ sung schema, authority, receipt, transaction và DTO.
`complete(pending, reply, authorityEpoch?, terminalAuth?)` chỉ dùng trong lượt
handler/completion sau transaction; giữ correlation/target gốc và chỉ nhận một
response cuối. Epoch mặc định là `pending.authority_epoch` chụp khi bắt đầu xử lý,
không đọc lại epoch đã đổi tại thời điểm callback trả kết quả. `terminalAuth` chỉ
dành cho login/resume/logout thành công theo encoder hiện có.

Hash provider dùng lại `PasswordQueue`: callback gọi
`postCompletion(pending, () => { /* kiểm lại ticket/account/authority rồi xử lý */ })`.
Chỉ một callback chờ/ticket, không capture password/body thừa. Target đã closed
hoặc đang shutdown sẽ kết thúc bằng INTERNAL_ERROR/NONE trước mutation, không
chạy callback áp kết quả. Phiên bị revoke/thay/hết hạn nhưng TCP còn sống vẫn do
owner auth kiểm lại và trả SESSION_* đúng đặc tả. Callback muộn sau terminal
response trả false, không phát response thứ hai.

`hooks.closed(context)` cho auth bỏ binding/presence đúng generation;
`hooks.shutdown()` cho provider hủy job và enqueue completion lỗi.
`hooks.backgroundIdle()` ở runtime đọc `auth.idle`, dựa trên
`PasswordQueue.counts.running/waiting`: hủy logic không trả workspace của scrypt
còn chạy. `idle` chỉ true sau shutdown, hết FIFO/pending và provider thực sự rảnh. SCRUM-20 nối các hook này
với AuthService/PasswordQueue thật. `hooks.maintenance()` chạy sau mỗi lượt để
xét hạn phiên; timer phiên chỉ gọi `wake()`, không tự thay quyền ngoài dispatcher.
`publishBinding`/`closeConnection` dùng encoder/queue hiện có, chỉ chạy ngoài transaction.

`sendEvent(context,type,body)` nhận DTO domain đã lọc, không phát event nghiệp
vụ tự động. Chỉ nhận binding hiện hành, sau transaction và đủ frame/byte credit
C đã grant. Trừ byte frame encode thực tế khi output accepted; thiếu credit/cap
trả false để owner coalesce/sync, không xếp hàng vô hạn. Write callback không
cấp lại grant. Auth owner vẫn phải enqueue binding trước terminal ACK/event.

Runtime đóng DB trước `stopped`, chờ `pendingFrames=0` và log hết phần giữ rồi
stop queues/end stream/thoát. Kiểm drain mỗi 10 ms **chỉ trong shutdown**, dùng
một deadline V03, không busy-loop hoặc chờ vô hạn. EOF không có shutdown xử lý
FIFO đã nhận và đóng DB nhưng thoát lỗi, không gửi stopped. BP/schema/lifecycle
sai hoặc pipe lỗi fail-stop, không log raw frame/exception và không tự restart.

`serveBusiness` đã nối auth/session/state.get, phòng/operation.get, catalog/bank,
đọc đề, lưu/nộp bài, luyện tập và kết quả/lịch sử. Điểm dispatch domain nằm trong
callback `handleBusiness` truyền vào `AuthService`: auth quyết định danh tính/vai
trò trước khi chuyển sang service. Constructor `RoomService` phục hồi/hủy WAITING
trước ready. Tên lệnh NET là literal như `answer.save`, không phải tên hàm.
Xem [bảng chỉ đường bảo vệ](../../../../docs/defense-feature-allocation.md#62-bảng-chỉ-đường-code-khi-vấn-đáp)
để nối mỗi literal tới file/hàm; mức nghiệm thu LAN/tải đọc bằng chứng riêng.

```sh
npm run test:bridge --workspace @exam/business
npm run test:business
```

Lệnh đầu kiểm input/dispatcher/output, SQLite thật trong fixture và callback
provider. Lệnh sau kiểm entry Node, launcher/TCP và client C thật qua auth/SQLite;
không nhận các ca đó là bằng chứng luồng thi/LAN/50 người đã hoàn tất.
