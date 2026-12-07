# SCRUM-42 — Password scrypt async và queue giới hạn

## Mục tiêu, nguồn và phạm vi

EXAM-T51, Minh Quân triển khai, Hoàng Quân review. Nguồn: 02 §5.1/9.8/10,
03 §3/6/16.1/18.3, 04 §5.1/5.4/7 và AGENTS.md. Base `main`/`origin/main`
`c465e54`, nhánh `feature/SCRUM-42-password-hash-queue`. SCRUM-16 giữ nguyên
ở nhánh riêng `feature/SCRUM-16-server-reactor`, commit `ae7903d`.

Đầu ra là primitive password + queue, test và benchmark một job. Không thêm
handler, authority/session, transaction, BP routing, config hoặc dependency.
Xem [hợp đồng bàn giao auth](../../apps/business/src/auth/README.md) để tích hợp.

## Thiết kế và tái sử dụng

- `node:crypto.scrypt` async, `randomBytes`, `timingSafeEqual`, `node:util.promisify`;
  không tự cài KDF, random hoặc so sánh key. Typings promisify được chọn overload
  có options; N/r/p/maxmem luôn truyền tường minh, không dùng default Node.
- Validator `text`, `exactKeys`, guard `decodeJsonObject` từ SCRUM-12. Password
  8..128 byte UTF-8, không trim/normalize, không control/NUL. Hash JSON v1 có
  profile cố định, salt/key hex; không đổi schema `users.password_hash` hiện có.
- Phần tự viết là FIFO nhỏ có cap/deadline/hủy và trạng thái hoàn tất một lần;
  primitive Node không cung cấp các quy tắc admission này. Không tạo worker
  threads hoặc thư viện queue. Timer chuẩn chỉ đánh thức, clock monotonic quyết
  định hạn, kể cả khi callback về trước lượt xử lý timer.
- Một running + 64 waiting, một job/connection ID+generation. Buffer password
  thuộc queue; job chờ hủy xóa ngay, running chỉ xóa sau callback thật. Job hết
  hạn/hủy đang chạy vẫn giữ slot; callback muộn không phát completion lần hai.
- Completion chỉ đưa kết quả về consumer. Caller lưu deadline/ticket, enqueue
  completion vào dispatcher rồi kiểm lại quyền/version/hạn trước áp dụng.
  Callback consumer không throw/reenter queue. Không giữ transaction khi hash.
  Queue không phát BP response hoặc trả BP credit; các bước đó thuộc T12/T49.

## Kiểm tra trên macOS — 08/12/2026

Môi trường: macOS arm64, Node 24.15.0, OpenSSL 3.5.5, TypeScript theo lockfile.
Từ repo root với Node 24.15.0 trên PATH:

```sh
npm run typecheck:business
npm run check:business
npm run test:auth --workspace @exam/business
node --test apps/business/tests/*.test.mjs
npm run benchmark:auth --workspace @exam/business
git diff --check
```

| Kiểm tra | Kết quả |
| --- | --- |
| Typecheck/build/business version smoke | PASS |
| Auth component | PASS 14/14 |
| Toàn bộ business tests hiện có | PASS 155/155 |
| Password đúng/sai/Unicode/space, salt random, profile/hash lưu sai | PASS với scrypt thật |
| Queue dùng primitive thật hash/verify, event loop vẫn được gọi | PASS thành phần; không là LT-10 |
| 65 nhận/66 full, FIFO, một job/connection, lỗi primitive, stop | PASS với runner điều khiển |
| Hủy/timeout/late callback, cleanup, chặn job chờ đã hết hạn | PASS với clock/runner điều khiển |
| Mốc 59999/60000/60001 ms và timer đánh thức sớm đặt lại | PASS; không phải chờ wall-clock 60s |
| Whitespace | PASS |

Tests dùng dữ liệu tổng hợp, không đọc DB/credentials thật. Các ca queue dùng
fake runner/clock tách biệt với test crypto thật; không coi chúng là bằng chứng
quyền/DB/pipe thật. Test chưa xác minh có thể xóa tuyệt đối JS string/GC copies.

## Benchmark một job thật trên macOS

Lệnh `node tools/benchmark-password.mjs` sau build; chạy tuần tự ba lần, mỗi lần
một Node process mới, không hash song song giữa các lần. Profile N=65536,r=8,p=1,
salt 16 byte/key 32 byte/maxmem 96 MiB. Không in password/hash.

| Lần | elapsed ms | RSS trước (byte) | RSS sau (byte) | Peak RSS process (KiB) |
| --- | ---: | ---: | ---: | ---: |
| 1 | 184.063 | 50610176 | 118996992 | 116208 |
| 2 | 175.458 | 50413568 | 118865920 | 116080 |
| 3 | 180.805 | 50528256 | 118915072 | 116128 |

