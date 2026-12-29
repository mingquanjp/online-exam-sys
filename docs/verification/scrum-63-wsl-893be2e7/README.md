# SCRUM-63 · Đối soát dữ liệu của lượt tải 50 người

[SCRUM-63 trên Jira](https://ltm-project.atlassian.net/browse/SCRUM-63)

## Đối soát độc lập trên WSL

Lượt `893be2e70e2091e963792ce0070413b4` chạy trên `main` tại `3c2beb0` với WSL, Node 24.15.0, Python 3.11, TCP loopback và DB thử mới. Dùng seed S, seed lịch 42, 50 USER riêng và kịch bản `burst-submit`. Server mang cùng `EXAM_LOAD_RUN_ID` với driver. Sau khi server thoát sạch, chạy `verify_exam.py` trên DB ở chế độ chỉ đọc.

- **50/50 ACK nộp**, không retry nộp. Driver ghi 2.252 thao tác logic được ACK trên 2.253 lượt gửi, gồm một lượt replay ở luồng khác.
- **Oracle PASS**. Đối chiếu 50 bài, 1.500 câu snapshot và 1.500 ACK lưu cuối với revision, biên nhận và điểm. Điểm tính độc lập khớp dữ liệu công bố qua TCP. Không có sai lệch toàn vẹn, khóa ngoại hoặc activity theo oracle.
- Người cuối nhận đủ trang sau khoảng **350 ms**. Đợt nộp hoàn tất trong **428 ms** với độ lệch gửi **4,24 ms**. Đây là số đo của một lượt loopback.

```sh
python3.11 tools/load/driver.py --host 127.0.0.1 --port "$PORT" \
  --profile steady50 --bots 50 --dataset S --seed 42 --timeout 12 \
  --scenario burst-submit --run-id "$RUN_ID" --accounts "$ACCOUNTS" \
  --output "$RUN_DIR/driver.json"

# Sau khi dừng server thử nghiệm và xác nhận shutdown sạch.
python3.11 tools/load/verify_exam.py --db "$TEST_DB" \
  --trace "$RUN_DIR/driver.json" > "$RUN_DIR/oracle.json"
```

[Runbook chuẩn bị tài khoản, cấu hình và thu trace](../../../tools/load/README.md)

## Kiểm tra hồi quy

- `python3.11 -m unittest discover -s tools/load -p test_profile.py -v` — **6/6 PASS**, gồm dữ liệu nhóm 50/49/30-10-10 và fingerprint không khớp.
- `python3.11 -m unittest discover -s tools/load -p test_profile_integration.py -v` — **PASS** trên launcher, TCP và SQLite thật. Ca 5 bot có login xen tải xác nhận 3 lượt login ACK, nhóm 10 tài khoản chỉ đăng nhập có 0 attempt và 0 activity. Ca deadline 60 giây kiểm khóa ghi sau hạn và đối soát bài tự chốt. Hai ca dùng lịch thử rút ngắn.

## Đối chiếu báo cáo nguồn theo run ID

| Nguồn | Kết quả trong báo cáo đã merge | Đối soát độc lập trên DB gốc |
| --- | --- | --- |
| SCRUM-62 · Steady 50 · `cee8c155f2a99cc5df8e0ddcbe2775e1` | 9.000/9.000 ACK lưu, oracle nguồn PASS | NOT_RUN |
| SCRUM-62 · Login xen steady · `3bae31085a2529de777c0fbaac2b46e2` | 9.000/9.000 ACK lưu, 87/87 login ACK và 0 bài/0 activity của nhóm chỉ đăng nhập theo báo cáo nguồn | NOT_RUN |
| SCRUM-72 · Burst save ổn định · `6913ee201c5499e9d657d29bb1dadaa7`, `d9a7b39c8fc79967399fb34fd3f2506b` | 2 lượt đạt, oracle nguồn PASS | NOT_RUN |
| SCRUM-72 · Burst save lỗi · `bbefb33b00d4e467fa225de7f7107ce0` | **FAIL**. Lỡ 42 slot burst và 5 slot steady. Kiểm từng ACK đã có trong báo cáo nguồn khớp 9.953 receipt và 1.500 đáp án cuối. Ca không có kết quả chốt để kiểm điểm. | NOT_RUN |
| SCRUM-72 · Burst submit · `3d0864073aa458068248fd6d583747de`, `61667e4ed40f38e864fd43fbe4dbc845`, `9f2d12d48e507dd821f50f3ae4d86469` | 3 lượt đạt, oracle nguồn PASS | NOT_RUN |
| SCRUM-72 · Deadline 900 s · `2b03d36ebf3dfb204df1f464c6c5e296`, `cc6c615ceb830eb590cd0c070636cea1`, `dd0ae9b53aa15c0be2999617431a80e5` | 3 lượt đạt. Lượt cuối dùng oracle đã sửa để kiểm lại trên cùng DB. | NOT_RUN |

[Báo cáo SCRUM-62](../scrum-62-local-load-2026-12-19/README.md) · [Báo cáo SCRUM-72](../scrum-72-local-load-2026-12-20/README.md)

Để chốt các lượt nguồn, cần trace `driver.json`, SQLite test sau khi server dừng và checksum từ đúng `run_id`. Ca login xen tải cần thêm danh sách tài khoản chỉ đăng nhập để xác minh không có attempt hay activity. Với lượt `bbefb33b…`, kiểm phạm vi ACK đã ghi và trạng thái DB còn mở, giữ kết quả workload **FAIL**. Kết quả WSL ở trên dùng một DB và run ID riêng.
