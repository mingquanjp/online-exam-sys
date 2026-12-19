# Driver và đối soát ca thi TCP

Python **3.11+**, chỉ dùng thư viện chuẩn (`asyncio.Barrier` có từ 3.11).
Đây là công cụ kiểm thử NET đã cho phép ở 04 §6, không thay client C sản phẩm.
Mặc định mỗi bot mở một TCP, hello → login → state.get → ping. Mọi bot đã
login xong mới chạy behavior, cùng giữ stream tới khi nhóm hoàn tất.

## Chạy

Build server và business theo hướng dẫn setup. Tạo **DB test riêng** bằng
[lệnh seed S](../../db/seeds/README.md) khi server dừng, rồi chạy server test:

```sh
npm run build:business
npm run configure:native
npm run build:native
build/dev/bin/exam-server --config /absolute/test/server.json
```

Config server theo `config/README.md`; chọn DB/log/port riêng cho test.
Seed S tạo `seed_user_01`..`seed_user_50`, dùng mật khẩu USER nhập lúc seed.
Tạo file `/tmp/exam-accounts.json` chỉ chứa tên tài khoản:

```json
["seed_user_01", "seed_user_02", "seed_user_03", "seed_user_04", "seed_user_05"]
```

Từ terminal khác:

```sh
python3.11 tools/load/driver.py --host 127.0.0.1 --port 9000 \
  --accounts /tmp/exam-accounts.json --timeout 5 --seed 1 \
  --output test-results/load-small/report.json
```

Thay port bằng port test đã cấu hình. Nhập mật khẩu USER tại prompt; không
đặt mật khẩu trong argv/file tài khoản/Git. CLI không đọc `.env`.
Exit 0 = probe PASS; 1 = run FAIL (có report); 2 = input/output không hợp lệ.
Không coi process exit 0 là nghiệm thu ca thi hoặc tải 50 người.

## Thi với 5 bot — SCRUM-32

Trên DB test seed S, thêm `--exam` vào lệnh trên. Chế độ này yêu cầu đúng
năm tài khoản USER khác nhau, chưa tham gia hoạt động nào. Bot đầu tiên tạo
phòng, bốn bot còn lại tham gia. Chủ phòng bắt đầu sau khi cả nhóm đã vào.

Mỗi bot lấy đề riêng theo trang, lưu 30 lựa chọn theo seed của driver, đổi
câu đầu một lần và đọc lại trạng thái để so với ACK mới nhất. Mỗi bot chờ
60 ms trước từng lượt lưu và replay để giữ nhịp dưới quota 20 lệnh/giây.
Bot chủ gửi lại
yêu cầu đổi câu đầu với cùng operation ID và body để kiểm replay thật. Cả năm
bot nộp bài trước khi chủ đóng phòng. Khi mạng lỗi, báo ERROR hoặc UNKNOWN
theo trace và dừng ca; chế độ này chỉ kiểm replay có chủ đích, chưa tự nối lại
sau mất ACK.

Report vẫn có `summary`, `by_type` và `trace`. Mỗi bot thành công có
`exam` với room ID, attempt ID, user ID, 30 `latest_save_acks` và `submit_ack`.
Sau khi phòng kết thúc, mỗi bot đọc `result.get` để ghi điểm công bố.
Report ghi SHA-256 của đề bot đã đọc, không ghi nội dung đề.
ACK lưu chỉ xuất request ID, operation ID, vị trí, lựa chọn đã lưu
(`selected_option`), revision và thời điểm lưu, phục vụ đối soát DB test.
Report không chứa đáp án đúng, token hay mật khẩu.
`full_exam` ghi kết quả của ca năm bot này. DB oracle và nghiệm thu tải/LAN
vẫn thực hiện riêng.

## Đối soát SQLite — SCRUM-52

Sau một lần chạy `--exam` thành công, dừng server và dùng SQLite **test**
cùng report của chính lần chạy đó:

```sh
python3.11 tools/load/verify_exam.py --db /absolute/test/exam.sqlite3 \
  --trace test-results/load-small/report.json > test-results/load-small/verification.json
```

Verifier mở SQLite chỉ đọc. Nó kiểm tra đúng người, đúng bài, số lượng và
nội dung snapshot, ACK lưu cuối từng câu và ACK nộp với receipt đã commit.
Nếu DB có revision mới hơn ACK, revision đó phải có receipt khớp cùng bài
và người dùng. Verifier tự đếm đáp án đúng từ snapshot và câu trả lời đã lưu,
rồi so với điểm trong DB và điểm bot đọc qua TCP. Báo cáo chỉ chứa mã lỗi,
ID, vị trí, số lượng và điểm. Exit 0 = PASS, 1 = có sai lệch, 2 = lỗi đọc
hoặc input sai. Giữ file SQLite test riêng vì nó chứa đáp án đúng.

## Profile nhóm — SCRUM-59

Thay `--exam` bằng `--profile /tmp/exam-profile.json`. Ví dụ hai phòng
chạy song song với cùng danh sách năm tài khoản ở trên:

```json
{
  "groups": [
    {"kind":"EXAM","bots":2,"config":{"topic_id":"1","easy_count":3,"medium_count":0,"hard_count":0,"duration_seconds":120}},
    {"kind":"EXAM","bots":3,"config":{"topic_id":null,"easy_count":2,"medium_count":2,"hard_count":2,"duration_seconds":120}}
  ]
}
```

