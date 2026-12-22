# Thiết lập môi trường và chạy khung project

Repo có desktop shell, các module C transport/config/BP và các module nghiệp vụ
TypeScript/SQLite. `exam-client --config <client.json>` đã có pipe/TCP, hello/ping
và chuyển IPC–NET; Electron main đã khởi chạy một client C qua pipe riêng (SCRUM-41).
`exam-server --config <file>` lấy khóa DB, spawn Node và listen sau ready.
Node entry hỗ trợ `--version` và `--serve --config` qua launcher; BP input/dispatcher
và DB readiness đã nối thật (SCRUM-39). Auth/session và `state.get` đã nối thật
(SCRUM-20); room core/roster/operation.get đã nối tiếp ở SCRUM-26, cancel/expiry ở SCRUM-44. Start/end,
màn hình nghiệp vụ và luồng thi hoàn chỉnh
tiếp tục tích hợp theo tài liệu 05.
Không lấy TCP peer fixture trong test desktop làm bằng chứng đăng nhập server/DB thật.

## 1. Công cụ

| Công cụ | Baseline |
| --- | --- |
| Node.js | 24.15.0 theo .nvmrc, npm 11.x. Workspace yêu cầu Node 24, không dùng runtime Node bên trong Electron để chạy npm. |
| C compiler | GCC trên Linux, Apple Clang trên macOS; C11/POSIX. |
| CMake | ≥3.24, Unix Makefiles generator; cần make. |
| libsodium | Development headers/library ≥1.0.18 từ package manager, bản đã vá của OS; ghi version thực khi đo. |
| SQLite | node:sqlite trong Node 24.15.0, runtime hiện tại SQLite 3.51.3. Kiểm tra version trên máy Linux qua business --version. |
| cJSON | Source 1.7.19 pin URL/SHA-256 trong cmake/Dependencies.cmake. |

Root workspace có apps/desktop và apps/business, dùng một package-lock.json.
TypeScript và @types/node ở business pin cùng phiên bản desktop. Chạy npm ci từ
repo root để cài đầy đủ. cJSON dùng ở C, libsodium cho C random, Node nghiệp vụ
sử dụng node:sqlite và node:crypto scrypt async theo tài liệu 02 §10. Module SQLite
trong runtime đã pin có trạng thái release candidate, cần kiểm thử M2/LT đầy đủ.

cJSON được CMake tải vào build/dev/_deps khi configure lần đầu qua HTTPS tới
codeload.github.com, archive được kiểm tra checksum. Npm cần
registry; `npm run setup:desktop` tải binary Electron, có thể mất vài phút.
Phiên bản Electron hiện tại cũng có thể tải runtime khi mở lần đầu nếu chưa có. Không dùng tag latest trong
CMake hoặc tự bỏ checksum khi mạng lỗi. Dependency licenses nằm cùng source đã
tải; bản phân phối sau này phải kèm notices phù hợp, setup chưa đóng gói installer.

## 2. Linux (môi trường kiểm chứng chính)

Ví dụ Ubuntu 22.04, chạy trong terminal của người phát triển:

```sh
sudo apt-get update
sudo apt-get install build-essential cmake libsodium-dev
```

CMake mặc định của Ubuntu 22.04 có thể thấp hơn 3.24. Nếu `cmake --version` chưa
đạt, dùng môi trường Python riêng để cài tool build có phiên bản xác định:

```sh
sudo apt-get install python3-venv
python3 -m venv .local/build-tools
.local/build-tools/bin/python -m pip install cmake==3.31.6
export PATH="$PWD/.local/build-tools/bin:$PATH"
cmake --version
```

Node cài qua công cụ quản lý Node của nhóm, ví dụ nếu đã có nvm:

```sh
nvm install
nvm use
node --version
npm --version
```

Electron cần desktop session và các system library GUI của Linux. Không chạy
bằng root, không thêm `--no-sandbox` để né lỗi. Môi trường server không có màn
hình vẫn build/typecheck desktop được; chạy UI cần phiên desktop thật hoặc môi
trường kiểm thử GUI được cấu hình riêng. Linux/POSIX là baseline phần C, chưa
cam kết native Windows.

## 3. macOS (phát triển)

Cần Xcode Command Line Tools và Homebrew đã cài sẵn. Nếu thiếu công cụ, người
phát triển cài theo quy trình máy mình; không có script cài global trong repo.

```sh
xcode-select --install
brew install cmake libsodium
nvm install
nvm use
```

Nếu CMake không tìm ra prefix Homebrew, truyền prefix rõ lúc configure:

```sh
cmake --preset dev -DCMAKE_PREFIX_PATH="$(brew --prefix libsodium)"
```

