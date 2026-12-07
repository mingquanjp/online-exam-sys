# SCRUM-38 — Loader cấu hình C/TypeScript theo V03

Mục tiêu: đọc đúng một file config, kiểm đầy đủ V03 và bàn giao effective config
cho launcher/client/business. Nguồn: config/README.md, 02 §11,
03 §18.1–18.3 và EXAM-T47. Giữ profile, stack và phân công hiện hành.

## Phạm vi và trạng thái

Nhánh `feature/SCRUM-38-config-loader` đã fast-forward lên main `3159f15`
(PR #11), giữ toàn bộ phần SCRUM-38 đang làm dở. T01/T04/T44 đã có trên main;
không còn dùng mock hoặc bỏ qua guard C để né dependency.

| Đầu ra | Trạng thái |
| --- | --- |
| C raw bytes → json_decode SCRUM-35 → schema/default/path | PASS: đủ 46 vectors |
| C loader file server/client, cleanup và diagnostic thuộc caller | PASS thành phần |
| TS loader file server + parse server/client qua guard SCRUM-12 | PASS: 51 test config |
| Đổi cwd, cùng absolute config path giữ DB/log/entry | PASS tại C và TS loader file thật |
| Launcher lock/executable/DB/schema/BP init/ready/listen | NOT_RUN ở ticket này; thuộc T09/T48 và các consumer |
| Linux, LAN và tải 50 người; toàn AC-28/PT-26/PT-28 | NOT_RUN |

Đầu ra sẵn sàng cho review chéo và consumer tích hợp. Minh Quân đã xác nhận
điều chỉnh diagnostic raw JSON bên dưới; chưa có review/approval của Hoàng Quân
cho đầu ra này. Không nhận toàn FR/PT đạt từ test loader hoặc thay trạng thái
Jira từ việc đã xuất bản code.

## Luồng và ownership

C: `config_server_load`/`config_client_load` đọc file bằng stdio, gọi parser raw
rồi `json_decode`. Guard kiểm UTF-8/token/depth/key trùng trước khi giao tree;
schema config riêng kiểm required/default/type/bound/quan hệ. Server resolve
path từ config dir. Loader đóng FILE, free buffer và cJSON cả khi lỗi.

Caller sở hữu struct output và ConfigError; chỉ dùng output khi hàm trả true.
`ConfigError.field` là mảng bản sao tối đa 64 byte, không borrow key từ tree đã
free. Với unknown key chỉ copy identifier ASCII ngắn; giá trị config không đi
vào diagnostic. Tên file đầu vào tương đối tính từ cwd tại lần gọi; launcher
phải giữ absolute config path đã chọn để chuyển cùng lựa chọn cho Node.

TS: `loadServerConfig` dùng readFileSync/path.posix, guard/schema SCRUM-12 và
isIP. Handler nhận object đã kiểm, không đọc file hoặc áp default lại. Parser
client trong TS dùng so fixtures, không chuyển networking sang Node.

Default chỉ khi thiếu key. Null/sai kiểu/khóa lạ/out-of-bound đều lỗi, không
fallback file/profile. File config local không chịu byte cap NET/BP; depth gốc
16 theo guard config. Wire decodeObject vẫn áp nguyên cap NET/IPC/BP.

## Tái sử dụng và thiết kế vừa đủ

- C tái sử dụng json_decode/json_integer/json_text, cJSON accessor, inet_pton,
  stdio và getcwd; không viết guard/parser JSON thứ hai.
- Wrapper kiểm keys của config giữ diagnostic unknown/missing riêng. Helper
  json_exact_keys hiện trả field tổng quát cho unknown, không đủ cùng diagnostic;
  không đổi validator chung chỉ để thêm tên key vào lỗi config.
- C dùng lexical normalization nhỏ với strtok_r/strrchr/memcpy. realpath khác
  semantics V03: phải tồn tại và resolve symlink, trong khi DB mới có thể chưa
  tồn tại. TS dùng path.posix.resolve/dirname có sẵn.
- Bảng whitespace UTF-8 C chỉ đối chiếu whitespace đã decode để khớp TS trim,
  không thay guard UTF-8 hoặc đổi locale toàn tiến trình.
- Không thêm dependency/framework, CLI server mới, socket, DB/lock/launcher,
  profile tùy chỉnh, DNS trong vòng I/O hoặc checksum.

Minh Quân xác nhận giữ diagnostic category-only cho lỗi raw JSON. Đây là điều
chỉnh expectation so với V03 gốc: ca duplicate đổi field `server_port` thành
null. Mọi expected category json/duplicate ghi `field: null` tường minh; runner
TS kiểm null, runner C kiểm chuỗi rỗng. Không bỏ qua assertion khi expected null.
Ca NUL cũng bỏ nhánh diagnostic string/server_host cũ vì guard chặn trước schema.
Không đổi raw input, accept/reject, required/default/bound/profile hoặc effective
config; lỗi schema vẫn kiểm đúng field. Lý do: dùng nguyên guard SCRUM-35/12,
không parse lại cây lỗi chỉ để tìm tên khóa. Xác nhận của Minh Quân không thay
review/approval của Hoàng Quân; đã đồng bộ sổ quyết định và config/README.
Manifest COMPONENT_PASS chỉ ghi trạng thái thành phần; inventory checker là
STATIC ONLY, không tự chạy hoặc chứng minh loader đã PASS.

## Kiểm chứng ngày 07/12/2026

Môi trường: macOS arm64, Node 24.15.0/npm 11, cJSON 1.7.19, libsodium 1.0.22.
Mọi file/DB thử của tests nằm trong fixture hoặc thư mục tạm, không chạy dữ liệu thật.

| Lệnh | Kết quả |
| --- | --- |
| npm run configure:native | PASS |
| npm run build:native | PASS, warnings-as-errors |
| npm run check:native | 6/6 PASS: config, validator, RX/TX và version smoke |
| ./build/dev/bin/exam-config-test | 46 raw vectors PASS; guard, relations/path, file/cwd/ownership PASS |
| npm run test:config --workspace @exam/business | 51/51 PASS |
| npm run check | PASS typecheck và build desktop/business |
| node --test apps/business/tests/*.test.mjs | 141/141 PASS, gồm 51 config tests và regression của main mới |
| npm run test:validation --workspace @exam/desktop | 6/6 PASS |
| npm run check:runtime --workspace @exam/business | PASS: Node 24.15.0 / SQLite 3.51.3 |
| python3 tests/fixtures/config/check_inventory.py | STATIC PASS: 26 fields, 46 inputs, 11 expected |
| git diff --check và rà whitespace file mới/link tài liệu | PASS |

Các lệnh Node dùng PATH trỏ `.nvm/versions/node/v24.15.0/bin` theo baseline repo.
CTest dùng thư mục repo làm working directory; test C tự tạo/xóa thư mục riêng
bằng mkdtemp (macOS bật khai báo Darwin chỉ trong test).

Sanitizer thành phần từ repo root:

```sh
cc -std=c11 -D_POSIX_C_SOURCE=200809L -Wall -Wextra -Wpedantic -Werror \
  -fsanitize=address,undefined -g -I src/common/include \
  -I build/dev/_deps/cjson_source-src tests/config_test.c src/common/config.c \
  src/common/validation.c build/dev/libexam_cjson.a -lm \
  -o /tmp/exam-scrum38-config-sanitize
/tmp/exam-scrum38-config-sanitize
```

PASS, không phát hiện lỗi ASan/UBSan. Linker cảnh báo lib cJSON được build cho
macOS 26.7 trong khi lệnh sanitizer target 26.0; binary chạy PASS. Không nhận đây
là kiểm Linux hay bằng chứng hết mọi lỗi bộ nhớ.

Ca trọng yếu: đủ/thiếu/default/null/type/unknown; số integer theo giá trị; host
IPv4 client và từ chối 0.0.0.0/hostname/IPv6; path dot-segments/space/Unicode
whitespace/bound và không expand shell; raw duplicate/escape/NUL/UTF-8/depth;
file thiếu/hỏng không fallback; cùng file từ hai cwd; diagnostic còn hợp lệ sau
cleanup. Quan hệ được gọi trực tiếp trong test để kiểm nhánh bị fixed profile
che, không nới bound production.

## Bàn giao cho consumer

- T09/T11: dùng C load API, kiểm boolean trước khi dùng config hoặc khởi động
  tài nguyên; startup giữ absolute config path đã chọn. Caller báo category/field
  an toàn lên stderr, không stdout BP, và trả exit khác 0 khi config sai.
- T48: Node đọc cùng file server bằng loadServerConfig, chỉ ready sau config và
  DB/schema hợp lệ; log không chứa raw config. BP init metadata encoded<=4096
  vẫn cần kiểm ở encoder/consumer thực, không suy từ bound từng path.
- Quyền file/executable tồn tại, alias/dataset lock và kiểm fail trước listen
  phải được ghép vào startup thật. Không ghi các phần đó PASS từ loader unit test.
