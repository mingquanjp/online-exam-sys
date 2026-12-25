# Server C — TCP transport và launcher

Minh Quân phụ trách poll/RX, vòng đời kết nối, BP request/control và khởi chạy
Node bằng `posix_spawnp` với pipe riêng. Hoàng Quân phụ trách TX/partial send,
BP response/event routing và credit. Node sở hữu nghiệp vụ và SQLite.

`main.c` chọn `--version`, chạy server qua `--config`, hoặc các chế độ quản trị
`--seed`, `--create-admin`, `--backup`, `--restore`. Hướng dẫn chạy tại
[setup](../../docs/development/setup.md); không tự gọi Node serve thay launcher.

| Điểm mở code | Luồng cần theo dõi |
| --- | --- |
| [main.c](main.c), [launcher.c](bridge/launcher.c): `launcher_run` | Config → khóa DB → spawn Node → init/ready → listen; lỗi trước ready không mở cổng. |
| [reactor.c](transport/reactor.c): `reactor_step`, `read_peer`, `handle_net_request` | Một vòng poll đọc TCP, ghép/kiểm frame, tự xử lý hello/ping hoặc chuyển request sang BP. |
| [bp_router.c](bridge/bp_router.c): `bp_router_route` | Ghép target/generation/epoch, route response/event, trả reservation/credit đúng lúc. |
| [tx.c](../common/tx.c): `tx_enqueue`, `tx_drain` | FIFO, offset khi gửi dở, EAGAIN và bật POLLOUT khi còn dữ liệu. |

Chi tiết ownership, timeout và lỗi nằm ở [reactor](transport/README.md) và
[bridge](bridge/README.md). `ctest --preset dev` kiểm native; `npm run test:business`
kiểm thêm C/Node/TCP/SQLite trên DB tạm. Các ca đó không thay nghiệm thu LAN/tải.
