# SCRUM-41 — Electron–client C

Ngày kiểm: 09/12/2026. Branch `feature/SCRUM-41-electron-client-bridge` từ main
`ad567385be3054d4fa4b0e6a056d3f59467ce397`. SCRUM-39 giữ nguyên trên branch riêng
`feature/SCRUM-39-business-dispatcher`, commit `a09d3f1`; không cherry-pick/merge
hoặc mang dispatcher chưa merge vào ticket này.

## Phạm vi và nguồn

EXAM-T50, FR-10/13; AC-24/25, PT-12/25; 02 §4/6, 03 §9/12/16.4.
Giữ kiến trúc, V03, wire và phân công: chỉ C mở TCP; main/preload làm cầu nối.
Không thêm dependency, codec framework, backend handler, local DB/draft hoặc UI thi.
API/ownership/budget và checkpoint bảo vệ ở
[desktop bridge](../../apps/desktop/src/main/README.md).

## Kết quả chạy

macOS arm64, Node 24.15.0, Apple Clang 21, CMake 4.4, libsodium 1.0.22.
Electron 45.2.1 có Node nội bộ 24.22.1; test/business dùng Node bên ngoài đã pin.

| Lệnh | Kết quả thực |
| --- | --- |
| `npm run check` | PASS typecheck hai workspace và build desktop/business |
| `npm run test:desktop` | 24/24 PASS, 0 skip; pipe/process và C binary/TCP loopback thật |
| `npm run test:validation --workspace @exam/desktop` | 6/6 PASS, vectors dùng chung và source guard |
| `npm run test:desktop:electron` | PASS hai lượt Electron thật, cửa sổ `show:false`, profile tạm, renderer React/preload sản phẩm; child fixture và binary C thật |
| `cmake --preset dev -DFETCHCONTENT_SOURCE_DIR_CJSON_SOURCE=.../build/dev/_deps/cjson_source-src` + `cmake --build --preset dev --parallel` | PASS, dùng cache cJSON đã có, không đổi C source |
| `ctest --preset dev` | 10/10 PASS sau khi cho phép bind loopback; lần sandbox ban đầu 3 test mạng bị EPERM, không tính là lỗi source |
| `git diff --check`, kiểm whitespace file mới và link local đã sửa | PASS |

Smoke Electron kiểm API không có require/ipcRenderer/send tùy ý, source khác
WebContents bị từ chối, status UI từ bridge, subscription/unsubscribe, reload
giữ nguyên request/op ID và PID child. Case cửa sổ sai source sinh diagnostic
`Invalid desktop request` cố định là kết quả dự kiến; không log credential/body.
Lượt thứ hai của smoke dùng chính binary C và kiểm một TCP sau reload. Hai suite
dùng chung peer `tests/fixtures/tcp-exam-peer.mjs` trong workspace desktop, không
copy server test. Peer TCP vẫn là fixture; không gọi đây là nghiệm thu auth server
hoặc luồng thi hoàn chỉnh.

Linux: image sẵn `exam-scrum17-linux-check:local`, ID
`sha256:54e480e7a1e556fa7cc1c47165bd6f125d33a6d0ac3603bdb97cb6859b75f203`,
Node 24.15.0, Debian bookworm. User 65534, repo mount chỉ đọc, `--network none`;
C build và fixture/data trong `/tmp` container. **30/30 PASS, 0 skip** (24 bridge
+ 6 validation); không chạy GUI Electron Linux trong image này.

Lệnh tái lập từ repo root, sau khi host đã compile test TypeScript/native:

```sh
docker run --rm --network none --user 65534:65534 \
  --mount type=bind,source="$PWD",target=/repo,readonly --workdir /repo \
  exam-scrum17-linux-check:local sh -c '
    cmake -S /repo -B /tmp/exam-build \
      -DFETCHCONTENT_SOURCE_DIR_CJSON_SOURCE=/repo/build/dev/_deps/cjson_source-src &&
    cmake --build /tmp/exam-build --parallel 4 &&
    EXAM_CLIENT_BINARY=/tmp/exam-build/bin/exam-client node --test \
      apps/desktop/tests/client-stream.test.mjs \
      apps/desktop/tests/client-bridge.test.mjs \
      apps/desktop/tests/validation.test.mjs
  '
```

