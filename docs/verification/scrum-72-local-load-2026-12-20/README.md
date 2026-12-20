# SCRUM-72 — kết quả tải local

**Phần công cụ đã triển khai; chưa đủ điều kiện nghiệm thu toàn bộ tải.** Ba
lượt burst submit và ba lượt deadline đạt. Steady kèm burst có hai lượt PASS,
một lượt FAIL do request còn pending làm lỡ slot. Giữ nguyên lượt FAIL, không
chạy lượt khác để thay thế. LAN và hai Electron chưa kiểm trong ticket này.

Số liệu, run ID đầy đủ, source SHA-256, oracle gốc/kiểm lại và checksum từng
artifact nằm trong [summary.json](summary.json). Bảng dưới rút gọn run ID để đọc;
không suy PASS toàn FR-13 hoặc AC-15/16 từ một phép đo thành phần.

## Môi trường và cách chạy

- Generator Python 3.11 trên macOS arm64; Apple M5, 10 logical CPU, RAM 16 GiB.
  Server trong Docker Debian 12/Linux arm64 trên cùng máy, không phải hai máy LAN.
- Node 24.15.0, SQLite 3.51.3, GCC 12.2.0, CMake 3.25.1; build C Debug, C11 và
  `-Wall -Wextra -Wpedantic -Werror`. cJSON 1.7.19, libsodium Linux 1.0.18.
- Base Git `13259d3`; các lượt dùng working snapshot chưa commit, ghi hash archive
  trong summary. Snapshot trước/sau sửa drain được phân biệt; C/Node sản phẩm
  không đổi giữa hai snapshot. Không gán kết quả tải cho riêng base commit.
- Mỗi lượt seed S vào DB test mới; 50 USER riêng, cùng run ID với server. Mac nối
  `127.0.0.1:15572` tới C server `5550` trong container. Không dùng DB/app thật.
  Giữ V03, scrypt, SQLite WAL/FULL; giữa các lượt nghỉ ít nhất 60 giây.
