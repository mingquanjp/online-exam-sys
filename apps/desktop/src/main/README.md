# Electron–client C — SCRUM-41 / SCRUM-70

Nguồn: ticket EXAM-T50, 02 §4/6, 03 §9/12/16.4; V03 và C04–C06 giữ nguyên.
Main sở hữu một `ClientBridge`, tạo ở app ready trước cửa sổ. React remount,
renderer reload hoặc đóng/mở lại cửa sổ macOS không tạo child mới.

## Luồng và trách nhiệm

1. `index.ts` chọn binary/config từ app root (packaging dùng resources, chưa có
   bộ cài). `parseClientConfig` tái sử dụng V03, child chỉ nhận `--config <path>`.
2. `ClientBridge` spawn không shell, nhận `local.ready` đúng version trong 5s
   rồi tự gửi `local.connect` bằng endpoint config. Chỉ client C mở TCP/hello/ping.
3. Preload có `connect/getStatus/getCurrentState/register/login/logout/saveAnswer`,
   `getPendingOperations`, `onPendingChanged/onStatusChanged/onDomainChanged`.
   SCRUM-43 thêm API catalog và list/get/create/configure/join/leave/cancel/start/end
   phòng; mỗi hàm có channel/schema cố định. Không có API gửi type/envelope/token/
   binary path tùy ý. Các API admin/kết quả bổ sung theo ticket consumer.
4. `desktop-ipc.ts` kiểm sender/main frame/URL trước đọc input. `commandBody`,
   `requestEnvelope` và `encodeIpc` kiểm schema/body/byte; main cấp request ID và
   operation ID bằng `crypto.randomBytes(16)`. Không giữ password để retry.
5. `IpcInput` giữ một frame dở, kiểm length 2..65536 trước cấp phát, giải mã bằng
   guard JSON/envelope dùng chung. `publicReply` kiểm body/details/semantics và
   bridge ghép đúng ID/type/op trước trả public DTO. Lỗi sai stream làm dừng
   bridge, không bỏ dòng log rồi tiếp tục. Raw stderr bị drain/bỏ; chỉ JSONL metadata ClientC đúng schema, tối đa 512 byte,
   được chuyển ra terminal main với giới hạn output buffer. Không relay body,
   password/token hoặc diagnostic ra UI. Dòng dở/oversize/key lạ bị bỏ.

API `saveAnswer` chỉ nối schema/frame/metadata ACK của chức năng save, không chứa
handler/chấm bài hoặc UI thi. Auth server thật đã có ở SCRUM-20; fixture bridge
vẫn chỉ kiểm boundary, không thay bằng chứng auth/SQLite thật.

## Màn tài khoản — SCRUM-21

React dùng bố cục/màu và SVG minh họa từ UI V7.1 do nhóm cung cấp, không nhúng
iframe, mock account, `window.demo`, ngân hàng/đáp án hoặc launcher của prototype.
Không thêm dependency, router hay thư viện form. Đăng ký thành công trở về login,
điền username và xóa mật khẩu; không tự đăng nhập. UI kiểm nhẹ username/byte nhập,
main và server giữ validation có thẩm quyền. Password không trim/normalize.

`getStatus()` đọc transport/auth cục bộ; `getCurrentState()` không nhận tham số,
gửi `state.get {}` (effect NONE), chỉ trả User/Activity/server_time_ms đã validate.
Sau login hoặc reload, UI đọc hoạt động từ server; lỗi đọc cho thử đồng bộ lại,
không gửi lại password. Khung sau login hiện thông tin tài khoản/hoạt động;
danh sách phòng/phòng chờ/điều khiển thi do SCRUM-43 nối tiếp bên dưới;
luyện tập và kết quả tiếp tục theo ticket consumer.
Main từ chối snapshot state.get của epoch cũ; renderer cleanup subscription và
lượt đọc khi đổi user/instance/logout. Token vẫn ở C, không localStorage.

Logout dùng dialog native và intent/cleanup sẵn có. UI chỉ xác nhận thu hồi server
khi nhận logged_out:true; UNKNOWN/offline không giả thành ACK. Kết nối lại dùng
endpoint config đã chọn; chưa có form thay IP/port. Auto-reconnect/resume do client C
SCRUM-53 phụ trách, main không tự mở socket hoặc gửi password lại.

Kiểm bằng `npm run test:auth-ui --workspace @exam/desktop` sau build native và
business. Test mở Electron ẩn/profile tạm, kiểm form/loading/đọc state lỗi/ROOM/
logout UNKNOWN bằng fixture, rồi register/login sai-đúng/reload/logout/đổi user
qua client C → server C → Node/SQLite thật trên loopback. CLI seed F chỉ chạy vào
DB tạm trước khi server listen. Ảnh chụp login/register/account lưu trong thư mục
tmp của hệ điều hành. Đây chưa là nghiệm thu LAN hai máy hoặc tải 50 người.

