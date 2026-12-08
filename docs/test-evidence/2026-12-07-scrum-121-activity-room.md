# SCRUM-121 — RoomShell ACTIVITY, local

Ngày kiểm: 07/12/2026, UTC+07. Nguồn: main `b4bb9dc` cộng working tree nhánh `feat/SCRUM-121-activity-room-controls`; chưa có commit/image deploy mới. [Contract consumer](../contracts/activity-room-client.md), [plan](../plans/SCRUM-121.md).

## Môi trường và phạm vi

Windows, Node 26.13.1, pnpm 11.5.2, Chrome 158.0.8127.108 headless; MongoDB 8.0.16 replica set Docker riêng trên loopback, database test có tên ngẫu nhiên. Native mediasoup của repo. Backend production composition và Vite cùng working tree; không seed/reset database người dùng, không dùng tài khoản staging. Không có biến môi trường production mới.

Browser journey dùng entry `/workspaces/:workspaceId/channels/:channelId/live`, ba tài khoản cùng Workspace và hai process Chromium với profile/context riêng. Không stub REST/Socket.IO, không dùng component prototype thay entry. Thiết bị mặc định tắt; chưa chứng minh mic/camera vật lý hoặc TURN. Chờ 61 giây giữa DISCUSSION và start để nằm trong quota proof hiện hành 4/user/phút; không tăng quota để làm xanh. Scheduler expiry của test dùng clock server có điều khiển, không phải bằng chứng chờ deadline thực trên staging.

## Kiểm tra

- `pnpm check`: harness 55 đạt/1 skip; source-map 164 nguồn đạt; format, lint và typecheck đạt. Unit 1.575 đạt, 1 lỗi trong `apps/server/src/lib/media-installer.test.ts`: `ERR_MODULE_NOT_FOUND` cho `node-fetch` từ fixture tạm Windows. Không sửa test, bỏ qua gate hay báo toàn bộ check xanh. Vì dừng tại unit, build trong lệnh này chưa chạy.
- Các test mới gần UI/runtime: stale preview/version/role, draft get singleflight và resync cùng revision, unknown RANDOM giữ requestId, không auto start, ACK save sau mất host, operation pending/completed/cleanupPending, self-return/rejoin theo canJoin, host help, wall-clock jump, clock đầu lượt sau idle và teardown interval. Các ca nằm trong unit đã chạy ở trên.
- `pnpm exec vitest run --config vitest.database.config.ts tests/integration/activity-room-client.integration.ts`: 1/1 đạt với Mongo/native production composition; inject `MainJoinError('SERVER_BUSY')` đúng bước delivery proof ACK, lượt kiểm quyền sau dùng registry thật. Đây là kiểm fault có chủ đích, không chứng minh mọi tải đồng thời.
- `pnpm exec vitest run --config vitest.database.config.ts tests/integration/activity-room-client.integration.ts tests/integration/activity-draft.integration.ts tests/integration/activity-lifecycle.integration.ts tests/integration/activity-deadline.integration.ts tests/integration/activity-media-client.integration.ts`: 5 file, 10/10 đạt.
- `pnpm exec vitest run --config vitest.browser-audio.config.ts tests/browser/activity-room.browser.ts`: 1/1 hành trình đạt (lượt cuối 02:09:55, 96,75 giây). Tạo DISCUSSION qua UI, người đang ở DISCUSSION có trong picker; RANDOM preview server → sửa MANUAL → lưu → xác nhận start; mọi tài khoản cùng deadline; member tự về MAIN/vào lại đúng nhóm; host help A→B/rời help; announcement start/stop; sweep expiry đưa cả ba về MAIN và bỏ deadline. Wait activation theo header RoomShell thay vì chữ Phòng chung trong lobby; trạng thái MAIN và bỏ deadline được kiểm cùng một lần đọc DOM để không nhầm khe syncing là kết quả cuối.
- `pnpm build`: contracts/server/web đạt; Vite còn cảnh báo chunk lớn hơn 500 kB.
- `pnpm media:smoke`: worker/Router Opus/VP8 đạt.
- `pnpm exec vitest run --config vitest.browser-audio.config.ts tests/browser/group-audio.browser.ts`: 1/1 regression đạt, hai process Chromium/ba tài khoản, RTP native và PCM sau decode qua graph hiện hành. Đây là fixture audio của SCRUM-119, bổ sung cho hành trình RoomShell ở trên; không thay bằng chứng mic/camera vật lý hoặc TURN.

## Edge case phát hiện và sửa

RoomShell return/rejoin tạo các read media/eligibility gần nhau. Gate có thể từ chối admission tạm ở bước giao proof ACK; trước sửa, port đóng socket và participant reconnect về MAIN. Port giờ giữ packet trong budget gốc, lùi 50 ms và kiểm lại authority. Không gửi khi chưa được phép, không replay command nghiệp vụ, không tăng giới hạn queue/proof. Test port kiểm revoke giữa hai lượt, không gửi dữ liệu cũ và giữ deadline 2 giây khi busy kéo dài. Trace chỉ giữ tên sự kiện/mã lỗi, không lưu ticket/token/cookie.

## Chưa nghiệm thu

Chưa có kiểm mic/camera/share vật lý, TURN/mạng thật, staging HTTPS, đa thiết bị và regression năm người trong task này. Chưa có evidence provider chat/inbox/board private thực của M2/M5 trong mọi nhánh help/revoke. UI tiếp tục dùng slot/context hiện hành; không giả provider chưa có là đã chạy. Các gate này, review/checks/merge và bàn giao vẫn cần trước khi đánh Done.

Sau kiểm đã dừng container Mongo test do task tạo; browser/Vite và database riêng được harness teardown. Giữ nguyên dữ liệu người dùng và các file untracked có sẵn.