Peak là `process.resourceUsage().maxRSS` toàn process, không phải riêng workspace,
không phải tổng C+Node, không trừ RSS trước để khẳng định workspace chính xác.
Các số là đo cục bộ, không là cam kết trên máy triển khai hoặc nội suy nghiệm thu
50 login. Không giảm tham số hash để đạt chỉ tiêu tốc độ.

## Kiểm chứng Linux bằng Docker — 08/12/2026

**PASS 14/14 test auth và ba lần benchmark một job thật.** Dùng cùng JS build
trên host sau `npm run check:business`, chạy bằng Node Linux; không cài npm
package trong container, không đổi dependency/profile/code của project.

- Image: `node:24.15.0-bookworm-slim`, lấy từ Docker Official Image `library/node`.
- Digest đã dùng: `sha256:4e6b70dd6cbfc88c8157ba19aa3d9f9cce6ba4703576d55459e45efcbc9c5f5d`.
- Runtime kiểm trực tiếp trong container: Node **24.15.0**, OpenSSL **3.5.5**,
  Linux **arm64**, kernel `6.12.76-linuxkit`, thấy 10 CPU logic; `os.cpus()` trả
  model `unknown`, không suy đoán model CPU. Docker chạy trên host macOS arm64.
- Container mới mỗi lần, `--rm`, tắt mạng khi chạy và chỉ mount dist/package
  metadata/test/benchmark cần thiết ở chế độ chỉ đọc; không mount DB/credentials.
  Không giới hạn thêm CPU/RAM bằng cờ Docker; kết quả vẫn chịu ảnh hưởng VM và
  tải máy host, không phải số đo bare metal hoặc máy triển khai cuối cùng.

Từ repo root, cách tái hiện đúng image arm64 đã dùng:

```sh
npm run check:business
docker pull node:24.15.0-bookworm-slim
SCRUM42_NODE_IMAGE='node@sha256:4e6b70dd6cbfc88c8157ba19aa3d9f9cce6ba4703576d55459e45efcbc9c5f5d'
run_password_linux() {
  docker run --rm --network none --read-only \
    --mount "type=bind,src=$PWD/apps/business/dist,dst=/work/apps/business/dist,readonly" \
    --mount "type=bind,src=$PWD/apps/business/package.json,dst=/work/apps/business/package.json,readonly" \
    --mount "type=bind,src=$PWD/apps/business/tests/password.test.mjs,dst=/work/apps/business/tests/password.test.mjs,readonly" \
    --mount "type=bind,src=$PWD/tools/benchmark-password.mjs,dst=/work/tools/benchmark-password.mjs,readonly" \
    --workdir /work "$SCRUM42_NODE_IMAGE" node "$@"
}
run_password_linux --test apps/business/tests/password.test.mjs
for scrum42_run in 1 2 3; do
  run_password_linux tools/benchmark-password.mjs
done
```

Test Linux gồm crypto thật, password/format hash và các ca queue/deadline/hủy
đã nêu ở trên; phần timeout vẫn dùng clock/runner điều khiển đúng như macOS.
Toàn bộ 155 business tests chưa được chạy trên Linux trong lượt này.

| Lần | elapsed ms | RSS trước (byte) | RSS sau (byte) | Peak RSS process (KiB) |
| --- | ---: | ---: | ---: | ---: |
| 1 | 433.828 | 51322880 | 52383744 | 116568 |
| 2 | 372.336 | 51335168 | 52469760 | 116652 |
| 3 | 217.575 | 51204096 | 52338688 | 116524 |

Cả ba trả `status: hashed`, `jobs: 1`, cùng profile đã chốt. Peak RSS khoảng
113,8–113,9 MiB toàn Node process. RSS sau hash đã giảm không có nghĩa workspace
chưa từng được cấp; phải dùng peak RSS khi đánh giá tài nguyên. Ba mẫu elapsed
dao động, chưa đủ kết luận throughput hoặc p95; không nhân/chia các số này để
ghi LT-09 PASS. Yêu cầu benchmark Linux một job của EXAM-T51 đã có bằng chứng;
LT-09/LT-10 vẫn cần kiểm trên hệ thống tích hợp/máy triển khai thực tế.

## Giới hạn và bàn giao

- Linux Docker Node 24.15.0: **PASS test auth và benchmark một job** như trên;
  không thay kiểm chứng máy triển khai cuối cùng, full business suite hoặc C+Node.
- **NOT_RUN tích hợp T12/T49/T55:** register/login/admin, DB transaction, kiểm
  generation/active/auth_version tại dispatcher, BP terminal response/reservation,
  cancel theo disconnect/logout và shutdown toàn server. Chưa có server auth
  thật để nghiệm thu các luồng này; không lấy callback fixture thay bằng chứng.
- **NOT_RUN LT-09/LT-10**, LAN, 50 login burst, save latency khi đang login,
  tổng RSS C+Node; không nhận toàn AC-01/02/25 hoặc PT-04/05/20 đạt từ module này.
- Cần Hoàng Quân review chéo trước merge; commit/push/mở PR không tự nghiệm thu
  các phần tích hợp còn thiếu hoặc chuyển Jira sang Done.
