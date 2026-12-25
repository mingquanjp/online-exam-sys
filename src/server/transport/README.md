# Reactor TCP — SCRUM-16

Reactor một luồng ở `reactor.c` sở hữu listener, socket peer, RX/TX và timeout
transport. Node vẫn sở hữu auth/quyền/nghiệp vụ/SQLite. Không có thread/kết nối,
framework I/O, dependency hoặc wire mới.

Nguồn: [EXAM-T08](../../../docs/planning/sprint-1-tickets.md#exam-t08),
[02 §5](../../../docs/02-architecture-and-data.md#5-mô-hình-chạy-máy-chủ--k01-theo-m01),
[03 §6](../../../docs/03-protocol-specification.md#6-handshake-phiên-và-heartbeat-net),
03 §12/16.4/18 và [hợp đồng nền](../../../docs/planning/shared-interface-contracts.md).
Minh Quân chủ trì; Hoàng Quân review chéo trước merge.

## Luồng và cách nối vào launcher/BP

1. Launcher validate config, lấy lock, spawn Node và nhận `ready` thật. Sau đó
   cấp `ServerConfig`/instance vào `reactor_create`, gọi `reactor_listen`.
   Create chỉ tạo state; listen resolve/bind địa chỉ đầu tiên thành công.
2. Caller cấp tối đa ba `pollfd` BP stdin/stdout/stderr vào `reactor_step`.
   Pipe và TCP dùng cùng một `poll`; caller đọc `revents` và xử lý BP sau step,
   trước lượt tiếp theo. Không có vòng poll thứ hai trong reactor.
3. Accept tạo ID tăng đơn điệu và generation theo slot, ghi IP bằng `inet_ntop`.
   Socket có `O_NONBLOCK`/`FD_CLOEXEC`. Hook `opened` phải enqueue trước request;
   nếu hook từ chối thì đóng socket, không phát `closed` cho context chưa mở.
4. `recv` → `rx_feed` → `json_decode_channel` → `validate_envelope` → hello/ping
   hoặc hook `request`. Tree/frame borrowed trong hook, consumer copy vào BP có
   bound trước ACCEPTED. Hook không block, gọi lại reactor hoặc giữ pointer tạm.
5. Consumer giữ ticket/response reservation BP riêng. `reactor_send` nhận NET
   output đã được T49 kiểm authority/epoch/event_seq, kiểm tương quan response
   và copy vào TX. SENT kết thúc slot transport; caller xử lý BP credit theo T49.
6. EOF/lỗi/timeout chỉ đóng peer tương ứng. Hook `closed` đánh target dead, không
   tự trả credit của request đã ghi BP. Completion cũ trả STALE, không tìm theo fd.

`reactor_set_authenticated` chỉ áp mirror từ binding Node; không nhận flag từ
NET hoặc xác thực tại C. Khi quota unauth đầy, chuyển mirror về false bị từ chối
mà chưa đóng socket: T49 chặn domain bằng authority mới, enqueue terminal ACK nếu
có, rồi gọi `reactor_close_after_flush`. Flush tối đa 2s, không nhận thêm request.
Mirror cũ chỉ còn phục vụ hạch toán đến lúc close, không cấp lại quyền Node.
Nếu không enqueue được output thì đóng/cleanup theo contract, không báo ACK giả.

## Giới hạn và thời gian

- 128 socket, 64 unauth; 8 request thường và 128 KiB payload chờ mỗi peer.
- Mỗi lượt/peer đọc tối đa 64 KiB, ghi 64 KiB, xử lý 16 frame; cursor luân phiên.
- RX dùng module SCRUM-11; giữ một frame dở và chunk 4096 byte có bound.
  Hết budget thì giữ `input_used/input_length`; lượt sau không ngủ nếu còn input.
  Frame dở ghép từ chunk cũ giữ mốc byte đầu, kiểm hạn trước khi recv thêm.
  Frame đã đầy đủ trong chunk cũ vẫn được xử lý, không timeout vì chờ budget.
  Chunk cố định của cả 128 slot tốn 512 KiB, chưa tính metadata/RX/TX/kernel.
- TX dùng SCRUM-13: FIFO 64 frame/128 KiB, reserve control 8 KiB nằm trong tổng.
  Reserve không chen ưu tiên. Chỉ đăng ký POLLOUT khi queue có dữ liệu;
  partial write/EAGAIN/ownership đều do TX hiện có xử lý.
- Hello 5s từ accept; frame dở 10s từ byte đầu, không reset khi nhỏ giọt;
  idle 35s từ frame hợp lệ; TX còn dữ liệu mà không tiến triển 15s thì đóng.
- Unauth 60s từ accept/chuyển về unauth; auth request được nhận có grace tối đa
  65s từ submit transport. Đây là budget chờ NET, không thay deadline job 60s
  hoặc quyết định auth/cancel tại Node. Ping không kéo dài unauth/session.
- Token bucket command 20/s burst 40, ping tối đa 1/s. Quota auth theo IP/user
  do Node/handler triển khai; không quảng bá hạn mức transport là chống DoS.
- `CLOCK_MONOTONIC` xét hạn, `CLOCK_REALTIME` trả UTC trong ping. Hook clock chỉ
  dùng test; caller production để NULL. `max_wait_ms` còn bị chặn theo deadline.

## Ownership và điểm cần hiểu khi bảo vệ

- Reactor sở hữu fd/RX/TX/state; caller sở hữu reactor và gọi free cuối cùng.
  BP fd/context thuộc caller, sống lâu hơn reactor và được dọn riêng.
- RX sở hữu payload dở. Payload hoàn chỉnh/cây JSON được dispatch dùng rồi free;
  hook copy trước ACCEPTED. Không truyền fd sang Node.
- TX encode/copy output; chỉ enqueue thành công mới chuyển buffer vào queue.
  FULL đóng peer để không âm thầm mất response đã commit. Payload root vẫn của caller.
- Pending metadata transport chỉ giữ ID/type/op/byte/auth, không giữ password/token.
  Request ID đang pending bị trùng: INVALID_ARGUMENT rồi đóng, không chạy lần hai.
- Stats/closed reason cho T46 không lộ payload. Logger có bound/drain stderr vẫn
  ở ticket riêng, không lấy snapshot counter làm bằng chứng AC-18 đầy đủ.

## Kiểm thử và giới hạn

`npm run configure:native`, `npm run build:native`, `npm run check:native`.
Test mới `transport.reactor` dùng TCP loopback và RX/TX/validator thật; timeout
chủ yếu dùng clock điều khiển, có smoke clock mặc định và kernel backpressure thật.
Chi tiết tại [bằng chứng SCRUM-16](../../../docs/planning/scrum-16-reactor-evidence.md).

Binary sản phẩm đã nối launcher/lock/init-ready, BP routing/credit, auth và
logger; xem [server](../README.md) và [bridge](../bridge/README.md).
`exam-server --config <server.json>` chỉ listen sau Node ready. Các test reactor
kiểm transport; 50 socket hello/ping không thay nghiệm thu 50 người thi với
Node/SQLite hoặc LAN.
