# Driver và kiểm tải NET

Python **3.11+**, chỉ dùng thư viện chuẩn (`asyncio.Barrier` có từ 3.11).
Đây là công cụ kiểm thử NET đã cho phép ở 04 §6, không thay client C sản phẩm.
Mặc định mỗi bot mở một TCP, hello → login → state.get → ping. Mọi bot đã
login xong mới chạy behavior, cùng giữ stream tới khi nhóm hoàn tất.

## Chạy

Build server và business theo hướng dẫn setup. Dùng **DB test riêng**, seed
S bằng CLI hiện có khi server dừng (không seed lên DB đang sử dụng):

```sh
npm run build:business
npm run configure:native
npm run build:native
build/dev/bin/exam-server --seed S --config /absolute/test/server.json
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
Verifier đối chiếu `payload_fingerprint` của `answer.save` và `attempt.submit`
với JSON canonical dựng lại từ receipt theo giao thức.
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

Context có `seed`, `random` (Random riêng từng bot, tái lập từ seed + bot ID),
`barrier` (`await context['barrier'].wait()`, chỉ gồm bot auth thành công).
Probe S1 giữ giới hạn `4 * timeout` giây. Scheduler steady/burst SCRUM-58 và
cửa sổ dài được mô tả bên dưới; behavior S2 dùng scheduler chung thay sleep sau ACK.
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
thí sinh. Lịch/metrics S2 ở phần dưới; behavior/oracle tổng quát và các lượt
nghiệm thu được ghép trong những ticket consumer.
Các probe echo cũ ở tools/ giữ nguyên, không dùng làm nghiệm thu sản phẩm.

## Scheduler và số đo Sprint 2 — SCRUM-58

Dùng tiếp runner và `Bot.request()` ở trên. Python vẫn là công cụ kiểm NET;
TCP của ứng dụng vẫn do C sở hữu. Không cần cài package Python.

### Profile và lịch

| `--profile` | Nhóm khỏe | Steady saves dự kiến |
| --- | --- | --- |
| `steady50` | 50 thi cùng phòng | 9000 |
| `steady49` | 49 người khỏe | 8820 |
| `mixed` | 30 phòng A / 10 phòng B / 10 luyện tập | 5400 / 1800 / 1800 |
| `login-burst` | 50 tài khoản đăng nhập | Không phải ca save |

Xem lịch trước khi tác động server:

```sh
python3.11 tools/load/driver.py --profile mixed --seed 42 --dataset S \
  --plan-only --output test-results/load-plan.json
```

Phase sinh một lần từ seed; save tại `T0 + 5*k + phase`, k=0..179. Setup/sync
xong mới mở barrier T0; mỗi bài phải còn ít nhất 905 giây tại T0. Read RoomView
mỗi 5 giây, ping mỗi 10 giây có phase riêng. Một request/bot đang chờ; slot
bị pending hoặc đã qua cửa sổ 5 giây được ghi MISSED, không gửi bù. Lag thực
được ghi kể cả slot vẫn gửi được. Lỗi callback dừng các slot tiếp theo của bot,
không đoán revision sau UNKNOWN. Drain 5 giây chỉ chờ kết quả đã gửi.

Behavior thi S1 được tái sử dụng cho ca một phòng `steady50`/`steady49`; đổi lại
các câu đã trả lời để chạy đủ cửa sổ. Dùng DB test seed S đã chuẩn bị, tài khoản
USER khác nhau và cùng run ID với server:

```sh
python3.11 tools/load/driver.py --host SERVER_IP --port 5550 \
  --accounts /absolute/test/accounts.json --profile steady50 --seed 42 \
  --dataset S --run-id RUN_ID_32_HEX --manifest /absolute/test/environment.json \
  --output test-results/RUN_ID/driver.json