Prefix riêng khác cũng dùng CMAKE_PREFIX_PATH. Không đưa đường dẫn tuyệt đối máy
mình vào CMakeLists. Không dùng kết quả macOS để thay báo cáo Linux/LAN.

## 4. Native C

Từ repo root:

```sh
cmake --preset dev
cmake --build --preset dev --parallel
ctest --preset dev
./build/dev/bin/exam-client --version
./build/dev/bin/exam-server --version
```

`--version` chỉ kiểm build/dependency, không mở socket hoặc DB. Server báo phiên
bản libsodium vào stderr, SQLite runtime do business --version báo. CTest đã có
RX/TX/validator/config/reactor/BP/log/client ngoài hai version smoke; không thay
nghiệm thu nghiệp vụ/LAN/50 người. Chạy không tham số trả lỗi usage.

Client chạy dưới tiến trình cha có pipe stdin/stdout riêng:

```sh
./build/dev/bin/exam-client --config config/client.example.json
```

Lệnh này dành cho parent biết framed IPC, không nhập JSON thuần từ terminal.
Child phát local.ready rồi đợi local.connect; endpoint phải khớp file cấu hình.
Chạy test có parent/peer điều khiển bằng `npm run test:client`; mọi config test
nằm trong thư mục tạm. Xem [contract client](../../src/client/README.md).

Test launcher cần Python 3, Node 24.15.0 và native binary vừa build:

```sh
npm run test:launcher
```

