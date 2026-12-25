# Client C — SCRUM-19 / SCRUM-53

`exam-client --config <client.json>` nạp V03 và chạy một vòng `poll` cho stdin,
stdout và TCP. stdout chỉ có framed IPC; diagnostic cố định, không payload bí mật,
đi stderr. Executable phát JSONL metadata cho request NET đã enqueue, response
nhận được và lifecycle kết nối/phiên; ID là ID NET để đối chiếu log server.
Stderr đặt nonblocking; mỗi dòng tối đa 512 byte, pipe đầy/lỗi thì bỏ diagnostic.
Electron chỉ relay dòng ClientC đã kiểm schema vào terminal, không đưa lên UI.
Xem [hướng dẫn demo log](../../docs/development/setup.md#41-xem-log-khi-demo).
`--version` vẫn hoạt động. Không chạy bằng cách gõ JSON thuần ở terminal.

Parent nhận `local.ready` đầu tiên rồi gửi `local.connect {host,port}`. Host/port
phải khớp endpoint trong config của child; đổi server cần dừng và tạo child mới.
TCP writable phải qua `SO_ERROR`, tiếp đó hello đúng schema/caps mới trả
`connected:true`. IPv4 trực tiếp, không DNS, shell hoặc endpoint/token qua argv/env.

## Luồng và ownership

- `main.c` nạp config, init libsodium/SIGPIPE, xử lý signal bằng cờ và gọi loop.
- `client_create` borrow hai fd pipe (đặt nonblocking), sở hữu socket/RX/TX/user/token.
  Caller đóng hai fd borrowed sau `client_free`. Các API chỉ chạy trên một luồng.
- `client_step` xét timer → poll → xét timer lần nữa → đọc IPC/NET → drain TCP/IPC.
  Mỗi kênh có RX và FIFO TX riêng; budget 64 KiB/16 frame mỗi lượt. Input dư giữ
  timestamp lần read, không cấp lại hạn frame dở khi nhường lượt.
- `read_stream` → `handle_received_frame` ghép và kiểm frame trước dispatch.
  `handle_ipc_message` xử lý local; `handle_business_command` giữ slot, cấp ID
  NET mới và enqueue. `handle_net_response` ghép ID/type/op trước khi chuyển về ID IPC. Response trễ không có
  slot bị bỏ; mỗi IPC đã tiếp nhận có tối đa một response cuối.
- `rx_feed` sở hữu frame dở; output RX thuộc loop, được free sau parse/dispatch.
  Tree cJSON thuộc lời gọi xử lý frame; `tx_encode` copy bytes, `tx_enqueue` chỉ
  nhận ownership khi thành công. `release_pending` dọn slot và bản W dùng retry.

## Giới hạn và độ chắc chắn

8 request nghiệp vụ NET đang bay, auth chỉ một; pending payload tổng 128 KiB.
TCP TX 64 frame/128 KiB (8 KiB dự phòng control), IPC TX 32 frame/256 KiB dùng
chung, không có reserve riêng. Ping có slot riêng, không dùng slot nghiệp vụ. Không queue
nghiệp vụ để tự chạy khi mạng trở lại.

Request thường 5s, login/register 65s từ nhận IPC; retry không reset budget.
Chỉ W nhận BUSY/RATE_LIMITED+NONE được retry tối đa hai lần, cùng op/body và ID NET
mới, có jitter và còn budget. Không giữ password để retry auth. Token chỉ C RAM;
login IPC chỉ có `{user}`, status/event không token hoặc TTL nội bộ.

`wire_start` là vị trí byte đầu frame trong FIFO NET, `net_written` là số byte
`tx_drain` thực sự ghi. Chưa vượt `wire_start` chứng minh chưa gửi → NONE; đã gửi
nhưng mất kết quả → UNKNOWN. Trong khoảng chờ retry sau BUSY+NONE, lần cũ đã được
xác nhận không áp dụng nên chưa gửi lần mới vẫn NONE. Timeout đóng TCP và dọn
queue/pending, tránh frame queued chạy sau khi đã trả lỗi; có thể làm các request
khác cùng kết nối phải đồng bộ lại. Không hủy transaction server hoặc tự replay W.

Ping mỗi 10s, chỉ một ping đang chờ; peer idle 35s, frame dở 10s, TX không tiến
triển 15s. Main ngừng đọc làm queue đầy hoặc timeout → bridge lỗi có giới hạn.
`local.shutdown`, EOF sạch và SIGINT/TERM dừng local, flush IPC tối đa 2s; không tự
logout/leave/submit. EOF dở/JSON lỗi là lỗi bridge. ID IPC trùng đang bay nhận một
INVALID_ARGUMENT rồi đóng; effect của request đầu vẫn giữ UNKNOWN nếu đã gửi.

Logout chặn lệnh mới ngay, xác nhận server chỉ khi nhận `logged_out:true`; offline/
timeout trả lỗi tương ứng rồi xóa token, đóng TCP và báo LOGOUT. `session.revoked`
hoặc lỗi phiên terminal xóa token, yêu cầu login; server instance đổi sau hello
cũng yêu cầu xác thực/sync lại.

## Reconnect/resume — SCRUM-53

Sau lỗi TCP hoặc timeout, client trả kết quả cuối cho các IPC đang bay, dọn RX/TX
của stream cũ rồi tự nối lại đúng endpoint. Không tích lũy lệnh offline hoặc tự
replay mutation đã trả UNKNOWN. Token được giữ trong RAM C để phục hồi phiên.

`RECONNECTING` là lúc chờ timer; mỗi lần thử vẫn đi qua CONNECTING → HANDSHAKING.
Khoảng chờ cơ sở 500/1000/2000/4000/8000/10000 ms, sau đó giữ 10000 ms, jitter
±20% bằng libsodium. Một đợt tối đa 120000 ms, gồm cả connect/hello/resume; lỗi
lặp không gia hạn. Vòng poll vẫn xử lý IPC. Hết budget về DISCONNECTED, người
dùng có thể gọi local.connect lại; lệnh này không được tạo socket song song khi
một đợt reconnect đang chạy.

Hello cùng instance và còn token thì C gửi auth.resume nội bộ, đợi tối đa
request_timeout_ms (mặc định 5000 ms), auth ở PENDING. Resume thành công nhận
`{user,idle_ttl_ms}`, giữ nguyên token và phát local.auth_changed reason RESUME;
không phát lại response của local.connect cũ. Mất ACK có thể dùng lại token trên
TCP mới. RATE_LIMITED/BUSY tôn trọng retry_after_ms và budget còn lại.

Instance đổi: xóa token, báo SERVER_CHANGED/REAUTH_REQUIRED, không gửi token cũ.
SESSION_INVALID/EXPIRED/REPLACED hoặc session.revoked dừng resume, dọn token và
yêu cầu login. Logout intent, shutdown, EOF stdin sạch cũng dừng tự nối. Lỗi
mạng chỉ dọn stream; không xác nhận server đã revoke, rollback hay nộp bài.
Mỗi lần mở socket tăng generation; readiness cũ chỉ dùng khi cả fd/generation
còn khớp. Generation/binding epoch phía server tiếp tục dùng code auth/BP đã có.

Consumer đọc local.status để lấy snapshot user/instance mới nhất, rồi state.get
và room.get/attempt.get để đồng bộ. local.connection_changed chỉ chứa transport
và reason; CONNECTED chỉ xác nhận transport, chưa xác nhận resume hoặc sync bài.
Electron main quản lý pending/reload/logout trong `client-bridge.ts`; renderer
`rooms.tsx` đồng bộ phòng và `exam.tsx` đồng bộ bài/receipt. Xem
[luồng desktop](../../apps/desktop/src/main/README.md#pending-và-context).

## Kiểm tra và bàn giao

```sh
npm run configure:native
npm run build:native
npm run check:native
npm run test:client
npm run test:validation --workspace @exam/business
npm run test:validation --workspace @exam/desktop
```

`transport.client` dùng pipe/TCP thật và clock fixture cho các mốc 5/10/35/65s;
bao gồm ghép hello/ping với reactor sản phẩm. CLI tests dùng binary/process thật,
config tạm và peer test; peer auth không thay Node handler/DB thật.

Regression cap IPC làm đầy pipe kernel để main chưa đọc kịp: bốn frame tổng
260.808 byte vẫn được giữ và gửi đủ khi main đọc tiếp; năm frame tổng 326.010 byte
vượt 256 KiB làm bridge dừng lỗi. Test `slow_main` giữ kiểm giới hạn số frame.

Electron spawn/preload/pending registry đã nối ở
[SCRUM-41/T50](../../apps/desktop/src/main/README.md); reconnect/backoff/resume C
thuộc SCRUM-53/T27; `test:recovery-ui` kiểm recovery/logout qua desktop. Chưa nghiệm thu toàn
AC-24/25, LAN hai máy hoặc tải 50 thí sinh.

Regression `transport.client` dùng pipe/TCP thật và clock fixture để kiểm backoff,
budget, timeout/mất ACK resume, lỗi phiên, instance, logout và frame dở. Ca tích hợp
sau dùng client/server C, Node và SQLite thật trên DB tạm; relay TCP chỉ ngắt luồng,
không giả response nghiệp vụ:

```sh
npm run build:business
python3 tests/business_test.py --binary build/dev/bin/exam-server -v BusinessTests.test_real_c_client_reconnect_preserves_exam_and_fences_sessions
```

Ca này đối chiếu activity/attempt/items/đáp án/deadline sau reconnect; kiểm login
thay phiên, presence của binding mới, restart sau khi phòng đã kết thúc (giữ K07)
và logout không tự nối lại. Kiểm binding/generation cũ và auth callback dùng thêm
`npm run test:auth --workspace @exam/business`. Không thay nghiệm thu recovery UI/LAN.
Bằng chứng và giới hạn ở [SCRUM-19](../../docs/planning/scrum-19-client-evidence.md).
