# Password helper và queue — SCRUM-42 / EXAM-T51

Minh Quân sở hữu auth, Hoàng Quân review. Nguồn: 02 §5.1/9.8/10,
03 §3/6/16.1/18.3 và EXAM-T51. Không tạo phiên, handler hoặc transaction ở đây.

## API và ownership

- `passwordBuffer(value)` tái sử dụng validator TS: 8..128 byte UTF-8,
  Unicode scalar, không NUL/control, không trim/normalize. Trả buffer riêng;
  caller xóa khi dùng xong. Chuỗi JS gốc và bản sao của runtime không thể được
  bảo đảm xóa tuyệt đối.
- `hashPassword(buffer)` / `verifyPassword(buffer, encoded)` mượn buffer tới khi
  Promise kết thúc, dùng `node:crypto.scrypt` async và `timingSafeEqual`. Caller
  không sửa/xóa buffer trong thời gian đó. Primitive xóa salt/key tạm khi xong.
  Lỗi hash lưu/crypto reject Promise, không coi DB hash hỏng là password hợp lệ.
- Hash lưu là chuỗi JSON trong `users.password_hash`, với exact keys
  `algorithm/version/N/r/p/salt_bytes/key_bytes/maxmem/salt/key`. Chỉ profile v1
  N=65536,r=8,p=1, salt 16 byte, key 32 byte, maxmem 96 MiB được hỗ trợ; salt/key
  là hex thường. Reuse guard JSON để từ chối key trùng và schema helper để kiểm
  field; không đổi schema DB, không cho dữ liệu lưu tự tăng chi phí hash.
- `PasswordQueue.submit(connection, task, complete)` nhận task hash hoặc verify.
  Queue validate/copy password vào buffer riêng, không giữ chuỗi gốc. Khóa
  `connection` do caller dựng từ connection ID + generation (ví dụ `"12:3"`),
  không lấy từ body của user. Chỉ một job/khóa này, một running + 64 waiting FIFO.
  Nhận trả `{status:'accepted', ticket, deadline}`; từ chối trả `full`,
  `connection_busy`, `stopped`, không giữ password/không gọi callback. Input sai
  throw `ValidationError` hiện có.
- `cancel(ticket)` / `expire()` / `stop()` hoàn tất logic một lần. Deadline
  monotonic 60 giây từ admission gồm cả thời gian chờ; có timer tự gọi expire.
  `counts` chỉ đếm running/waiting thực, không chứa dữ liệu bí mật. Clock/runner
  thay thế trong constructor chỉ phục vụ test; runtime dùng mặc định.

## Luồng completion và điểm nối consumer

Queue gọi `complete` với `hashed/verified/expired/cancelled/failed`; callback
chỉ enqueue kết quả và metadata yêu cầu vào dispatcher. Callback không được
throw, gọi lại queue ngay trong callback hoặc tự cấp authority. Consumer nên
giữ target/request ID/ticket/deadline/auth_version, không capture body/password
nguyên bản trong closure. Queue không giữ DB hoặc gọi BP output.

Dispatcher kiểm lại deadline bằng cùng clock monotonic, ticket/generation,
user active/auth_version/authority trước áp dụng, kể cả khi completion đến
trước hạn nhưng chờ dispatcher tới sau hạn. Register kiểm lại username/UNIQUE
trong transaction rồi INSERT USER; login mới được thay binding/phiên. T12 sở
hữu các bước này, không phải kết quả nghiệm thu của module queue.

Job hủy/hết hạn đang chạy vẫn giữ buffer, slot và khóa connection tới callback
thật; scrypt không có cơ chế hủy trong API này. Không xóa buffer sớm khi crypto
còn mượn hoặc mở thêm hash sau timeout. Callback muộn chỉ dọn buffer và trả
slot, không phát completion lần hai. Job chờ hủy/hết hạn được gỡ và xóa buffer
ngay, không gọi primitive. `stop()` dừng admission/hủy nhưng chưa chứng minh
callback running đã về; consumer chờ `counts.running === 0` khi shutdown sạch.

Theo 03 §18.3, consumer phải kết thúc request đã nhận bằng đúng một BP response
khi kênh còn sống, kể cả target dead hoặc job hủy/hết hạn. Hủy/hết hạn trước áp
dụng dùng `INTERNAL_ERROR/effect NONE`, phiên thay/hết hạn dùng `SESSION_*` tương
ứng. Không phát response lỗi thứ hai khi callback thật tới. C match/drop rồi
trả BP reservation; **hash slot khác BP credit**. Queue không phát NET/BP hoặc
quyết định các mã lỗi wire. Full/busy được caller map theo admission hiện hành.

