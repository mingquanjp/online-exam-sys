# Seed test F/S/M/E

Seed v1 tạo tài khoản và ngân hàng trong DB test mới. Cùng bộ seed luôn cho
cùng ID, nội dung và đáp án. Hash có salt ngẫu nhiên riêng cho mỗi tài khoản.

| Bộ | Dữ liệu | Cấu hình dùng khi thử |
| --- | --- | --- |
| F | Một chủ đề, 4 dễ + 5 trung bình + 3 khó, hai USER | 12 câu, 900 giây |
| S | Ba chủ đề, mỗi chủ đề có 40 câu mỗi độ khó, 50 USER | 10/10/10, 1200 giây, chọn một chủ đề hoặc tất cả |
| M | Ba chủ đề, mỗi chủ đề có 100 câu mỗi độ khó, 50 USER. Mỗi prompt 4.096 byte, mỗi lựa chọn 1.024 byte. | Tối đa 100 câu, 7200 giây. Có thể lấy 100 câu cùng một độ khó trong một chủ đề. |
| E | Chủ đề 1 có một câu dễ khả dụng và một câu ngừng dùng. Chủ đề 2 ngừng dùng dù vẫn có câu active. Hai USER dùng để thử quyền. | Yêu cầu hơn một câu dễ hoặc bất kỳ câu trung bình/khó nào để thử kho thiếu |

Mỗi bộ có `seed_admin` và các USER `seed_user_01` trở đi. Vị trí đáp án đúng
xoay vòng A, B, C, D theo ID câu. Đáp án là tổng hai số byte in trong prompt.
Mỗi USER dùng mật khẩu test thứ hai do người chạy cấp. ADMIN dùng mật khẩu
test thứ nhất. Chọn hai mật khẩu khác nhau và chỉ dùng cho fixture này.

## Chạy trên WSL

Build từ repo root. Tạo config theo mẫu server và đặt `database_path` tới một
file **chưa tồn tại** trong thư mục dữ liệu test. Thư mục cha phải có sẵn.
`business_entry_path` trỏ tới `apps/business/dist/main.js`. Có thể dùng path
tương đối trong config, tính từ thư mục chứa config.

```bash
npm run build:business
cmake --build --preset dev
read -rsp 'Mật khẩu ADMIN test: ' seed_admin_password; printf '\n'
read -rsp 'Mật khẩu USER test: ' seed_user_password; printf '\n'
printf '%s\n' "$seed_admin_password" "$seed_user_password" |
  build/dev/bin/exam-server --seed F --config /duong-dan/toi/seed-server.json
unset seed_admin_password seed_user_password
```

Đổi `F` sang `S`, `M` hoặc `E` và chọn một đường DB mới để chạy bộ khác. Launcher
dùng chung khóa DB với server. Nếu server giữ khóa hoặc DB đã tồn tại, seed
dừng và giữ dữ liệu cũ. Nếu seed lỗi sau khi tạo file, dùng đường DB test mới
cho lần thử tiếp theo. Những đường thử quyền qua phiên và tải qua TCP được
kiểm trong các ticket tích hợp.

Chạy `npm run test:seed` sau khi build native để kiểm seed qua launcher thật
trên các DB tạm, gồm cả ca server đang giữ khóa.
