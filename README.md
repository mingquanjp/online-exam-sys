# Online Exam System

Ứng dụng desktop thi trắc nghiệm qua LAN của nhóm 4, môn Thực hành lập trình mạng.
Mục tiêu thiết kế và kiểm chứng: tối thiểu 50 thí sinh hoạt động đồng thời trên một server.

## Thành viên

| Thành viên | MSSV |
| --- | --- |
| Nguyễn Minh Quân | 20235816 |
| Đặng Hoàng Quân | 20235813 |

## Tài liệu

1. [Yêu cầu và luồng nghiệp vụ](docs/01-requirements-and-business-flows.md) — v1.9, phạm vi D01–D07 và cập nhật D08: ADMIN chỉ quản lý ngân hàng theo xác nhận của Minh Quân.
2. [Kiến trúc và dữ liệu](docs/02-architecture-and-data.md) — v2.0, M01 dùng C transport và Node business process, pipe BP, SQLite/phiên/deadline trong Node.
3. [Đặc tả giao thức](docs/03-protocol-specification.md) — v0.8, hoàn thiện IPC/NET, framing, lệnh/sự kiện, FSM, lỗi, retry/reconnect; tham số mới là baseline đề xuất.
4. [Quy mô và kiểm chứng](docs/04-capacity-and-validation.md) — v0.7, workload 50 thí sinh, RAM/disk/bandwidth, bot/oracle, LT-01..LT-15 và cách đo; chưa nghiệm thu.
5. [Kế hoạch triển khai và phân công](docs/05-implementation-plan-and-task-allocation.md) — v0.7, module/interface, chủ trì phần chung, M0–M7 và tiêu chí hoàn thành; chưa gán lịch thiếu căn cứ.

Bộ năm tài liệu đã được soạn làm nền tảng. Các quyết định đã chốt được phân biệt
với thông số đề xuất và kết quả đo. Repo hiện đã có build C/desktop, business
workspace TypeScript, TCP transport và BP startup/dispatcher. Các handler nghiệp
vụ tiếp tục ở các mốc tích hợp sau.

[Review toàn diện thiết kế](docs/research/comprehensive-design-review.md) ghi rõ
các điểm cần xử lý trước triển khai: phòng chờ bị bỏ, pending mutation qua server
restart, IPC recovery, deadline/admission và phân công phần chung. Nhóm 1 C01–C03 đã chốt ngày 02/11/2026: chủ hủy WAITING, phòng chờ tự hủy
sau 30 phút từ tạo và khôi phục từ server, không durable offline draft.
C04–C06 tối thiểu đã chốt: instance fence, pending RAM qua reload và logout
online/offline. C07/C10 đã chốt ngày 03/11/2026: boundary xét hạn, admin offline
và config startup. C08/C09 đã chốt: ưu tiên ca hiện hữu khi gần đầy, schema/validator
và cursor thống nhất. C11/C12 đã chốt: lịch tải/số mẫu rõ, A driver/report,
B behavior/oracle, giao diện cả hai cùng làm theo chức năng. M01 đã chốt chuyển
nghiệp vụ sang TypeScript ngày 15/11/2026, xem
[sổ quyết định sau review](docs/research/review-decisions.md).

[Review chéo 5 tài liệu và các con số](docs/research/five-document-consistency-review.md)
ghi chỉnh lý ngày 17/11, tính lại người dùng/kết nối/RAM/lưu lượng và các điểm
cần khóa trước loader/DB wrapper; chưa có nghiệm thu ứng dụng 50 người.

## Thiết lập và chạy

