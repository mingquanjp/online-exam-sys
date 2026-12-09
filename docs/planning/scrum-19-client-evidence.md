# SCRUM-19 — Client C IPC/TCP

Ngày tự kiểm: 09/12/2026. Nhánh `feature/SCRUM-19-client-transport`, base main
`cf2d463`. SCRUM-17/PR #20 giữ riêng. Nguồn: EXAM-T11, 02 §4/6,
03 §2.4/6/9/12/16.4, V03 và API RX/TX/validation đã có.

## Đầu ra

`exam-client --config <file>` phát ready, đợi local.connect, TCP nonblocking qua
EINPROGRESS/SO_ERROR và hello trước connected. Một poll loop giữ IPC/NET RX/TX,
8 mapping thường + ping riêng, budget 64 KiB/16 frame, cap queue và timer.
Endpoint local.connect khớp config của child; đổi endpoint cần child mới theo §9.1.

Request thường 5s, auth 65s; retry W BUSY/RATE_LIMITED+NONE tối đa hai lần cùng
op/body, ID NET mới trong budget. Timeout đóng TCP để queue không gửi W nền; byte
TX thực ghi quyết định NONE/UNKNOWN. Cách này có thể làm các request khác cùng
TCP phải đồng bộ lại, không bổ sung cancel transaction hoặc queue bền.

C giữ token RAM, login IPC chỉ user; auth/logout/revoked và instance fence lọc
context. local.shutdown/EOF/signal không tạo logout/leave/submit; flush IPC 2s.

Queue IPC dùng chung 256 KiB/32 frame, không có reserve riêng theo hợp đồng
SCRUM-9. NET giữ nguyên 128 KiB/64 frame và reserve 8 KiB. Regression qua pipe/TCP
thật làm main ngừng đọc: bốn frame tổng 260.808 byte được nhận và drain đủ, năm
frame tổng 326.010 byte vẫn bị từ chối vì vượt cap. Test mới đã FAIL trên code
còn reserve IPC, rồi PASS sau khi đặt reserve IPC bằng 0; không tăng cap hoặc
thêm cơ chế điều phối. Body lớn là fixture opaque cho transport, không thay test
schema response nghiệp vụ.

Một khe hở validator được sửa cùng consumer: IPC phải đọc được INVALID_ARGUMENT
của type bị từ chối theo 03 §2.4. C/TS cùng chấp nhận response lỗi này, giữ từ
chối request/success ngoài whitelist. Đổi expected `response-unknown-ipc`, bổ sung
hai vector lỗi/success cho sys.ping qua IPC; tổng 51 envelope vectors. Đây là sửa
hành vi validator hiện có, không chỉ bổ sung test hoặc mở API IPC mới.

## Tái sử dụng và cách đọc code

- Config V03: `config_client_load`; RX: `rx_feed/rx_finish`; TX:
  `tx_encode/tx_enqueue/tx_drain`; strict JSON/schema/envelope dùng module chung.
- POSIX: socket/fcntl/connect/poll/getsockopt/inet_pton/clock_gettime/read/write.
  ID/nonce dùng randombytes_buf/randombytes_uniform/sodium_bin2hex; token và
  staging đã tiêu thụ được dọn bằng sodium_memzero. Không tự viết endian/RNG/JSON.
- Helper mới chỉ tổ chức state/mapping/DTO client; không thêm framework, thread,
  dependency hoặc abstraction chung cho toàn hệ thống. Mirror auth ở C không
  thay quyền Node kiểm tại thời điểm xử lý.
- Luồng: main → client_create → client_step → ipc_frame/command → send_pending
  → TX/TCP → RX/guard → net_response → ID IPC và TX stdout. Xem ownership tại
  [client README](../../src/client/README.md).

## Kết quả thực chạy

Môi trường macOS arm64, AppleClang 21, CMake 4.4, libsodium 1.0.22;
TypeScript/validation Node 24.15.0. Linux dùng image local đã có, base
node:24.15.0-bookworm-slim, GCC 12.2; repo read-only, network none, build trong /tmp.

| Kiểm | Kết quả |
| --- | --- |
| Configure/build native, -Wall/-Wextra/-Wpedantic/-Werror của nhóm | PASS macOS |
| `ctest --preset dev --output-on-failure` | 10/10 PASS macOS; transport.client có 16 nhóm |
| `npm run test:client` | 6/6 CLI/process tests PASS macOS |
| Linux build các target client/config/validation/RX/TX, CTest tương ứng | 6/6 PASS |
| Linux `python3 tests/client_cli_test.py --binary /tmp/build/bin/exam-client -v` | 6/6 PASS |
| Build ASan/UBSan ở /tmp/exam-scrum19-asan, CTest và CLI | 10/10 + 6/6 PASS, không phát hiện lỗi sanitizer trong các ca chạy |
| `npm run check` | PASS typecheck/build desktop/business |
| `npm run test:validation --workspace @exam/business` | 53/53 PASS, gồm vectors chung và fingerprint |
| `npm run test:validation --workspace @exam/desktop` | 6/6 PASS |

