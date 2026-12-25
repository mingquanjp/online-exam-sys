# Bảo vệ BTL — tính năng, phân công demo và vấn đáp

## 1. Mục đích và căn cứ

Tài liệu dùng để giới thiệu phân công đầu buổi bảo vệ và xác định phần mỗi người
cần ôn. Nguyễn Minh Quân (A, MSSV 20235816); Đặng Hoàng Quân (B/HQ, MSSV 20235813).

Căn cứ:

- Bảng tiêu chí điểm và thông báo quy trình bảo vệ do Minh Quân cung cấp trong
  cuộc trao đổi: 15–20 phút/nhóm, kiến trúc không quá 3 phút; người phụ trách
  trực tiếp demo, giải thích và mở mã nguồn khi được yêu cầu.
- [Phân công module và phần chung](05-implementation-plan-and-task-allocation.md#2-ma-trận-sở-hữu-module).
- [Chức năng sản phẩm](../README.md#chức-năng), mã nguồn và các ca tích hợp trong
  [business_test.py](../tests/business_test.py). Bảng chỉ đường ở mục 6.2 dùng
  tên hàm hiện tại, gồm CSV, recovery thao tác phòng và test sao lưu Python 3.11;
  việc đối chiếu source không thay cho chạy lại kiểm thử.

**Nhóm chọn “Demo, trình bày và vấn đáp” cho tất cả các mục trong tài liệu.**
Chưa có mục nào chọn chỉ demo và trình bày (hình thức đó tối đa 30% điểm mục đó).

“Đã triển khai” nghĩa là đã có đường xử lý trong mã nguồn, không đồng nghĩa mọi
ca nghiệm thu hoặc môi trường đều đạt. Phân công ở đây theo ownership đã chốt
và phạm vi module; không suy tác giả hay điểm cá nhân từ số dòng code/commit.

### 1.1. Cách tổ chức theo thông báo bảo vệ mới

Buổi bảo vệ dự kiến **15–20 phút cho cả nhóm**, gồm giới thiệu, kiến trúc, demo
và vấn đáp. Phần kiến trúc **không quá 3 phút**; không chuẩn bị một bài nói liên
tục 10–12 phút trước khi demo.

- Mở đầu khoảng 1 phút: đưa bảng ở mục 5, giới thiệu phân công và thông báo hình
  thức đánh giá. Bảng là danh sách để thầy chọn tính năng, không cần đọc từng dòng.
- Kiến trúc khoảng 2 phút 30 giây: nêu thành phần, công nghệ, giao thức và theo
  một yêu cầu từ UI tới DB rồi trả kết quả. Cả hai phải giải thích được luồng chung.
- Thời gian còn lại dành cho demo và vấn đáp theo yêu cầu của thầy. Người được
  ghi ở cột demo trực tiếp thao tác, giải thích và mở code phần mình; người phối
  hợp trả lời đúng phần đóng góp được ghi, không trả lời thay toàn bộ tính năng.
- Các dòng chung được tách trách nhiệm ở mục 5.2. Đây là phân công chuẩn bị và
  trình bày theo ownership đã chốt, không suy người viết từng thay đổi từ Git.
- Nếu nhóm đổi tính năng nào sang “Chỉ demo và trình bày”, phải sửa bảng và báo
  ngay đầu buổi; mức tối đa là 30% điểm của chính tính năng đó.

## 2. Phần riêng của Minh Quân — ưu tiên theo tiêu chí điểm

Đây là sáu tiêu chí Minh Quân chủ trì, **tổng thang điểm tương ứng 10 điểm**.
Đây là tổng trọng số các tiêu chí, không phải điểm đã được thầy công nhận.

| Thứ tự ôn | Tiêu chí của thầy | Điểm | Phần Minh Quân cần trình bày | Demo trọng tâm | Code cần mở |
| --- | --- | --- | --- | --- | --- |
| 1 | Đăng ký và quản lý tài khoản | 2 | Kiểm dữ liệu/trùng tên, băm mật khẩu bất đồng bộ, ghi users; chỉ ACK thành công sau commit | Đăng ký hợp lệ, tên trùng, dữ liệu sai | [AuthService](../apps/business/src/auth/auth-service.ts), [password](../apps/business/src/auth/password.ts), [password queue](../apps/business/src/auth/password-queue.ts), [users repository](../apps/business/src/storage/users-repository.ts) |
| 2 | Đăng nhập và quản lý phiên | 2 | Xác thực, tạo phiên, gắn danh tính vào kết nối, đăng xuất, thay phiên cũ, resume khi nối lại | Sai/đúng mật khẩu; mất mạng rồi nối lại; đăng nhập tài khoản trên kết nối khác | [AuthService](../apps/business/src/auth/auth-service.ts), [Sessions](../apps/business/src/auth/sessions.ts), [client C](../src/client/client.c) |
| 3 | Kiểm soát quyền truy cập | 1 | Kiểm phiên/danh tính phía server, USER/ADMIN; quyền chủ phòng; phối hợp quyền tài nguyên do HQ xử lý | Người không phải chủ không được sửa/bắt đầu/hủy; USER không quản trị bank | [resolveAuthority/handle](../apps/business/src/auth/auth-service.ts), [RoomService](../apps/business/src/domain/room-service.ts) |
| 4 | Xem danh sách phòng thi | 1 | Request/response danh sách, phân trang, trạng thái phòng và DTO | Xem/chuyển trang, mở thông tin phòng | [RoomService](../apps/business/src/domain/room-service.ts), [rooms repository](../apps/business/src/storage/rooms-repository.ts), [UI rooms](../apps/desktop/src/renderer/src/rooms.tsx) |
| 5 | Tạo phòng thi | 2 | Kiểm cấu hình/chủ đề/độ khó, gọi availability của HQ, tạo phòng và thành viên chủ phòng, giữ chỗ hoạt động trong transaction | Tạo hợp lệ; cấu hình sai/thiếu nguồn; sửa cấu hình phòng chờ | [RoomService](../apps/business/src/domain/room-service.ts), [room config](../apps/business/src/validation/room-config.ts), [activity](../apps/business/src/domain/activity.ts) |
| 6 | Tham gia vào phòng thi | 2 | Quyền, trạng thái/hạn phòng, membership, giới hạn và reservation; cập nhật roster/presence | Hai tài khoản vào cùng phòng, rời/tham gia lại; trường hợp bị từ chối | [RoomService](../apps/business/src/domain/room-service.ts), [members repository](../apps/business/src/storage/room-members-repository.ts), [activity](../apps/business/src/domain/activity.ts) |

Thứ tự ôn đặt phần dễ nối tiếp và dễ demo trước; không phải thứ tự demo bắt buộc.

**Giới hạn mục tài khoản:** giới thiệu phạm vi xác thực và quản lý thông tin phục
vụ phiên/quyền. Không nhận đã có UI CRUD tài khoản đầy đủ, quên mật khẩu hoặc sửa
hồ sơ. Phạm vi triển khai cần trình bày rõ khi đối chiếu tên tiêu chí của thầy.

## 3. Phần chung mà Minh Quân vẫn phải ôn và trực tiếp giải thích

Các tiêu chí dưới đây có đóng góp của cả hai. Điểm là thang của tiêu chí, **không
phải toàn bộ điểm cá nhân Minh Quân và không tự chia đôi**.

| Ưu tiên | Tiêu chí của thầy | Điểm tiêu chí | Minh Quân phụ trách | HQ phụ trách/phối hợp | Minh chứng và code của Minh Quân |
| --- | --- | --- | --- | --- | --- |
| Cao | Xử lý truyền dòng | 1 | Nhận byte, tích lũy header/body, tách frame, kiểm giới hạn/envelope | Encode/serialize, phía gửi và vectors chung | Frame `4 byte độ dài + JSON`; split/gộp qua kiểm thử; [rx.c](../src/common/rx.c), [envelope.c](../src/common/envelope.c), [rx_test.c](../tests/rx_test.c) |
| Cao | Cài đặt cơ chế vào/ra socket trên server | 2 | `poll`, nonblocking, accept/read/close, lifecycle, generation và điều phối reactor | TX queue, partial send, backpressure, writable interest | [reactor.c](../src/server/transport/reactor.c), [reactor_test.c](../tests/reactor_test.c); hiểu điểm nối [tx.c](../src/common/tx.c) |
| Cao | Bắt đầu bài thi | 1 | Kiểm chủ phòng/state/config, điều phối transaction, chuyển trạng thái và đăng ký deadline sau commit | Sinh đủ đề/snapshot cho roster bằng generator | Demo start trên hai máy; [RoomService](../apps/business/src/domain/room-service.ts), [DeadlineTimers](../apps/business/src/domain/deadline-timers.ts); hiểu giao diện [generator](../apps/business/src/storage/attempt-generator.ts) |
| Cao, dễ minh họa | Ghi log hoạt động | 1 | Log transport/client, nối request/response và công cụ xem log | Log nghiệp vụ theo module, phối hợp tracing | [launcher.c](../src/server/bridge/launcher.c), [log.c](../src/server/bridge/log.c), [client main](../src/client/main.c), [log_view.py](../tools/log_view.py); đối chiếu `request_id` |
| Xuyên suốt demo | Giao diện đồ họa | 3 | UI auth/phòng/host; chủ trì skeleton process/bridge, thêm API phần mình | UI admin/bài thi/luyện tập/kết quả; output routing/buffering phối hợp | [auth-form.tsx](../apps/desktop/src/renderer/src/auth-form.tsx), [rooms.tsx](../apps/desktop/src/renderer/src/rooms.tsx), [desktop-ipc.ts](../apps/desktop/src/main/desktop-ipc.ts), [client-bridge.ts](../apps/desktop/src/main/client-bridge.ts) |

Sáu tiêu chí riêng có trọng số 10; năm tiêu chí chung trên có trọng số 8. **Không
cộng thành “Minh Quân được 18 điểm” hoặc cam kết 13–14 điểm**: cách ghi nhận phần
chung và điểm cuối cùng do thầy đánh giá. Mục tiêu ôn là nắm chắc phần riêng và
giải thích đúng đóng góp trong phần chung.

### 3.1. Các cơ chế Minh Quân chủ trì, giải thích trong tiêu chí liên quan

Không tự tách các cơ chế này thành đầu điểm nâng cao độc lập.

| Cơ chế | Phần Minh Quân cần nắm | Gắn với tiêu chí | Điểm mở code |
| --- | --- | --- | --- |
| Reconnect và `auth.resume` | Kết nối TCP mới, handshake, khôi phục phiên, thay binding; disconnect khác logout; không mất membership chỉ vì mất mạng | Phiên, socket, tham gia phòng | [client.c](../src/client/client.c), [sessions.ts](../apps/business/src/auth/sessions.ts) |
| Hủy phòng/hết hạn chờ | Quyền chủ phòng, timer chờ, chuyển CANCELLED và release activity trong transaction; không tạo bài/điểm | Tạo/quản lý phòng | [room-service.ts](../apps/business/src/domain/room-service.ts), [deadline-timers.ts](../apps/business/src/domain/deadline-timers.ts) |
| Deadline và kết thúc phòng | Thời gian server là chuẩn; monotonic khi đang chạy; điều phối finalizer của HQ; lịch RAM thay đổi sau commit | Bắt đầu bài thi, phối hợp nộp/chấm | [clock.ts](../apps/business/src/domain/clock.ts), [deadline-timers.ts](../apps/business/src/domain/deadline-timers.ts), [room-service.ts](../apps/business/src/domain/room-service.ts) |
| Electron/pipe/BP/lifecycle | React → preload → main → pipe → C client → TCP → C server → pipe BP → Node → DB; đường trả kết quả ngược lại | Kiến trúc chung, GUI và socket | [preload](../apps/desktop/src/preload/index.ts), [client-stream.ts](../apps/desktop/src/main/client-stream.ts), [launcher.c](../src/server/bridge/launcher.c), [runtime.ts](../apps/business/src/bridge/runtime.ts) |
| Dữ liệu phần A | Repository users/rooms/members/activity; dùng transaction wrapper HQ tích hợp; ACK nghiệp vụ khác TCP ACK | Tài khoản, phòng và độ đúng dữ liệu | [storage](../apps/business/src/storage), [database.ts](../apps/business/src/storage/database.ts) |
| Công cụ tải | Driver, lịch chạy/barrier, số đo, report; phân biệt socket kết nối với 50 người thực sự thi | Minh chứng quy mô và vận dụng kiến thức mạng | [tools/load](../tools/load), các báo cáo ở mục 6 |

Phần khó cần ôn kỹ: phiên/binding/reconnect, framing/RX, và transaction/timer ở
start/end. Chưa cần chuyển sang chỉ demo; học theo flow và invariant, không học
thuộc từng dòng. Với TX, sinh đề, lưu/nộp/chấm, Minh Quân cần hiểu giao diện phối
hợp; HQ là người trình bày sâu thuật toán và xử lý nội bộ phần B.

## 4. Các tiêu chí HQ chủ trì để phân biệt phạm vi

| Tiêu chí của thầy | Điểm tiêu chí | HQ chủ trì | Minh Quân cần hiểu khi nối luồng |
| --- | --- | --- | --- |
| Tham gia chế độ luyện tập | 1 | Tạo bài luyện tập, dùng chung engine bài thi | Activity, authority và timer dùng chung |
| Thay đổi phương án trả lời trước đó | 1 | Save/revision, receipt và ACK | Transport/reconnect đưa trạng thái về đúng kết nối |
| Nộp bài và chấm điểm | 2 | Submit/finalizer/scorer, chống xử lý trùng | Host end/deadline gọi finalizer đúng transaction |
| Xem kết quả thi của các phòng thi | 1 | Projection kết quả, quyền và thời điểm công bố | Danh tính từ session; điều kiện trạng thái phòng |
| Phân loại câu hỏi theo độ khó, chủ đề | 1–3 | Bank/topics/catalog/admin, nhập CSV và availability | Room config gọi availability; không tự sinh đề |
| Lưu trữ thông tin bài thi + đồ thị | 2 | Snapshot/answer/result/history/chart, hạ tầng SQLite | Phân biệt dữ liệu tài khoản/phòng của A và dữ liệu bài của B |

“Các chức năng nâng cao khác: 1–10 điểm” là tiêu chí thầy cung cấp nhưng **chưa
gán điểm hay chốt tính năng nào được công nhận ở nhóm này**. Reconnect, recovery,
receipt và kiểm thử tải trước hết chứng minh chất lượng chức năng đã nhận.

## 5. Bảng tính năng toàn nhóm để trình bày đầu buổi

Cột hình thức đánh giá ghi theo lựa chọn hiện tại của nhóm: **Demo, trình bày
và vấn đáp** cho toàn bộ các mục. Khi đưa lên slide, giữ rõ người demo và hình
thức đánh giá; chi tiết vấn đáp dùng để ôn và mở code khi được yêu cầu.

### 5.1. Nghiệp vụ

| STT | Tính năng đã triển khai | Người trực tiếp demo | Phần vấn đáp của từng thành viên | Hình thức đánh giá |
| --- | --- | --- | --- | --- |
| 1 | Đăng ký và thông tin tài khoản phục vụ xác thực | Nguyễn Minh Quân | Minh Quân: kiểm dữ liệu, trùng tên, băm mật khẩu, lưu users; giới hạn quản lý tài khoản như mục 2 | Demo, trình bày và vấn đáp |
| 2 | Đăng nhập, đăng xuất và quản lý phiên | Nguyễn Minh Quân | Minh Quân: xác thực, binding kết nối, thay phiên, logout và resume | Demo, trình bày và vấn đáp |
| 3 | Kiểm soát quyền | Minh Quân demo quyền phòng; Hoàng Quân demo quyền ngân hàng/bài/kết quả | Minh Quân: session/authority, USER/ADMIN và chủ phòng. Hoàng Quân: kiểm quyền tài nguyên bài, bank và công bố kết quả tại server | Demo, trình bày và vấn đáp |
| 4 | Tạo và cấu hình phòng | Nguyễn Minh Quân | Minh Quân: validation, transaction, activity và gọi availability. Hoàng Quân: cách bank xác định đủ nguồn câu hỏi | Demo, trình bày và vấn đáp |
| 5 | Danh sách và thông tin phòng | Nguyễn Minh Quân | Minh Quân: request/response, phân trang, trạng thái và DTO | Demo, trình bày và vấn đáp |
| 6 | Tham gia, rời phòng và quản lý thành viên | Nguyễn Minh Quân | Minh Quân: membership, presence, giới hạn, reservation; mất mạng khác rời phòng | Demo, trình bày và vấn đáp |
| 7 | Hủy phòng và hết hạn chờ | Nguyễn Minh Quân | Minh Quân: quyền, timer, CANCELLED và giải phóng activity; không phát sinh bài/điểm | Demo, trình bày và vấn đáp |
| 8 | Bắt đầu, kết thúc phòng và hạn thi | Minh Quân thao tác chủ phòng; Hoàng Quân thao tác thí sinh | Minh Quân: điều phối transaction, trạng thái, clock và timer sau commit. Hoàng Quân: generator chuẩn bị đề, finalizer chốt bài/chấm trong transaction chung | Demo, trình bày và vấn đáp |
| 9 | Quản lý chủ đề, ngân hàng và phân loại câu hỏi | Đặng Hoàng Quân | Hoàng Quân: ADMIN, thêm/sửa, version conflict, cho phép/tạm ngừng sử dụng, chủ đề/độ khó; snapshot đề đã phát không đổi | Demo, trình bày và vấn đáp |
| 10 | Nhập câu hỏi từ CSV | Đặng Hoàng Quân | Hoàng Quân: mẫu file, preview/validation, checkbox, ghi tuần tự và receipt, nhập dở/UNKNOWN. Minh Quân: kết nối, phiên và bridge/pending dùng chung khi được hỏi về điểm nối | Demo, trình bày và vấn đáp |
| 11 | Sinh và cung cấp đề riêng | Đặng Hoàng Quân | Hoàng Quân: đủ câu theo cấu hình, không lặp trong một đề, snapshot và phân trang không lộ đáp án | Demo, trình bày và vấn đáp |
| 12 | Lưu và đổi đáp án | Đặng Hoàng Quân | Hoàng Quân: save ACK, revision, operation ID và retry; Minh Quân giải thích transport khi câu hỏi đi vào kết nối | Demo, trình bày và vấn đáp |
| 13 | Nộp và chấm bài | Đặng Hoàng Quân | Hoàng Quân: nộp sớm/lặp, finalization, scorer và thời điểm công bố. Minh Quân: điểm gọi từ host end/deadline | Demo, trình bày và vấn đáp |
| 14 | Luyện tập cá nhân | Đặng Hoàng Quân | Hoàng Quân: dùng chung engine bài thi, activity và deadline riêng; điểm nối timer của Minh Quân | Demo, trình bày và vấn đáp |
| 15 | Kết quả, lịch sử và đồ thị | Đặng Hoàng Quân | Hoàng Quân: projection đúng quyền/thời điểm, chi tiết câu, phân trang, biểu đồ; không suy dữ liệu hiện tại của bank là snapshot bài cũ | Demo, trình bày và vấn đáp |
| 16 | Khôi phục khi mất kết nối | Minh Quân ngắt/nối lại client; Hoàng Quân kiểm bài và thao tác chờ | Minh Quân: TCP mới, handshake/resume, binding và lifecycle. Hoàng Quân: sync bài/đáp án, revision và receipt, tránh áp dụng trùng | Demo, trình bày và vấn đáp |

### 5.2. Kỹ thuật dùng chung

Các mục này được giải thích trong luồng demo tương ứng hoặc bằng minh chứng
riêng khi thầy yêu cầu; không cần chuyển ứng dụng qua lại để demo lại cùng hành vi.

| STT | Hạng mục | Người thao tác minh chứng | Phần vấn đáp của từng thành viên | Hình thức đánh giá |
| --- | --- | --- | --- | --- |
| 17 | Truyền dòng và đóng gói TCP | Minh Quân mở ca RX split/gộp; Hoàng Quân mở encode/TX | Minh Quân: header/body, cap, parser/envelope. Hoàng Quân: serialize/encode và phía gửi; TCP không giữ ranh giới thông điệp | Demo, trình bày và vấn đáp |
| 18 | Vào/ra socket đồng thời | Minh Quân mở reactor/test; Hoàng Quân mở TX/test | Minh Quân: poll/nonblocking, accept/read/close, generation. Hoàng Quân: partial send, offset, queue và backpressure | Demo, trình bày và vấn đáp |
| 19 | Electron–client C, server C–Node | Minh Quân theo dõi một request; Hoàng Quân chỉ đường response/event | Minh Quân: process, lifecycle, IPC/BP request/control. Hoàng Quân: response/event, buffering và TX/credit | Demo, trình bày và vấn đáp |
| 20 | SQLite và transaction | Hoàng Quân mở transaction/receipt; Minh Quân mở transaction phòng | Hoàng Quân: hạ tầng DB, bài/bank/operation ledger. Minh Quân: users/rooms/members/activity; cả hai giải thích commit trước ACK và rollback phần mình | Demo, trình bày và vấn đáp |
| 21 | Ghi và xem log | Minh Quân chạy log viewer; Hoàng Quân đối chiếu log nghiệp vụ phần mình | Minh Quân: transport/client, request ID và viewer. Hoàng Quân: ý nghĩa kết quả nghiệp vụ, receipt/revision khi liên quan | Demo, trình bày và vấn đáp |
| 22 | Giao diện đồ họa | Mỗi người thao tác màn hình của mình trong demo nghiệp vụ | Minh Quân: auth/phòng/host. Hoàng Quân: admin/CSV/bài/luyện tập/kết quả; mỗi người giải thích UI state và điểm gọi API phần mình | Demo, trình bày và vấn đáp |
| 23 | Tạo tải và đối soát | Minh Quân mở workload/report; Hoàng Quân mở behavior/oracle | Minh Quân: driver/schedule/barrier/metrics. Hoàng Quân: behavior/seed/DB oracle; cả hai nêu môi trường, kết quả và giới hạn ở mục 6 | Demo, trình bày và vấn đáp |

Các dòng là cách chia nội dung trình bày, **không phải 23 đầu điểm độc lập**.
Sinh đề, timer, recovery hoặc DB có thể nằm trong nhiều flow nhưng không tự cộng
điểm lặp lại cho cùng một tiêu chí.

### 5.3. Nhập CSV: nội dung Hoàng Quân cần demo và giải thích

**Demo:** mở ngân hàng bằng ADMIN → Nhập CSV → tải mẫu hoặc chọn file → chọn
một chủ đề hiện có → xác định checkbox **“Cho phép sử dụng các câu hỏi sau khi
nhập”** → xem trước/kiểm lỗi → xác nhận nhập → kiểm lại ngân hàng.

- Checkbox mặc định bật: câu được phép làm nguồn sinh đề mới khi thỏa điều kiện
  của chủ đề. Bỏ chọn vẫn lưu vào bank nhưng không dùng sinh đề mới. Không đổi
  đề/snapshot và điểm đã có; đây không phải trạng thái “nháp/đã duyệt”.
- Mỗi file có 1–100 câu, tối đa 1 MiB, UTF-8 (nhận BOM). Bảy cột cố định theo
  thứ tự: `Nội dung,A,B,C,D,Đáp án đúng,Độ khó`. Một file dùng một chủ đề; mỗi
  câu có bốn phương án và một đáp án đúng. Nhận ô có dấu phẩy, ngoặc kép và
  xuống dòng khi được escape đúng. Không nhận file Excel `.xlsx` hoặc CSV dấu
  chấm phẩy thay cho mẫu dấu phẩy.
- File lỗi: mở dòng lỗi/thiếu phương án/đáp án sai định dạng, lọc chỉ câu lỗi.
  Có lỗi thì không bắt đầu ghi cả đợt; sửa file ngoài app rồi chọn lại. Preview
  phân trang 5 câu và có thể mở phương án, không phải tải dần rồi ghi ngay.
- File hợp lệ: nhập một bộ nhỏ đủ minh họa, gồm câu ngắn và dài. Khi lưu, server
  vẫn kiểm quyền, chủ đề và dữ liệu; preview local không bảo đảm mọi lần ghi sau
  đó đều thành công.

**Flow cần nắm:** renderer đọc file/giải mã → IPC cố định sang Electron main →
parser CSV và `parseQuestionWrite` dùng chung với form/server → preview local →
controller gọi lần lượt `createQuestion` → bridge → client C/TCP/server C →
`admin.question.create` ở Node → transaction/receipt → ACK về UI. Xem trước không
chuyển nguyên file lên server; không có API bulk import hoặc transaction bao cả file.

**Khi lỗi hoặc mất mạng:** dừng gửi các câu tiếp theo; giữ các câu đã commit.
`APPLIED` mới tăng số đã xác nhận; `NONE` dừng tại câu chưa lưu; `UNKNOWN` khóa
nhập tiếp và tra `operation.get` bằng operation ID đang chờ. Có biên nhận tạo
câu hợp lệ mới đi qua câu đó, sau đó người dùng tiếp tục phần chưa gửi. Chưa tìm
thấy biên nhận không chứng minh chưa ghi, không được nhập lại bằng ID mới.
Kết nối lại không tự phát lại toàn bộ file. Minh Quân giải thích transport/auth
resume; Hoàng Quân giải thích cursor, pending/receipt và trạng thái màn CSV.

Đợt nhập nằm trong RAM của App và được giữ qua reconnect đúng user/server;
logout hoặc đổi user/server bỏ đợt local. Reload/đóng cửa sổ không khôi phục được
cả batch CSV. Nhập lại file tạo câu mới, không tự dò trùng hay cập nhật câu cũ;
không tuyên bố “tất cả hoặc không có gì” hoặc tự rollback các câu đã lưu.

**Điểm mở code:**

| Nội dung | File/hàm |
| --- | --- |
| Chọn file, UTF-8, checkbox, preview và progress | [QuestionCsvImport](../apps/desktop/src/renderer/src/question-csv-import.tsx) |
| Giữ batch, ghi tuần tự và đối soát | [useCsvImport: start/checkReceipt](../apps/desktop/src/renderer/src/use-csv-import.ts) |
| Parser, header, giới hạn và validator dùng lại | [previewQuestionCsv](../apps/desktop/src/main/question-csv.ts), [giới hạn/DTO](../apps/desktop/src/shared/question-csv.ts), [parseQuestionWrite](../apps/business/src/validation/admin-bank.ts) |
| IPC ADMIN và API có sẵn | [desktop-ipc](../apps/desktop/src/main/desktop-ipc.ts), [preload](../apps/desktop/src/preload/index.ts) |
| Quyền, transaction và ghi bank phía server | [QuestionBank](../apps/business/src/domain/question-bank.ts) |
| Ca kiểm chứng để mở khi được yêu cầu | [CSV parser/IPC tests](../apps/desktop/tests/question-csv.test.mjs), [CSV UI fixture](../apps/desktop/tests/fixtures/question-csv.cjs) |

Minh chứng kiểm thử của đợt triển khai gồm preview 7/30/100 câu, nhập 100 câu,
file lỗi không ghi và đứt kết nối sau commit trước ACK. Trong ca recovery 30 câu,
server đã lưu 19 nhưng UI mới xác nhận 18; đối soát câu đang chờ rồi tiếp tục cho
đủ 30, không tạo trùng. Đây là kiểm thử Electron với C/server/SQLite và dữ liệu
thử trên TCP loopback, không phải kết quả chạy trên máy của Hoàng Quân hay tải LAN.
Lệnh tái hiện: `npm run test:csv --workspace @exam/desktop` và
`npm run test:bank-csv-ui --workspace @exam/desktop` (cần môi trường chạy Electron).
Lượt cập nhật tài liệu này chỉ đối chiếu source/ca test, không chạy lại các lệnh đó.

## 6. Chuẩn bị minh chứng và giới hạn

- Người phụ trách demo trực tiếp tính năng của mình; chuẩn bị hai desktop theo
  kịch bản thực tế. Không suy kiểm thử TCP loopback là đã nghiệm thu hai máy LAN.
- Phần không thấy qua UI: dùng log request/response, ca kiểm thử framing/socket
  và mã nguồn tương ứng. Log mẫu chỉ để tập trình bày, không là log chạy thật.
- Công cụ xem log và cách chạy: [setup §4.2](development/setup.md#42-công-cụ-xem-log-demochi-tiết).
- Đã có bằng chứng tải local: [SCRUM-62](verification/scrum-62-local-load-2026-12-19/README.md)
  và [SCRUM-72](verification/scrum-72-local-load-2026-12-20/README.md). Có các lượt
  50 bot thi thực sự, trace, latency/tài nguyên và DB oracle; không chỉ 50 socket.
  Đây là snapshot/môi trường ghi trong báo cáo, không tự áp cho main mới nhất.
  SCRUM-72 còn một lượt steady kèm burst FAIL, chưa chốt nguyên nhân gốc; giữ
  nguyên giới hạn, không tuyên bố toàn bộ kiểm thử tải đều PASS.
- Tài liệu này tổng hợp nguồn và code, không thực hiện lại test tích hợp/tải,
  không thay kết quả nghiệm thu hoặc review chéo của hai thành viên.

### 6.1. Chuẩn bị môi trường và cách chứng minh

- Hai máy chạy phiên bản thống nhất; kiểm kết nối server trước buổi bảo vệ.
  Dùng LAN hoặc Tailscale theo môi trường được thầy cho phép, nói đúng mạng đang
  dùng; không đổi config ngay lúc lên trình bày nếu chưa thử trước.
- Chuẩn bị hai USER riêng và một ADMIN; ADMIN chỉ quản lý ngân hàng, dùng USER
  riêng để thi. Không đưa mật khẩu/token hay đáp án ngân hàng thật lên log/slide.
- Có chủ đề đủ nguồn và tài khoản/phòng thử để mở từng tính năng độc lập. Hoàng
  Quân chuẩn bị CSV hợp lệ, CSV lỗi và chủ đề riêng cho demo nhập; không dùng
  lại bộ đã nhập để minh họa như thể app có chống trùng nội dung.
- Mỗi người đánh dấu sẵn file/hàm ở bảng trên; khi được hỏi, mở đúng điểm quyết
  định và nối lại flow, không đọc tuần tự cả file. Chuẩn bị log viewer và ca RX/TX
  cho tính năng không thấy trực tiếp trên UI; Wireshark là một phương án, không
  bắt buộc phải dùng nếu minh chứng khác đã thể hiện đúng hành vi.
- Thử ngắt kết nối trên dữ liệu demo và kiểm cách nối lại trước buổi bảo vệ.
  Ca “commit rồi mất ACK” cần công cụ kiểm thử giữ/cắt phản hồi để tạo đúng thời
  điểm; tắt mạng bằng tay không bảo đảm tạo được ca này. Nếu mở kết quả test đã
  lưu, nói rõ đó là minh chứng kiểm thử trước, không mô tả như đang demo trực tiếp.
- Giữ báo cáo tải đã có để mở khi thầy hỏi; không chạy lại ca 15 phút trong buổi
  bảo vệ 15–20 phút. Nêu rõ local/phiên bản/workload, số mẫu và cả lượt chưa đạt.

### 6.2. Bảng chỉ đường code khi vấn đáp

Khi thầy chọn tính năng, mở file ở cột giữa và tìm đúng tên hàm hoặc literal
lệnh, rồi đi theo điểm nối ở cột cuối. Tên như `room.start` là lệnh giao thức,
không phải tên hàm. `handleBusiness` là callback trong `serveBusiness`, không
phải một hàm export riêng. Các hàm private vẫn tìm trực tiếp được trong file;
không cần đi từ đầu file hoặc nhớ số dòng.

| Khi thầy hỏi | File và điểm bắt đầu | Flow/điểm quyết định cần chỉ |
| --- | --- | --- |
| Từ nút trên giao diện tới server | [AuthForm](../apps/desktop/src/renderer/src/auth-form.tsx): `submit()`; [desktop-ipc](../apps/desktop/src/main/desktop-ipc.ts): `bindDesktopIpc()` | UI gọi API preload cố định → main kiểm nguồn IPC → `ClientBridge.request()` → client C → TCP → server C/BP → Node. Mở tiếp handler nghiệp vụ của tính năng được hỏi. |
| Đăng ký | [AuthService](../apps/business/src/auth/auth-service.ts): `handleLoginOrRegistration()` → `submitPasswordTask()` → `completeRegistration()` | Kiểm input/rate → queue hash → dispatcher kiểm completion/epoch/hạn → transaction kiểm trùng và tạo USER → ACK sau commit. |
| Đăng nhập và cấp phiên | [AuthService](../apps/business/src/auth/auth-service.ts): `handleLoginOrRegistration()`, nhánh `kind: 'verify'`, comment **Hoàn tất đăng nhập sau verify** | Đọc lại tài khoản sau verify → kiểm mật khẩu/active/auth_version/hạn → `sessions.create()` tạo phiên và gắn binding → ACK theo epoch mới. |
| Kiểm phiên và quyền | [AuthService](../apps/business/src/auth/auth-service.ts): `handle()`/`resolveAuthority()`; [Sessions](../apps/business/src/auth/sessions.ts): `resolve()`/`validateSessionAndResolveAuthority()` | Kiểm context/epoch, tài khoản và hạn phiên; AuthService chặn vai trò không phù hợp. Handler domain kiểm tiếp quyền chủ phòng/bài/receipt, không tin user_id trong body. |
| Danh sách và chi tiết phòng | [RoomService](../apps/business/src/domain/room-service.ts): `handleRoomRead()`, tìm `room.list` hoặc phần đọc `room.get` | List: bộ lọc/cursor → repository → `buildRoomSummary()`. Get: kiểm thành viên → roster/presence → thời gian còn lại từ `getRemainingRoomTimeMs()`. |
| Tạo/sửa phòng | [RoomService](../apps/business/src/domain/room-service.ts): `handleRoomWrite()`, tìm `room.create`/`room.configure` | Kiểm body/quyền → receipt → transaction. Tạo: kiểm nguồn, tạo phòng, thêm chủ và giữ activity. Sửa: kiểm version/nguồn/hạn. Timer chờ chỉ đăng ký sau commit khi tạo, không gia hạn khi sửa. |
| Tham gia/rời phòng | [RoomService](../apps/business/src/domain/room-service.ts): `handleRoomWrite()`, comment **Tham gia/rời**, nhánh `room.join` và nhánh leave tương ứng | Kiểm phòng WAITING/còn hạn → activity/capacity hoặc cấm chủ rời → membership và reservation cùng transaction với receipt → báo thay đổi sau commit. |
| Bắt đầu thi | [RoomService](../apps/business/src/domain/room-service.ts): `handleRoomWrite()`, nhánh `room.start` | Chủ phòng/version/roster → xét hạn chờ → generator của Hoàng Quân tạo toàn bộ đề → xét lại hạn → chuyển bài/phòng sang chạy và ghi receipt trong transaction → đăng ký timer sau commit. |
| Hủy phòng/hết hạn chờ | [RoomService](../apps/business/src/domain/room-service.ts): nhánh `room.cancel`, `expireWaitingRoom()` và `cancelWaitingRoom()` | Phân biệt chủ hủy với hết hạn → CANCELLED và giải phóng activity trong transaction; không tạo bài/điểm. Sau commit mới dọn timer/phát thông báo. |
| Chủ kết thúc phòng/hết giờ tự chốt | [RoomService](../apps/business/src/domain/room-service.ts): nhánh `room.end`, `expireRunningRoom()` → `endRunningRoom()` | Host end hoặc timer gọi finalizer của Hoàng Quân trong transaction; chốt bài, trạng thái phòng và release activity. Nếu chốt lỗi thì rollback; deadline vẫn khóa ghi mới, không báo thành công giả. |
| Nhận frame và chuyển lệnh | [client C](../src/client/client.c): `read_stream()` → `handle_received_frame()` → `handle_ipc_message()`/`handle_business_command()`; [reactor](../src/server/transport/reactor.c): `read_peer()` → `handle_net_request()` | RX ghép luồng byte trước parse/envelope; phân biệt IPC với NET. Server C tự xử lý hello/ping, chuyển lệnh nghiệp vụ sang BP/Node; Node quyết định quyền và DB. |
| Mất kết nối rồi làm tiếp | [client C](../src/client/client.c): `disconnect()` → `schedule_reconnect()` → `start_connection()`/`start_hello()` → `handle_resume_response()`; [Sessions](../apps/business/src/auth/sessions.ts): `resume()` | Kết nối mới handshake, cùng instance thì dùng token RAM để resume; server kiểm phiên rồi chuyển binding. Mất mạng không tự leave/nộp; đổi instance hoặc phiên bị thu hồi không được khôi phục quyền cũ. |
| Mất ACK, thao tác chưa rõ kết quả | [ClientBridge](../apps/desktop/src/main/client-bridge.ts): `settlePendingRequest()` và `getPendingOperations()`; [Rooms](../apps/desktop/src/renderer/src/rooms.tsx): `refresh()`; [RoomService](../apps/business/src/domain/room-service.ts): `handleRoomRead()`, nhánh `operation.get` | Giữ UNKNOWN và operation ID của context hiện hành. Với phòng, bấm **Kiểm tra thao tác phòng**/làm mới → đọc receipt qua `getRoomReceipt()` → main so type/resource/context rồi gỡ đúng pending → đọc lại activity/RoomView. `found:false` vẫn khóa, không cấp ID mới hoặc tự gửi lại W phòng. Receipt không thay snapshot hiện tại. |

Phần ngân hàng, bài thi, kết quả và đường gửi do Hoàng Quân trình bày sâu.
Các điểm nối runtime, transaction và sao lưu là phần cả hai cùng cần hiểu:

| Khi thầy hỏi | File và điểm bắt đầu | Flow/điểm quyết định cần chỉ |
| --- | --- | --- |
| Một lệnh nghiệp vụ được đưa tới handler nào | [runtime.ts](../apps/business/src/bridge/runtime.ts): `serveBusiness()`, callback `handleBusiness`; [AuthService](../apps/business/src/auth/auth-service.ts): `handle()` | Dispatcher → auth/role → callback định tuyến theo literal → service trả kết quả → dispatcher đưa response BP sau transaction. Không tìm hàm tên `answer.save`. |
| Chủ đề và câu hỏi ngân hàng | [question-bank-requests.ts](../apps/business/src/bridge/question-bank-requests.ts): `questionBankRequests()` → [QuestionBank](../apps/business/src/domain/question-bank.ts): `listTopics()`/`writeTopic()`/`list()`/`write()`/`commitWrite()` | ADMIN → schema/receipt → transaction kiểm version/active và ghi bank+receipt. Sửa bank chỉ tác động nguồn sinh đề mới, không sửa snapshot đã phát. CSV dùng lại đường `write()` này, xem mục 5.3. |
| Sinh đề riêng | [AttemptGenerator](../apps/business/src/storage/attempt-generator.ts): `prepareRoomAttempts()`/`preparePractice()` → `prepare()` | Trong transaction caller: lọc chủ đề/câu active → đủ nguồn từng độ khó → `crypto.randomInt` chọn không lặp trong mỗi đề → INSERT snapshot. Mỗi người lấy mẫu riêng nhưng hai đề có thể trùng câu; không cam kết mọi đề khác nhau hoàn toàn. |
| Lấy đề và trạng thái bài | [AttemptRead](../apps/business/src/domain/attempt-read.ts): `get()`/`items()`; [ExamSession](../apps/desktop/src/renderer/src/exam.tsx): `sync()` | Chính chủ → metadata/đáp án đã lưu và các trang snapshot → DTO không có key chấm. UI lấy thời gian còn lại từ server, không sinh lại đề hoặc tự reset hạn. |
| Lưu hoặc đổi lựa chọn | [ExamSession](../apps/desktop/src/renderer/src/exam.tsx): `choose()` → API `saveAnswer`; [AnswerSave](../apps/business/src/domain/answer-save.ts): `save()` | Quyền/body → receipt cũ → transaction đọc state/deadline → expected revision → UPSERT tăng revision và ghi receipt → ACK sau commit. Callback write TCP không thay ACK nghiệp vụ. |
| Nộp sớm và chấm điểm | [AttemptSubmit](../apps/business/src/domain/attempt-submit.ts): `submit()` → [AttemptFinalizer](../apps/business/src/domain/attempt-finalizer.ts): `finalizeAttempt()`; [score.ts](../apps/business/src/domain/score.ts): `makeScore()` | Chính chủ/receipt → transaction xét hạn → chấm answers theo snapshot, câu bỏ trống không đúng → FINALIZED và receipt. ACK nộp không có điểm; bài EXAM nộp sớm vẫn chờ phòng ENDED. Host end/timer dùng `finalizeRoom()` trong transaction của RoomService. |
| Luyện tập cá nhân | [Practice](../apps/business/src/domain/practice.ts): `start()`/`expire()` | Chung generator/finalizer với bài thi; tạo PRACTICE, giữ activity và receipt trong transaction → timer riêng sau commit. Nộp/chốt bài luyện giải phóng activity; không tạo phòng. |
| Điểm, lịch sử và chi tiết đúng/sai | [PublishedResults](../apps/business/src/domain/published-results.ts): `get()`/`published()`/`history()`/`items()`/`roomResults()` | Kiểm chính chủ và điều kiện công bố; EXAM cần phòng ENDED, PRACTICE cần FINALIZED. Bảng phòng chỉ chủ phòng đọc. Chi tiết câu sai/bỏ trống lấy key từ snapshot; dữ liệu hiện tại của bank không thay bài cũ. |
| Tìm một câu trong màn kết quả | [ResultDetails](../apps/desktop/src/renderer/src/result-details.tsx): `navigate()` và effect `read()`; [ResultHistoryList](../apps/desktop/src/renderer/src/result-history.tsx) | UI đọc trang cần xem qua `listAttemptItems` và `listResultItems`; lịch sử dùng `listHistory`. Phân biệt phân trang/điều hướng UI với cursor API; không có API lọc đúng/sai riêng trên server. |
| Mất ACK lưu/nộp bài | [ExamSession](../apps/desktop/src/renderer/src/exam.tsx): `sync()`/`retry()`; [ClientBridge](../apps/desktop/src/main/client-bridge.ts): `request()` | Đọc registry/attempt/receipt qua `getExamReceipt`; đối chiếu rồi mới cho retry qua `retryExam` cùng op/body khi còn hợp lệ. Không áp cơ chế retry này cho W phòng; phòng chỉ đối soát receipt như bảng trên. |
| TX gửi dở và client chậm | [tx.c](../src/common/tx.c): `tx_encode()`/`tx_enqueue()`/`tx_drain()`; [reactor.c](../src/server/transport/reactor.c): `reactor_step()` | Encode/cấp buffer → FIFO có cap → ghi phần còn lại theo offset. EAGAIN giữ buffer và chờ POLLOUT; chỉ enqueue thành công mới chuyển ownership. Queue đầy/timeout xử lý theo policy, không bỏ nửa frame rồi gửi frame sau. |
| Response/event về đúng client | [bp_router.c](../src/server/bridge/bp_router.c): `bp_router_route()`/`route_response()`/`route_event()`; [dispatcher.ts](../apps/business/src/bridge/dispatcher.ts): `complete()`/`sendEvent()` | Node hoàn tất sau transaction → BP queue → router đối chiếu target/generation/epoch → reactor/TX → TCP. Write callback chỉ trả buffer cục bộ; BP reservation/event credit có điểm trả riêng. |
| Transaction và receipt | [database.ts](../apps/business/src/storage/database.ts): `withTransaction()`; [OperationsRepository](../apps/business/src/storage/operations-repository.ts): `lookup()`/`record()` | Một transaction owner; callback đồng bộ, mutation và receipt cùng commit. Kiểm quyền tài nguyên gốc trước trả receipt; trùng op khác fingerprint trả conflict. Lỗi rollback/UNKNOWN không được biến thành ACK thành công. |
| Sao lưu và K07 | [cold-backup.ts](../apps/business/src/admin/cold-backup.ts): `runColdBackup()`; [database.ts](../apps/business/src/storage/database.ts): `checkNoOpenAttempts()`; [business_test.py](../tests/business_test.py): hai test có tiền tố `test_cold_backup_` | Dừng server → khóa DB/archive → từ chối sidecar → kiểm schema/toàn vẹn/khóa ngoại → công bố bản sao mới. Restore không tự hoàn tất bài OPEN; startup vẫn áp K07. Chạy test bằng Python 3.11 theo setup, không xóa WAL/SHM để né guard. |

Ba điểm cần nói rõ khi nối flow: **TCP đã gửi không đồng nghĩa DB đã commit**;
**mất kết nối không đồng nghĩa đăng xuất**; **receipt xác nhận thao tác cũ, không
thay cho snapshot trạng thái mới**. Với sinh đề, chấm và đồng bộ bài, Minh Quân
chỉ điểm gọi/phối hợp; Hoàng Quân giải thích phần nội bộ do mình phụ trách.

## 7. Cách ôn và lời giới thiệu ngắn

Mỗi người chuẩn bị phần mình theo sáu ý: **demo gì → flow → nơi quyết định → lý do kỹ thuật
→ lỗi/mất mạng → file/hàm cần mở**. Thầy yêu cầu hiểu nguyên lý và tìm được code,
không yêu cầu thuộc từng dòng. Ngoài sáu ý, chuẩn bị một khó khăn thực tế đã
trực tiếp gặp và cách giải quyết có căn cứ; không tự nhận sự cố hay đóng góp của
người khác. Liên hệ kiến thức môn học vào đúng phần: luồng byte, nonblocking/poll,
partial read/send, phiên/quyền, transaction và xử lý mất xác nhận.

Thứ tự ưu tiên cho Minh Quân:

1. Sáu tiêu chí riêng ở mục 2, bảo đảm tự demo và giải thích xuyên suốt.
2. RX/framing và poll/socket: nền tảng mạng dùng để giải thích mọi chức năng.
3. Start/deadline và điểm nối generator/finalizer của HQ.
4. Log và UI phần mình; luyện mở code, theo dõi một request thật.
5. Kiến trúc chung, recovery và bằng chứng tải; hiểu giới hạn thực tế của nhóm.

Thứ tự ưu tiên cho Hoàng Quân:

1. Bank/chủ đề/CSV: tự demo file hợp lệ, lỗi và giải thích nhập dở/receipt.
2. Generator/snapshot: từ cấu hình phòng tới đề riêng, đủ nguồn và không lộ key.
3. Save/revision/submit/finalizer: nơi xét hạn, transaction và chống xử lý trùng.
4. Practice/results/history/chart: dùng chung engine, quyền và lúc công bố.
5. TX/partial send/backpressure, DB/operation ledger và đường response/event;
   hiểu điểm nối reactor, authority, timer của Minh Quân.

Lời giới thiệu gợi ý:

> Nhóm em có hai thành viên, chia theo chức năng xuyên suốt từ giao diện đến
> nghiệp vụ và dữ liệu. Minh Quân chủ trì nhận dữ liệu và vòng đời kết nối,
> xác thực, phòng thi và thời gian. Hoàng Quân chủ trì gửi dữ liệu, ngân hàng
> câu hỏi, đề thi, lưu/nộp/chấm bài, luyện tập và kết quả. Các phần tích hợp
> nhóm phối hợp và review chéo. Nhóm đăng ký demo, trình bày và vấn đáp cho
> toàn bộ các mục.