```

Thay `SERVER_IP`, port và `RUN_ID_32_HEX` bằng giá trị test. Mật khẩu nhập tại
prompt, không đưa vào argv/manifest. `--dataset M` ghi đúng nhãn dataset; operator
chạy seed M bằng [launcher offline](../../db/seeds/README.md). Behavior một phòng
dùng S: 30 câu 10/10/10, 1200 giây; M: 100 câu 34/33/33, 7200 giây. Không sửa
deadline trong ca để lượt đo đạt. Report ghi config thực, byte payload các trang
đề, byte frame request/event và payload response (cộng 4 byte header khi đối
chiếu frame). Các số này chưa gồm TCP/IP headers.

`--burst-save` thêm 20 đợt, cách nhau 40 s từ sau giây 20, không thay 180 slot/bot.
Phase được chọn trước run từ khoảng trống lớn nhất trong lịch save/read/ping
10 s đã sinh theo seed, tránh cố ý đè hai request lên cùng bot. Offsets và khoảng
cách tới slot gần nhất được giữ trong plan; không dời burst sau khi thấy latency.
Đo skew từ lần gửi thật đầu tiên của mỗi bot, completion đến ACK cuối; cùng
ràng buộc pending/revision. Pending làm lỡ steady hoặc burst vẫn FAIL. Với S,
steady p95≤250ms/p99≤1s, mỗi burst skew≤100ms và completion≤2s; M báo số đo,
không áp SLA S. `login-burst` mở hello trước barrier rồi mới phát 50 login;
timeout login là 60 giây, không tăng số hash chạy đồng thời trên server.

`mixed` CLI hiện trả BLOCKED trước kết nối, chờ hành vi `practice.start` từ T30.
`steady49` mới chạy nhóm khỏe; peer lỗi và việc ghép 49+1 do
consumer cung cấp. Các nhãn này không tự chứng minh LT-06/07 đã chạy.

### Interface bàn giao SCRUM-59

`run(..., behavior=..., schedule=schedule, run_id=...)` vẫn cấp context random/
barrier cũ, thêm `run_id`, `schedule` và tuple `bots`. Behavior chuẩn bị bài,
snapshot/revision, bảo đảm không còn request pending rồi gọi:

```python
await context['schedule'].run_bot(bot, save_slot, refresh_view,
                                 remaining_ms=remaining_ms)
```

`save_slot(index)` giữ operation ID/revision, kiểm ACK và cập nhật latest ACK;
`refresh_view()` gọi API đọc phù hợp nhóm. Cả hai dùng `bot.request()`, không
mở TCP thứ hai. Khi truyền `groups` và `schedule` cùng lúc, nhóm dùng cùng lịch và
barrier T0. Có thể thay lịch bằng `workload(bot, context, attempt, positions, save)`
cho ca nhỏ. Callback `save(position)` trả ACK, body và operation ID.
`remaining_ms` trừ thời gian từ lúc gửi request đọc trạng thái
đến lúc gọi lịch, để không tính dư thời gian do RTT/setup. Scheduler giữ T0,
lịch và nhãn trace; behavior giữ dữ liệu nghiệp vụ và đối soát.

Burst submit dùng **ca bài OPEN riêng**, sau khi mọi save đã ACK: host behavior
có thể gọi `await schedule.burst(context['bots'], submit_bot, 'burst-submit')`
khi các bot khác đang đợi barrier, không có request khác. Auth/reconnect xen
tải dùng cùng helper với nhãn `auth`/`reconnect` và nhóm được chốt trước run;
consumer cung cấp thao tác, không được làm mất slot steady mà vẫn báo đạt.
Expected rejection được khai báo trước trong plan theo
`expected_rejections[group][request_type] = [code]`; chỉ effect NONE đúng code
mới được nhận EXPECTED_REJECTION. UNKNOWN không được nhận là lỗi dự kiến hoặc
ACK thành công. Mặc định không có rejection dự kiến.

`Schedule(..., duration=..., interval=...)` chỉ dành regression ngắn; report ghi
`preview: true`, không áp latency gate hoặc nghiệm thu steady 900 giây. CLI tải
chuẩn không có cờ giảm thời lượng. Giới hạn behavior `4*timeout` của probe được
thay bằng thời lượng lịch + setup/drain hữu hạn khi dùng schedule.

### Trace server và tài nguyên Linux

Bật trace đo **chỉ trên server test** trước khi chạy launcher:

```sh
EXAM_LOAD_RUN_ID=RUN_ID_32_HEX build/dev/bin/exam-server --config /absolute/test/server.json
```

Không đổi wire hay bảng V03. Run ID phải đúng 32 hex thường; thiếu/sai thì tắt đo.
Node kế thừa biến từ launcher. Metadata đi qua logger JSONL/rotation/cap sẵn có:
`net_frame` (NET đã validate), `bp_enqueue`, `bp_sent` (byte cuối vào pipe),
`node_dispatch`, `commit_done` (COMMIT trả thành công), `node_response`,
`bp_response` (C route response hợp lệ), `tcp_enqueue`. ID/generation nối request;
không ghi body/password/token/key. Monotonic microseconds **chỉ trừ trong cùng
source/process**, không coi C và Node hoặc máy generator dùng cùng gốc clock.

Counter peak cập nhật lúc enqueue: BP TX C, TCP TX lớn nhất một peer, Node input/
output và auth waiting/running. Đây là buffer thực, không cộng response reservation
vào TX lần nữa. Peak tính từ startup test, gồm setup; TCP peak không phải tổng
mọi socket hoặc RSS. Node ghi event-loop lag và C/Node ghi dropped-log mỗi giây.
Trace bật có overhead; giữ cùng cách đo giữa các lượt. Nếu drop/rotation làm
thiếu correlation, report ghi BLOCKED phần server metrics; không bịa mốc còn thiếu.

Lấy mẫu tại **máy server Linux**, cùng user sở hữu C và Node; chọn đúng NIC và
block device chứa DB test (không tự chọn interface/device đầu tiên):

```sh
python3.11 tools/load/resources.py --server-pid C_PID --business-pid NODE_PID \
  --interface eth0 --disk-device nvme0n1 --database /absolute/test/exam.sqlite3 \
  --seconds 1100 --run-id RUN_ID_32_HEX --output /absolute/test/resources.json