Quản lý FR, task và hai sprint theo
[workflow Jira](docs/planning/jira-workflow.md) và
[mẫu description](docs/planning/task-template.md), tham khảo flow ai-staffing.
Sprint 1 đã nhập Jira; nhóm xác nhận đã kiểm import, sắp Rank và đồng bộ tên task.
Xem [quy tắc đặt tên](docs/planning/ticket-naming.md) và workflow để gán assignee A/B.
[Backlog Jira](docs/planning/backlog.md) hiện đã có 65 ticket nguồn/4 Epic,
description hai sprint, coverage/dependencies/ước lượng và công cụ kiểm offline;
44 task S1 và 21 task S2 đã nhập Jira. Phần S1 vượt capacity tuần
dự kiến được ghi rõ để theo dõi và dự báo tiến độ.
Xem [thứ tự triển khai và bàn giao Sprint 2](docs/planning/sprint-plan.md#35-thứ-tự-nhận-việc-và-bàn-giao-sprint-2),
đã rà lại ngày 17/12/2026. Ngày 18/12/2026, Minh Quân xác nhận 21 ticket S2
(SCRUM-53–SCRUM-73) đã nhập và đã chỉnh Rank, assignee, Blocks thủ công.
[Xem trạng thái và công cụ S2](docs/planning/jira-workflow.md#12-chuẩn-bị-nhập-và-xếp-thứ-tự-sprint-2);
không chạy lại apply để ghi đè phần đã chỉnh.
Task đã [chia nhỏ theo mẫu tham khảo](docs/planning/backlog-refinement.md),
estimate hiện tại2–4h và đầy đủ đầu vào/bước thực hiện/tình huống/bàn giao.
[Review FR và hai sprint](docs/planning/fr-sprint-review.md) đối chiếu coverage,
phân công A/B, dependency và capacity 4–5 giờ/người/ngày trước khi soạn ticket.
[Kế hoạch hai sprint](docs/planning/sprint-plan.md) có sprint goal, lịch A/B
theo mốc tương đối; nhóm chọn review Sprint 1 sau 7–8 ngày. Ngày bắt đầu/kết thúc
thực tế được nhập trên Jira; lịch không phải cam kết mọi candidate đều hoàn thành.

Mô tả task đã chuyển sang tên thành viên và nêu cách review; chạy
[update Sprint 1](docs/planning/jira-workflow.md#11-cập-nhật-mô-tả-tên-thành-viên-và-cách-review)
để đồng bộ nội dung trên Jira sau lượt đổi tên trước.

Khi nhận task và làm PR, theo [workflow Jira–GitHub](docs/development/git-workflow.md):
branch/commit/PR có key SCRUM thật, người còn lại review và kiểm đúng phạm vi.

Đọc [hướng dẫn môi trường/build](docs/development/setup.md) trước. Từ repo root,
sau khi có Node 24.15.0/npm 11, CMake ≥3.24, C compiler/make và libsodium-dev:

```sh
npm ci
npm run setup:desktop
npm run check
npm run dev
```

Native C:

```sh
cmake --preset dev
cmake --build --preset dev --parallel
ctest --preset dev
./build/dev/bin/exam-client --version
./build/dev/bin/exam-server --version
```

CMake tải cJSON pin checksum, libsodium từ package manager. SQLite dùng module
node:sqlite của Node 24.15.0 trong apps/business.
`exam-client --config <client.json>` đã có vòng IPC/TCP, hello/ping, mapping,
timeout/retry giới hạn và lọc token. SCRUM-53 bổ sung reconnect có backoff và
resume phiên cùng instance; pending/sync bài tiếp tục ở các ticket recovery.
Child đợi framed `local.connect` qua stdin,
không tự kết nối khi chạy CLI. Xem [hướng dẫn client](src/client/README.md).
Kiểm binary client độc lập bằng `npm run test:client` sau khi build native.

`exam-server` có thêm
`--config <server.json>`: đọc cấu hình, lấy khóa DB, spawn Node và chỉ listen sau
BP ready. Node entry đã có `--serve --config` (SCRUM-39): kiểm init, mở/migrate
SQLite và kiểm K07 trước ready; dispatcher xử lý BP tuần tự. Kiểm entry sản phẩm
qua `npm run test:business`; `npm run test:launcher` vẫn dùng child fixture để
kiểm lỗi lifecycle. Cần build native trước hai lệnh này. Xem
[hợp đồng launcher](src/server/bridge/README.md#launcher--scrum-17).
Electron đã spawn client C qua pipe riêng (SCRUM-41), giữ pending trong main qua
renderer reload. SCRUM-70 bổ sung phục hồi context/pending sau reconnect với client C
SCRUM-53, chặn callback cũ và hoàn thiện logout offline/mất ACK. Màn tài khoản
(SCRUM-21) đã nối đăng ký/đăng nhập/đăng xuất và đọc
hoạt động hiện tại qua bridge thật, theo giao diện V7.1. Xem
[cầu nối desktop](apps/desktop/src/main/README.md). SCRUM-43 nối danh sách/cấu hình/phòng chờ và điều khiển thi qua bridge thật, tự mở
bài riêng khi phòng bắt đầu. Phục hồi reconnect đầy đủ tiếp tục ở ticket consumer;
LAN của luồng phòng và tải 50 người vẫn chờ kiểm chứng.

Stack M01 ngày 15/11/2026 gồm React/TypeScript/Electron, client C và server C TCP,
Node TypeScript nghiệp vụ/SQLite. Electron–client C và server C–Node đều dùng pipe
riêng. Node dùng node:sqlite và node:crypto, C dùng cJSON/libsodium cho transport.
Launcher C và dispatcher BP Node đã nối được. SCRUM-20 có auth/session và
`state.get` thật qua C/BP/SQLite; xem [auth README](apps/business/src/auth/README.md#authsession--scrum-20).
Room core và roster đã nối qua auth/dispatcher (SCRUM-26); xem [room README](apps/business/src/domain/README.md#room-core--scrum-26--exam-t18).
SCRUM-44 bổ sung hủy phòng chờ, timeout 30 phút và startup expiry trên cùng module.
SCRUM-29 nối `room.start`: tạo đề riêng nguyên tử cho roster, giữ deadline thi và
phát STARTED sau commit. SCRUM-50 nối `room.end` và timer tự chốt khi hết giờ:
giữ bài nộp sớm, kết thúc cả phòng và giải phóng activity trong cùng transaction,
chỉ công bố sau commit. SCRUM-43 đã nối UI phòng/host với các API này và màn bài
hiện có, giữ luồng nộp cá nhân SCRUM-49 đã merge. Chưa nghiệm thu kết quả trọn luồng,
LAN của luồng phòng hoặc tải 50 người.

```sh
npm run typecheck:business
npm run check:business
```

Business --version in Node/SQLite vào stderr. Serve chỉ chạy qua launcher C có
pipe/fd3; không chạy trực tiếp để bỏ khóa DB. Sơ đồ/ownership theo tài liệu 02/05.


## Nghiên cứu tính khả thi

[Review trước triển khai ngày 17/11](docs/research/pre-implementation-review.md)
đối chiếu barem gốc, góp ý và bài giảng. V01 đã chốt giữ length + JSON, không thêm CRC32 bản đầu. V03 giới hạn
config đã được hai thành viên duyệt ngày 26/11/2026 tại [bảng cấu hình](config/README.md#v03--bảng-cấu-hình-đề-xuất-scrum-9). Các kết quả runtime vẫn chờ triển khai và kiểm chứng.

[Đối chiếu góp ý sau kickoff](docs/research/post-kickoff-review.md) tổng hợp từng
góp ý của thầy, vị trí đã cập nhật, người phụ trách và bằng chứng còn phải chạy.
Ba cơ chế reliability thuộc phạm vi triển khai hiện tại, không tính là ba gói
nâng cao riêng; mục tiêu 50 người vẫn chờ nghiệm thu trên ứng dụng thực.

[Báo cáo kiến trúc cho 50 thí sinh](docs/research/architecture-feasibility.md) có
nguồn kỹ thuật, phân tích điểm nghẽn và kết quả thử thành phần lặp ba lượt.
Các công cụ trong `tools/` là probe độc lập, không phải code ứng dụng hoặc bằng
chứng nghiệm thu 50 thí sinh trên LAN. Các probe giữ nguyên và không thay thế kiểm chứng ứng dụng.

[Tài liệu lớp và đối chiếu project](docs/research/course-material-reference.md) giúp liên hệ socket/C, poll, nonblocking, pthread và thiết kế giao thức với nội dung đã học.
