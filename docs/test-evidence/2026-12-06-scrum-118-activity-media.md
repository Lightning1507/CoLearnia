# SCRUM-118 — kiểm media ACTIVITY/help

Ngày 06/12/2026, múi giờ UTC+7. Working tree nhánh `feat/SCRUM-118-activity-help-media` trên nền `06bcaad08b9df67ccee86ccfec1bd9af02f059b2`; chưa commit delta, chưa deploy image. Môi trường Windows, Node 26.13.1/pnpm 11.5.2. Không thay DB người dùng hoặc đọc/log credential.

## Kiểm đã chạy

- Harness, format, lint và typecheck toàn repo (contracts/server/web và integration tsconfig): đạt trong lượt check cuối.
- `pnpm exec vitest run apps/web/src/features/live/runtime`: 18 file, 254 test đạt.
- `main-join-registry.test.ts`: 184/184 đạt trong lượt unit cuối, gồm retry tạm lỗi, hủy timer khi shutdown và giữ nhánh FORBIDDEN.
- `pnpm exec tsc -p tests/integration/tsconfig.json`: đạt.
- `pnpm media:smoke`: đạt native worker/Router Opus/VP8 trên Windows. Không phát RTP hoặc mở browser trong smoke.
- `pnpm build`: đạt; cảnh báo chunk web lớn hơn 500 kB vẫn còn.
- `pnpm check` cuối: **chưa đạt**. 1.503 unit đạt, một test installer thất bại. `apps/server/src/lib/media-installer.test.ts` không resolve được `node-fetch` từ fixture tạm trên Windows (`ERR_MODULE_NOT_FOUND`). Chạy riêng với quyền đầy đủ vẫn thất bại như vậy. Test/lockfile/gate này được giữ nguyên; không thêm skip hoặc giảm gate để xanh. Build được chạy riêng sau đó và đạt.

## Integration và nghiệm thu còn lại

`tests/integration/activity-media-client.integration.ts` đã đạt riêng sau khi sửa fanout: production Socket.IO/HTTP/proof, native MIC/SCREEN Producer A/B trên lease riêng, source snapshot isolation, self-return/rejoin, help A→B→MAIN, promotion target đang trong ACTIVITY và expiry. Native handle chưa có browser DTLS vẫn chịu pending-connect deadline thật; tại mốc promotion dùng handle nhóm khác mới tạo để kiểm không bị thu nhầm, không tắt deadline đó. Test chỉ xin tối đa bốn proof/user/phút theo quota production; fake-clock unit kiểm refresh ở mọi hop. Mongo 8.0.16 rs0 trong container tạm `colearnia-scrum118-mongo`, host port 27118; DB test tên ngẫu nhiên do harness dọn đúng DB riêng, không dùng volume người dùng.

Lượt integration cuối: **7 file, 20/20 ca đạt**, qua `pnpm exec vitest run --config vitest.database.config.ts` với `COLEARNIA_DB_TEST_PORT=27118`: activity-media-client, discussion-media-client, host-controls, activity-deadline, host-transfer, host-succession và main-auth-media. Ca promotion mở rộng tái hiện SERVER_BUSY fanout ngắt nhóm khác và packet source-ended CONFLICT; sau sửa bounded retry/discard, participant nhóm khác giữ socket/membership/transport, target và host cũ bị thu đúng scope. Container tạm đã được dừng/dọn sau kiểm; Docker Desktop đã được khởi động để chạy môi trường này.

Chưa nghiệm thu browser thật hai tài khoản/hai mạng, mic/camera/share/RTP, TURN/refresh thực hoặc gate năm người SCRUM-132. Mock/fake clock chứng minh fencing/order và không thay các bằng chứng này. UI start/help/countdown thuộc SCRUM-121; người nhận cần ghép facade `resources.activity` theo [contract](../contracts/activity-media-client.md).

Ca browser/gate cần chạy tại SHA/image tích hợp: MAIN→ACTIVITY A/B (không nghe MAIN/nhóm khác), share độc lập và tranh nguồn cùng nhóm, self-return/rejoin, help A→B→MAIN giữ đúng lựa chọn mic, expiry/cancel lúc publish/picker/create đang chờ, promotion/restore chỉ target về MAIN, host cũ mất help, ngắt mạng/reconnect và forced proof/ICE refresh. Xác nhận mic automatic-return tắt, camera đang bật tiếp tục cùng capture khi về MAIN; không capture camera vốn tắt. Ghi steps/kết quả từng ca/OS/browser/network đã lọc credential. Chưa có xác nhận consumer M4/M5 hoặc gate nên chưa đánh Done.
