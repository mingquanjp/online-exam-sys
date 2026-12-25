# Online Exam System

Bài tập lớn môn Thực hành lập trình mạng, nhóm 4. Ứng dụng desktop cho phép
người dùng thi trắc nghiệm qua TCP trên mạng LAN; máy chủ lưu dữ liệu bằng SQLite.

| Thành viên | MSSV |
| --- | --- |
| Nguyễn Minh Quân | 20235816 |
| Đặng Hoàng Quân | 20235813 |

## Chạy ứng dụng

Đọc [hướng dẫn triển khai](docs/development/setup.md) để chạy từ mã nguồn đã giải
nén. Hướng dẫn gồm cài công cụ, build, tạo dữ liệu thử, chạy server và mở desktop
trên cùng máy hoặc hai máy trong mạng LAN.

Cần Node.js 24.15.0/npm 11, CMake từ 3.24, trình biên dịch C11, make và thư viện
phát triển libsodium. Phần C dùng POSIX; môi trường hướng dẫn là Linux và macOS.
Chưa có bộ cài hoặc bản chạy native Windows.

Sau khi chuẩn bị công cụ, mở terminal tại thư mục chứa file README này:

```sh
npm ci
npm run setup:desktop
cmake --preset dev
cmake --build --preset dev --parallel
npm run check
mkdir -p var/data var/log/server
cp config/server.example.json config/server.local.json
cp config/client.example.json config/client.local.json
```

Tiếp tục tại [bước khởi tạo dữ liệu](docs/development/setup.md#3-khởi-tạo-dữ-liệu).
Cần khởi tạo dữ liệu và chạy server trước khi đăng nhập trên desktop. Cấu hình
client mẫu dùng `127.0.0.1:5550`; khi chạy hai máy, đổi địa chỉ này thành IPv4 của
máy server theo [hướng dẫn LAN](docs/development/setup.md#5-chạy-trên-hai-máy).

## Chức năng

- Tài khoản USER: đăng ký, đăng nhập, tạo và tham gia phòng thi; chủ phòng sửa
  cấu hình, bắt đầu, kết thúc hoặc hủy phòng chờ.
- Mỗi thí sinh nhận đề riêng theo chủ đề và số câu từng độ khó. Ứng dụng lưu
  lựa chọn, cho phép nộp sớm và chốt bài khi hết giờ theo thời gian máy chủ.
- Luyện tập cá nhân, xem kết quả đã công bố, chi tiết câu trả lời và lịch sử điểm.
- Tài khoản ADMIN: quản lý chủ đề và ngân hàng câu hỏi, nhập CSV có xem trước và
  kiểm lỗi. ADMIN dùng tài khoản USER riêng khi cần thi hoặc luyện tập.
- Kết nối lại khi mất mạng, đồng bộ trạng thái và đối soát thao tác chưa nhận xác
  nhận. Đóng toàn bộ ứng dụng làm mất trạng thái chờ trong RAM; khi mở lại cần
  đăng nhập và lấy trạng thái từ server.

## Kiến trúc và mã nguồn

```text
React / Electron
      | pipe IPC
Client C
      | TCP (length + JSON)
Server C
      | pipe BP
Node.js / TypeScript
      | node:sqlite
SQLite
```

C xử lý socket, framing, hàng đợi gửi/nhận và vòng đời kết nối. Node xử lý quyền,
phòng thi, thời gian, đề, lưu/nộp/chấm bài và truy cập SQLite. Server C khởi chạy
Node và chỉ mở cổng sau khi nghiệp vụ sẵn sàng. Electron tự khởi chạy client C;
người dùng mở desktop để thao tác.

| Thư mục | Nội dung |
| --- | --- |
| `src/`, `include/` | Client/server C và mã dùng chung |
| `apps/business/` | Nghiệp vụ TypeScript, SQLite và công cụ quản trị offline |
| `apps/desktop/` | Electron main, preload và giao diện React |
| `config/` | Cấu hình mẫu và [quy tắc cấu hình](config/README.md) |
| `db/` | Migration và [các bộ dữ liệu thử](db/seeds/README.md) |
| `tests/`, `tools/load/` | Kiểm thử tích hợp và công cụ tạo tải |
| `docs/` | Phân tích, thiết kế, phân công và bằng chứng kiểm chứng |

## Kiểm tra

Sau khi build, có thể kiểm tra native C và luồng đăng nhập/ngân hàng trên dữ liệu
thử riêng:

```sh
ctest --preset dev
npm run test:auth-ui --workspace @exam/desktop
```

Kiểm UI chạy Electron ẩn và dùng TCP loopback cùng DB tạm; cần môi trường GUI
phù hợp. Phạm vi từng lệnh và các phép kiểm khác nằm trong
[hướng dẫn triển khai](docs/development/setup.md#7-kiểm-tra-tự-động).

Mục tiêu thiết kế là 50 thí sinh hoạt động đồng thời. Kết quả build và kiểm thử
một máy không thay cho nghiệm thu LAN hai máy hoặc tải 50 người. Xem điều kiện
và bằng chứng của từng lượt đo trong [tài liệu kiểm chứng](docs/04-capacity-and-validation.md)
và thư mục `docs/verification/`.

## Tài liệu

1. [Yêu cầu và luồng nghiệp vụ](docs/01-requirements-and-business-flows.md).
2. [Kiến trúc và dữ liệu](docs/02-architecture-and-data.md).
3. [Đặc tả giao thức](docs/03-protocol-specification.md).
4. [Quy mô và kiểm chứng](docs/04-capacity-and-validation.md).
5. [Kế hoạch triển khai và phân công](docs/05-implementation-plan-and-task-allocation.md).

Các tài liệu nghiên cứu và kế hoạch có ghi mốc soạn thảo; mô tả tiến độ ở các mốc
cũ cần đối chiếu với mã nguồn và bằng chứng kiểm thử đi kèm.

Dành cho thành viên phát triển:
[workflow Jira và GitHub](docs/development/git-workflow.md),
[backlog](docs/planning/backlog.md),
[kế hoạch sprint](docs/planning/sprint-plan.md),
[sổ quyết định thiết kế](docs/research/review-decisions.md),
[đối chiếu tài liệu môn học](docs/research/course-material-reference.md),
[bảng tính năng, người demo và điểm mở code khi bảo vệ](docs/defense-feature-allocation.md).

## Chuẩn bị mã nguồn nộp bài

Giữ mã nguồn, `package.json`, `package-lock.json`, `.nvmrc`, `.npmrc`, các file CMake,
`config/*.example.json`, migration, seed và tài liệu. Giữ nguyên cấu trúc thư mục
để các đường dẫn build và config hoạt động.

Loại khỏi bản nộp thư mục `.git/`, `node_modules/`, `build/`,
`apps/desktop/out/`, `apps/desktop/dist/`, `apps/business/dist/`, `.local/`,
`var/`, output test như `.test-output/`, `coverage/`, `test-results/`,
các config `*.local.json`, file `.env*`, DB, log và dữ liệu cá nhân.
Các bộ seed trong source dùng để tạo dữ liệu thử khi triển khai.

Trước khi nén, giải nén thử vào thư mục khác và chạy theo hướng dẫn từ đầu.
Tên ZIP chung của bài nộp theo yêu cầu môn học:
`20261_LTM_4_20235816_20235813.zip` (nhóm có hai thành viên).
