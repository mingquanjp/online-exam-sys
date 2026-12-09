# Vector validation C/TypeScript

Nguồn 03 §3.1/5.1 và PT-24. Không chứa credential/key thật.

- `wire-vectors.json`: 35 input nguyên văn (`raw`) hoặc byte (`hex` cho UTF-8
  sai), kênh và expected_reason. Null nghĩa guard JSON chấp nhận, không khẳng
  định envelope/body hợp lệ. Một số vector cố ý có field không thuộc schema.
- `schema-vectors.json`: 12 raw object cho schema ví dụ page có required
  after_id nullable và optional limit 1..20/default 20; expected là DTO sau
  normalize/default hoặc error_field với INVALID_ARGUMENT ở tầng body.
- `check-schema-vectors.mjs`: adapter test Node/main, không phải validator thứ
  hai. C viết adapter tương ứng ở T44; so byte/string ID/giá trị nguyên/default,
  không bắt enum lỗi nội bộ C có cùng giá trị số với TS.
- `canonical-vectors.json`: vector `answer.save` của 03 §13.5, gồm input đảo key,
  JSON canonical, độ dài UTF-8 và digest SHA-256. Chạy qua `test:validation` của business.

NET/IPC depth tính root object=1, BP=18 nhưng payload NET có root riêng=1/max16.
Các ca envelope/BP/IPC source đang được kiểm thêm trong business/desktop tests.
C đã chạy 35 wire/12 schema vectors trong SCRUM-35. Thêm
`envelope-vectors.json`: 51 raw envelopes, channel và expected_status dùng
chung C/TS. Error boundary có thể có reason chi tiết khác nhau, adapter TS
quy về ENVELOPE khi không phải body/version/depth/length; không ép enum số C
trùng enum TS. Xem bằng chứng tại
[SCRUM-35](../../../docs/planning/scrum-35-validation-evidence.md).

SCRUM-19 bổ sung ca lỗi `INVALID_ARGUMENT` cho NET-only type bị gọi qua IPC và
success tương ứng bị chặn. Ca `response-unknown-ipc` nhận lỗi tương quan theo
03 §2.4; request IPC ngoài whitelist vẫn bị từ chối, không mở API mới.

Kết quả vector fingerprint chỉ xác minh codec Node của T45; các vector wire,
schema và envelope kiểm validator tương ứng. Không ghi PT-24 toàn phần PASS
chỉ từ các bộ kiểm thành phần này.