Lệnh build business rồi chạy launcher + Node child fixture trên DB tạm. Không
sửa config/DB thật; fixture dùng migration, config loader và BP encoder thật,
nhưng response domain là dữ liệu kiểm thử. Hợp đồng argv/fd3, timeout và giới
hạn tích hợp ở [bridge README](../../src/server/bridge/README.md#launcher--scrum-17).

Kiểm reader/dispatcher/output và entry sản phẩm SCRUM-39:

```sh
npm run test:bridge --workspace @exam/business
npm run test:business
```

`test:business` dùng entry sản phẩm với pipe/khóa/SQLite tạm, auth TCP và client C
thật với scrypt, gồm resume/thay phiên/logout/restart. Handler domain chưa nối
trả lỗi; không dùng fixture thành công giả. Kiểm auth riêng bằng
`npm run test:auth --workspace @exam/business`.
SCRUM-44 xử lý WAITING quá hạn trước ready và tự hủy khi idle. Test startup dùng
hạn UTC đã lưu trong DB tạm, không thay lượt chờ đủ 30 phút của LT-15 hoặc tải 50 người.
Build business trước khi chạy `exam-server --config <file>`; operator chuẩn bị
thư mục cha DB/log theo contract, không chạy thử trên dataset thật chưa được phép.

Release build dùng `cmake --preset release` rồi `cmake --build --preset release`.
Các thư viện tải source nằm trong từng build tree. Reconfigure/build cùng preset
không cần tải lại nếu cache đầy đủ; xóa build tree thì lần configure cần mạng.
Warning -Wall/-Wextra/-Wpedantic/-Werror áp cho code nhóm, không áp lên vendor.

Các npm alias `configure:native`, `build:native`, `check:native` tương đương các
lệnh CMake/CTest trên; cần cmake/ctest trong PATH. Không tự gọi apt/brew từ npm.

## 5. Frontend và Electron

Build native trước để có `build/dev/bin/exam-client`. Electron main chọn binary
từ repo root (không từ cwd), đọc `config/client.example.json` bằng parser V03,
truyền absolute config path cho C, đợi ready rồi connect. Không có server thì
shell báo chưa kết nối, không giả trạng thái đăng nhập.

```sh
npm ci
npm run setup:desktop
npm run typecheck
npm run build:desktop
npm run start:desktop
```

`start:desktop` mở build đã tạo. Màn tài khoản đã nối đăng ký/đăng nhập/đăng xuất
và đọc hoạt động hiện tại từ server; màn phòng/thi tiếp tục ở ticket sau.
Để phát triển có HMR:

```sh
npm run dev
```

electron-vite quản lý main/preload/renderer và dev server tại 127.0.0.1:5173,
không bind Vite ra LAN. Nếu cổng đang dùng, dừng tiến trình cũ hoặc điều chỉnh
cùng lúc Vite/main/CSP; không auto đổi origin một cách âm thầm. `Ctrl+C` dừng dev.
Trên macOS sau khi đóng hết cửa sổ, Quit/Command+Q thoát app hoàn toàn.

Build output ở apps/desktop/out/{main,preload,renderer}; main/preload dùng .cjs,
renderer là React bundle. Build không tạo DMG/EXE/AppImage; packaging là mốc sau.
Preload xuất API có tên chức năng, snapshot pending và subscription; không xuất
Node/ipcRenderer/send tùy ý. Chi tiết ở [desktop bridge](../../apps/desktop/src/main/README.md).
Sandbox/contextIsolation bật, nodeIntegration tắt; chặn navigation/window mới và
permissions. CSP dev cho script/style inline phục vụ HMR; production hạn chế hơn,
không cho renderer tự mở TCP/HTTP. IPC kiểm source main frame/URL và schema.

Chọn config khác bằng tùy chọn Electron `--client-config /absolute/client.json`
(chỉ main đọc, không truyền endpoint/password qua argv child). Ví dụ từ repo root,
sau build desktop/native:

```sh
node_modules/.bin/electron apps/desktop --client-config /absolute/client.json
```

Không thay endpoint trong child đang chạy. Bản này lỗi child thì báo lỗi và yêu
cầu mở lại app, không có vòng auto-respawn. Đóng app không tự rời phòng/nộp bài.
Khi đóng app mất pending RAM, lần mở sau phải xác thực/sync theo C03.

Kiểm bridge không cần mở cửa sổ; smoke Electron thật dùng `show:false`, profile
tạm và preload sản phẩm. Cần runtime Electron đã cài và desktop session phù hợp:

```sh
npm run test:desktop
npm run test:validation --workspace @exam/desktop
npm run test:desktop:electron
npm run test:auth-ui --workspace @exam/desktop
npm run test:room-ui --workspace @exam/desktop
npm run test:practice-ui --workspace @exam/desktop
```

`test:desktop` gồm binary C + TCP loopback với peer fixture. `test:desktop:electron`
kiểm preload/invoke/source/reload trong hai lượt: child fixture và binary C thật
với một TCP loopback. Peer vẫn là fixture, không chứng minh auth server/DB thật.
Packaging/bộ cài, LAN hai máy và tải 50 người chưa nghiệm thu.

`test:auth-ui` cần build native/business trước. Test dùng Electron ẩn, profile/DB
tạm và seed F qua CLI thật; kiểm form, lỗi, state/reload, logout ACK/UNKNOWN và
đổi tài khoản. Lượt `real` nối C client/server + Node/SQLite loopback; lượt fixture
kiểm loading, gửi lặp và lỗi đọc state. Không chạy seed/migration vào DB operator.
Chi tiết phạm vi ở [màn tài khoản](../../apps/desktop/src/main/README.md#màn-tài-khoản--scrum-21).

`test:auth-ui`, `test:room-ui` và `test:practice-ui` kiểm thêm bố cục ở kích thước nội dung cửa sổ 760×520,
1024×768, 1366×768, 1440×900 và 1920×1080 (CSS pixel). Test kiểm tràn ngang,
khả năng cuộn tới nút/vùng chính và lưu ảnh `exam-responsive-*.png` trong thư
mục tạm của hệ điều hành. Dữ liệu trong ảnh là fixture; kiểm hình học không thay
việc xem ảnh để đánh giá khoảng cách, độ cân đối hoặc kiểm trên OS khác.
Số cột danh sách phòng được kiểm thêm bằng sáu bản sao DOM của thẻ đang render,
chỉ đo CSS rồi xóa ngay, không tạo thêm phòng hoặc gọi API.
Màn bài làm dùng trọn cửa sổ, giữ header/đồng hồ và thanh nút ở hai hàng riêng;
chỉ phần câu hỏi cuộn. Test kiểm khối tài khoản không đẩy bài xuống, trạng thái
lưu nằm cạnh câu hỏi và đáp án cuối không bị header/thanh nút che.
Chuyển câu đưa vùng nội dung về đầu để đọc đề; test quay lại câu trước và kiểm
lựa chọn đã lưu vẫn giữ nguyên.

## 6. Business TypeScript trên máy chủ

```sh
npm ci
npm run typecheck:business
npm run build:business
npm run check:business
```

check:business build rồi chạy node apps/business/dist/main.js --version. Kết quả
Node 24.15.0 / SQLite 3.51.3 trên máy phát triển hiện tại được in vào stderr.
Chạy entry không tham số báo usage khác 0. Serve kiểm pipe/fd3, argv/init và
DB/migration/K07 trước ready. Auth/admin/domain tiếp tục theo ticket riêng.
npm run check kiểm tra desktop và business cùng lúc.
Server C runtime spawn Node executable và compiled business entry bằng argv
trực tiếp, giữ khóa DB và pipe theo config/README. Build business trước serve.

### Sao lưu và khôi phục DB thử nghiệm (SCRUM-71)

1. Kết thúc các phòng đang chạy và kiểm tra mọi bài đã đóng. Dừng server bằng
   `SIGTERM` và đợi tiến trình thoát với mã 0.
2. Chuẩn bị thư mục đích và một config khôi phục có `database_path` trỏ tới
   file mới. Các thư mục chứa DB và archive cần quyền ghi để launcher lấy khóa.
3. Từ thư mục repo, chạy sau khi build native và business:

   ```sh
   build/dev/bin/exam-server --backup /tmp/exam-backups/sprint.sqlite3 --config /tmp/exam-fixture/server.json
   build/dev/bin/exam-server --restore /tmp/exam-backups/sprint.sqlite3 --config /tmp/exam-fixture/restore.json
   sha256sum /tmp/exam-backups/sprint.sqlite3 /tmp/exam-fixture/restored.sqlite3
   ```

   Ví dụ trên giả định `restore.json` dùng `/tmp/exam-fixture/restored.sqlite3`.
   Hai lệnh in SHA-256 khi thành công. Hai giá trị phải khớp với kết quả
   `sha256sum` trước khi chạy server bằng `--config /tmp/exam-fixture/restore.json`
   để đọc lại điểm và receipt.

Launcher dùng cùng khóa DB với server và lấy thêm khóa cho archive. Cả hai
lệnh từ chối khi nguồn còn `-wal`, `-shm` hoặc `-journal`, hoặc khi đích đã
tồn tại. Giữ nguyên file `.lock` giữa các lần chạy. Nếu còn file phụ SQLite,
giữ chúng cùng DB để xử lý bằng quy trình dừng hoặc phục hồi của SQLite.
[SQLite WAL](https://sqlite.org/wal.html#the_wal_file)

Lệnh sao lưu dùng API backup của SQLite và từ chối dữ liệu có phòng RUNNING
hoặc bài OPEN. Bản sao và bản khôi phục đều được kiểm schema, toàn vẹn và khóa
ngoại trước khi công bố. Nếu khôi phục một bản hợp lệ vẫn chứa bài OPEN, bước
startup tiếp tục áp dụng K07. Chạy lại ca đối soát TCP và DB thử nghiệm bằng
`npm run test:cold-backup`.
[Node SQLite API](https://nodejs.org/download/release/v24.15.0/docs/api/sqlite.html)

## 7. Thư mục và cấu hình

| Vị trí | Trách nhiệm |
| --- | --- |
| apps/desktop/src/main, preload, renderer, shared | Tách ba process boundary và type API desktop. |
| src/common, client, server | Code C chung và entry points; README từng module ghi ownership A/B. |
| src/server/transport, bridge | C TCP reactor/TX và Node child/pipe/routing. |
| apps/business/src/bridge, domain, auth, storage, config, admin | TypeScript nghiệp vụ, DB và công cụ offline. |
| db/migrations, db/seeds | Chuẩn bị migration/seed test, chưa tạo schema/admin. |
| config/*.example.json | Mẫu không có bí mật; parser runtime chưa có. |
| tests, tools/load | Nơi kiểm chứng chức năng/bot tương lai; tools/probe cũ giữ nguyên. |
| build/, node_modules/, apps/desktop/out/, apps/business/dist/, var/, .local/ | Dữ liệu generated/local đã ignore. |

Không copy DB, token, password hoặc đường dẫn máy mình vào Git. Khi bắt đầu dùng
config parser, tạo config/*.local.json từ mẫu; hiện không có --config. Endpoint
client trên LAN phải là IP server; bind 0.0.0.0 không phải địa chỉ để client nối.

## 8. Khi gặp lỗi

- Thiếu libsodium: cài development package hoặc truyền prefix; không làm dependency
  optional để build giả qua rồi lỗi lúc auth.
- Tải CMake archive lỗi: kiểm tra mạng/proxy/chứng chỉ, giữ checksum/TLS validation.
  Có thể dùng cache source chính thức qua FetchContent source override khi offline.
- Electron binary chưa tải: chạy `npm run setup:desktop` khi có mạng; không coi typecheck pass
  là Electron GUI đã được kiểm chứng.
- `npm ci` yêu cầu manifest/lock khớp. Sau thay dependency có chủ đích, chạy npm
  install tại root và review package-lock, không bỏ lockfile hoặc dùng force.
- Không dùng `--version` làm bằng chứng vòng I/O hoặc ứng dụng nghiệp vụ đã chạy.

Nguồn build/security: [electron-vite](https://electron-vite.org/guide/),
[Electron security](https://www.electronjs.org/docs/latest/tutorial/security/),
[SQLite source](https://www.sqlite.org/download.html).
