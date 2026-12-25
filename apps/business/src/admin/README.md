# Tạo admin offline

Chạy từ terminal Linux/macOS (hoặc WSL phía server) sau khi dừng server. Dùng config server hiện có và bảo đảm
thư mục cha của `database_path` đã tồn tại. Nếu DB chưa có, launcher giữ khóa
trước khi Node chạy migration.

```sh
npm run build:business
cmake --build --preset dev
build/dev/bin/exam-server --create-admin --config /duong-dan/toi/server.json
```

Nhập username theo dấu nhắc, rồi nhập mật khẩu sau khi hiện `Password:`. Username
dài 3–32 ký tự ASCII gồm chữ, số hoặc `_`. Tên đăng nhập được đưa về chữ thường,
còn tên hiển thị giữ cách viết ban đầu. Mật khẩu dài 8–128 byte UTF-8 theo quy tắc
chung của server. Terminal ẩn mật khẩu khi nhập và khôi phục trạng thái khi hủy.

Chỉ khi DB đã commit, lệnh mới in `Created admin: <username>`. Nếu trùng tên,
tài khoản cũ giữ nguyên. Nếu server đang giữ khóa, lệnh dừng trước khi mở DB.
Mật khẩu được nhập qua terminal, không qua đối số, biến môi trường hay file.

Sau khi build native, chạy `npm run test:admin-cli` để kiểm launcher, khóa DB,
terminal và SQLite trên dữ liệu tạm. Chọn Python 3.11 theo
[setup](../../../../docs/development/setup.md#7-kiểm-tra-tự-động). Dùng tên và mật
khẩu vừa tạo để đăng nhập ADMIN qua desktop.

Tài khoản ADMIN chỉ quản lý ngân hàng chủ đề/câu hỏi. Đăng nhập mở thẳng ngân
hàng; các API thi và receipt thi cũ trả FORBIDDEN theo D08. Để tạo/tham gia
phòng, luyện tập hoặc xem lịch sử, dùng tài khoản USER riêng. Không tự chuyển
role hoặc sửa dữ liệu thi hiện có khi triển khai thay đổi này.
