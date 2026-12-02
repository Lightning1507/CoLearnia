# Dependency patches

## mediasoup 3.32.2 / tar 8 — PR 183

Audit ngày 02/12/2026 phát hiện tar 7 kéo theo mediasoup có nhiều advisory, trong đó GHSA-7c32-79xj-j3jp yêu cầu tar >=8.0.2. mediasoup 3.32.2 hiện vẫn khai báo tar ^7.5.22. Override tar 8 đơn thuần làm postinstall lỗi `extract needs input or file`, vì API tar 8 không còn trả Node stream.

`mediasoup@3.32.2.patch` đổi hai call site trong `npm-scripts.mjs`:

- Tải worker: truyền response body qua `extract({ input, ... })`, chờ Promise trước chmod/kiểm binary. Giữ `strict: true` và nhánh fallback khi giải nén lỗi.
- Tạo archive worker: `create({ file: đường dẫn tuyệt đối, ... }, files)` và await Promise. Giữ gzip, strict và vị trí output hiện hành.

Không đổi codec, worker binary, API runtime hoặc bỏ kiểm binary. Override tar chỉ áp đúng mediasoup 3.32.2. Override ws chỉ thay các bản 8.x dưới 8.23.0; bản đã mới hơn giữ nguyên. Không thêm advisory ignore hoặc giảm mức audit. Dockerfiles copy patches trước bước frozen install.

Kiểm Windows/Node 26.13.1: postinstall đã tải/giải nén worker chính thức và kiểm binary exit 41; `worker:prebuild` đã tạo archive với API mới; `pnpm install --frozen-lockfile`, `pnpm audit --audit-level=high` và `pnpm media:smoke` đạt. Socket.IO client/server qua WebSocket loopback kết nối và nhận ACK thành công với ws đã vá.

`pnpm check` đạt 109 files / 1387 tests, lint/typecheck/build qua. Build đầy đủ cả Dockerfile web và server đạt trên Docker Desktop Linux; server gồm cả production deploy package. Chạy image production với network tắt xác nhận tar 8.0.2, ws 8.23.0 và native worker/Router Opus khởi động được. Build context lấy HEAD `034a8bb` cộng delta dependency/Docker/patch, không chứa GR2 hoặc .env; delta chưa commit/deploy tại lúc kiểm. Không suy native hoặc WebSocket smoke thành browser media/TURN đã đạt; CI cần chạy lại sau push.

Khi nâng mediasoup, kiểm upstream đã hỗ trợ tar đã vá chưa; bỏ đồng thời scoped override và patchedDependencies/patch này khi không còn cần. Nếu vẫn cần patch thì review lại theo phiên bản mới, không mở selector override sang mọi bản mediasoup.

Nguồn: [ws advisory](https://github.com/advisories/GHSA-37g9-w4hg-h9qr), [tar advisory](https://github.com/advisories/GHSA-7c32-79xj-j3jp), [tar 8 migration](https://github.com/isaacs/node-tar#readme).