Danh sách câu hỏi quản trị dùng trước/tiếp theo cursor API hiện có, tối đa 20 câu
mỗi trang hiển thị. Renderer ghép frame ngắn do giới hạn byte, chỉ thay bảng khi
đọc xong; lỗi giữ trang cũ và cho thử lại trang đích. Đổi bộ lọc/làm mới về đầu;
quay lại từ form sửa giữ bộ lọc/trang/vị trí cuộn, sau lưu đọc lại trang đang xem.
Bảng giãn theo nội dung, chỉ cuộn toàn trang; không có khung cuộn riêng trong
danh sách. Chuyển trang thành công đưa về đầu danh sách, lỗi giữ vị trí hiện tại.
Không suy tổng kho/tổng trang từ số câu đã tải; dữ liệu không là snapshot xuyên
suốt nhiều trang. Nếu trang cuối rỗng sau cập nhật, lùi về trang còn dữ liệu.
Chạy `npm run test:bank-pagination-ui --workspace @exam/desktop` sau build
native/business: Electron ẩn, DB tạm/loopback thật, câu dài vượt một frame,
chuyển trang, lỗi giữa trang/thử lại, sửa/ngừng dùng, response cũ và responsive.

## UI phòng và điều khiển thi — SCRUM-43 / EXAM-T52

Nguồn: 01 UC-03/04/04b/05, 03 §5/7.1/8; AC-04/05/19/20/21 và PT-11/15/16.
`rooms.tsx` triển khai danh sách/phân trang/lọc trạng thái, form tạo/sửa từ catalog
và phòng chờ/roster theo bố cục V7.1. Không nhúng iframe/mock authority từ prototype.

- Catalog đọc đủ trang chủ đề; tổng kho dùng `all_available` của server. Config
  giữ topic ID/null, ba số câu, tổng 1..100 và thời lượng 60..7200 giây. Main và
  server dùng chung `validation/room-config.ts`, không import SQLite vào renderer.
- Preload chỉ xuất hàm theo chức năng. `room-dto.ts` tái sử dụng schema helpers để
  lọc request/response và lỗi phòng. Main cấp operation ID cho các W phòng, giữ
  metadata trong registry hiện có và chặn response của user/epoch cũ.
- Tạo/join/sửa/rời/hủy/start/end chỉ đổi màn hoặc báo xác nhận sau ACK. Chủ tự là
  thành viên; chỉ chủ có nút sửa/hủy/start/end, member thường chỉ rời khi WAITING.
  Các nút này không thay kiểm quyền, kho, capacity, version và hạn trên server.
- Form sửa giữ version tại lúc mở; polling không thay version nền của draft.
  `VERSION_CONFLICT` yêu cầu quay lại đọc/xem cấu hình mới, không tự ghi đè.
- `useRoom` giữ một lượt đọc đang bay, throttle event/manual refresh tối đa 1/s,
  polling sau mỗi lượt đọc khoảng 5s ±1s. Countdown từ remaining server kết hợp
  `performance.now()` để hiển thị; về 0 khóa thao tác, không giả báo đã CANCELLED/ENDED.
- STARTED tự lấy `my_attempt_id` của chính user và mở `Exam` có sẵn. Room refresh
  không remount Exam; quay về phòng dùng nút của Exam đã khóa khi đang lưu/nộp bài.
  Giữ luồng nộp cá nhân SCRUM-49 từ main: nộp sớm không kết thúc phòng, không công bố điểm.
  Chủ quay lại phòng để xác nhận kết thúc; ENDED/CANCELLED đồng bộ lại activity.
- Reload đọc activity/RoomView và registry main. UNKNOWN không bị đổi thành thất
  bại hay thao tác mới; UI khóa W phòng, vẫn cho đọc/đồng bộ. **Kiểm tra thao tác
  phòng** hoặc nút làm mới gọi `getRoomReceipt` → `operation.get` hiện có. Main
  dùng lại validator ACK phòng, so type/resource và context trước khi gỡ đúng
  pending; create nhận room ID từ receipt vì trước commit chưa biết ID.
- Receipt xác nhận lần ghi cũ; sau đó UI đọc lại activity và yêu cầu RoomView mới,
  không dùng state trong receipt làm trạng thái hiện tại. Nếu đọc activity lỗi,
  vẫn khóa ghi tới lần đồng bộ thành công. `found:false`/lỗi đọc không gỡ UNKNOWN
  hoặc tự gửi mutation mới. Chưa hỗ trợ gửi lại W phòng từ renderer bằng op cũ;
  không có offline draft bền.

Chạy sau build native/business:

