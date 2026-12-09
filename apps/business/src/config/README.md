# Cấu hình nghiệp vụ — SCRUM-38

`config.ts` dùng lại strict JSON guard/schema SCRUM-12 và API `node:fs`,
`node:path`, `node:net`. Contract/default/bound nằm tại
[config/README.md](../../../../config/README.md); không có profile mới.

- `loadServerConfig(path)`: đọc đúng một file, resolve tên file tương đối từ cwd
  tại lần gọi; lỗi không fallback. Path bên trong file tính từ config dir.
- `parseServerConfig(rawBytes, absoluteConfigPath)`: kiểm raw JSON và trả đủ 20
  trường server; không mở DB, lock, spawn hay listen.
- `parseClientConfig(rawBytes)`: cùng schema client để đối chiếu fixtures C/TS;
  Node business không sử dụng client config trong production.
- `ConfigError`: category + field đã lọc, không giữ giá trị config. Lỗi raw JSON
  (kể cả duplicate) chỉ nêu category, `field=null`, không suy field từ cây lỗi. Unknown key
  chỉ nêu identifier ASCII <=64 byte.
  Caller không log raw payload khi lỗi.

Default chỉ khi thiếu key, không che null/sai kiểu. Các consumer nhận effective
config đã kiểm; không đọc file hoặc áp default lại trong từng handler.

```sh
npm run test:config --workspace @exam/business
```

Test đọc nguyên raw fixtures, so effective config và diagnostics, kiểm đọc file
thật/đổi cwd bằng subprocess. Giới hạn wire NET/IPC/BP không thay đổi; decoder
JSON dùng chung được tách ra để config local không bị áp nhầm cap frame NET.
BP init/readiness, launcher và DB đã dùng loader tại T09/T48 (SCRUM-17/39).
Các test config ở đây vẫn chỉ nghiệm thu loader, không thay kiểm nghiệp vụ/tải.
