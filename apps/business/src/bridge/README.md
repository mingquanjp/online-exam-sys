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