- Dùng `make_plan` → `Schedule` → `driver.run(groups=...)`, cùng code với CLI
  [runbook SCRUM-72](../../../tools/load/README.md#burst-nhận-đủ-đề-và-tự-hết-giờ--scrum-72).
  `--burst-save`: 20 đợt ngoài 9.000 steady saves; `--scenario burst-submit`:
  ca 50 bài OPEN mới; `--scenario deadline`: bài đúng 900 giây, không submit/end.
  Seed lịch 42, phase burst được chọn trước run; không điều chỉnh sau khi thấy latency.
- Sampler Linux lấy mẫu 1 giây, cả C/Node: RSS/CPU, queue, disk `vda`, NIC `eth0`.
  NIC là mạng ảo, disk là toàn Docker VM và có thể gồm I/O khác. Peak RSS gồm setup,
  là peak quan sát theo mẫu, không hứa bắt mọi đỉnh ngắn hơn một giây.

## Steady 900 giây kèm 20 burst save

Mỗi lượt dùng bài 1.200 giây. Mẫu steady và burst tách riêng; không retry.

| Lượt / run ID | Steady ACK / 9.000 | p95 / p99 (ms) | Burst | RAM C+Node (MiB) | Kết quả |
| --- | --- | --- | --- | --- | --- |
| 1 · `6913ee20…` | 9.000 | 9,24 / 13,57 | 20/20 đủ 50 ACK; max 92,07 ms | 132,58 | PASS |
| 2 · `bbefb33b…` | 8.995 | 9,62 / 55,04 | Đợt 10 chỉ gửi được 8/50 | Không đủ bằng chứng | **FAIL** |
| 3 · `d9a7b39c…` | 9.000 | 8,98 / 22,44 | 20/20 đủ 50 ACK; max 70,88 ms | 132,52 | PASS |

Hai lượt PASS có burst skew tối đa 5,11/6,77 ms, dưới ngưỡng 100 ms. Oracle kiểm
50 bài, 1.500 snapshot items và latest ACK/receipt/revision/fingerprint/điểm đúng;
activity được giải phóng. Trace gate PASS, C/Node dropped-log bằng 0.

**Lượt 2 chưa đạt, dù percentile của các ACK nhận được thấp.** Quanh giây 381–382,
42 burst slot và 5 steady slot bị `PENDING`. Trace cùng clock Node cho thấy một
`room.get` mất 1.248,744 ms; RTT client khoảng 1.771 ms, kéo theo các request chờ.
Không có response lỗi hay UNKNOWN, nhưng chỉ gửi được 8.995 steady saves nên
không đủ denominator. Không coi 8 ACK của đợt lỗi là 50 ACK trong 698 ms.

Không nộp/kết thúc khi workload đã FAIL; DB giữ RUNNING để chẩn đoán. Oracle toàn
bài là NOT_APPLICABLE. Kiểm đọc riêng sau dừng xác nhận 9.953 save ACK đều có
receipt đúng fingerprint, 1.500 latest answers khớp DB; integrity `ok`, không lỗi
FK. Đây chỉ là bằng chứng ACK đã lưu, không thay nghiệm thu nộp/chấm/công bố.

Helper cũ hủy sampler khi workload FAIL, nên không còn bộ mẫu tài nguyên đầy đủ
của lượt 2; không thể khôi phục mẫu đã mất. Sampler nay lưu mẫu hoàn tất khi
task bị hủy hoặc đọc process lỗi, giữ FAIL và nguyên nhân trong file. Runner cần
chờ sampler trong `finally` trước dừng server, không thay file bằng report rỗng;
[runbook](../../../tools/load/README.md) ghi cách dùng. Đây là sửa công cụ đo,
không thay code sản phẩm hoặc kết quả lượt cũ.

### Chẩn đoán riêng khoảng dừng `room.get`

Trace cũ cho thấy cùng khoảng lỗi, generator macOS trễ lịch tối đa 298,04 ms,
Node có hai mẫu event-loop lag 300,094/367,986 ms; C cũng có những khoảng không
ghi nhận hoạt động dài hơn nửa giây. Đây là dấu hiệu trì hoãn trên nhiều tiến
trình, chưa chứng minh nguyên nhân do máy/Docker, SQL hay GC. Khoảng
dispatch→response 1.248,744 ms bao gồm cả thời gian Node không được cấp CPU,
không đồng nghĩa SQL thực thi liên tục trong từng ấy thời gian.

Ca riêng `d5ddaf5898a4dce58df9f7134ea8289c` chạy 60 giây trên cùng loại môi
trường, seed S mới và 50 bot; cổng thử `15573`, container riêng đã dọn. Dùng lại
snapshot runtime trong summary; chỉ gắn observer tạm qua Node `--import` để đo
`performance.now`, `process.threadCpuUsage` và GC, đếm truy vấn trong
`RoomService.handle('room.get')`. Observer có overhead, không nằm trong code
sản phẩm và không đo toàn bộ envelope/response encode như marker dispatcher.

| Kiểm tra chẩn đoán | Kết quả |
| --- | --- |
| 600 save thường, 100 save burst, 600 read và 300 ping | PASS; không lỡ slot |
| Hai burst save | 68,04 / 65,00 ms; skew tối đa 3,87 ms |
| `room.get`: p99 / max thời gian trôi qua | 5,13 / 15,04 ms |
| `room.get`: p99 / max CPU thread | 5,02 / 14,66 ms |
| GC dài nhất quan sát trong ca | 5,21 ms |
| Oracle DB / trace / sampler | PASS / PASS / PASS; 76 mẫu tài nguyên |

Mỗi lần đọc phòng chạy 206 truy vấn nhỏ, gồm đọc roster và kiểm phiên từng
thành viên. `EXPLAIN QUERY PLAN` trên DB lượt lỗi xác nhận room/user/activity
dùng primary key; membership/roster/attempt dùng index có sẵn, không phát hiện
thiếu index trên các đường tra này. Ca ngắn không tái hiện khoảng dừng hơn một
giây, cũng không loại trừ lỗi gián đoạn hoặc phụ thuộc thời gian chạy dài.

**Nguyên nhân gốc vẫn chưa xác định** do lượt FAIL không giữ mẫu CPU/GC/scheduler
cần thiết để phân biệt xử lý thật, I/O wait hoặc process/VM bị ngừng cấp CPU.
Giữ code sản phẩm, quyền/phiên, cap, WAL/FULL và quy tắc PENDING. Không thêm
cache/thread/dependency hoặc coi giảm truy vấn bằng JOIN là bản sửa đã được
chứng minh. Khi cần tái hiện tiếp, dùng ca ngắn cùng phép đo CPU/SQL/GC và mẫu
process để khoanh chỗ chậm trước; chưa chạy lại các lượt tải dài.

Ca này chỉ là chẩn đoán, không thêm vào ba lượt LT-03 và không thay lượt FAIL
bằng PASS. `summary.json` giữ số liệu chẩn đoán riêng, checksum và nơi lưu raw.

## Burst submit và nhận đủ đề

Mỗi lượt dưới là 50 bài OPEN mới, mọi save đã ACK/sync trước barrier. Không lấy
submit lại bài FINALIZED làm ca mới. Oracle và trace đều PASS.

| Run ID | Submit: đầu gửi → ACK cuối (ms) | Skew (ms) | Start → bot cuối đủ trang (ms) |
| --- | --- | --- | --- |
| `3d086407…` | 157,58 | 1,75 | 112,00 |
| `61667e4e…` | 71,23 | 2,02 | 74,91 |
| `9f2d12d4…` | 693,07 | 9,47 | 1.768,44 |

Ba lượt đều đạt submit ≤2 giây, skew ≤100 ms và nhận đủ đề ≤2 giây. Đo start bằng
cùng clock generator, gồm ACK start, state và **mọi trang** của cả 50 người;
payload bộ S khoảng 32 KiB/người được ghi riêng. Không gọi đây là latency render UI.

## Deadline 900 giây dưới tải S

Scheduler giữ tải ghi sát hạn, không chừa khoảng nghỉ ghi 5 giây trước phép đo.
Cửa sổ sau setup khoảng 899 giây, counts được xác định theo remaining/phase trước
khi gửi; không gọi đây là LT-02 đủ 9.000 saves/900 giây. Drain chỉ chờ request đã
gửi. Cả ba lượt không có submit/room.end, không retry hay missed slot.

| Run ID | Thời lượng bài | Sau deadline → commit (ms) | Write mới sau hạn | Oracle / trace |
| --- | --- | --- | --- | --- |
| `2b03d36e…` | 900 s | 18 | 50/50 bị từ chối đúng | PASS / PASS |
| `cc6c615c…` | 900 s | 36 | 50/50 bị từ chối đúng | PASS / PASS |
| `dd0ae9b5…` | 900 s | 13 | 50/50 bị từ chối đúng | PASS sau sửa oracle / PASS |

Timing dùng hai mốc monotonic Node, độ phân giải 1 ms. Record chỉ ghi sau COMMIT
thật; rollback không phát thành công giả. Oracle kiểm TIME_EXPIRED, cùng timestamp
chốt với phòng, không receipt submit, điểm và latest ACK đúng, activity đã nhả.

Ở lượt cuối, UTC `ended_at` sớm hơn UTC `deadline_at` 25 ms trong khi monotonic
commit trễ hạn 13 ms. Oracle ban đầu so thứ tự UTC nên báo FAIL sai. Đã bỏ điều
kiện đó theo 02 §5.2/04 §8, thêm regression UTC lùi và kiểm timestamp giữa các bài.
Không đổi timer hay ngưỡng ≤1 giây. File oracle gốc FAIL vẫn giữ; kiểm lại bằng
`oracle-rechecked.json` trên cùng DB read-only, checksum DB trước/sau không đổi.
Verifier SHA và patch riêng được lưu cùng raw; các ca dữ liệu hoàn tất khác cũng
được kiểm lại. Không sửa raw/DB để đổi kết quả.

## Regression, chẩn đoán và giới hạn

- macOS/Linux: 47 harness tests PASS, gồm C→BP→Node→SQLite thật với 5 bot/deadline
  60 giây; ca ngắn chỉ kiểm công cụ. Business timer/logging: 58 tests PASS mỗi OS.
- `npm run check` PASS; native configure/build/CTest 10/10 PASS trên macOS/Linux.
  C/Node không đổi sau các kiểm này; sửa cuối chỉ ở oracle Python, regression và docs.
- Regression kiểm thiếu trang, sai clock/thiếu/trùng marker, burst thiếu ACK,
  write sau hạn, receipt/score, rollback/no-op không ghi timer commit giả, lịch
  không bỏ trống cả chu kỳ cuối. Không dùng version smoke thay nghiệm thu tải.
- Kiểm sampler bổ sung: hoàn tất bình thường, process kết thúc giữa chừng và
  workload lỗi dẫn đến hủy task. Mẫu đã hoàn tất phải còn trong file; lỗi/hủy
  không thành PASS. `PYTHONPATH=tools/load python3.11 -m unittest test_schedule
  test_exam_scenarios -v`: 28/28 PASS trên macOS. Riêng
  `test_schedule.ResourceCollectionTests`: 3/3 PASS cả macOS/Linux. Smoke subprocess
  SIGINT dùng fixture: giữ một mẫu, FAIL/CANCELLED và exit khác 0 đúng kỳ vọng.
  Kiểm tra hash xác nhận C/Node và test business không đổi trong lượt sửa sampler;
  không chạy lại tải dài hoặc các suite business/native đã PASS ở trên.
- Giữ hai pilot: một FAIL vì lịch đè lên pending, một PASS sau chọn phase trước
  run. Lượt deadline `5f1768d3…` ghi ngừng sớm 5 giây nên chỉ dùng chẩn đoán,
  không tính trong ba lượt LT-05, dù marker 17 ms và DB đúng.
- **LT-03/steady chưa đạt toàn bộ ba lượt; chưa nghiệm thu AC-16 hoặc toàn dự án.**
  Các cơ chế fault/reconnect/mixed/M và UI hai máy thuộc nguồn/ticket tương ứng.
  LAN vẫn NOT_RUN. Chưa có human approval, merge hay cập nhật Jira từ báo cáo này.

Raw nằm ngoài Git tại `test-results/scrum-72-local-load-2026-12-20/`: source
archives, helper điều phối, config/report, oracle gốc/kiểm lại, cold DB, log và
mẫu tài nguyên. Archive gốc giữ nguyên, hash ở `raw-evidence.sha256`. Ca chẩn
đoán và regression sampler được lưu thêm trong `diagnostic-evidence.tar.gz`,
hash ở `diagnostic-evidence.sha256`; không ghi đè raw của các lượt trước. Chỉ
summary đã lọc và tài liệu này được đưa vào diff, không đưa DB/log/build/credential
vào Git.
