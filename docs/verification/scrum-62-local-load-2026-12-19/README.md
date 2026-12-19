# SCRUM-62 — Kiểm tải local ngày 19/12/2026

Các bảng đầu ghi lại bảy lượt **trước sửa logger**, kiểm tải thật qua TCP với server C, Node và SQLite. Phần tải và DB đều PASS nhưng trace còn thiếu dòng. [Bảy lượt chạy lại sau sửa](#chạy-lại-sau-sửa-mutex-queue-ram) đã đủ trace và 0 log drop. **PR chuyển Ready for review theo xác nhận của Minh Quân; LAN/hai Electron kiểm sau, chưa đánh SCRUM-62 Done.**

## Môi trường và cách chạy

- Một máy Apple M5, 10 logical CPU, 16 GiB RAM. Bot Python 3.11 chạy trên macOS; server trong Docker Debian 12/Linux aarch64, VM dùng chung 10 vCPU và khoảng 7,75 GiB RAM. Đây là hai môi trường trên cùng phần cứng, không phải hai máy LAN.
- Server dùng Node 24.15.0, SQLite 3.51.3, GCC 12.2.0 và CMake 3.25.1. Build C11 với `-Wall -Wextra -Wpedantic -Werror`, không đặt build type hoặc cờ tối ưu. Snapshot gồm HEAD `257b6d1` và main `7208960` đã resolve, chưa commit; SHA-256 source archive ở [summary.json](summary.json). Không gán lượt chạy này cho riêng HEAD cũ.
- Từng lượt seed S vào DB mới, chạy server trên cổng Docker riêng `127.0.0.1:15562`, gắn cùng run ID cho server và driver. Giữ default V03, scrypt và độ bền SQLite; chỉ đổi bind/port/path test. Không tác động DB hoặc app đang dùng.
- Dùng trực tiếp `make_plan` → `Schedule` → `driver.run(groups=..., auth_accounts=...)` và behavior SCRUM-59. Không rút ngắn thời lượng hoặc khoảng gửi. Lịch 180 saves/bot, read 5 giây, ping 10 giây, bài 1.200 giây; seed lịch là 42. Giữa các lượt nghỉ 60 giây.
- Sampler hiện có lấy mẫu 1 giây từ trước tải đến sau drain: 931 mẫu/lượt thi và 71 mẫu/lượt login; không lỡ mẫu. NIC là `eth0` ảo của container; `vda` là disk toàn Docker VM, có thể gồm I/O khác. CPU tính theo một logical CPU. Peak trong bảng gồm cả setup/login, là peak quan sát qua mẫu 1 giây.
- Dừng server sạch trước khi mở DB read-only và chạy `verify_exam.verify`, `PRAGMA integrity_check`; ghép trace/tài nguyên bằng `report.enrich`. Không sửa code sản phẩm hoặc hạ tiêu chí để làm lượt chạy đạt.

## Thi và login xen tải

Các số latency dưới đây chỉ lấy logical `answer.save` trong cửa sổ steady. Mỗi lượt đều không retry, không missed slot, không lỗi BUSY/timeout bất ngờ. Bot đã lấy đề, lưu/đổi lựa chọn, nộp và đọc kết quả sau kết thúc phòng.

| Lượt | Run ID | ACK lưu | p95 / p99 / max (ms) | RAM C+Node (MiB) | Đối soát DB |
| --- | --- | --- | --- | --- | --- |
| 5 bot | `b339b06731ce7bc996bce9ad5acf310a` | 900/900 | 11.58 / 16.38 / 35.69 | 74.67 | PASS |
| 20 bot | `f6fb5c2628d34fa027abc688105325b4` | 3600/3600 | 9.93 / 15.46 / 69.22 | 131.32 | PASS |
| 50 bot | `47a8ee094befb364c819b098b357d442` | 9000/9000 | 9.85 / 16.08 / 219.49 | 132.46 | PASS |
| 50 bot + login xen | `15153fefe97a2c9a6f985f908bd45349` | 9000/9000 | 9.43 / 16.35 / 292.12 | 132.57 | PASS |

Lượt 5/20 là ramp (`preview`), không áp gate 50 người. Hai lượt 50 bot đều đạt gate latency local p95≤250 ms và p99≤1.000 ms. Mỗi lượt 50 bot có 50 bài, 1.500 snapshot items, 1.500 ACK lưu mới nhất khớp DB/receipt/revision/fingerprint và điểm được verifier đối soát; activity được giải phóng. Verifier kiểm các ACK mới nhất và nộp bài theo contract của nó, không diễn giải thành đã kiểm mọi biên lỗi hoặc mọi receipt lịch sử.

Lượt xen tải đăng ký trước 10 USER riêng qua `auth.register`. Có đủ **87/87 login ACK**, từ giây 30 đến 890, cách nhau 10 giây; mỗi username cách 100 giây. Login p95 149,01 ms, max 216,65 ms; không retry hoặc lỡ slot. `state.get` xác nhận activity NONE sau từng login; DB sau lượt có **0 attempt và 0 activity** thuộc nhóm auth. Nhóm thi vẫn đủ 50 người và 9.000 saves.

## 50 login đồng thời

Các lượt này không tạo phòng/bài. Cả ba đều có 50 login thành công, DB không có attempt/activity, integrity check `ok`.

| Lượt | Run ID | Hoàn tất cả đợt (s) | Lệch thời điểm gửi (ms) | RAM C+Node (MiB) |
| --- | --- | --- | --- | --- |
| 1 | `b652ea3bae495b8ee72334af3c4a7006` | 4.398 | 1.482 | 132.49 |
| 2 | `7d4a1c65bdf0c9841d13942401d088c2` | 4.216 | 1.179 | 132.74 |
| 3 | `160c09dd38694dd4271eca07f6216419` | 4.331 | 1.432 | 133.06 |

Cả ba đạt ngưỡng đo local 50 login≤60 giây và lệch gửi≤100 ms. Counter quan sát được: auth running tối đa 1, waiting tối đa 49; CPU Node peak khoảng 101% của một logical CPU trong lúc hash. Đây không phải 50 hash chạy đồng thời.

## Giới hạn của các lượt trước sửa

**Trace server: BLOCKED ở cả bảy lượt.** Client nhận đủ ACK, các lượt thi đối soát DB PASS, nhưng C logger báo drop; không đủ correlation cho mọi request ở các mốc server. Node báo dropped-log bằng 0. Số dòng C báo bỏ lần lượt theo các lượt trong `summary.json`: **118, 263, 8, 9, 11, 581, 586**. Không lấy latency client hoặc oracle PASS thay bằng chứng trace đầy đủ.

Ở snapshot trước sửa, logger cho phép bỏ dòng khi producer không lấy được trylock, queue đầy hoặc sink lỗi. Counter chung chưa phân biệt từng nguyên nhân; riêng bảy lượt này chưa phân loại được mỗi drop. Phần chẩn đoán và sửa sau đó được ghi bên dưới; các kết quả cũ được giữ nguyên.

- Chưa có LT-01 bằng hai Electron trên hai máy; chưa có máy phát tải tách khỏi server qua LAN thật, số đo link/RTT/NIC vật lý và ba lượt LAN của các LT chính. Ba lần login local không thay ba lần LAN; hai lượt thi 50 người là hai workload khác nhau, không phải ba lần lặp cùng ca.
- Burst save/phát đề/submit/deadline của SCRUM-72 và reconnect/M/expiry của SCRUM-73 không được nhận đạt từ các lượt này. Handoff SCRUM-63 dùng đúng run ID và bản DB đã dừng; kết quả verifier tự chạy ở đây không thay review chéo hoặc đóng ticket của Hoàng Quân.
- Không đánh PASS cho AC-15/AC-16, LAN hoặc toàn SCRUM-62 từ các lượt này; `full_exam: PASS` của driver chỉ phản ánh luồng NET đã chạy. Khi có hai máy, chạy lại theo [runbook](../../../tools/load/README.md#chuẩn-bị-ca-steadylogin-linuxlan--scrum-62) với logger đã sửa và bàn giao raw theo run ID.

## Bằng chứng và tái hiện

[summary.json](summary.json) giữ số liệu, coverage, peak/counter, cấu hình môi trường và SHA-256 của từng driver report, report ghép, resource report, oracle, config và DB test. Raw không đưa vào Git vì gồm DB/log và dung lượng lớn.

Bộ raw local: `test-results/scrum-62-local-load-2026-12-19/raw-evidence.tar.gz`. Archive gồm snapshot source, hai script điều phối ca test, config, driver/combined/resources/oracle JSON và DB/log sau dừng server. Mật khẩu rõ được tạo ngẫu nhiên trong RAM và truyền qua stdin, không lưu trong report/argv/archive; DB test chứa hash mật khẩu theo triển khai hiện hành. Thư mục cùng cấp giữ checksum archive và summary để bàn giao; không chạy lại apply Jira.

Lệnh build Linux của lượt này (cJSON tái sử dụng từ cache hiện có):

```sh
cmake -S . -B build/dev -DFETCHCONTENT_SOURCE_DIR_CJSON_SOURCE=/cjson
cmake --build build/dev --parallel 4
```

Các lệnh CLI tương ứng steady/login/xen tải, seed và sampler ở runbook; script điều phối chỉ ghép các API/tool đó với DB tạm. Để kiểm lại oracle sau khi giải nén, từ repo dùng Python 3.11:

```sh
python3.11 tools/load/verify_exam.py \
  --db /absolute/extracted/RUN_ID/raw/test.sqlite3 \
  --trace /absolute/extracted/RUN_ID/driver.json
```

Lệnh oracle áp dụng cho bốn lượt thi. Ba lượt login chỉ kiểm integrity và không có attempt/activity. Mọi con số trên là kết quả môi trường đã ghi, chưa xác lập cấu hình tối thiểu hoặc bảo đảm latency trên LAN khác.


## Chạy lại sau sửa mutex queue RAM

Chẩn đoán trên bản source tạm có thêm counter ghi nhận **108 drop trong 5 ca ngắn, đều do trylock trả EBUSY**; không có queue full hoặc sink lỗi. Queue cao nhất chỉ 83/1024 record và 22.910 byte/1 MiB. Đây là phép chẩn đoán riêng, không phải số đo hiệu năng và không phân loại ngược từng drop của các lượt cũ.

Theo xác nhận của Minh Quân, enqueue dùng `pthread_mutex_lock` cho queue RAM. Producer có thể chờ mutex; worker vẫn nhả mutex trước I/O file. Giữ nguyên một worker, FIFO, cap, rotation và cách drop khi queue đầy/sink lỗi; không hứa thời gian chờ cố định. Chi tiết tại [hợp đồng logger](../../../src/server/bridge/README.md#log-và-stderr--scrum-37).

### Kết quả sau sửa

Cùng môi trường, cấu hình, seed S, lịch và thời lượng như các lượt trước; mỗi lượt dùng server/DB/run ID mới. Thứ tự: ba đợt login, sau đó 5→20→50 và 50 có login xen; nghỉ 60 giây giữa các lượt. Source dùng để build/đo được pin trong [log-lock-summary.json](log-lock-summary.json). Sau khi bắt đầu đo chỉ chỉnh comment/Doxygen và tài liệu; CTest được chạy lại trên source cuối cùng.

**Cả bảy lượt: tải PASS, trace PASS, C/Node cùng ghi nhận 0 log drop, 0 record JSON sai và 0 mẫu tài nguyên bị lỡ.** Các ca thi đủ 900 giây, không retry, missed slot, BUSY hoặc timeout; DB sau dừng sạch đối soát PASS và integrity_check=ok.

| Lượt | Run ID | ACK lưu | p95 / p99 / max (ms) | RAM C+Node (MiB) | Request đủ trace / commit khớp |
| --- | --- | --- | --- | --- | --- |
| 5 bot | `917c2bd305aa43514c8301317301732e` | 900/900 | 12.53 / 60.81 / 240.82 | 74.71 | 1872 / 912 |
| 20 bot | `187e47894985bd9b578468a974293be1` | 3600/3600 | 9.52 / 11.32 / 51.95 | 80.67 | 7482 / 3642 |
| 50 bot | `cee8c155f2a99cc5df8e0ddcbe2775e1` | 9000/9000 | 9.16 / 12.71 / 82.73 | 131.96 | 18702 / 9102 |
| 50 bot + login xen | `3bae31085a2529de777c0fbaac2b46e2` | 9000/9000 | 9.41 / 13.53 / 120.23 | 145.63 | 18876 / 9102 |

Hai ca 50 người đều đạt gate local p95≤250 ms, p99≤1.000 ms và RAM quan sát dưới 256 MiB. Không xem dao động trước/sau là bằng chứng mutex làm nhanh hơn: đây là các lượt trên một máy dùng chung tài nguyên, không phải phép A/B kiểm soát nhiễu. Ca 5 bot có p99 cao hơn lượt cũ; giữ nguyên số đo trong bảng. Ramp 5/20 không mang nhãn nghiệm thu 50 người.

Ca xen tải có đủ **87/87 login ACK**, p95 140,03 ms, max 268,18 ms; không retry/lỡ slot. Sau từng login, state.get xác nhận activity NONE; DB cuối có 0 attempt và 0 activity của nhóm auth. Hai DB 50 người vẫn có đủ 50 bài, 1.500 snapshot items và 1.500 ACK lưu mới nhất được verifier đối chiếu. Độ phủ oracle giữ đúng giới hạn đã nêu ở phần trước.

Ba đợt 50 login đều trace PASS/0 drop; DB không có attempt/activity và integrity_check=ok:

| Lượt | Run ID | Hoàn tất (s) | Lệch gửi (ms) |
| --- | --- | --- | --- |
| 1 | `dec8eb7f807a34b2db493ad3cecd0e54` | 4.631 | 1.373 |
| 2 | `19ed28e01e08e48a0c71769606f59223` | 5.402 | 1.572 |
| 3 | `954864c7cf38d519969f3e0ba621b155` | 5.100 | 0.690 |

### Regression và tự kiểm

| Kiểm tra | Kết quả |
| --- | --- |
| Queue còn chỗ nhưng mutex bị giữ có chủ đích | Bản trylock tạm FAIL đúng assertion; bản mutex_lock PASS, nhận/ghi đúng một dòng và không drop. Hook chỉ có trong EXAM_LOG_TESTING. |
| Queue đầy, sink lỗi, rotation, stderr budget/EOF, shared vectors | Giữ các test hiện có; rotation không còn cần vòng retry che drop lúc khởi động. |
| CMake build + CTest trên snapshot sửa logger | macOS 10/10, Linux 10/10 PASS. Lượt đầu trong sandbox bị chặn bind socket; các kết quả này là lượt chạy lại với quyền loopback. |
| `python3.11 -m unittest discover -s tools/load -p 'test_*.py' -v` | macOS 38/38, Linux 38/38 PASS. |
| `node --test apps/business/tests/log.test.mjs apps/business/tests/load-metrics.test.mjs` | macOS 8/8, Linux 8/8 PASS, Node 24.15.0. |
| `verify_exam.py --db ... --trace ...` trên bốn bản DB đã dừng | 4/4 PASS; kiểm lại hash artifact của cả bảy run đạt. |
| `python3 tools/jira/prepare_backlog.py` | PASS_LOCAL_VALIDATION: 65 ticket, 101 dependency edges, không cycle; Jira mutations=0. |

### Tính tương thích với main

Bản bàn giao đã ghép main `43aaae3` (SCRUM-55), giữ nguyên phần quản trị và validator dùng chung. Kiểm lại trên macOS/Node 24.15.0: `npm run check` PASS, CTest 10/10, harness 38/38, desktop bridge/DTO 53/53 và business log/metrics/ngân hàng 14/14 PASS. Harness có ca C→Node→SQLite thật trên DB tạm. Chưa chạy lại toàn bộ lượt tải 900 giây sau lần ghép này; các số đo dài phía trên vẫn thuộc source snapshot đã pin.

Bộ raw mới: `test-results/scrum-62-local-load-2026-12-19/raw-evidence-log-lock.tar.gz`, chứa source snapshot, script điều phối, các report/config/DB/log và log kiểm thử; không đưa raw/DB vào Git. Bộ raw cũ giữ nguyên. SHA-256 bộ mới: `b3ebed2110930af40415e52250fcb0a558acb4bee2713cabffba24c65c907fc2`.

**Giới hạn còn lại:** toàn bộ là local preflight trên một máy vật lý; chưa có LAN thật, hai Electron trên hai máy hoặc ba lượt LAN của từng LT chính. Chưa nhận đạt SCRUM-72/73, chưa đóng SCRUM-62 hoặc thay đối soát/review chéo của Hoàng Quân.
