# Hướng dẫn triển khai từ mã nguồn

Các lệnh dưới đây chạy trong terminal tại thư mục gốc mã nguồn, nơi có
`package.json` và `CMakeLists.txt`. Có thể dùng bản giải nén; quá trình build và
chạy không cần thư mục `.git/` hoặc truy cập Jira.

Lượt kiểm từ thư mục mã nguồn sạch đã chạy trên macOS 26.7.1 (Apple Silicon),
Node 24.15.0. Phần Linux dưới đây dùng tên gói của Ubuntu 22.04; chưa được chạy
lại trên máy Linux mới trong lượt cập nhật này. Nếu dùng Windows, bản hiện tại
chưa có hướng dẫn desktop native Windows.

## 1. Chuẩn bị môi trường

| Công cụ | Phiên bản hoặc yêu cầu |
| --- | --- |
| Node.js | 24.15.0 theo `.nvmrc`; npm 11.x |
| C compiler và make | GCC trên Linux hoặc Apple Clang trên macOS; hỗ trợ C11/POSIX |
| CMake | Từ 3.24, dùng generator Unix Makefiles |
| libsodium | Headers và library từ package manager, từ 1.0.18 |
| Python | Bộ kiểm thử tích hợp được kiểm trên Python 3.11; cần `sqlite3` và `hashlib.scrypt`. Không cần Python để chạy ứng dụng |
| Môi trường GUI | Cần cho desktop Electron, kể cả các bài kiểm UI chạy cửa sổ ẩn |

SQLite dùng module `node:sqlite` đi kèm Node. CMake tải source cJSON 1.7.19 và
kiểm SHA-256 theo `cmake/Dependencies.cmake`. `npm ci` cài đúng phiên bản trong
`package-lock.json`; `npm run setup:desktop` tải runtime Electron. Lần cài đầu
cần Internet tới npm registry, nơi phát hành Electron và `codeload.github.com`.

### Linux: Ubuntu 22.04

Cài công cụ build và tải dependency:

```sh
sudo apt-get update
sudo apt-get install build-essential cmake libsodium-dev python3 curl ca-certificates git
```

Trên máy chạy desktop, cài thêm các thư viện GUI sau. Máy chỉ chạy server có thể
bỏ qua lệnh này:

```sh
sudo apt-get install libgtk-3-0 libnss3 libxss1 libxtst6 libgbm1 libasound2 libcups2 libxkbcommon0
```