```

PID lấy từ hai process test do operator khởi chạy. Tool chỉ đọc `/proc`, kích
thước DB/WAL và dung lượng trống, mỗi giây một mẫu; không đọc cmdline/environ
hoặc gửi tín hiệu. CPU tính theo một logical CPU, có thể >100%; RSS ghi riêng
C/Node và tổng cùng mẫu. NIC/block I/O là **toàn host/interface/device**, process
I/O có counter riêng; không gọi toàn lưu lượng NIC là payload ứng dụng. PID bị
thay, không đủ quyền hoặc lỡ mẫu được báo FAIL. macOS không giả số Linux bằng 0;
chạy sampler trên server Linux, chép file về sau lượt thử.

Workload FAIL vẫn giữ sampler chạy đến hết cửa sổ đã định, rồi mới dừng C/Node
và ghép report. Nếu cần dừng sớm trong runner Python, hủy task `collect` rồi
`await` task đó trong `finally` trước khi dừng server; sampler lưu các mẫu đã
hoàn tất với `status: FAIL`, `error: CANCELLED` rồi truyền tiếp cancellation.
Lỗi đọc process cũng giữ mẫu đã thu và báo FAIL. Không ghi đè file này bằng
report rỗng. Với CLI, chờ sampler kết thúc; nếu phải ngắt sớm dùng Ctrl+C/SIGINT,
không dùng SIGKILL. Không bảo đảm ghi file khi process bị kill cưỡng bức hoặc
filesystem không ghi được. Resources PASS chỉ xác nhận việc đo tài nguyên;
không đổi kết quả workload FAIL thành PASS hoặc coi mẫu dở là đủ cả run.

Manifest `environment.json` chỉ chứa bảy trường công khai dưới đây; điền giá trị
thực (ví dụ minh họa không là bằng chứng). `config_artifact` dẫn tới config test
đã lưu cùng run, hash SHA-256 của chính file đó; không dùng `.env`/credential:

```json
{
  "server_commit": "0000000000000000000000000000000000000000",
  "node_version": "24.15.0",
  "sqlite_version": "3.51.3",
  "server_machine": "Ubuntu; arm64; CPU model/core count; RAM size",
  "topology": "LAN",
  "server_config_sha256": "0000000000000000000000000000000000000000000000000000000000000000",
  "config_artifact": "server-test.json"
}
```

Sau khi thu đủ file, ghép tại máy giữ report (output khác input):

```sh
python3.11 tools/load/report.py --report test-results/RUN_ID/driver.json \
  --logs /absolute/test/copied-log-directory --resources /absolute/test/resources.json \
  --output test-results/RUN_ID/combined.json
