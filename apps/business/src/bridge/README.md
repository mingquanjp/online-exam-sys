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

Khi SCRUM-39 nối dispatcher, cần kiểm lại thứ tự binding/ACK và thời điểm đưa
response sau commit qua pipe thật. SCRUM-40 sở hữu routing và trả credit tại C.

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
tích hợp tại T09/T48; ticket này chưa thay đổi startup hoặc thêm handler.

`npm run test:logging --workspace @exam/business` kiểm FIFO, cap, stream lỗi,
14 vectors chung C/TS và child Node thật tách stderr khỏi frame stdout.