Driver cấp tài khoản theo thứ tự nhóm. Tổng số bot phải bằng số tài khoản,
từ 1 đến 50. Tài khoản đầu mỗi nhóm EXAM làm chủ và cùng thi. Nhóm PRACTICE
dùng cùng cấu hình, gọi `practice.start` riêng theo giao thức của T30.
Report có `run_id` và `group_id`. Dùng report cùng DB của lượt chạy với
`verify_exam.py` như trên để nhận kết quả đối soát theo nhóm.

Fixture đối soát có 50, 49 và 30/10/10 bài. Ca tích hợp nhỏ dùng launcher C,
TCP thật và hai phòng song song. Ca luyện tập qua TCP chờ backend T30 và
chạy ở T38/T39. Seed M dùng DB riêng cho cấu hình 100 câu và văn bản sát trần.

## Interface cho EXAM-T24/T32

Import `run`, truyền coroutine `behavior(bot, context)`. Runner lo hello/login
và cleanup, behavior gọi `await bot.request(type, body, operation_id=None,
logical_id=None)`; nhận response đầy đủ **chỉ trong RAM**. Một bot chỉ gửi một
request đang chờ tại một thời điểm; không gọi request song song trên cùng bot.

Context có `run_id`, `seed`, `random` (Random riêng từng bot, tái lập từ seed + bot ID),
`barrier` (`await context['barrier'].wait()`, chỉ gồm bot auth thành công).
Có thể dùng `asyncio.sleep` với deadline monotonic cho lịch tiếp theo. Behavior
mặc định giới hạn `4 * timeout` giây. T32 có thể truyền `behavior_timeout`
và `groups` kèm coroutine `workload(bot, context, attempt, positions, save)`
cho `run`. Sau khi bot nhận đủ đề, coroutine nhận `group_id` trong context,
gọi `await save(position)` để dùng lại revision, hoặc `bot.request` cho read/ping.
Mỗi lần `save` trả ACK, body và operation ID. Coroutine trả về sau khi các lượt
gửi hoàn tất để behavior đọc lại, nộp và lấy kết quả. T32 sở hữu lịch gửi, nhãn
đo và heartbeat cho ca dài.
Barrier bị thiếu peer được timeout behavior giải phóng, không treo runner.

Request ghi request ID mới mỗi lần gửi. Nếu behavior chủ động retry một thao
tác đã bị server từ chối, truyền cùng `logical_id`, operation ID và body; runner
không tự retry hoặc tự replay lệnh ghi. Sau timeout/EOF/sai correlation, stream
bị đóng: không gửi retry lên stream có thể còn response cũ. Reconnect/recovery
nghiệp vụ tiếp tục ở consumer, không được coi UNKNOWN là thành công.

Trace chỉ ghi bot ID số, type, logical/request/operation ID, attempt, sent,
start/end monotonic, RTT, status và mã lỗi. Không ghi tên tài khoản, password,
resume token, body/đáp án/key hay raw exception. Behavior tiếp theo cần bổ sung
ACK/revision an toàn cho oracle theo T24/T61; không dump toàn response.

## Report và kiểm chứng

- `bots`: trạng thái kết nối/hello, auth và behavior từng bot.
- `summary`: logical operations, network attempts/retries, outcomes và lỗi.
- `by_type`: thống kê từng loại lệnh, tránh gộp login/ping thành save latency.
- `trace`: metadata từng lần gửi. Logical latency từ lần bắt đầu đầu tiên đến
  ACK cuối, gồm retry; RTT từng attempt riêng. Percentile nearest rank trên
  ACK thành công, không có mẫu thì `null`; lỗi không biến thành latency 0.
- PASS chỉ khi mọi bot hoàn thành và mỗi logical operation cuối cùng ACK.
  Connection/auth/protocol failure luôn FAIL; timeout/EOF sau gửi là UNKNOWN.
- Probe đăng nhập để `full_exam` là NOT_RUN. Cả hai chế độ để AC-15/16 và DB
  oracle là NOT_RUN. AC-18 chỉ kiểm trace của driver ở phạm vi này.

Ví dụ cấu trúc summary cho 5 bot thành công (minh họa số đếm, không là benchmark):

```json
{"status":"PASS","summary":{"logical_operations":20,"network_attempts":20,
"retries":0,"outcomes":{"ACK":20},"errors":{}}}
```

Chạy regression và tích hợp thật trên DB tạm:

```sh
npm run build:business
python3.11 -m unittest discover -s tools/load -p 'test_*.py' -v
```

Test tái sử dụng CLI `--seed S`, launcher thật và waiter test hiện có; không
chèn user trực tiếp SQLite. Ca 5 bot kiểm cả đăng nhập và thi, phân trang, revision,
replay, nộp bài và report. Fixture TCP kiểm split frame/event/correlation,
connection/auth failure, timeout/EOF, đếm logical/retry và không lộ secret.
Run thực cần ghi commit/build, config test, Python/Node/SQLite, máy/topology
cùng report. Kết quả loopback 5 bot không thay LAN hai máy, oracle hay 50
thí sinh; các profile/lịch 9000 save và phép đo tài nguyên đầy đủ thuộc T24/T32/T61.
Các probe echo cũ ở tools/ giữ nguyên, không dùng làm nghiệm thu sản phẩm.