`EXAM_CLIENT_BINARY` chỉ là tùy chọn test để dùng binary Linux trong container;
main sản phẩm chọn executable từ app/resources, không từ renderer hoặc biến này.

## Các ca trọng yếu

- RX: header 1+3, payload nhiều chunk; hai frame và nửa header; EOF sạch/dở;
  0/1/65537/UINT32_MAX, UTF-8 lỗi, duplicate key, sai chiều IPC bị chặn. Nhường
  lượt sau 16 frame và giữ thứ tự đủ 40 frame; không cấp phát theo length sai.
- TX: 4 frame 260808 byte vẫn nhận, frame thứ năm vượt 256 KiB bị từ chối;
  32 slots, tính cả write đang bay, write=false đợi drain, EPIPE không crash.
  Buffer chưa write được wipe lúc stop, buffer Writable chỉ wipe sau callback.
- Pending: cap 32 gồm UNKNOWN; snapshot copy/metadata, không password/token;
  NONE trước write, UNKNOWN sau forward/child chết. Không tự replay, không báo
  lưu giả. Lỗi correlation/token trong body khiến bridge dừng và không relay.
- Context: logout intent chặn save ngay cả khi 32 pending; status/LOGIN đã xếp
  hàng không mở lại auth; terminal login/logout ACK vẫn được nhận đúng request.
  Response save user cũ không chuyển body/resource/selection sang user mới.
- Lifecycle: version sai/spawn lỗi/ready timeout 5s, graceful shutdown,
  TERM→KILL khi child không thoát. Regression stdin đóng trước stdout vẫn đọc
  ACK cuối và chờ close thật; đã gặp và sửa qua kiểm Linux. Burst 17 ACK save +
  shutdown vượt budget 16 frame vẫn được drain đủ trước EOF.
- Tích hợp C: spawn binary vừa build với config tạm, hello, login qua peer fixture
  và C lọc token, save ID INT64_MAX, logout có ACK và dừng sạch. TCP chỉ do C mở.
- Electron thật: API/source/subscription/reload như bảng trên; test không đưa
  cửa sổ ra trước hoặc dùng profile người dùng. Shell status đọc snapshot với
  sequence; local.status không phát vòng notification tự kích hoạt vô hạn.

## Tái sử dụng và giới hạn

Tái sử dụng parser V03, guard UTF-8/JSON/depth/duplicate/envelope/schema và
`assertIpcSource` từ SCRUM-12; Buffer BE, crypto randomBytes, spawn/Node streams,
contextBridge/ipcRenderer theo API chuẩn. Stream IPC cần queue cap riêng, không
dùng BP credit/control pool hoặc kéo code SCRUM-39 chưa merge sang đây.
Không viết lại endian/JSON/crypto hoặc thêm thư viện chỉ để tránh state framing.

PASS phần bridge của AC-24/PT-12 và local lifecycle của PT-25. **Chưa nghiệm thu
toàn AC-24/25, FR-10/13 hoặc PT-25**: khôi phục state/attempt/receipt sau reload,
reconnect/resume, instance đổi trùng ID, logout offline/mất ACK đầy đủ thuộc
T27/T62 và các consumer. Bộ test chưa chứng minh quyền server/DB thật, phòng/bài,
LAN hai máy, tải 50 người hoặc bộ cài. UI auth/phòng/thi tiếp tục ở T13/T52/T57.

Registry UNKNOWN chỉ giữ RAM có giới hạn; không có API reconcile/retry trong
ticket nền này. Khi đầy từ chối request mới/NONE, không tự quên op để chạy mutation
mới. Child lỗi không tự respawn; người dùng mở lại app và phải sync theo C03.
Không dùng việc mở lại app như bằng chứng dữ liệu chưa ACK đã rollback.

Chờ review chéo Hoàng Quân trước merge; bằng chứng tự kiểm không là human approval
hoặc tự động chuyển Jira Done. Việc merge/cập nhật Jira theo workflow của nhóm.