```

Chỉ ghép đúng run ID. Report giữ raw metadata, số lượng correlation/commit, các
khoảng xử lý cùng clock, peak và resource samples. Thiếu manifest ghi
NOT_RECORDED; máy không có Git ghi commit generator là null và vẫn giữ report;
thiếu resources ghi NOT_RUN; mất trace ghi BLOCKED. Driver status
là kết quả harness, **không là PASS toàn LT**: oracle dữ liệu, LAN, tài nguyên và
các run đầy đủ còn được kiểm ở SCRUM-59/62/64/72/73 và ticket đối soát tương ứng.
Exit của tool ghép chỉ nói bằng chứng ghép có đủ theo kiểm tra của tool, không
thay kết luận nghiệp vụ. Lưu config/build/version, raw report và oracle cùng run ID.

Regression gồm lịch 50/49/mixed, callback chậm, burst, correlation, percentile,
proc fixture, logger và ca server/SQLite thật ngắn; ca ngắn không thay 900 giây:

```sh
npm run build:business
npm run build:native
python3.11 -m unittest discover -s tools/load -p 'test_*.py' -v
node --test apps/business/tests/load-metrics.test.mjs apps/business/tests/log.test.mjs
```

## Chuẩn bị ca steady/login Linux–LAN — SCRUM-62

Phần này dùng lại driver/scheduler, sampler và report SCRUM-58, đã ghép
behavior nhóm, seed và verifier SCRUM-59 từ main. `run` nhận `groups`,
`schedule` và `auth_accounts`: một runner giữ cả nhóm thi và lịch login
riêng. Ca ngắn qua server thật chỉ kiểm tích hợp, chưa là nghiệm thu tải/LAN.

[Lượt kiểm local ngày 19/12/2026](../../docs/verification/scrum-62-local-load-2026-12-19/README.md)
đã chạy đủ 900 giây với 5/20/50 bot và 50 bot có login xen tải; ba đợt 50 login
riêng đều hoàn tất. Sau sửa mutex queue log RAM, bảy lượt chạy lại đạt tải,
DB và trace; C/Node cùng ghi nhận 0 log drop. LAN/hai Electron chưa chạy, nên
SCRUM-62 vẫn chưa đủ nghiệm thu. Bảng trước/sau và giới hạn ở tài liệu trên.

### Trình tự và tài khoản

1. Dùng server Linux test và máy tạo tải riêng trên LAN; ghi CPU/RAM/OS,
   commit của hai máy, Node/SQLite, cấu hình, seed và NIC/block device thật.
   Build C/Node cùng revision; bật `EXAM_LOAD_RUN_ID` trên server test.
2. Chạy LT-01 bằng **hai Electron**, tài khoản riêng: create/join/start,
   lấy đề, lưu, nộp và xem kết quả. Hai máy đăng nhập thành công chưa đủ LT-01.
   Kết thúc phòng/giải phóng activity trước lượt bot; không mở UI bằng user bot.
3. Seed DB test mới theo hướng dẫn seed, không reset DB đang chạy. Seed S
   hiện có 50 USER; LT-10 cần **thêm 10 USER thử riêng** được đăng ký trước
   cửa sổ đo qua API hiện có, cùng mật khẩu USER test để dùng prompt của driver.
   Không dùng ADMIN làm nhóm auth, không chia 50 USER thành 40 thi + 10 auth.
   Giữ cách seed/đăng ký hiện có; không sửa DB trực tiếp để thêm USER.
4. Chạy tăng tải 5 → 20 → 50, mỗi lượt kết thúc sạch trước lượt sau. Chờ ít
   nhất 60 giây từ lần auth cuối trước lượt kế tiếp để rate limit không lẫn ca.
   Không tăng timeout/cap ngoài đặc tả, giảm scrypt hoặc thay thời lượng bài
   để làm số đo đạt.

`--bots 5`, `--bots 20`, `--bots 50` dùng với `--profile steady50`.
File `--accounts` phải đúng số USER đã chọn; mỗi USER một TCP. Các lượt 5/20
giữ lịch 900 s, lần lượt 900/3600 saves; report `preview: true`, chưa áp gate
nghiệm thu 50 người. Không truyền `--bots` vẫn giữ 50 người/9000 saves.
Timeout login là 60 s cả lúc setup, rồi trả về timeout lệnh thường (mặc định 5 s).
Setup/login/lấy đề nằm ngoài steady; barrier yêu cầu bài còn ít nhất 905 s
tại T0, không đủ thì run lỗi, không gia hạn deadline.

### Lệnh chạy và dữ liệu cần giữ

Tạo file account JSON chỉ chứa username test; chuẩn bị manifest theo mẫu ở trên.
Các biến dưới là địa chỉ/đường dẫn công khai do người chạy điền; mật khẩu vẫn
nhập prompt, không đưa vào argv, report hoặc Git.

```sh
# Xem trước workload; không kết nối server hoặc đọc danh sách tài khoản.
python3.11 tools/load/driver.py --profile steady50 --bots 50 --seed 42 \
  --auth-accounts /absolute/test/auth-only-10.json --plan-only \
  --output test-results/load-plan.json

