# Business process

Workspace `@exam/business` dùng TypeScript trên Node 24.15.0, chạy trên máy server.
Node sở hữu phiên/quyền, phòng/thời gian, ngân hàng/đề/bài, kết quả và SQLite.
C sở hữu TCP và khởi chạy Node qua pipe BP. Hướng dẫn chạy đầy đủ tại
[setup](../../docs/development/setup.md).

```sh
npm run typecheck:business
npm run build:business
npm run check:business
```

`src/main.ts` chọn chế độ `--version`, `--serve`, seed, tạo admin hoặc backup/restore.
`--version` in thông tin vào stderr. Chế độ serve chỉ chạy qua launcher C, giữ
stdout cho frame BP và nhận init trước khi mở DB. `serveBusiness` ở
[src/bridge/runtime.ts](src/bridge/runtime.ts) nối các service trên cùng kết nối
SQLite; dispatcher xét quyền/thời gian và điều phối handler tuần tự.

| Cần tìm | Điểm mở code |
| --- | --- |
| Startup, dispatch và response/event | [bridge](src/bridge/README.md), `runtime.ts`: `serveBusiness` và callback `handleBusiness` |
| Tài khoản, phiên và quyền | [auth](src/auth/README.md), `AuthService.handle` / `resolveAuthority` |
| Phòng, timer, lưu/nộp/chấm, luyện tập và kết quả | [domain](src/domain/README.md) |
| Migration, transaction, repository, generator và ledger | [storage](src/storage/README.md) |
| Config và validation boundary/body | [config](src/config/README.md), [validation](src/validation/README.md) |
| Tạo admin và sao lưu offline | [admin](src/admin/README.md) |

`npm run test:business` kiểm launcher C, Node, TCP và SQLite trên DB tạm;
các test thành phần nằm trong [package.json](package.json). Chọn Python 3.11
cho test tích hợp theo setup; ứng dụng không cần Python để chạy.
Không dùng kết quả unit/loopback thay nghiệm thu LAN hoặc tải 50 người.

SQLite đến từ `node:sqlite` đi kèm Node. Đọc phiên bản runtime bằng
`npm run check:business`, không suy từ SQLite của Python. API theo runtime repo:
[Node SQLite v24.15.0](https://github.com/nodejs/node/blob/v24.15.0/doc/api/sqlite.md).
