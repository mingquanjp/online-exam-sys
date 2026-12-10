# Electron–client C — SCRUM-41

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
   Không có API gửi type/envelope/token/binary path tùy ý. Các hàm room/bank/
   attempt khác và schema tương ứng được bổ sung theo ticket consumer.
4. `desktop-ipc.ts` kiểm sender/main frame/URL trước đọc input. `commandBody`,
   `requestEnvelope` và `encodeIpc` kiểm schema/body/byte; main cấp request ID và
   operation ID bằng `crypto.randomBytes(16)`. Không giữ password để retry.
5. `IpcInput` giữ một frame dở, kiểm length 2..65536 trước cấp phát, giải mã bằng
   guard JSON/envelope dùng chung. `publicReply` kiểm body/details/semantics và
   bridge ghép đúng ID/type/op trước trả public DTO. Lỗi sai stream làm dừng
   bridge, không bỏ dòng log rồi tiếp tục. Raw stderr chỉ được drain/bỏ, không
   giữ hoặc chuyển nguyên ra UI. Diagnostic công khai chỉ dùng mã cố định.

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
danh sách phòng, phòng chờ, bài thi/luyện tập thuộc consumer UI tiếp theo.
Main từ chối snapshot state.get của epoch cũ; renderer cleanup subscription và
lượt đọc khi đổi user/instance/logout. Token vẫn ở C, không localStorage.

Logout dùng dialog native và intent/cleanup sẵn có. UI chỉ xác nhận thu hồi server
khi nhận logged_out:true; UNKNOWN/offline không giả thành ACK. Kết nối lại dùng
endpoint config đã chọn; chưa có form thay IP/port hoặc auto-reconnect/resume.

Kiểm bằng `npm run test:auth-ui --workspace @exam/desktop` sau build native và
business. Test mở Electron ẩn/profile tạm, kiểm form/loading/đọc state lỗi/ROOM/
logout UNKNOWN bằng fixture, rồi register/login sai-đúng/reload/logout/đổi user
qua client C → server C → Node/SQLite thật trên loopback. CLI seed F chỉ chạy vào
DB tạm trước khi server listen. Ảnh chụp login/register/account lưu trong thư mục
tmp của hệ điều hành. Đây chưa là nghiệm thu LAN hai máy hoặc tải 50 người.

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
hiện đọc status với sequence để bỏ kết quả đọc cũ. Consumer màn bài vẫn phải đọc
pending + state/attempt server trước mở sửa, không suy registry rỗng là đã lưu hết.

Logout intent khóa save và tăng context ngay, trước kiểm cap. Snapshot status hoặc
LOGIN cũ không được ghi đè trạng thái PENDING của logout. Response terminal auth
vẫn hoàn tất đúng ticket; domain response của context cũ chỉ trả lỗi mức chắc chắn phù hợp,
không chuyển body/đáp án cũ sang user mới. UNKNOWN không đổi thành rollback.
Instance mới tăng context; không replay W sang server khác.
Nếu không còn slot/queue để gửi logout, main dùng đường dừng child/TCP hiện có và
trả lỗi/NONE cho logout chưa gửi; không tự tạo `logged_out:true` hoặc xác nhận
server đã revoke. Không thêm reserve IPC hoặc hàng chờ logout chạy nền.

Chưa có API reconcile/retry cùng op, auto-reconnect/resume, complete logout fault
hoặc khôi phục UI bài sau user/instance đổi: T27/T62 và consumer phụ trách. Khi
registry UNKNOWN đầy, từ chối thao tác mới bằng LOCAL_QUEUE_FULL/NONE; không tự
xóa op cũ để gửi lại. Không có offline/durable draft hoặc cam kết giữ click chưa
được main tiếp nhận. Mở lại toàn app mất pending RAM theo C03.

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
