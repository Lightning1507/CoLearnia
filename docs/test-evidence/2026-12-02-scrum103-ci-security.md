# SCRUM-103 — sửa Dependency audit của PR #180

Ngày 02/12/2026. Nền `c53aa06`; thay đổi tiếp theo trong PR #180. Không deploy/provision dữ liệu ứng dụng.

## Nguyên nhân và sửa

CI run [46894816279](https://github.com/Lightning1507/CoLearnia/actions/runs/46894816279), job Dependency audit thất bại; bốn job khác đạt. Audit local tái hiện 18 High /1 Moderate. `pnpm check` không bao gồm audit nên kết quả check local trước đó không chứng minh job audit đạt.

- `socket.io-adapter@2.5.8` và `engine.io-client@6.6.7` giữ `ws@8.21.3`; scoped override lên **8.23.1**. Không đổi giao thức Socket.IO.
- `mediasoup@3.32.2` giữ `tar@7.5.23`; scoped override lên **8.0.2**. API tar 8 đổi stream sang promise/input, nên patch `npm-scripts.mjs` của đúng mediasoup 3.32.2 ở cả đóng gói và giải nén. Giữ nguyên worker/version/runtime protocol; không chỉ override major mà bỏ qua installer.
- `patchedDependencies` và hash lockfile pin patch trong `patches/`. Hai Dockerfile copy patch trước install; thay patch kích hoạt Docker smoke. Harness kiểm các điều kiện này.
- Bổ sung `pnpm check:prepush` = check + audit High và hướng dẫn dùng trước push. Không giảm ngưỡng audit, không thêm advisory ignore hoặc release-age exception. Exception GHSA-fc5q-39xc-vjpf đã có trước giữ nguyên, chưa được xét lại trong lượt này.

Nguồn đối chiếu: [ws advisory](https://github.com/advisories/GHSA-37g9-w4hg-h9qr), [tar advisory](https://github.com/advisories/GHSA-7c32-79xj-j3jp), [tar 8 migration](https://github.com/isaacs/node-tar/tree/v8.0.2#migration-from-version-7).

## Kiểm đã chạy

- `pnpm install --frozen-lockfile`: exit 0, patch được áp dụng; installer đã tải/giải nén và xác nhận worker macOS arm64.
- `pnpm check:prepush`: exit 0; harness **56 tests**, **110 files /1367 unit/DOM tests**, format/lint/typecheck/build đạt; audit báo **No known vulnerabilities found** theo cấu hình hiện hành. Vite chunk >500 kB vẫn còn, không đổi ngưỡng.
- Regression `apps/server/src/lib/media-installer.test.ts` chạy offline trong thư mục tạm: sao chép installer và worker thật đã cài, gọi `worker:prebuild`, xóa bản đích trong fixture, phục vụ archive qua HTTP loopback rồi chạy `postinstall` để tải/giải nén lại. Kiểm SHA-256 binary giống bản gốc, đường tải đúng và native worker hợp lệ, không fallback build. Không sửa binary/package gốc, không dùng worker giả hoặc mạng ngoài cho test này. Fixture tự dọn.
- `pnpm media:smoke`: native worker/Router Opus/VP8 macOS đạt.
- Image server Linux arm64 build với frozen lockfile/patch và `pnpm deploy --legacy --prod` đạt; native worker/Router từ image đã đóng gói đạt. Không coi đây là bằng chứng browser mic/camera/TURN.
- Image web/Nginx Linux arm64 build đạt với patch được copy trước frozen install.
- `COLEARNIA_DB_TEST_PORT=27039 pnpm test:database`: exit 0, **37 suites đạt /4 suites skip; 422 tests đạt /20 tests skip** theo điều kiện opt-in hiện hành. Không gọi các ca skip là đã kiểm provider/browser thật. Mongo 8.0.16 replica set rs0, UUID DB trên container test không volume; đã dọn container sau kiểm.
- `pnpm exec commitlint --from d30dd1b77547735ae081950d60250c53805fd7a7 --to HEAD --verbose`: exit 0; commit triển khai cũ có một warning footer, không có lỗi. `git diff --check` đạt.

## Bàn giao và giới hạn

Patch installer là delta dependency cần giữ khi build image; bỏ override/patch sau khi mediasoup upstream nhận bản tar đã vá và đã kiểm lại cài worker. M4 cùng M3 review delta này. Các giới hạn R2/browser/TURN/consumer của SCRUM-103 giữ nguyên. Chỉ kết luận CI đạt sau khi kiểm đủ job trên SHA cuối; advisory mới hoặc lỗi hạ tầng phát sinh vẫn có thể làm lượt kiểm sau thay đổi.
