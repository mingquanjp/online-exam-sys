# SCRUM-22 — Clock, deadline timer và activity

Ngày tự kiểm: 08/12/2026. Ticket nguồn: [EXAM-T14](sprint-1-tickets.md#exam-t14),
SCRUM-22; Minh Quân triển khai, cần Hoàng Quân review chéo trước merge.
Base `main` đã tích hợp: `ec84722`; nhánh `feature/SCRUM-22-clock-timer-activity`.
SCRUM-16 và SCRUM-42 đã có trên main qua PR #13/#14; diff SCRUM-22 không đưa lại
code reactor/hash của hai PR đó.

## Mục tiêu và nguồn

Bàn giao clock/admission, registry timer và reserve/release activity thực để
consumer viết room/save/submit/practice, không đợi full orchestration. Theo
01 D03/D05 và AC-19/21/26; 02 §5/7.2/9; 03 §10.4/16.2, PT-21/22;
[hợp đồng §5](shared-interface-contracts.md#5-hợp-đồng-node-db--clock--activity--generator--finalizer).
Không đổi stack, wire, schema, V03 hoặc phân công; không thêm dependency.

## Đầu ra và cách dùng

- [clock.ts](../../apps/business/src/domain/clock.ts): cặp UTC/monotonic;
  `admitBeforeDeadline` lấy mốc mới trong transaction, strict `<`;
  `restoreWaitingDeadline` chỉ lấy phần còn lại từ UTC khi startup WAITING.
- [deadline-timers.ts](../../apps/business/src/domain/deadline-timers.ts): Map
  một deadline/resource, một Node timer đánh thức gần nhất; register/cancel sau
  commit, due callback đi qua dispatcher và đọc lại state. `getDeadline` giữ hạn
  ngay cả sau callback do DB có thể chưa chốt thành công; không tự gọi lại callback.
- [activity.ts](../../apps/business/src/domain/activity.ts): reuse
  `UserActivityRepository` và `requireTransaction`, trả `TransactionResult<void>`
  cho `withTransaction` hiện có. Same ref no-op, khác ref ACTIVE_ACTIVITY, cap
  global 50 RESOURCE_LIMIT. Release đúng user/kind/id, không tự commit.
- Repository chỉ thêm `canReserve`: SQL cố định, bind bằng `bindId`, kiểm phòng
  WAITING có membership hoặc PRACTICE OPEN đúng chủ trước insert. Sai ref mới
  là lỗi invariant rollback; handler phải kiểm quyền/state/hạn để trả lỗi giao
  thức đúng trước gọi helper. Cùng ref đã giữ vẫn cần handler kiểm điều kiện.

API và luồng tích hợp tại [domain README](../../apps/business/src/domain/README.md).
Timer đăng ký sau commit; không đăng ký trong transaction hoặc sau rollback.
WAITING và RUNNING cùng phòng dùng một ROOM key, PRACTICE key độc lập dù trùng ID.
Không serialize bigint, không dùng thời gian client để xét hạn.

## Kiểm tra đã chạy

Môi trường: macOS arm64, Node **24.15.0**, SQLite **3.51.3**. Lệnh từ repo root,
Node 24.15.0 đứng đầu PATH. Các test mới dùng file SQLite tạm do test tạo và dọn
qua runner migration/transaction thật; không đọc hoặc đổi DB ứng dụng.

| Lệnh | Kết quả |
| --- | --- |
| `npm run test:timing --workspace @exam/business` | **21/21 PASS**. Build TS và test clock/timer/activity mới. |
| `node --test apps/business/tests/*.test.mjs` | **176/176 PASS**, không skip. Gồm 21 test mới, 14 test auth và regression storage/DB/ledger/config/validation/BP output. |
| `npm run check` | **PASS** typecheck desktop/business và build desktop/business. Không là UI hoặc mạng đã chạy. |
| `npm run check:business` | **PASS** build và `--version` smoke, Node 24.15.0 / SQLite 3.51.3. Smoke không thay test nghiệp vụ. |
| `git diff --check` và kiểm whitespace file mới/đường dẫn Markdown cục bộ | **PASS**. |

### Ca trọng yếu trong 21 test

| Tình huống | Bằng chứng và giới hạn |
| --- | --- |
| Trước/bằng/sau deadline; không transaction | Strict `<`, helper đọc clock mới, ngoài transaction ném lỗi. UTC/client không quyết định admission. |
| BEGIN/validation qua hạn | Test điều khiển clock ngay sau BEGIN SQLite thật; không dùng mốc nhận lệnh cũ. Không giả vờ SQLite đang chờ khóa: F10 busy_timeout=0 trả BUSY ngay. |
| Admit hợp lệ rồi commit qua hạn | Mutation vẫn được commit; rollback khác không giữ dữ liệu. Không phải test handler save/receipt hoàn chỉnh. |
| Global 50, người thứ 51, cùng ref khi đầy | Hai phòng + PRACTICE dùng chung cap; reservation thứ 51 bị từ chối, cùng ref no-op. Không phải tải 50 TCP/thí sinh. |
| Activity khác/sai liên kết/state | Chặn activity thứ hai; thiếu membership, PRACTICE sai chủ/đã FINALIZED hoặc dùng EXAM làm PRACTICE rollback. |
| Release sai resource hoặc user | Không xóa activity khác, không xóa chỗ thành viên khác cùng phòng; thiếu đúng ref no-op. |
| Atomicity và nộp sớm | Rollback tạo phòng/member/reservation không rò chỗ; nộp sớm EXAM giữ chỗ tới ENDED; PRACTICE FINALIZED + release cùng commit/rollback; giữ roster/lịch sử. Chuyển state trong test bằng repository/SQL, chưa là finalizer sản phẩm. |
| Timer replace/cancel/stop và ranh giới commit | Một key/resource, không register/cancel/runDue trong transaction; rollback giữ lịch cũ. Start commit thay lịch; callback chờ cũ đọc DB và không hủy RUNNING. |
| Idle/offline và timer thức sớm | `setTimeout` thật đánh thức harness dispatcher và cancel WAITING/release qua SQLite; Node mock timers kiểm thức sớm phải xét monotonic rồi đặt lại. Không có client/BP sản phẩm trong harness. |
| WAITING restore và đổi UTC | Hạn còn lại/đúng hạn/quá hạn không cấp lại 30 phút; chỉnh UTC trong instance không đổi deadline mono đã đăng ký. |
| Callback chốt DB lỗi/throw | Rollback giữ OPEN/reservation; registry vẫn giữ deadline nên write muộn bị khóa; callback không tự chạy lặp. Throw truyền về caller và entry khác chưa chạy vẫn còn. Consumer sở hữu FINALIZATION_PENDING/retry hữu hạn. |

## Rà thiết kế vừa đủ và bàn giao

Dùng trực tiếp `Date.now`, `process.hrtime.bigint`, `Map`, `Array.sort`,
`setTimeout`/`clearTimeout` và SQLite prepared statements. Không tự viết đồng hồ,
heap, scheduler theo thread, transaction runner hoặc cơ chế khóa mới. Lớp timer
chỉ giữ state cần cho lifecycle: deadline và callback chưa chạy/đã gọi (`null`).
Giữ deadline sau due tránh cần Map thứ hai và tránh coi DB chốt lỗi là còn giờ.

Consumer T18/T19/T20/T21/T30 dùng cùng DB/transaction. T48 nối `runDue` trước
command/yield và từ idle wake. T53/startup nối expiry phòng chờ; start/finalizer
đăng ký/hủy sau commit. Callback phải kiểm state, giữ deadline gốc khi retry,
không giữ transaction qua await/hash/drain. Không gọi release khi disconnect,
logout hoặc nộp sớm EXAM. `stop()` trước đóng DB.

**NOT_RUN:** dispatcher BP/launcher/startup sản phẩm, quyền thật, handler
save/submit/receipt replay và bảng lỗi/finalizer đầy đủ PT-22; sự kiện/ACK qua
client; LAN, Linux cho module này, tải 50 người và LT-15 chờ 30 phút thật.
Chỉ phần helper của AC-19/21/26 và PT-21/22 đã có bằng chứng ở trên, không đánh
toàn bộ AC/FR/PT/LT đạt. Commit/push/mở PR không thay review chéo hoặc nghiệm thu
các phần tích hợp còn thiếu; trạng thái Jira do nhóm cập nhật theo workflow.

Checkpoint bảo vệ: UTC lưu ở đâu và mono dùng ở đâu; vì sao lấy t_admit sau BEGIN;
vì sao cap phải kiểm cùng transaction insert; vì sao timer due chưa chứng minh
DB đã commit; vì sao EXAM nộp sớm vẫn còn reservation.
