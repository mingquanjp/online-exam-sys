# C–Node bridge

A sở hữu spawn/exec, pipe nonblocking, startup/init/ready, request/control,
connection identity và shutdown. B sở hữu response/event/control decoding, TX
routing, byte credit và slow-reader integration. Hợp đồng BP ở tài liệu 03 §18.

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
qua Node và pipe thật chờ launcher SCRUM-17 và dispatcher SCRUM-39.
