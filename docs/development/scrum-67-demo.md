# SCRUM-67 · Demo Sprint 2

[SCRUM-67 trên Jira](https://ltm-project.atlassian.net/browse/SCRUM-67)

## Chuẩn bị

Dùng seed F qua launcher và một SQLite thử nghiệm mới. Chọn cổng test riêng, đặt `bind_host` và `server_host` là `127.0.0.1` nếu chạy cùng máy. Đặt `database_path`, `log_directory` và `business_entry_path` trong file cấu hình server theo [hướng dẫn setup](setup.md). Cấu hình client trỏ cùng cổng.

```sh
npm run build:native
npm run build:business
npm run build:desktop
build/dev/bin/exam-server --seed F --config "$SERVER_CONFIG"
build/dev/bin/exam-server --config "$SERVER_CONFIG"
```

Nhập mật khẩu riêng của ADMIN và USER khi chạy seed. Trong terminal khác, mở Electron bằng `node_modules/.bin/electron apps/desktop --client-config "$CLIENT_CONFIG"`. Có thể mở hai cửa sổ để giữ màn quản trị cạnh màn người luyện. Dùng tài khoản `seed_admin` và `seed_user_01` của DB thử.

## Kịch bản demo

| Bước | Thao tác và điểm kiểm tra |
| --- | --- |
| Ngân hàng câu hỏi | Tạo chủ đề **Demo Sprint 2**, thêm một câu dễ về `POLLOUT`, rồi sửa nội dung và lưu lại. Kiểm danh sách nhận câu đã sửa và version từ 1 lên 2. |
| Luyện tập | Chọn chủ đề vừa tạo, cấu hình một câu dễ và 60 giây. Bài luyện nhận câu đã sửa. Chọn phương án đúng của fixture và đợi **Đã lưu**. |
| Kết quả | Nộp sớm và xác nhận. Màn kết quả cá nhân hiển thị **1/1 đúng, 10,00/10** ngay sau khi server chốt lượt luyện. |
| Lịch sử và biểu đồ | Mở **Lịch sử cá nhân**. Một lượt đã công bố xuất hiện trong danh sách và biểu đồ. Mở lại đúng lượt và bấm **Xem lại từng câu** để thấy câu hỏi, lựa chọn đã lưu và nhãn **Đúng**. |

## Ghi chú bảo vệ

Snapshot chốt nội dung đề và dữ liệu cần để chấm tại lúc phát bài. Sửa câu hỏi trong ngân hàng không đổi snapshot của bài đã bắt đầu. Lấy câu ngẫu nhiên giúp tạo đề theo cấu hình và tránh lặp trong từng bài. Hai bài riêng vẫn có thể trùng một số câu.

Client nhận nội dung và các lựa chọn của bài. Đáp án dùng để chấm được giữ trong snapshot phía server. Máy chủ tính điểm sau khi chốt, rồi công bố số đúng và dữ liệu chi tiết theo quyền. Oracle mở SQLite thử nghiệm ở chế độ chỉ đọc sau khi server dừng sạch để tính lại điểm từ snapshot và đáp án đã lưu. [Runbook đối soát](../../tools/load/README.md)

Khi bảo vệ phần mạng, giải thích TX giữ offset sau partial send, chờ `POLLOUT` khi socket chưa ghi được và dùng giới hạn hàng đợi để xử lý client chậm. Ở tầng nghiệp vụ, revision tránh ghi đè lựa chọn mới bằng bản cũ. Biên nhận cùng transaction cho phép tra thao tác đã commit khi mất ACK. Nộp lại bài đã chốt trả kết quả đã có.

## Phạm vi kiểm chứng

Demo trực tiếp trên WSL qua TCP loopback và SQLite thử nghiệm đã chạy đủ bốn bước. Câu hỏi tăng lên version 2. Lượt luyện nhận đúng câu vừa sửa, nộp sớm được 1/1 đúng, đạt 10,00/10 và xuất hiện một lần trong lịch sử và biểu đồ. Màn chi tiết mở từ lịch sử hiển thị đúng lựa chọn đã lưu. Đối soát tải theo run ID được bổ sung sau khi có trace và SQLite gốc cho [SCRUM-63](https://ltm-project.atlassian.net/browse/SCRUM-63) và [SCRUM-65](https://ltm-project.atlassian.net/browse/SCRUM-65).