CLI admin offline dùng chung helper, caller xóa password buffer trong `finally`
và vẫn phải tuân theo khóa DB của launcher. Không đưa password vào argv/env/log.
Trong tiến trình server, mọi hash đi qua cùng queue; không gọi primitive trực
tiếp để vượt giới hạn một running.

## Kiểm tra

Từ repo root với Node 24.15.0:

```sh
npm run typecheck:business
npm run check:business
npm run test:auth --workspace @exam/business
npm run benchmark:auth --workspace @exam/business
```

Benchmark chạy một job thật trong process mới, chỉ in profile, thời gian,
RSS/peak RSS và runtime; không in hash hoặc password. Peak RSS là toàn Node
process (KiB), không phải workspace chính xác hay tổng RSS C+Node. Test auth và
benchmark một job đã PASS trên Linux Docker Node 24.15.0; xem
[bằng chứng và lệnh Docker](../../../../docs/planning/scrum-42-password-evidence.md#kiểm-chứng-linux-bằng-docker--08122026).
Đo lại trên máy triển khai khi kiểm LT-09. Queue chứa được 50 job không chứng
minh 50 login hoàn tất trong 60 giây hoặc save latency dưới tải.

## Auth/session — SCRUM-20

Nguồn: EXAM-T12, 02 §7/9.8, 03 §6/7.1/18.3. `serveBusiness` nối AuthService
vào dispatcher hiện có; không thay socket, wire, schema DB hoặc dependency.

- `AuthService.handle(pending)` validate register/login/resume/logout/state.get.
  Register chỉ tạo USER, ACK sau commit và không tự login. Hash/verify qua queue
  trên; callback chỉ postCompletion, dispatcher xét lại deadline/epoch/tài khoản.
  Register kiểm lại username/UNIQUE, admission và hạn job trước INSERT; không giữ
  transaction khi băm hoặc đọc dung lượng filesystem.
- `Sessions` giữ chỉ mục user/hash token trong RAM. Token 32 byte random chỉ
  xuất trong login NET, C giữ và lọc khỏi IPC; SQLite/log không giữ token rõ.
  Login mới thay phiên cũ; resume giữ token và chuyển binding. Disconnect bỏ
  binding đúng context, không xóa phiên hoặc reservation. Token mất ACK resume
  có thể dùng lại; kết nối đã revoke không được tự login/resume giành lại quyền.
- `resolveAuthority(pending)` trả `{ok:true,user}` đã lọc theo User DTO, hoặc
  `{ok:false,code}`; kiểm epoch chụp trong ticket, active/auth_version và hạn
  phiên. Consumer lấy `user.user_id/role`, kiểm thêm quyền tài nguyên trước
  đọc/ghi/tra receipt. Sau request nghiệp vụ thành công, gọi
  `sessions.renew(context)`; ping/auth thất bại không gia hạn.
- Idle TTL 24 giờ theo monotonic, pin ca RUNNING/PRACTICE OPEN tới deadline
  monotonic + 5 phút. Một timer phiên chung chỉ đánh thức dispatcher để xét
  expiry/thu hồi binding; WAITING không pin. Resource đang hoạt động phải có
  deadline trong registry; thiếu lịch là lỗi invariant, không giả cho thi vô hạn.
  Token hết hạn đã bị dọn hoặc không tồn tại trả SESSION_INVALID; nếu vừa xét
  thấy hết hạn tại resume thì trả SESSION_EXPIRED. Cả hai yêu cầu login lại.
- Binding control đi trước terminal ACK login/resume/logout (`APPLIED` cho
  thay đổi RAM). Logout revoke trước ACK, không leave/nộp/đổi deadline. Phiên
  bị thay/hết hạn bị thu hồi và yêu cầu C đóng; không bắt buộc phát event revoked.
- Rate auth theo IP 5/s burst 50 và username 5/phút. BUSY/RATE_LIMITED có backoff;
  admission đăng ký dùng policy C08 chung, lấy mẫu filesystem tối đa một lần/giây
  và kiểm số receipt hiện tại. Login/resume/logout/state không bị policy ca mới chặn.
- `state.get` dựng Activity từ user_activity, tra EXAM attempt chính user trong
  phòng; không sinh lại đề/reset giờ. Client C nối lại bằng `auth.resume`; UI đọc
  activity rồi đồng bộ phòng/bài. Handler domain tiếp tục kiểm quyền tài nguyên.

`npm run test:auth --workspace @exam/business` kiểm orchestration bằng SQLite thật,
clock/runner điều khiển cho race/deadline và một luồng scrypt thật.
`npm run test:business` kiểm thêm entry sản phẩm, TCP/BP và client C thật với DB
tạm, gồm token lọc khỏi IPC, resume, thay phiên, logout và restart. Không thay
nghiệm thu UI/LAN hoặc tải 50 thí sinh.