```sh
npm run test:validation --workspace @exam/desktop
npm run test:bridge --workspace @exam/desktop
npm run test:auth-ui --workspace @exam/desktop
npm run test:room-ui --workspace @exam/desktop
npm run test:room-recovery-ui --workspace @exam/desktop
```

Room UI test dùng hai Electron ẩn, hai client C, server C/BP/Node và DB seed F tạm
trên loopback: tạo/join/roster/leave/rejoin, logout đóng TCP vẫn giữ thành viên và
hạn chờ, version conflict, sửa/start bằng bài riêng, reload, nộp sớm cá nhân qua
UI SCRUM-49 và end/cancel. Test chờ cả host và member đọc được cấu hình mới trước
khi Start, không dùng sleep cố định để đoán version. Các fixture UI riêng kiểm
thiếu kho, dồn event, hết hạn chờ, mất ACK, lỗi đọc activity sau ACK, khóa quay lại
khi save đang chờ và pending phòng trùng ID bài không đi vào lookup receipt bài.
Fixture không thay kiểm backend tương ứng. Ảnh thử ở thư mục tmp; không thêm
evidence chép lại đặc tả. LAN hai máy, tải 50 người và chờ 30 phút thật trong UI
chưa chạy. Kết quả và auto-reconnect vẫn thuộc ticket consumer, không nhận toàn
FR/PT từ các ca này.

## Queue và ownership

`client-stream.ts` dùng trực tiếp Buffer BE, Node Readable/Writable, setImmediate,
write callback và drain. Đây là stream IPC riêng với cap khác BP, không import
queue BP có pool credit/control hoặc kéo code chưa merge của SCRUM-39 sang branch.
Không có parser JSON thứ hai, generic transport framework hoặc dependency mới.

- RX chỉ cấp phát một payload <=65536 và header 4 byte; đọc tối đa 64 KiB/16 frame
  mỗi lượt. Readable có buffer nội bộ riêng, không gọi cap này là tổng RSS.
  Frame dở có hạn 10s từ lúc bắt đầu đọc header, không reset mỗi chunk.
- TX tối đa 32 frame/256 KiB **gồm header và write đang bay**, không reserve IPC.
  Caller giữ ownership khi enqueue=false và wipe buffer; enqueue=true chuyển
  ownership queue/Writable tới write callback rồi wipe. Không wipe buffer của
  Writable trước callback. Stop chỉ wipe frame chưa write.
- `onForwarded` chạy trước write: lỗi sau đó là UNKNOWN nếu không có kết quả C;
  write callback chỉ nói buffer được trả, không chứng minh commit server.
  Chưa chuyển khỏi main thì NONE; response C có effect rõ được giữ theo nó.
- Node `highWaterMark` hỗ trợ backpressure nhưng không thay hard cap. Không tự
  replay W hoặc retry password khi pipe/server lỗi.

## Pending và context

Registry tối đa 32 request (tính cả local control đang bay và UNKNOWN chưa đối
chiếu). Snapshot public chỉ có request nghiệp vụ của user/epoch hiện hành, không
có local control, password, token hoặc body đầy đủ. Với answer.save giữ attempt ID,
position, selected_option và op đã cấp; ID int64 luôn là string.

Snapshot là bản copy. Main cập nhật registry khi tiếp nhận/hoàn tất/lỗi/context
đổi; subscription chỉ phát tín hiệu đọc lại. UI subscribe trước snapshot; shell
đọc status với sequence để bỏ kết quả đọc cũ. SCRUM-70 bổ sung sync registry +
state trước mở vùng thao tác. Consumer màn bài tiếp tục đọc attempt/receipt ở T28;
không suy registry rỗng là đã lưu hết.

Logout intent khóa save và tăng context ngay, trước kiểm cap. Snapshot status hoặc
LOGIN cũ không được ghi đè trạng thái PENDING của logout. Response terminal auth
vẫn hoàn tất đúng ticket; domain response của context cũ chỉ trả lỗi mức chắc chắn phù hợp,
không chuyển body/đáp án cũ sang user mới. UNKNOWN không đổi thành rollback.
Instance mới tăng context; không replay W sang server khác.
Nếu không còn slot/queue để gửi logout, main dùng đường dừng child/TCP hiện có và
trả lỗi/NONE cho logout chưa gửi; không tự tạo `logged_out:true` hoặc xác nhận
server đã revoke. Không thêm reserve IPC hoặc hàng chờ logout chạy nền.

Tra receipt answer.save/attempt.submit dùng API đã có; retry cùng op/body và
recovery chi tiết màn bài thuộc T28. Khi registry UNKNOWN đầy, từ chối thao tác
mới bằng LOCAL_QUEUE_FULL/NONE; không tự xóa op cùng context để gửi lại. Không
có offline/durable draft hoặc cam kết giữ click chưa được main tiếp nhận.
Mở lại toàn app mất pending RAM theo C03.

## Dừng và lỗi