# LT-02: lượt steady độc lập. Đổi 50 thành 5/20 và file accounts khi tăng tải.
python3.11 tools/load/driver.py --host "$SERVER_IP" --port 5550 \
  --profile steady50 --bots 50 --dataset S --seed 42 --run-id "$RUN_ID" \
  --accounts "$EXAM_ACCOUNTS" --manifest "$MANIFEST" \
  --output "test-results/$RUN_ID/driver.json"

# LT-09: lượt 50 login riêng, không tạo phòng; dùng run ID mới.
python3.11 tools/load/driver.py --host "$SERVER_IP" --port 5550 \
  --profile login-burst --seed 42 --run-id "$RUN_ID" \
  --accounts "$EXAM_ACCOUNTS" --manifest "$MANIFEST" \
  --output "test-results/$RUN_ID/driver.json"

# LT-10: một lượt steady khác, thêm login xen tải từ 10 USER riêng.
python3.11 tools/load/driver.py --host "$SERVER_IP" --port 5550 \
  --profile steady50 --bots 50 --dataset S --seed 42 --run-id "$RUN_ID" \
  --accounts "$EXAM_ACCOUNTS" --auth-accounts "$AUTH_ACCOUNTS" \
  --manifest "$MANIFEST" --output "test-results/$RUN_ID/driver.json"
