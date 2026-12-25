# domain

A viết auth/session/permissions và room/membership/activity/timer. B viết bank/generator/attempt/answer/finalizer/practice/results. Handler chạy qua dispatcher tuần tự, mỗi use case có một transaction owner.

## Clock, timer và activity — SCRUM-22 / EXAM-T14

Nguồn: 01 D03/D05 và AC-19/21/26; 02 §5/7.2/9; 03 §10.4/16.2;
[hợp đồng chung §5](../../../../docs/planning/shared-interface-contracts.md#5-hợp-đồng-node-db--clock--activity--generator--finalizer).
Không đổi wire, V03 hoặc schema.

| API | Trách nhiệm |
| --- | --- |
| `clockNow()` | Trả `{utc_ms:number, mono_ms:bigint}`. UTC lưu DB/DTO, monotonic milliseconds dùng trong instance. Không serialize bigint ra NET/BP. |
| `admitBeforeDeadline(tx, deadlineMono, now?)` | Yêu cầu transaction đã mở; đọc clock mới và trả mốc khi `mono < deadline`, null khi hết giờ. Caller phân loại theo state/reason, không tự gán mọi null thành DEADLINE_EXCEEDED. |
| `restoreWaitingDeadline(waitingExpiresAt, now?)` | Startup đổi **thời gian còn lại** từ UTC đã lưu sang mono. Hết hạn thì due ngay; không dùng để tính lại hạn trong instance. K07 không cho resume ca RUNNING/OPEN sau restart. |
| `ActivityReservations(db).reserve(userId, ref)` | Cùng ref no-op, khác ref ACTIVE_ACTIVITY, global đủ 50 RESOURCE_LIMIT. Reservation mới cần membership WAITING hoặc PRACTICE OPEN đúng user. |
| `ActivityReservations(db).release(userId, ref)` | Xóa đúng cặp user/kind/id; thiếu/sai ref no-op. Không tự commit hoặc thay đổi room/attempt. |
| `DeadlineTimers(db, onWake, now?)` | Registry RAM, `register(ref, deadline, onDue)`, `retry(ref, wakeAt, onDue)`, `getDeadline(ref)`, `cancel(ref)`, `runDue()`, `stop()`. Mỗi ROOM/PRACTICE chỉ có một entry; một `setTimeout` đánh thức lần xử lý gần nhất. |

`reserve`/`release` trả `TransactionResult<void>` cho wrapper hiện có, cùng kết nối
với repository của caller. Query mới `UserActivityRepository.canReserve` chỉ kiểm
liên kết/state; SQL cố định, bind ID qua helper có sẵn. Ref mới không hợp lệ là
lỗi invariant được ném để rollback toàn use case. Handler phải kiểm quyền/state/
hạn và trả lỗi giao thức thích hợp **trước** helper; helper không là API auth.
Đã giữ đúng ref thì no-op theo contract, handler vẫn phải kiểm điều kiện rejoin.

### Luồng consumer cần tuân theo

- **Create/join/practice:** `withTransaction` tạo room/member hoặc attempt →
  `reserve` → ghi receipt → commit. Lỗi capacity hoặc bước sau phải rollback
  mọi hàng vừa tạo, không chỉ reservation.
- **Save/submit mới:** auth/schema + tra receipt theo quyền → `withTransaction`
  → kiểm state → đọc deadline đã lưu bằng `getDeadline(ref)` → `admitBeforeDeadline`
  → revision/mutation + receipt → commit. Resource đang hoạt động thiếu deadline
  là lỗi invariant, không được coi là còn giờ hoặc tính lại từ UTC.
  Không await, hash hoặc I/O ở giữa. BEGIN/validation qua hạn không được dùng
  mốc trước đó; nhận hợp lệ trước hạn có thể commit sau hạn. Receipt cũ được
  replay trước khi xét state/deadline theo 03 §10.4.
- **Start:** caller chuẩn bị đủ snapshot, lấy cặp clock và lưu start/deadline
  chung trong transaction. Chỉ sau commit mới `register` lịch thi cùng ROOM key,
  thay lịch WAITING. Rollback giữ lịch chờ cũ. Hạn UTC và mono tính từ cùng cặp
  mốc + cùng duration; không tính lại hạn theo thời điểm ACK/nhận đề.
- **Terminal:** sau cancel/end hoặc practice finalize commit mới hủy timer.
  Release activity trong cùng transaction đổi state. EXAM nộp sớm không release,
  không hủy deadline chung; disconnect/logout cũng không release.
- **Startup WAITING:** đọc UTC còn lại qua `restoreWaitingDeadline`. Phòng quá
  hạn được cancel trước ready/listen; phòng còn hạn đăng ký lịch còn lại. Đổi
  config/join/reconnect không gọi lại hàm để gia hạn.

### Nối timer vào dispatcher

`onWake` chỉ đánh thức/enqueue lượt xử lý dispatcher, không tự chạy SQL. Dispatcher
gọi `runDue()` trước mỗi command và trước yield; khi idle cũng phải xử lý wake.
`runDue()` gọi các callback đồng bộ theo hạn. Callback đọc lại state, tự dùng
`withTransaction` và chỉ phát response/event sau commit. Timer WAITING đến muộn
không được cancel phòng RUNNING. Guard chặn register/cancel/runDue trong transaction
để không để lịch RAM đi trước commit; không thêm transaction hook hoặc BEGIN lồng.

Registry dùng `Map` và `setTimeout`/`clearTimeout` chuẩn. Callback đánh thức đọc
lại monotonic nếu timer thức sớm. Chỉ xử lý tập due tại đầu lượt, tối đa một entry
cho mỗi resource đang giữ; callback tự re-register không tạo vòng lặp vô hạn
trong lượt đó. Không có heap, thread hoặc timer theo từng thí sinh EXAM.

Khi callback chốt DB lỗi, consumer xử lý FINALIZATION_PENDING/retry hữu hạn theo
02/03; registry không giả báo chốt thành công, không tự gia hạn hoặc tạo retry
policy mới. Entry đã dispatch giữ deadline và đánh dấu callback đã chạy, không
tự chạy lặp. Nhờ đó `getDeadline` vẫn khóa write khi DB còn OPEN/WAITING. Consumer
chủ động retry hữu hạn qua `retry(ref, wakeAt, onDue)`; registry chỉ dời lần đánh
thức, không thay deadline nghiệp vụ bằng thời điểm retry.
Callback throw được truyền về dispatcher, các entry chưa chạy vẫn còn.
Shutdown gọi `stop()` trước khi đóng DB để dọn wake và entry. `onDue`/`onWake`
không chứa Promise/await; dispatcher là nơi điều phối tuần tự.

Chạy `npm run test:timing --workspace @exam/business`. Clock/SQL/idle wake đã có
test thành phần; chưa là kiểm chứng dispatcher BP, handler/finalizer hoặc LAN.
Xem [bằng chứng SCRUM-22](../../../../docs/planning/scrum-22-timing-activity-evidence.md).

## Room core — SCRUM-26 / EXAM-T18

`RoomService.handle(type, userId, operationId, body)` xử lý `room.list/create/configure/get/join/leave/cancel/start/end`
và tra `operation.get`. Runtime gọi sau `AuthService.resolveAuthority`; user/role
không lấy từ body. Các lần ghi dùng lại repository, `ActivityReservations`,
`withTransaction`, fingerprint và ledger. Mutation và receipt cùng commit; lỗi
rollback không phát event, replay không tạo lại phòng/thành viên hoặc gia hạn giờ.

- Chủ tự là member khi tạo; mỗi user một activity, tối đa 50 toàn server kể cả
  offline. Join lặp cùng phòng không thêm trùng; chỉ người thường rời WAITING.
- Cấu hình thay toàn bộ, kiểm version và số câu active theo chủ đề/độ khó trong
  transaction. Start kiểm lại kho bằng generator; catalog không giữ chỗ câu.
- RoomSummary/RoomView whitelist trường công khai; chỉ member đọc RoomView và
  chỉ có `my_attempt_id` của người gọi. List giảm theo ID số, cursor đúng hàng
  thực trả; response kiểm byte budget NET, không cắt JSON.
- Roster ghép membership SQLite với `Sessions.currentContext`. Hook attach/
  detach/disconnect phát `room.changed(PRESENCE)` cho phòng activity hiện hành;
  đóng binding cũ không làm phiên mới offline. RoomView lịch sử vẫn đọc presence
  hiện tại khi được refresh. Không thêm cột online hoặc map presence thứ hai.
- Event membership/config/presence dùng `BusinessDispatcher.sendEvent` sau commit,
  chỉ nhắm binding thành viên hiện hành. Thiếu credit thì bỏ hint; không có queue
  event bền hoặc retry vô hạn. Consumer UI dùng refresh/sync theo 03 §8.

Create lấy cùng cặp UTC/monotonic để lưu hạn chờ và giữ deadline 30 phút. Startup
khôi phục thời gian còn lại bằng `restoreWaitingDeadline`; configure/join/resume
không đăng ký lại để gia hạn. Kiểm hạn ngay trước ghi bằng `admitBeforeDeadline`.
SCRUM-44 nối callback hủy thật và bảo trì startup trước ready/listen. Nếu DB hủy
lỗi và còn WAITING nhưng hết hạn thì trả `ROOM_WAIT_EXPIRED`, RoomView có
`waiting_remaining_ms=0`, `accepts_members=false`; không báo đã hủy/nhả chỗ giả.

`operation.get` dùng ledger và quyền tài nguyên gốc, cùng user đã auth. Receipt
leave vẫn đọc được sau rời; create/configure/start/end cần chủ, join cần membership,
admin cần ADMIN hiện hành, receipt bài cần chính chủ. Đây là điểm nối ledger cho
room và adapter ngân hàng. Runtime dùng chung callback sau auth để phân phối room,
catalog và admin.question; giữ một policy C08 cùng ngoại lệ join lại phòng.
Các handler đọc/lưu/nộp bài, luyện tập và kết quả được nối tại `bridge/runtime.ts`.

Chạy `npm run test:room --workspace @exam/business` và `npm run test:business`.
Test room dùng SQLite/timer thật, clock điều khiển; test entry có C/TCP/BP/auth/
scrypt/SQLite thật trên loopback. UI phòng/bài và recovery có suite riêng tại
[desktop](../../../desktop/src/main/README.md). Cap 50 trong test thành phần
không thay nghiệm thu ứng dụng 50 người hoặc LAN hai máy.

## Hủy/hết hạn phòng chờ — SCRUM-44 / EXAM-T53

Chủ gọi `room.cancel` qua auth hiện có. Cùng helper `cancelWaitingRoom` được dùng
bởi lệnh chủ và callback timeout: UPDATE WAITING → CANCELLED, ghi reason/time,
release activity đúng từng member/room, ghi receipt nếu là lệnh client, rồi commit.
Roster được giữ; không tạo attempt/điểm. Chỉ sau commit mới xóa lịch và phát
`room.changed(CANCELLED)` tới binding của roster, kể cả activity vừa được nhả.
Lệnh replay trả receipt; hủy lại bằng op mới trả metadata terminal đã lưu.
Không đổi `WAIT_TIMEOUT` thành `HOST_CANCEL`, không cho hủy RUNNING/ENDED.

Constructor `RoomService` khôi phục hạn WAITING từ UTC đã lưu và hủy phòng quá
hạn trước ready; lỗi DB làm startup thất bại. Không phát event lúc startup chưa
có binding. Trong instance chỉ dùng monotonic, không tính lại hạn từ UTC.
Callback luôn kiểm state: bản chờ cũ không hủy phòng RUNNING hoặc dọn lịch thi mới.

Nếu expiry rollback do DB lỗi, giữ state/activity và deadline gốc, hẹn thử lại sau
1 giây qua cùng registry/dispatcher; không có queue/thread/timer riêng. Mỗi lượt
chỉ xử lý một lần/resource, không busy-loop. Nếu kết quả transaction UNKNOWN thì
báo lỗi lifecycle, không tiếp tục dùng kết nối không còn tin cậy. C08 vẫn cho phép
cancel/expiry khi hạn chế nhận công việc mới; DB ghi thật vẫn phải thành công.

Test room/timing kiểm biên bằng clock điều khiển. Test entry kiểm hủy qua TCP/auth
thật và startup/idle expiry bằng hạn UTC còn lại trong DB tạm. Các test này không
thay LT-15 chờ đủ 30 phút thực hoặc tải 50 người. SCRUM-29 bổ sung kiểm
cancel/start qua handler thật trong test room.

## Bắt đầu phòng — SCRUM-29 / EXAM-T21

`room.start` nhận `room_id` và `expected_config_version`, chỉ chủ phòng được gọi.
Luồng dùng auth/validator/fingerprint/ledger hiện có; tra replay trước kiểm state,
deadline và C08. Op đã commit trả lại đúng receipt, không sinh bài/reset giờ hoặc
phát lại STARTED. Op mới chỉ được start WAITING còn hạn, version cấu hình khớp.

Trong một `withTransaction`, RoomService đọc roster bền (gồm chủ và người offline),
gọi `AttemptGenerator.prepareRoomAttempts` để kiểm kho active và tạo snapshot riêng
cho mọi người. Không tạo generator/random/transaction runner thứ hai. Sau khi sinh
xong, kiểm lại hạn chờ và lấy cặp UTC/mono làm mốc bắt đầu. Prepared UPDATE thay mốc
tạm của các bài bằng giờ chung; chuyển phòng RUNNING và lưu receipt trong cùng
transaction. Lỗi giữa roster, cập nhật giờ, state hoặc receipt rollback toàn bộ;
không còn bài dở và giữ nguyên lịch chờ. Activity vẫn thuộc phòng sau start/nộp sớm.

Sau commit, thay entry ROOM chờ bằng deadline thi, rồi phát `room.changed(STARTED)`.
Response chỉ chứa `my_attempt_id` của chủ. Mỗi member đọc `room.get`/`state.get`
và `attempt.get/items` để lấy bài của chính mình; không gửi key hoặc cả đề qua event.
Mất kết nối sau commit không rollback phòng hoặc gia hạn người nhận chậm.

Deadline thi dùng cùng entry ROOM, đã nối callback chốt phòng ở SCRUM-50 bên dưới.
Không thêm timer/thí sinh và không đổi chính sách K07 sau server restart.

Test room dùng SQLite thật/clock điều khiển cho rollback, roster 50, biên hạn và
thứ tự join/leave/cancel/start; roster 50 trong fixture không thay workload tải.
Test entry kiểm start → member offline resume → đọc đề riêng → save/submit qua
C/TCP/BP/auth/SQLite thật. LAN/UI phòng và tải 50 chưa được nghiệm thu tại đây.

## Kết thúc phòng — SCRUM-50 / EXAM-T59

`room.end` nhận đúng `{room_id}`, qua auth/quyền chủ và tra receipt trước xét state.
Chủ kết thúc trước hạn dùng HOST_END; bằng/quá deadline monotonic dùng TIME_EXPIRED.
Timer thi chạy qua dispatcher và tự chốt dù mọi client offline. Cả hai gọi
`AttemptFinalizer.finalizeRoom` trong `withTransaction`: giữ bài đã nộp, chấm các
bài OPEN, lưu room ENDED và xóa activity đúng phòng. Lệnh chủ ghi receipt cùng
transaction; timer nội bộ không tạo operation giả. Không chấm lại bằng code mới.

Sau commit mới hủy timer và phát `room.changed(ENDED)` tới roster lịch sử qua
binding hiện hành. ACK/event không chứa điểm/key. `PublishedResults` tiếp tục
kiểm ENDED và quyền trước trả điểm. Mọi người nộp sớm vẫn giữ RUNNING/activity
cho tới host end hoặc deadline. End đã ENDED trả mốc cũ, không chấm/phát event lại;
receipt save/submit/end cũ vẫn replay sau khi đã kết thúc và giải phóng activity.

Rollback host end trước hạn giữ RUNNING, timer và quyền làm bài. Rollback khi
đã hết hạn giữ deadline gốc, không công bố/nhả chỗ giả; save/submit mới nhận
FINALIZATION_PENDING. Timer thử lại tối đa **3 lần, cách 1 giây**, chỉ khi rollback
được xác định (`effect=NONE`). Hết lượt ghi log business_error, giữ khóa bài;
chủ có thể gọi `room.end` để thử tiếp sau khi DB phục hồi. Commit không xác định
(`effect=UNKNOWN`) đi theo đường lỗi dừng dispatcher, không tự retry ghi.

Kiểm bằng `npm run test:room --workspace @exam/business` và `npm run test:business`.
Test tích hợp deadline chạy thời lượng tối thiểu thật **60 giây**, đóng mọi TCP,
đọc DB tạm để xác nhận tự chốt trước khi resume; không rút ngắn cap sản phẩm.
Fixture roster 50 kiểm tính đúng của cả phòng, không thay kiểm tải. UI điều khiển
phòng có suite riêng; LAN hai máy và tải cần đối chiếu đúng bằng chứng đo,
không suy từ các ca unit/tích hợp nêu trên.
