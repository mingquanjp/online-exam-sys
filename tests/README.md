# Kiểm chứng

CTest có hai smoke `--version` và `transport.tx` cho SCRUM-13. Ca TX kiểm tra
header và giới hạn frame, FIFO và quyền sở hữu buffer, ghi dở trên socket
nonblocking, chờ `POLLOUT` sau `EAGAIN`, bỏ theo dõi khi queue rỗng và `EPIPE`
khi đầu đọc đóng. Trên Linux và WSL, ca `EINTR` dùng `--wrap=write` của linker
để giả lập ngắt tại đúng descriptor cần kiểm tra, sau đó gửi các byte thật qua pipe.

Trong Linux hoặc WSL, sau khi cấu hình bằng `cmake --preset dev`, chạy:

```sh
make -C build/dev -j2
make -C build/dev test
```

Các ca này kiểm tra module TX độc lập. Kiểm chứng luồng TCP qua reactor, deadline,
quyền và tải 50 người thuộc các mốc tích hợp.

Khi triển khai, bổ sung kiểm chứng có ý nghĩa theo AC/PT/LT ở tài liệu 01/03/04,
nhất là split/coalesced frame, partial I/O, retry và transaction lỗi.

M01 có thêm npm run check:business cho compile và runtime --version của Node.
PT-26..28 cần triển khai ở M1/M2 để kiểm chứng C–Node BP, authority và lỗi child.

[Config fixtures SCRUM-9](fixtures/config/README.md) chuẩn bị input/expected dùng
chung C/TS cho T47; V03 còn chờ nhóm xác nhận và loader runtime NOT_RUN.

## Validation TypeScript/main — SCRUM-12

```sh
npm run test:validation --workspace @exam/business
npm run test:validation --workspace @exam/desktop
npm run check
```

[Vector validation](fixtures/validation/README.md) giữ input raw và expected cho
TS hiện tại/C ở T44. Guard main được kiểm bằng fixture sender/frame trong Node,
chưa phải IPC Electron/pipe thật. Hướng dẫn boundary/ownership lỗi và consumer tại
[validation README](../apps/business/src/validation/README.md).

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