Close app gửi local.shutdown nếu còn nhận được; ACK chỉ là stopping. Chờ child
`close` thật, TERM sau 2s, KILL sau 3s, hết 4s trả không sạch. Khi stdin child đóng
trong lúc quit, writer dừng nhưng reader vẫn drain stdout đến EOF/close; không
giết child sạch chỉ vì thứ tự đóng các pipe khác nhau trên Linux/macOS.
Lỗi framing/stream ngoài shutdown dừng queue và phân loại pending, giữ lỗi hiển thị,
không tự respawn. Người dùng mở lại app theo chủ ý; không tự logout/rời/nộp.

Request watchdog main chừa 2s sau budget C (thường 7s, auth 67s, connect 12s với
config mặc định). Đây là bảo vệ bridge treo, không nới timeout NET hoặc timeout
nghiệp vụ: C vẫn quyết định 5s/65s như trước. Watchdog dừng child, không để lệnh
queued chạy muộn sau khi main đã trả NONE.

Kiểm tra và giới hạn ở [evidence](../../../../docs/planning/scrum-41-desktop-bridge-evidence.md).

SCRUM-53 đã bổ sung tự reconnect/resume trong client C; xem
[hướng dẫn client](../../../../src/client/README.md#reconnectresume--scrum-53).
CONNECTED chưa có nghĩa bài đã đồng bộ; main tiếp tục đồng bộ context như dưới đây.

## Recovery context — SCRUM-70 / EXAM-T62

Main tách user đang hiển thị khỏi user sở hữu context. Mất TCP ẩn user/pending và
khóa ghi ngay; không xóa UNKNOWN chỉ vì snapshot C tạm trả user=null. Khi C resume
cùng user/instance, registry cũ vẫn được đọc lại. Logout, revoke/expiry, user mới
hoặc instance mới tăng epoch và tách context cũ; request đang bay vẫn được kết
thúc đúng một lần, không đưa body cũ vào UI mới hoặc tự biến UNKNOWN thành rollback.

`refreshStatus()` gộp các lượt đọc local.status đang chờ. CONNECTED/RESUME và
SERVER_CHANGED đều khiến main đọc lại C, kể cả renderer đang reload. Event không
mang instance ID nên main chỉ lấy ID từ hello/status đã validate. Nếu event mới
đến trong lúc đọc, đọc thêm snapshot sau đó; không thêm timer polling ở main.

Bộ đếm writeVersion chỉ phát hiện ý định ghi thay đổi trong lúc state.get đang
bay. Snapshot đó trả LOCAL_OPERATION_PENDING/NONE để shell đọc lại, không dùng
để mở thao tác. Shell subscribe pending trước khi đọc, đối chiếu registry hai đầu
lượt đọc state và bỏ kết quả khi component/context đã đổi. Vùng phòng/bài chưa
sync không được mở từ snapshot cũ. T28 tiếp tục đối chiếu revision/items/receipt
và quyết định retry; SCRUM-70 không tự replay mutation.

Logout intent xóa user public ngay và khóa request mới. Trong lúc reconnect hoặc
offline sau khi đã kết nối, màn đăng nhập vẫn có nút đăng xuất local, dùng dialog
và API cũ. Chỉ logged_out:true mới báo server đã thu hồi; offline/mất ACK báo chưa
xác nhận thu hồi server. Không tự nộp/rời phòng, queue logout nền hoặc respawn C.

Kiểm sau build native/business:

```sh
npm run check
npm run test:desktop
npm run test:desktop:electron
npm run test:auth-ui --workspace @exam/desktop
npm run test:room-ui --workspace @exam/desktop
npm run test:recovery-ui --workspace @exam/desktop
```

Ca recovery dùng Electron ẩn/profile riêng, client/server C và SQLite tạm thật.
Relay loopback chỉ giữ ACK hoặc cắt stream; không giả kết quả nghiệp vụ. Kiểm
reload khi save đã commit/chưa nhận ACK không tăng child/TCP, mất ACK save rồi
resume giữ bài/đáp án, logout offline/mất ACK, đổi user và restart đổi instance.
Fixture bridge bổ sung callback cũ, cùng ID ở instance khác và pending đổi giữa
lượt đọc. Không lấy các ca này thay nghiệm thu T28, LAN hai máy hoặc tải 50 người.

Ca auto-resume cần binary SCRUM-53. Khi PR đó chưa merge, có thể build riêng
snapshot provider và đặt EXAM_CLIENT_BINARY thành đường absolute tới binary đó
khi chạy test:bridge/test:auth-ui/test:recovery-ui. Biến này chỉ được runner test
đọc, không cho renderer chọn binary và không thay cấu hình sản phẩm. Sau merge,
build lại native từ main rồi chạy lại tổ hợp trên main đã ghép trước nghiệm thu.
