# Bản đồ kiểm thử

Chạy từ repo root sau khi build theo [setup](../docs/development/setup.md).
Test tích hợp Python dùng môi trường 3.11; test UI cần runtime Electron và môi
trường GUI dù cửa sổ được ẩn. Các suite tạo DB/profile/config tạm, không dùng
DB trong config local. Không lấy test thành phần hoặc loopback làm nghiệm thu LAN/tải.

## Native C

```sh
cmake --preset dev
cmake --build --preset dev --parallel
ctest --preset dev
```

Danh sách đăng ký tại [CMakeLists.txt](../CMakeLists.txt). Dùng
`ctest --preset dev -N` để xem suite của build hiện tại, hoặc thêm `-R` để chọn ca.

| Tên CTest | Điểm kiểm và source |
| --- | --- |
| `foundation.client-version`, `foundation.server-version` | Smoke executable/dependency, không chạy nghiệp vụ |
| `transport.rx`, `transport.tx` | [rx_test.c](rx_test.c), [tx_test.c](tx_test.c): header/body, split/gộp, bounds, FIFO/ownership, partial write/EAGAIN/EPIPE |
| `validation.c`, `config.loader` | [validation_test.c](validation_test.c), [config_test.c](config_test.c): strict JSON/envelope và schema/default/path config |
| `transport.client` | [client_test.c](client_test.c): pipe/TCP, handshake, correlation, timeout và reconnect/resume với clock/peer fixture |
| `transport.reactor`, `transport.bp-routing` | [reactor_test.c](reactor_test.c): poll, fairness/cap, target/epoch và credit; có clock fixture và socket loopback thật |
| `logging.bounded` | [log_test.c](log_test.c): queue có giới hạn, ghi/rotate file, lỗi sink và lọc metadata |

Trên Linux, TX test dùng `--wrap=write` để tạo EINTR tại descriptor cần kiểm,
sau đó vẫn gửi byte thật. Clock/peer/output giả lập chỉ kiểm nhánh tương ứng,
không thay một lượt thi với handler và SQLite sản phẩm.

## Business và desktop

Tên lệnh lấy từ [package gốc](../package.json),
[business](../apps/business/package.json) và [desktop](../apps/desktop/package.json).
Chạy test workspace bằng `npm run <tên> --workspace @exam/business` hoặc
`--workspace @exam/desktop`; lệnh tích hợp gốc không thêm workspace.

| Phạm vi | Lệnh và điểm đọc |
| --- | --- |
| Build/typecheck | `npm run check`; không chạy test UI/nghiệp vụ |
| Validation/config | `test:validation` ở cả hai workspace, `test:config` ở business; [vectors](fixtures/validation/README.md), [config fixtures](fixtures/config/README.md) |
| Auth, phòng, timer | Business: `test:auth`, `test:room`, `test:timing` |
| Storage/bank/generator | Business: `test:storage`; gồm migration, ledger, catalog, bank và sinh đề |
| Đề, đáp án, chốt và kết quả | Business: `test:attempt-read`, `test:answer-save`, `test:attempt-finalization`, `test:published-results` |
| BP và bridge desktop | `test:bridge` ở cả hai workspace; đọc [BP](../apps/business/src/bridge/README.md) / [IPC](../apps/desktop/src/main/README.md) để phân biệt cap và ownership |
| Launcher/TCP/SQLite thật | Gốc: `npm run test:business`, [business_test.py](business_test.py). `test:launcher` dùng child fixture cho lỗi lifecycle |
| CLI quản trị | Gốc: `npm run test:seed`, `npm run test:admin-cli`, `npm run test:cold-backup`; tất cả trên DB tạm |
| UI tài khoản/ngân hàng | Desktop: `test:auth-ui`, `test:bank-pagination-ui`, `test:bank-form-ui`, `test:bank-csv-ui`; parser CSV riêng: `test:csv` |
| UI phòng/bài/kết quả | Desktop: `test:room-ui`, `test:practice-ui`, `test:personal-results-ui`, `test:history-pagination-ui` |
| Mất mạng/mất ACK | Desktop: `test:recovery-ui` và `test:room-recovery-ui`; relay loopback giữ ACK/cắt stream, không thay handler/DB sản phẩm |

Suite UI có cả fixture để tạo lỗi cụ thể và lượt C/Node/SQLite thật; đọc runner/
fixture trước khi mô tả bằng chứng. Một ca PASS không xác nhận mọi FR/PT hoặc mọi
môi trường. Workload, oracle và kết quả 50 bot nằm ở [tools/load](../tools/load/README.md)
và báo cáo trong `docs/verification/`; giữ đúng revision, môi trường và cả lượt FAIL.

## Sao lưu nguội và khôi phục

Sau khi build native, chọn Python 3.11 theo
[hướng dẫn môi trường kiểm thử](../docs/development/setup.md#7-kiểm-tra-tự-động).
Các npm script dùng `python3` trong PATH, nên cần activate môi trường trước:

```sh
. .local/test-python/bin/activate
npm run test:cold-backup
npm run test:business
```

`test:cold-backup` chọn hai ca `cold_backup` trong `business_test.py`;
`test:business` chạy toàn bộ bộ tích hợp, bao gồm hai ca này. Mỗi ca dùng DB,
config, cổng loopback và process riêng trong thư mục tạm.

- Ca thành công kiểm khóa DB/archive, SHA-256, quyền file, không ghi đè đích,
  integrity/foreign key và revision; sau restore khởi động server rồi đọc lại
  điểm cùng receipt qua TCP.
- Ca từ chối giữ WAL thật trong lúc gọi backup và kiểm archive chưa được tạo.
  Sau đó chỉ trên fixture, dùng `wal_checkpoint(TRUNCATE)` và `journal_mode=DELETE`
  để SQLite đóng WAL trước khi kiểm riêng K07. Không xóa sidecar bằng tay.
  Ca này còn kiểm archive hỏng, lỗi khóa ngoại và startup từ chối bài OPEN
  sau restore, không tự chốt bài.

Bản restore đã đóng và không có sidecar được mở với `mode=ro&immutable=1` để
đối chiếu dữ liệu mà không tạo WAL/SHM; test kiểm hash không đổi sau khi đọc.
Chỉ dùng cách đọc này cho snapshot tạm đã đứng yên, không áp dụng cho DB đang
chạy. Điều kiện `immutable` theo [SQLite URI](https://www.sqlite.org/uri.html).
Các guard trong ứng dụng giữ nguyên; việc chuẩn bị journal chỉ thuộc fixture.