Test C dùng pipe/TCP thật, clock fixture để kiểm mốc thời gian mà không chờ
65s mỗi ca. Peer fixture trả auth/error theo dữ liệu công khai; một ca riêng ghép
client với reactor sản phẩm cho hello/ping. Không mock kết quả client_step.

16 nhóm bao phủ ready/whitelist/schema/offline; refused/SO_ERROR và hello timeout;
8 slot/mapping phản hồi đảo thứ tự/late response; W retry hai lần, giữ op/body,
không retry UNKNOWN, timeout sau gửi và NONE ở retry gap; ping khi đầy 8 slot,
peer idle và partial frame; auth qua mốc 5s và hết đúng 65s khi ping còn sống;
logout có/mất ACK/offline; token filtering; revoked/SESSION_REPLACED/instance đổi;
JSON key trùng/EOF dở/ID đang bay trùng; shutdown/EOF sạch/signal, pipe EPIPE và
main ngừng đọc; cap byte IPC dùng chung và drain đủ khi main đọc tiếp; 16 frame +
header dư vẫn hết hạn từ byte đầu.

CLI tests xác nhận binary thật nạp config trước ready, invalid config không phát
stdout, status/shutdown, EOF sạch/dở, SIGTERM và TCP hello/login/logout. Không có
GUI test hoặc dữ liệu tài khoản/DB thật.

## Tái hiện Linux và sanitizer

```sh
docker run --rm --network none \
  --mount type=bind,src="$PWD",dst=/repo,readonly --workdir /repo \
  exam-scrum17-linux-check:local sh -ec '
    cmake -S /repo -B /tmp/build \
      -DFETCHCONTENT_SOURCE_DIR_CJSON_SOURCE=/repo/build/dev/_deps/cjson_source-src \
      -DCMAKE_BUILD_TYPE=Debug
    cmake --build /tmp/build -j4 --target exam-client exam-client-test \
      exam-config-test exam-validation-test exam-tx-test exam-rx-test
    ctest --test-dir /tmp/build --output-on-failure \
      -R "^(transport.client|config.loader|validation.c|foundation.client-version|transport.tx|transport.rx)$"
    python3 tests/client_cli_test.py --binary /tmp/build/bin/exam-client -v
  '
```

Image trên là công cụ local đã chuẩn bị, không dependency ứng dụng hoặc image
được publish. Có thể chạy cùng các lệnh trong môi trường Linux đã cài CMake,
compiler và libsodium-dev. Build Linux toàn bộ target ở base main hiện bị GCC
format-truncation/-Werror trong log.c (stamp 40 byte); sửa buffer 64 byte thuộc
PR #20 riêng. Không lấy sửa SCRUM-17 sang đây, không hạ warning hoặc ghi full
Linux CTest PASS. Sáu target trên không cần link logger đó.

```sh
cmake -S . -B /tmp/exam-scrum19-asan \
  -DCMAKE_PREFIX_PATH=/opt/homebrew \
  -DFETCHCONTENT_SOURCE_DIR_CJSON_SOURCE="$PWD/build/dev/_deps/cjson_source-src" \
  -DCMAKE_BUILD_TYPE=Debug \
  -DCMAKE_C_FLAGS='-fsanitize=address,undefined -fno-omit-frame-pointer' \
  -DCMAKE_EXE_LINKER_FLAGS='-fsanitize=address,undefined'
cmake --build /tmp/exam-scrum19-asan --parallel
ctest --test-dir /tmp/exam-scrum19-asan --output-on-failure
python3 tests/client_cli_test.py --binary /tmp/exam-scrum19-asan/bin/exam-client -v
```

CMake cache source override chỉ dùng source cJSON pin sẵn; không sửa vendor hoặc
bỏ checksum. Cảnh báo deprecated sprintf trong vendor cJSON trên SDK macOS mới
không là thay đổi code nhóm hoặc lý do hạ -Werror của nhóm.

## Giới hạn và bàn giao

PASS phần client C của PT-12/25; AC-24/25/FR-10/13 toàn ứng dụng còn cần Electron
main/preload/pending registry (T50), auth/dispatcher thật và reconnect/resume (T27).
Không có tự reconnect, auto-resume, durable draft, DB/handler/UI mới hoặc nghiệm
thu LAN hai máy/tải 50 người trong ticket này. TX partial/EAGAIN/EINTR dùng module
đã kiểm; bộ client không tự chứng minh mọi lịch kernel có thể xảy ra.

Consumer T50 nhận CLI/private IPC và snapshot local.status; T27 nhận state/token
C RAM và vòng I/O để tiếp tục reconnect. Hoàng Quân review code/contract và bằng
chứng trước merge; tự kiểm không thay human approval hoặc tự chuyển Jira Done.
