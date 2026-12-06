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

NET/IPC depth tính root object=1, BP=18 nhưng payload NET có root riêng=1/max16.
Các ca envelope/BP/IPC source đang được kiểm thêm trong business/desktop tests.
C đã chạy 35 wire/12 schema vectors trong SCRUM-35. Thêm
`envelope-vectors.json`: 49 raw envelopes, channel và expected_status dùng
chung C/TS. Error boundary có thể có reason chi tiết khác nhau, adapter TS
quy về ENVELOPE khi không phải body/version/depth/length; không ép enum số C
trùng enum TS. Không ghi PT-24 toàn phần PASS hoặc canonical hash đạt từ các
vectors thành phần. Fingerprint thuộc T45. Xem bằng chứng tại
[SCRUM-35](../../../docs/planning/scrum-35-validation-evidence.md).