Danh sách tham khảo từ [dependency Linux của Electron apps](https://www.electron.build/v26/docs/linux/#debian-package-deb)
và [gói GTK của Ubuntu 22.04](https://packages.ubuntu.com/jammy/libgtk-3-0).
Tên gói có thể khác trên bản Ubuntu khác. Sau khi cài runtime ở bước 2, nếu
Electron báo thiếu thư viện, chạy `ldd node_modules/electron/dist/electron` để
xem thư viện nào có trạng thái `not found`.

Electron cần phiên desktop có màn hình X11/Wayland, kể cả khi test dùng cửa sổ
ẩn. Terminal SSH thuần trên server không đủ để mở GUI. Dùng tài khoản thường và
giữ sandbox của Electron.

Kiểm tra `cmake --version`. Nếu bản từ kho hệ điều hành thấp hơn 3.24, cài
CMake 3.31.6 vào môi trường Python riêng:

```sh
sudo apt-get install python3-venv
python3 -m venv .local/build-tools
.local/build-tools/bin/python -m pip install cmake==3.31.6
export PATH="$PWD/.local/build-tools/bin:$PATH"
cmake --version
```

Nếu dùng WSL cho server, cần cấu hình thêm đường mạng từ client tới WSL. Hướng
dẫn một máy ở bước 4 giả định server và desktop chạy cùng môi trường hệ điều hành.

### macOS

Nếu chưa có Xcode Command Line Tools, chạy rồi hoàn tất cửa sổ cài đặt:

```sh
xcode-select --install
```

Nếu chưa có Homebrew, làm theo [hướng dẫn cài Homebrew](https://docs.brew.sh/Installation).
Sau khi cài, thực hiện phần hướng dẫn thêm `brew shellenv` vào shell do installer
in ra, rồi mở terminal mới. Vị trí Homebrew phụ thuộc kiến trúc máy; không sao
chép đường dẫn từ máy khác. Kiểm tra trước khi cài công cụ:

```sh
brew --version
brew install cmake libsodium
```

Tiếp tục cài Node theo mục dưới. Nếu chạy kiểm thử tích hợp, chuẩn bị Python
3.11 theo bước 7; không mặc định dùng Python đi kèm macOS.

### Cài Node.js cho Linux và macOS

Nếu `command -v nvm` chưa in ra `nvm`, cài theo
[hướng dẫn nvm](https://github.com/nvm-sh/nvm#install--update-script).
Lệnh cài của nvm v0.42.0:

```sh
curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.42.0/install.sh | bash
```

Mở terminal mới để nạp cấu hình shell. Quay lại thư mục gốc mã nguồn rồi chạy:

```sh
command -v nvm
nvm install
nvm use
node --version
npm --version
```

`nvm install` đọc `.nvmrc` trong thư mục hiện tại. Kết quả cần là `v24.15.0` cho
Node và `11.x` cho npm. Nếu vẫn không tìm thấy nvm, xem phần xử lý lỗi shell trong
hướng dẫn nvm trước khi tiếp tục. Mỗi terminal dùng chạy server hoặc npm cần
chạy `nvm use` tại thư mục mã nguồn.

Có thể cài trực tiếp từ [bản phát hành Node 24.15.0](https://nodejs.org/download/release/v24.15.0/)
nếu không dùng nvm; chọn đúng hệ điều hành và kiến trúc máy, rồi kiểm lại hai
phiên bản trên. Giữ phiên bản theo `.nvmrc` khi chạy project.

## 2. Build và chuẩn bị config

```sh
npm ci
npm run setup:desktop
cmake --preset dev
cmake --build --preset dev --parallel
npm run check
```

`npm run check` kiểm TypeScript rồi build desktop và business. Sau bước này cần có:

- `build/dev/bin/exam-server` và `build/dev/bin/exam-client`.
- `apps/business/dist/main.js`.
- `apps/desktop/out/` chứa main, preload và renderer.

Nếu CMake trên macOS không tìm thấy libsodium, configure lại rồi build tiếp:

```sh
cmake --preset dev -DCMAKE_PREFIX_PATH="$(brew --prefix libsodium)"
cmake --build --preset dev --parallel
```

Chuẩn bị thư mục dữ liệu và sao chép config mẫu. Chỉ chạy hai lệnh `cp` khi chưa
có config local cần giữ; các lệnh này ghi đè file đích nếu file đã tồn tại.

```sh
mkdir -p var/data var/log/server
cp config/server.example.json config/server.local.json
cp config/client.example.json config/client.local.json
```

Với mẫu này, server dùng cổng TCP `5550`, DB `var/data/exam.sqlite3` và log trong
`var/log/server/`. `bind_host` là `0.0.0.0`, nên server nhận kết nối trên các
interface IPv4; khi chỉ thử nội bộ một máy có thể đổi thành `127.0.0.1`.
Client nối tới `127.0.0.1:5550`.

Đường dẫn DB, log và business entry trong JSON tính từ thư mục chứa config.
Ví dụ `../apps/business/dist/main.js` trong `config/server.local.json` trỏ tới
output vừa build. Giá trị `node_executable: "node"` yêu cầu terminal chạy server
có Node 24.15.0 trong `PATH`. Không cần file `.env`.

Giữ các timeout và giới hạn mẫu để dùng cùng profile đã kiểm thử. Danh sách
trường và giới hạn nằm ở [config/README.md](../../config/README.md).

## 3. Khởi tạo dữ liệu

Chọn một trong hai cách dưới đây. Server phải dừng khi chạy seed hoặc tạo admin.
Ứng dụng tự chạy migration khi mở DB; không cần cài SQLite CLI hay chạy SQL tay.

### Cách A: tạo dữ liệu mẫu để chạy thử

Bộ seed F có một chủ đề, 12 câu hỏi (4 dễ, 5 trung bình, 3 khó), một ADMIN
`seed_admin` và hai USER `seed_user_01`, `seed_user_02`. Tên tài khoản cố định;
người chạy tự đặt mật khẩu trong bước seed. Không có mật khẩu mặc định.

`database_path` phải trỏ tới file chưa tồn tại. Với lần chạy đầu, dùng nguyên
`config/server.local.json` vừa sao chép nếu `var/data/exam.sqlite3` chưa có.
Chạy khối lệnh sau trong Bash (`bash` để chuyển shell nếu đang dùng zsh):

```bash
(
  set -o pipefail
  read -rsp 'Mật khẩu ADMIN test (8-128 byte): ' seed_admin_password || exit 1
  printf '\n'
  read -rsp 'Mật khẩu USER test (8-128 byte): ' seed_user_password || exit 1
  printf '\n'
  printf '%s\n' "$seed_admin_password" "$seed_user_password" |
    build/dev/bin/exam-server --seed F --config config/server.local.json
  seed_status=$?
  unset seed_admin_password seed_user_password
  exit "$seed_status"
)
```

Đặt hai mật khẩu khác nhau và ghi nhớ để đăng nhập. Mật khẩu không hiển thị khi
nhập và không nằm trong đối số lệnh. Khi thành công, seed in:

```text
Seed F v1: 3 accounts, 12 questions
```

Có thể chạy `echo $?` ngay sau khối lệnh để kiểm mã thoát: `0` là thành công,
giá trị khác `0` là lỗi. Dấu ngoặc tròn tạo subshell, nên `exit` trả kết quả của
seed về terminal hiện tại và dọn biến mật khẩu khi khối kết thúc. Chỉ tiếp tục
chạy server sau khi seed thành công.

Nếu DB đã có, seed từ chối; giữ dữ liệu đó và chọn tên DB mới trong config nếu
muốn một lượt thử khác. Các bộ S/M/E được mô tả trong
[README seed](../../db/seeds/README.md).

### Cách B: bắt đầu với ngân hàng trống

```sh
build/dev/bin/exam-server --create-admin --config config/server.local.json
```

Nhập username theo dấu nhắc, sau đó nhập mật khẩu ẩn. Username dài từ 3 tới 32
ký tự, gồm chữ ASCII, chữ số hoặc `_`; mật khẩu dài từ 8 tới 128 byte UTF-8.
Lệnh báo `Created admin: <username>` sau khi lưu thành công. Tên đã tồn tại sẽ
bị từ chối, tài khoản cũ giữ nguyên.

Sau khi chạy server, đăng nhập ADMIN để tạo chủ đề và câu hỏi. Mỗi câu có bốn
phương án và một đáp án đúng. USER có thể đăng ký từ desktop. Cần đủ câu đang
dùng theo từng độ khó để tạo và bắt đầu bài thi. Chi tiết CLI tại
[README admin](../../apps/business/src/admin/README.md).

## 4. Chạy trên một máy

Mở terminal thứ nhất tại thư mục mã nguồn, bảo đảm Node đúng phiên bản rồi chạy:

```sh
build/dev/bin/exam-server --config config/server.local.json
```

Giữ terminal này mở. Server C lấy khóa DB, khởi chạy Node, mở/migrate DB rồi
mới lắng nghe TCP. Nếu khởi động lỗi, tiến trình thoát khác 0; đọc thông báo tại
terminal và log trong `var/log/server/`.

Mở terminal thứ hai tại cùng thư mục mã nguồn:

```sh
node_modules/.bin/electron apps/desktop --client-config "$PWD/config/client.local.json"
```

Desktop phải hiển thị trạng thái kết nối được máy chủ trước khi đăng nhập.
Electron tự khởi chạy client C, không cần mở `exam-client` riêng hoặc truy cập
trang web trong trình duyệt.

Tùy chọn `--client-config` chọn file rõ ràng. Nếu chạy `npm run start:desktop`
không truyền config, app dùng `config/client.example.json`; nó không tự tìm
`client.local.json`. Khi đổi config, thoát hẳn desktop rồi mở lại. Trên macOS,
dùng Quit hoặc Command+Q để thoát toàn bộ tiến trình.

Để dừng server, nhấn Ctrl+C tại terminal thứ nhất và đợi tiến trình thoát.
Đóng desktop không tự rời phòng hoặc nộp bài. Để chạy lại với dữ liệu cũ, dùng
lại hai lệnh khởi chạy trên; bỏ qua bước seed và tạo admin.

### 4.1. Xem log khi demo

Sau khi build lại native và desktop, khởi động lại server/desktop để dùng binary
mới. Không cần reset hoặc seed lại DB cho thay đổi logging.

Với config mẫu, mở terminal riêng tại folder chính:

```sh
tail -n 0 -F var/log/server/exam.log
```

Log client C được Electron kiểm schema rồi in vào terminal chạy desktop. Có thể
lưu bản demo bằng lệnh sau thay cho lệnh mở desktop ở trên:

```sh
mkdir -p var/log
node_modules/.bin/electron apps/desktop --client-config "$PWD/config/client.local.json" 2>&1 | tee var/log/client-demo.log
```

Thử đăng nhập sai rồi đúng. Đối chiếu cùng `request_id` NET:
`ClientC/request_queued` → `C/request_received` → `C/request_finished`
→ `C/response_queued` → `ClientC/response_received`. `request_finished` là
kết quả nghiệp vụ Node đã về C; hello/ping được C xử lý nên không có mốc này.
`ok:true` là phản hồi thành công; `ok:false` kèm `error_code` là bị từ chối/lỗi.
Lỗi nghiệp vụ thông thường như `INVALID_CREDENTIALS` dùng WARN; `INTERNAL_ERROR`
dùng ERROR. `response_queued` chỉ xác nhận vào queue TCP, không chứng minh client
đã nhận; log nhận tại client mới cho biết frame đã tới phía client.

`connection_id` + `generation` là identity phía server. `socket_generation` là
thế hệ socket riêng của client, không so bằng với generation server. ID IPC của
Electron cũng khác ID NET do client C ánh xạ. Khi mất mạng, xem thêm
`connection_changed`/`auth_changed` phía client và mở/đóng transport phía server.

Chỉ log metadata, không body, password, token, đề hoặc đáp án. Dòng raw/không đúng
schema bị bỏ. Client diagnostic dùng pipe nonblocking, tối đa 512 byte/dòng; khi
pipe hoặc output terminal đầy có thể bỏ log, không phải audit bảo đảm đủ mọi dòng.
Server tiếp tục dùng queue/rotation có giới hạn. Không suy log xử lý thành công
là bằng chứng UI đã hiển thị hoặc mọi ca tải/LAN đã đạt.

### 4.2. Công cụ xem log demo/chi tiết

Chạy bằng Python 3 có sẵn, không cần dependency. Công cụ chỉ đọc và định dạng
metadata runtime, không sửa file JSONL, không phát request, không truy cập DB.
Giữ nguyên file gốc khi cần đối soát hoặc nộp bằng chứng tải.

Xem lại file server:

```sh
python3 tools/log_view.py var/log/server/exam.log
```

Theo dõi server trực tiếp **trên máy chạy server**, thay đường dẫn theo config:

```sh
tail -n 0 -F var/log/server/exam.log | python3 tools/log_view.py
```

Client trực tiếp, lưu nguyên đầu ra trước khi lọc:

```sh
mkdir -p var/log
node_modules/.bin/electron apps/desktop --client-config "$PWD/config/client.local.json" 2>&1 | tee var/log/client-demo.log | python3 tools/log_view.py
```

Mặc định `--mode demo`: hiện lifecycle và kết quả request; bỏ các mốc queue/nhận
trung gian, ẩn ping thành công. Luôn giữ WARN/ERROR hoặc `ok:false` qua bước
rút gọn demo, kể cả lỗi C từ chối sớm chỉ có `response_queued`; bộ lọc người dùng
như `--request-id`/`--level` vẫn áp dụng. Server lấy kết quả từ `request_finished`; hello/ping
C xử lý trực tiếp nên dùng `response_queued` và vẫn ghi rõ chỉ là queue gửi.
Client lấy từ `response_received` (frame đã tới, chưa khẳng định UI hiển thị).
Không tạo bảng tổng hợp thành công, ghép lượt retry hay suy request thiếu phản hồi
là FAIL. Dòng lifecycle không có `req/type/result` là bình thường, không tự gán OK.

`--mode detail` hiện tất cả mốc runtime được hỗ trợ, kể cả heartbeat. Ví dụ lần
theo **ID NET đầy đủ**; bộ lọc luôn so chính xác trước khi rút gọn hiển thị:

```sh
python3 tools/log_view.py var/log/server/exam.log --mode detail --full-ids --request-id ID_NET_32_HEX
python3 tools/log_view.py var/log/server/exam.log --mode detail --connection 12/1
python3 tools/log_view.py var/log/client-demo.log --type auth.login --level WARN
```

Tùy chọn thêm: `--connection 12` (mọi generation của server ID 12),
`--socket-generation 2` (chỉ client), `--source C|Node|ClientC`,
`--show-heartbeat` (ping thành công trong demo), `--timezone utc` (mặc định local).
`--level` là mức chính xác, không phải ngưỡng tối thiểu. `--full-ids` hiện nguyên
request/operation ID; mặc định 8 ký tự đầu chỉ hỗ trợ đọc, có thể trùng prefix.
Thời gian hiện đủ ngày, milliseconds và UTC offset, không tự tính latency giữa
hai máy. Công cụ không tự ghép hoặc tải log từ máy HQ.

Ví dụ đầu ra minh họa, có thể thay đổi khoảng cách theo nội dung:

```text
2026-12-24T13:46:04.272+07:00  INFO   ClientC  [TCP]  Đã kết nối máy chủ  socket=1
2026-12-24T13:46:15.138+07:00  INFO   ClientC  [RECEIVE]  Đã nhận frame phản hồi  type=auth.login  result=OK  socket=1  req=6e2abddf…
2026-12-24T13:47:02.000+07:00  WARN   C        [RESULT]  Đã có kết quả từ nghiệp vụ  type=auth.login  result=FAIL  code=INVALID_CREDENTIALS  conn=13/1  req=92f32a10…
```

Dùng parser JSON chuẩn với kiểm key trùng và allowlist metadata, dòng tối đa
1 KiB theo logger server. Dòng raw Electron/JSON lỗi/key lạ/body/oversize hoặc
metric tải `load_metric` không được in; cuối input báo số dòng bỏ, không in raw.
Đây không phải công cụ chẩn đoán raw Electron hay report nghiệm thu tải; xem
file gốc riêng và dùng `tools/load/report.py` cho trace/metric tải. Công cụ đọc
file một lượt; follow/rotation tái sử dụng `tail -F`, không tự viết file watcher.

Kiểm thử:

```sh
python3 -m unittest discover -s tools -p test_log_view.py -v
```

## 5. Chạy trên hai máy

Máy server cần build native C và business; máy client cần build native C và
desktop. Có thể thực hiện toàn bộ bước 1 và 2 trên cả hai máy cho thống nhất.
Chỉ máy server thực hiện bước 3 và giữ DB. Máy client không cần bản sao DB.

1. Cho hai máy vào cùng mạng LAN. Xác định IPv4 của interface LAN máy server.
2. Trong `server.local.json` trên server, giữ `bind_host: "0.0.0.0"` và cổng
   `5550`, hoặc bind đúng IPv4 LAN của server.
3. Trong `client.local.json` trên client, đổi `server_host` thành IPv4 đó,
   ví dụ `192.168.1.10`; `server_port` phải bằng `port` của server.
4. Cho phép kết nối TCP vào cổng `5550` trên firewall máy server theo cấu hình
   mạng đang dùng. Không cần mở cổng Vite `5173` để chạy bản desktop đã build.
5. Chạy server và desktop bằng các lệnh ở bước 4 trên từng máy tương ứng.

Client chỉ nhận IPv4 dạng số, không nhận URL, hostname hoặc địa chỉ
`0.0.0.0`. `127.0.0.1` trên máy client luôn trỏ về chính máy đó.

Nếu thử qua Tailscale đã cấu hình sẵn trên hai máy, dùng IPv4 Tailscale của
server trong `server_host` và kiểm quyền kết nối TCP `5550` của mạng Tailscale.
Kết quả này cần ghi riêng với thử LAN thực tế. Repo không yêu cầu Tailscale để
chạy cùng máy hoặc trong LAN.

## 6. Kịch bản chạy thử

Với bộ seed F, có thể kiểm tra bằng một desktop, lần lượt đổi tài khoản:

1. Đăng nhập `seed_admin` bằng mật khẩu ADMIN vừa đặt. App mở ngân hàng; kiểm
   danh sách, lọc và form thêm/sửa. Nếu thêm câu, dùng chủ đề đang có, điền đủ
   bốn phương án và chọn một đáp án đúng. Đăng xuất sau khi thao tác hoàn tất.
2. Đăng nhập `seed_user_01` bằng mật khẩu USER vừa đặt. Tạo phòng, chọn chủ đề
   mẫu, cấu hình 4 câu dễ, 5 trung bình, 3 khó và thời lượng 15 phút. Chủ phòng
   cũng tham gia thi.
3. Bắt đầu thi, chọn đáp án và đợi trạng thái lưu được xác nhận. Nộp sớm rồi
   xác nhận thao tác. App hiện màn đã nộp bài, đang chờ phòng kết thúc; lúc này
   chưa có điểm dù phòng chỉ có một người.
4. Để xem điểm ngay, bấm **Về phòng thi**, chọn **Kết thúc phòng cho mọi người**
   rồi xác nhận. Thao tác này thuộc quyền chủ phòng và kết thúc bài của mọi
   thành viên; khi thử nhiều người, chỉ thực hiện khi đã sẵn sàng kết thúc.
5. Sau khi server xác nhận phòng đã kết thúc, bấm **Kết quả của tôi** để mở màn
   kết quả cá nhân. Kiểm điểm, chi tiết câu trả lời rồi mở **Lịch sử cá nhân**
   để xem lại lượt vừa thi.
   Không cần chờ hết 15 phút nếu đã chủ động kết thúc phòng. Có thể thử thêm
   một lượt từ mục **Luyện tập cá nhân**.

Để kiểm tham gia phòng giữa hai người, mở desktop trên máy thứ hai và đăng nhập
`seed_user_02`, tham gia phòng khi còn chờ rồi chủ phòng mới bắt đầu. Kết quả
cá nhân chỉ công bố khi phòng kết thúc; chủ phòng có thể kết thúc phòng hoặc
đợi hết giờ. ADMIN chỉ quản lý ngân hàng, không tạo/tham gia phòng thi.

## 7. Kiểm tra tự động

Sau bước build, chạy các lệnh cần kiểm tra từ thư mục gốc. Các bài kiểm dùng
DB/profile riêng trong thư mục tạm, không dùng `server.local.json` của người chạy.

| Lệnh | Phạm vi |
| --- | --- |
| `ctest --preset dev` | C codec, validation, config, transport, bridge, log, client và version smoke |
| `npm run check` | TypeScript và build desktop/business; không chạy UI |
| `npm run test:seed` | Tạo seed qua launcher, DB mới và khóa dữ liệu |
| `npm run test:admin-cli` | Tạo admin offline, nhập mật khẩu ẩn và khóa DB |
| `npm run test:business` | Tích hợp launcher C, Node, TCP và SQLite trên dữ liệu tạm |
| `npm run test:cold-backup` | Hai ca sao lưu/khôi phục, khóa, toàn vẹn dữ liệu và guard WAL/K07 |
| `npm run test:auth-ui --workspace @exam/desktop` | Đăng nhập/đăng ký, ngân hàng, reload/logout và đổi tài khoản; gồm lượt fixture và lượt TCP/DB thật |
| `npm run test:room-ui --workspace @exam/desktop` | Phòng, bài làm và kết quả theo kịch bản test |
| `npm run test:recovery-ui --workspace @exam/desktop` | Reconnect, pending và các tình huống logout/reload |

Các lệnh npm kiểm tích hợp gọi `python3` trong PATH. Dùng Python 3.11 cho môi
trường kiểm thử này; phiên bản SQLite phụ thuộc bản Python được cài. Trên máy
đã có `python3.11`, tạo môi trường riêng (không cần cài gói pip):

```sh
python3.11 -m venv .local/test-python
. .local/test-python/bin/activate
python3 - <<'PYTHON'
import hashlib
import sqlite3
import sys

print(sys.executable)
print(sys.version)
print("SQLite", sqlite3.sqlite_version)
assert sys.version_info[:2] == (3, 11), "Activate the Python 3.11 environment"
assert hasattr(hashlib, "scrypt"), "Python needs hashlib.scrypt"
PYTHON
npm run test:cold-backup
npm run test:business
```

Trên macOS, nếu chưa có Python 3.11, cài
[gói Homebrew Python 3.11](https://formulae.brew.sh/formula/python@3.11) rồi dùng
đường dẫn từ `brew --prefix`, không đoán vị trí cài:

```sh
brew install python@3.11
"$(brew --prefix python@3.11)/bin/python3.11" -m venv .local/test-python
. .local/test-python/bin/activate
```

Sau đó chạy lệnh kiểm phiên bản và các lệnh test ở trên. Trong terminal mới cần
activate lại môi trường; chạy `deactivate` khi xong. Trên Linux, chuẩn bị Python
3.11 có module `venv` bằng công cụ của hệ điều hành rồi làm tương tự; Python mặc
định của Ubuntu 22.04 không phải môi trường 3.11 đã kiểm. Hướng dẫn này không xác
nhận các test đã chạy trên mọi bản Python/SQLite hoặc trên Linux.

Python 3.11.15/SQLite 3.54.1 đã được kiểm trên macOS ở lượt sửa test sao lưu
này. Python hệ thống macOS 3.9.6 vẫn lỗi ở ca kiểm sidecar; không dùng kết quả
của môi trường đó làm mốc đối chiếu. Python hệ thống cũng có thể thiếu
`hashlib.scrypt`. Nếu test báo lỗi, ghi lại phiên bản Python/SQLite từ lệnh trên
và chạy lại trong môi trường 3.11 trước khi kết luận dữ liệu sao lưu bị hỏng. Ứng dụng và CLI
sao lưu dùng `node:sqlite`; việc chọn Python chỉ áp dụng cho công cụ kiểm thử.

Kiểm UI chạy cửa sổ Electron ẩn, cần môi trường GUI phù hợp. Một số bài kiểm có
thời gian chờ deadline hoặc mất mạng. Đọc README từng module khi cần phạm vi
chi tiết. Kết quả chỉ xác nhận ca đã chạy trên môi trường đó; thử một máy không thay cho thử LAN hoặc tải 50 người.

## 8. Sao lưu và khôi phục

Dừng server sau khi các phòng/bài đang chạy đã kết thúc. Dùng CLI offline thay
vì chép một file SQLite trong lúc server đang ghi. Chuẩn bị thư mục archive có
quyền ghi, rồi chạy, thay đường dẫn ví dụ bằng nơi lưu của mình:

```sh
build/dev/bin/exam-server --backup /tmp/exam-backups/sprint.sqlite3 --config config/server.local.json
```

Để khôi phục, sao chép config server sang một file khác trong cùng thư mục config,
đổi `database_path` sang file chưa tồn tại rồi chạy:

```sh
build/dev/bin/exam-server --restore /tmp/exam-backups/sprint.sqlite3 --config config/restore.local.json
```

Lệnh in SHA-256 khi thành công. Launcher kiểm khóa, schema, toàn vẹn và khóa
ngoại; từ chối nếu đích đã có hoặc bộ dữ liệu nguồn còn file phụ SQLite
`-wal`, `-shm`, `-journal`. Giữ các file phụ cùng DB để phục hồi đúng; không tự
xóa file `.lock` để né khóa. Khởi chạy bằng config khôi phục để dùng DB mới.
Không xóa WAL/SHM/journal để ép lệnh chạy. Nếu còn file phụ, giữ nguyên bộ dữ
liệu và kiểm tra quá trình dừng server. K07 từ chối sao lưu hoặc khởi động khi
còn phòng RUNNING/bài OPEN; restore không tự chuyển các trạng thái này thành
đã hoàn tất. Kiểm tự động bằng `npm run test:cold-backup` trên DB tạm, sau khi
chọn Python 3.11 ở bước 7. Test không đọc hoặc thay đổi DB trong config local.

## 9. Khi gặp lỗi

| Hiện tượng | Kiểm tra và xử lý |
| --- | --- |
| Không tìm thấy `node`, npm hoặc phiên bản không đúng | Chạy `nvm use` trong terminal đó, kiểm `node --version` và `npm --version` |
| CMake không tìm thấy libsodium | Cài gói development; trên macOS dùng `CMAKE_PREFIX_PATH` ở bước 2 |
| Tải dependency thất bại | Kiểm mạng/proxy/chứng chỉ; giữ lockfile và checksum, không bỏ xác minh để build tiếp |
| Electron chưa có runtime | Chạy `npm run setup:desktop`; build TypeScript thành công chưa đủ để mở GUI |
| Desktop không mở hoặc báo lỗi startup | Kiểm native client, output desktop, đường config và phiên GUI; chạy từ terminal để đọc stderr |
| Desktop chưa kết nối | Kiểm server còn chạy, đúng IPv4/cổng, config đã chọn và firewall; thoát hẳn app sau khi đổi config |
| Server báo lỗi DB/log/entry | Kiểm thư mục cha, quyền ghi và đường dẫn tính từ config; build business trước khi chạy |
| DB đang bị khóa | Kiểm server/tiện ích khác đang dùng cùng DB; dừng đúng tiến trình trước, giữ file khóa |
| Cổng đã được dùng | Dừng server thử cũ do mình chạy hoặc chọn cổng khác ở cả hai config |
| Seed báo DB đã tồn tại | Dùng lại dữ liệu cũ hoặc chọn tên DB mới; không seed đè DB đang dùng |
| Kho thiếu câu | Kiểm chủ đề/câu đang dùng và đủ số lượng từng độ khó; seed F chỉ có 4/5/3 câu |
| ADMIN không thấy phòng/luyện tập | Đúng phân quyền hiện tại; đăng xuất và dùng USER |

## 10. Phát triển và cấu trúc output

`npm run dev` chạy Electron với HMR. Vite chỉ nghe `127.0.0.1:5173`; đây là
server phát triển renderer, không phải server thi TCP. Bản build chạy trực tiếp
bằng Electron ở bước 4 không cần Vite. Không đổi origin dev mà bỏ qua CSP/main.

`apps/desktop/out/{main,preload,renderer}` là output desktop, main/preload dùng
`.cjs`. `apps/business/dist/` chứa Node business entry. Build này chưa tạo
DMG/EXE/AppImage. Nếu cần build C Release, dùng `cmake --preset release` rồi
`cmake --build --preset release`; desktop chạy từ source hiện tìm client ở
`build/dev/bin/`, nên vẫn cần bản client Dev cho lệnh mở app trong hướng dẫn.

Node business phục vụ qua launcher C có khóa DB và pipe/fd3; không chạy trực tiếp
`main.js --serve` để bỏ launcher. Client C đợi framed IPC từ Electron, không nhận
JSON gõ tay ở terminal. Chi tiết tại [client README](../../src/client/README.md)
và [desktop bridge](../../apps/desktop/src/main/README.md).