```

LT-10 có **87 login**: giây 30, 40, …, 890 tính từ T0. Luân phiên 10 USER;
cùng username cách 100 s, phù hợp rate 5/phút/username, IP 5/s burst 50.
Mỗi lượt mở TCP/hello rồi login với timeout 60 s; đọc `state.get` để xác nhận
USER không có activity, sau đó đóng TCP. Tên tài khoản được đối chiếu không
phân biệt hoa/thường trước kết nối để tránh đổi binding của bot thi.
Login chậm không dời lịch save hay lịch auth tiếp theo; slot trễ bị ghi MISSED,
không gửi bù. Login có thể hoàn tất sau cửa sổ steady nếu đã gửi trước hạn;
driver chờ deadline hữu hạn của request, không kéo dài lịch 900 s.

Report `auth_load` giữ số dự kiến/thực gửi/ACK/lỗi, percentile và lag; `auth_slots`
giữ kết quả từng lượt và kiểm activity. Lỗi login, UNKNOWN, activity không rỗng
hoặc thiếu lượt đều làm run FAIL. Trace auth/hello/state có nhãn riêng;
`steady` chỉ đếm `answer.save` của nhóm thi. Không lấy login burst LT-09 thay LT-10.

Chạy sampler **tại server Linux** theo lệnh ở phần trên từ trước warmup đến sau
drain, rồi dùng `report.py` ghép trace/resources cùng run ID. Giữ nguyên raw
report; ghi peak RSS C+Node (mục tiêu S ≤256 MiB), CPU từng process, queue peak,
DB/disk/NIC và tình trạng thiếu/drop trace. Không coi lưu lượng NIC là payload
ứng dụng. Đối chiếu số liệu trước warmup/sau drain qua các lượt, không kết luận
leak chỉ vì allocator giữ cache.

### Kiểm tích hợp và điều kiện hoàn tất

Regression `test_profile_integration.py` dùng server C/Node/SQLite thật: hai
phòng 2+3 bot cùng scheduler, xen ba login bằng USER riêng rồi nộp/kết thúc.
Sau khi dừng server, verifier SCRUM-59 kiểm ACK/revision/receipt/fingerprint,
snapshot và điểm; kiểm riêng cả 10 USER auth không có attempt hoặc activity.
Ca S và cấu hình 100 câu M đều giữ nhãn `preview`, không áp gate latency hay
coi lịch rút ngắn là 9000 saves/900 s.

- Chạy các LT chính **3 lượt** theo 04 §8; mỗi lượt mới dùng run ID riêng,
   DB test được chuẩn bị có kiểm soát và cấu hình/seed được ghi lại. Dừng sạch,
   khởi động lại server test với `EXAM_LOAD_RUN_ID` tương ứng lượt mới; đổi
   riêng `--run-id` ở driver không đổi nhãn trace của server đang chạy.
- LT-02/LT-10: đủ 9000 logical saves/900 s trong bài 1200 s, read mỗi 5 s,
  ping mỗi 10 s; p95≤250 ms, p99≤1 s, không mất/lẫn ACK, missed slot hay lỗi
  BUSY/timeout bất ngờ. LT-09: 50 login hoàn tất ≤60 s, báo p50/p95/max và auth queue.
- SCRUM-63 đối soát ACK/revision/receipt,
  điểm, quyền và activity theo cùng run ID trên DB đã dừng sạch. Driver PASS
  không tự đổi `acceptance` thành PASS; thiếu oracle/LAN/tài nguyên ghi đúng giới hạn.
- Burst save phối hợp SCRUM-72: cùng run ID, ít nhất 20 đợt, mẫu burst tách khỏi
  9000 steady. Phát đề, burst submit và deadline thuộc SCRUM-72; reconnect xen
  tải thuộc SCRUM-73. Không kéo các ca đó vào một phép đo login.

Chỉ lưu báo cáo nghiệm thu dài đã lọc credential tại `docs/verification/<run-id>/`
khi thực sự có lượt chạy; chưa tạo file kết quả rỗng hoặc ghi PASS trước.

## Burst, nhận đủ đề và tự hết giờ — SCRUM-72

Dùng lại server/seed S, danh sách 50 USER, manifest, sampler và bước đối soát
nguội ở trên. Mỗi ca dưới dùng **DB test và run ID riêng**, chỉ bắt đầu sau ca
trước đã kết thúc và giải phóng activity. Chạy từng LT chính ba lượt; không dùng
hai ca song song trên cùng máy để kết luận latency chuẩn. Mật khẩu vẫn nhập ở
prompt. Giữ cap V03, scrypt và SQLite WAL/FULL.

Từ lệnh `--profile steady50 --dataset S` phía trên, chọn đúng một biến thể:

| Biến thể | Thao tác thêm vào lệnh | Đầu ra |
| --- | --- | --- |
| LT-03 save | `--burst-save` | 20 × 50 save ngoài 9.000 steady saves/900 s; burst skew≤100 ms, ACK cuối≤2 s. Bài 1.200 s. |
| LT-03 submit | `--scenario burst-submit` | Ca 50 bài OPEN mới, lưu và sync ACK trước barrier; 50 nộp lần đầu, skew≤100 ms, ACK cuối≤2 s. Không chạy steady. |
| LT-05 deadline | `--scenario deadline` | Bài đúng 900 s, không gửi `attempt.submit`/`room.end`; timer tự chốt cả phòng. |

Cả ba ghi `start_to_last_page`: từ lúc host thực sự ghi request `room.start`
vào stream đến khi bot cuối nhận **đủ mọi trang**. Dùng cùng clock generator,
gồm thời gian nhận ACK start, đọc state và lấy trang; ngưỡng S≤2 s. Report giữ
tổng byte payload trang của từng bot để kiểm đúng bộ S≈30 KiB/người. Validation
trang vẫn kiểm tổng câu, position/cursor và không có key; digest được verifier
đối chiếu với snapshot DB. Không gọi số đo NET là thời gian render Electron.

Ca deadline tái sử dụng `Schedule.run_bot`, một request đang chờ/bot, save/read
mỗi 5 s và ping mỗi 10 s. Sau barrier nhận đề, scheduler tính cửa sổ tải từ
`remaining_ms` đã trừ RTT; lên lịch ghi tới gần hạn (chừa 100 ms trên mốc ước
lượng bảo thủ của generator), rồi drain tối đa 5 s cho request đã gửi và đọc
trạng thái tới khi timer chốt. Không ngừng tải ghi trước hạn cả một chu kỳ 5 s.
Không gia hạn bài và không sửa ngưỡng 900 s. Report đặt phần tải vào
`deadline_load`, ghi thời lượng/các slot thực; cửa sổ này **không phải LT-02 đủ
9.000 saves/900 s**. `schedule.preview=true` ở đây chỉ nói lịch không phải
steady chuẩn; thời lượng bài thật nằm ở `deadline.duration_seconds` (900 s).
Đoạn chờ cuối chỉ đọc, không thêm ping nhanh trái rate NET.
Mỗi bot thử một save mới sau khi tự hết giờ: phải `DEADLINE_EXCEEDED`, effect
NONE. Các rejection này có nhãn riêng, không tính là save ACK.

Khi bật `EXAM_LOAD_RUN_ID`, Node ghi thêm stage `deadline_commit` sau COMMIT
thật của timer. `value` là deadline và `mono_us` là thời điểm commit trả thành
công, đều microsecond từ cùng `clockNow()`/hrtime Node. Stage này không dùng
clock `performance.now()` của các mốc request. Độ phân giải vẫn là 1 ms theo
`clockNow()`, không hứa độ chính xác microsecond. Không trừ với C hoặc generator.
Không có run ID hợp lệ thì không ghi. Logger C giữ nguyên cap/worker và chỉ
thêm stage vào allowlist. Run deadline chỉ có một phòng; `report.py` yêu cầu
đúng một record Node, latency trong [0, 1.000] ms. Thiếu/trùng trace là BLOCKED;
commit sớm hoặc muộn là FAIL, không lấy event/ACK/read làm mốc commit.

Sau khi dừng sạch, `verify_exam.py` kiểm snapshot, latest ACK/revision/receipt,
điểm và activity như ca cũ. Với `completion_mode=deadline`, phải toàn bài
TIME_EXPIRED, giờ chốt thống nhất với phòng và không có receipt nộp sớm; không
đòi một ACK submit chưa từng gửi. Không so UTC `finalized_at >= deadline_at`:
UTC có thể slew/jump, còn hạn và gate ≤1 s được kiểm bằng monotonic Node ở
`report.py`. Ca thường vẫn kiểm receipt EARLY_SUBMIT.

Regression: `python3.11 -m unittest discover -s tools/load -p 'test_*.py' -v`
và `node --test apps/business/tests/room-service.test.mjs
apps/business/tests/load-metrics.test.mjs apps/business/tests/log.test.mjs`
sau build business/native. Ca TCP 60 s/5 bot chỉ kiểm luồng công cụ, luôn ghi
preview và không thay ca thật 900 s/50 người. Kết quả local không thay LAN,
hai Electron hoặc toàn bộ AC-15/AC-16.

[Kết quả local SCRUM-72](../../docs/verification/scrum-72-local-load-2026-12-20/README.md):
đã chạy ba lượt mỗi ca; burst submit và deadline đạt, steady kèm burst có
2 PASS/1 FAIL. Báo cáo giữ nguyên missed slots và bằng chứng đối soát, không
coi kiểm local là nghiệm thu LAN hoặc toàn dự án.
