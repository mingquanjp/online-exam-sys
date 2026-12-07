# Config vectors — SCRUM-9 / V03 APPROVED

Nguồn: [bảng config](../../../config/README.md#v03--bảng-cấu-hình-đề-xuất-scrum-9).
**V03 đã duyệt ngày 26/11/2026.** C/TS đã chạy đủ 46 raw fixtures qua guard
thật, schema/default/path và các kiểm file/cwd thành phần. Xem
[bằng chứng SCRUM-38](../../../docs/planning/scrum-38-config-evidence.md).
`COMPONENT_PASS` chỉ là kiểm loader thành phần, chưa nghiệm thu startup tích hợp.

`manifest.json` liệt kê input nguyên văn, loại server/client, absolute config path
giả định và expected accept/reject. `expected/*.json` là effective config đầy đủ
sau default và lexical path resolution của ca accepted. Các đường `/workspace/…`
chỉ là fixture, không đọc/ghi DB hay kiểm executable thật ở đó.

## Cách consumer T47 sử dụng

1. Đọc **raw bytes** `inputs/*.json`, không parse/serialize lại bằng test runner
   trước khi đưa vào loader: việc đó sẽ mất duplicate key và JSON sai.
2. C và TS chạy cùng input/config_path, đối chiếu accept/reject và effective config.
   Với accepted, trường có default phải xuất hiện đúng trong effective config;
   path resolve từ config dir, không phụ thuộc cwd.
3. Rejected phải dừng boundary config; startup không listen. `category` và `field`
   là expected diagnostic ngữ nghĩa, không yêu cầu code lỗi public hay nguyên văn
   stderr. Lỗi raw JSON/duplicate có `field: null`: runner phải kiểm C trả field
   rỗng và TS trả null, không coi null là bỏ qua assertion. Guard C/TS không giữ
   cây lỗi hoặc phản chiếu key input. Thiếu key field trong expectation mới là
   không ràng buộc field. `alternatives`
   cho phép một trong các lỗi thật khi input vi phạm nhiều
   điều kiện, không buộc thứ tự validate.
4. `path_contexts` yêu cầu cùng kết quả khi đổi cwd với cùng absolute config path.
   Filesystem/executable/DB/lock/BP init encoded size cần ca startup riêng của
   T09/T47; các fixtures chỉ kiểm schema/default/path transformation.
5. Chỉ ghi runtime PASS sau chạy **cả loader thật** ở boundary liên quan. Khi nhóm
   đổi bound/default, sửa contract + expected + fixtures trong cùng thay đổi.

## Điều chỉnh diagnostic trong SCRUM-38

Minh Quân đã xác nhận giữ diagnostic chỉ có category cho lỗi raw JSON để tái sử
dụng guard hiện có. Vì vậy `client-duplicate-decoded-key` đổi expected field từ
`"server_port"` thành null; các expected category `json` cũng ghi null tường minh.
Ca NUL không còn chấp nhận diagnostic string/server_host vì guard chặn trước schema.
Đây là cập nhật expectation diagnostic so với V03 gốc, không đổi raw input,
kết quả accept/reject, default/bound hoặc dữ liệu effective config. Lỗi schema
vẫn kiểm đúng tên field đã lọc. Xác nhận này không thay review chéo của Hoàng Quân.

## Nội dung

Từ repo root, kiểm inventory, đủ trường bảng config và expected default/path:

```sh
python3 tests/fixtures/config/check_inventory.py
```

Lệnh này **không chạy validator** và không kiểm rejection/runtime. Nó chỉ phát
hiện thiếu fixture, expected bị lệch mẫu/default/path hoặc trường config thiếu
trong bảng. Các kết luận runtime vẫn NOT_RUN dù lệnh đạt STATIC PASS.

46 ca hiện tại: 11 accepted, 35 rejected. Gồm full/minimal/default, port 1/65535,
startup/shutdown 1000/60000, integer theo giá trị, absolute/relative path và
khoảng trắng trong path; vector `server-path-dot-segments` đối chiếu lexical
normalize `.`/`..` cho cả absolute/relative path và executable absolute; thiếu/unknown/case-sensitive/duplicate key, null/type,
bound cố định, quan hệ queue/heartbeat/unauth và JSON lỗi/trailing/NUL.

Hai ca `client-hostname`/`client-ipv6` phải bị từ chối theo phạm vi IPv4 client
v1; không mở rộng DNS/IPv6 trong loader để nhận chúng.

Các ca relation có thể bị từ chối sớm vì fixed bound: kết quả đó **không chứng
minh nhánh relation runtime đã được chạy**. T47 cần unit test helper relation nếu
implementation có nhánh đó, không nới config production để tạo input hợp lệ giả.
Đây không phải corpus đầy đủ PT-24: UTF-8 lỗi/depth/surrogate/envelope và validator
runtime thuộc T44/T04. Không có secret hoặc key đáp án thật trong fixture.
