# Giao diện DIRECT — SCRUM-104

## Entry và trách nhiệm

Workspace sidebar có danh sách hội thoại và bộ chọn thành viên qua API SCRUM-102. Route `/workspaces/:workspaceId/direct/:conversationId` được mount sau auth trong shell hiện hành. Chỉ mount history khi list của actor trong đúng Workspace xác nhận hội thoại; deep link được tra tiếp qua các trang có quyền, không lấy ID trên URL làm authority.

Backend, ACL, receipt, ledger và upload/bind/download do M2 cung cấp theo [DIRECT](README.md#hội-thoại-direct-scrum-112). UI không tạo backend hoặc dùng role admin để đọc tin thay. Không dùng sessionId/callGeneration hoặc scope LIVE cho DM; thu gọn/chuyển kênh/rời LIVE không đóng hội thoại.

## Provider và đồng bộ

`direct-api.ts` gọi REST open/list/history/send và Socket.IO `dm.subscribe`, `dm.unsubscribe`, `dm.message.created`, `dm.invalidated`. Mutations gửi cookie/CSRF. Parse schema và đối chiếu Workspace/conversation/recipient trước khi nhận dữ liệu; không chuyển lệnh sang endpoint TEXT hoặc người khác khi lỗi. Subscribe có ACK đến sau abort phải trả lease bằng unsubscribe.

`direct-sync.ts` gắn listeners trước subscribe và buffer tối đa 128 event/256 kB, projection tối đa 500 tin/2 MB. Subscribe xong tải 30 tin gần nhất; reconnect giữ checkpoint liên tục và lấy bù đến watermark server, tối đa 64 trang/lượt trong budget 12 giây. Gộp theo ID, hiển thị thứ tự commitSeq; tin cũ tải theo nextBefore. SERVER_BUSY khi thay subscription có tối đa ba lần retry 100/250/500 ms trong budget chung, không replay lệnh gửi. Quá budget báo cần đồng bộ lại; không coi lỗi mạng là thu quyền.

ACK gửi được merge ngay vào projection hiện hành, không hủy subscription sau mỗi tin. Outbox dùng lại clientMessageId/text/attachmentIds khi người dùng thử lại sau kết quả chưa rõ. Receipt hoặc event từ scope đã bị dừng không khôi phục nội dung. Thu quyền xóa projection và unmount composer/outbox/upload; RESYNC_REQUIRED mở lease mới và đọc bù.

## Bộ nhớ và giao diện

Danh sách/picker cache trong QueryClient theo user, expiresAt và Workspace, dọn khi scope unmount. Panel được key theo cùng identity cùng conversationId; draft/outbox/upload của đích cũ không chuyển sang người khác. Không lưu tin, bản nháp hoặc credential vào localStorage. Chỉ preference theme sẵn có dùng storage.

Danh sách DM refresh mỗi 15 giây; revoke event và server ACL có hiệu lực độc lập polling. Mở picker có loading, lỗi và phân trang; server vẫn kiểm lại recipient sau khi chọn. Đóng picker hủy request mở đang chờ; response muộn không điều hướng. Tên hiển thị lấy từ danh sách thành viên, không tự tạo danh tính mẫu.

Timeline/composer tái sử dụng của M2, thêm nhánh schema DIRECT cho tin chỉ ảnh/file. File dùng `/workspaces/:workspaceId/direct-conversations/:conversationId/uploads/:uploadId` và `.../files/:fileId/content`; giữ nguyên multipart, receipt upload, hash, hạn STAGED và giới hạn tải. Composer kiểm `GET /api/v1/workspaces/:workspaceId/direct-conversations/:conversationId/uploads` bằng cookie xác thực, response `Cache-Control: no-store`, `{ data: { ready: boolean }, requestId }`. Capability này chỉ phản ánh preflight kho/scratch/file DIRECT và readiness hội thoại, không đọc hay tiết lộ sự tồn tại của hội thoại trong URL, không cấp quyền tệp. History/subscribe, upload/status, bind và download vẫn kiểm cả hai membership. `/health/` giữ nội bộ, proxy staging tiếp tục trả 404. Không tự áp dụng index/validator/kho private từ task UI.

## Kiểm tra và vận hành

- Unit: `pnpm exec vitest run --maxWorkers=1 apps/web/src/features/direct` và test timeline/TEXT liên quan.
- Hai phiên browser độc lập: `pnpm exec vitest run --config vitest.browser-direct.config.ts`. Cần MongoDB replica set local và Chromium cài sẵn; có thể đặt `COLEARNIA_BROWSER_EXECUTABLE` trỏ tới Chrome/Edge. Fixture tạo DB ngẫu nhiên, cookie riêng và cleanup DB do chính nó sở hữu. Không dùng tài khoản hoặc seed DB người dùng.
- Preflight DIRECT/index/files/kho theo runbook M2 đang dùng; task này không đổi dependency, schema hay biến môi trường sản phẩm.

Browser gate và evidence tại [bằng chứng SCRUM-104](../test-evidence/2026-12-08-scrum-104-direct-ui.md). Kiểm upload thật trên staging/kho được cấu hình vẫn cần phối hợp M2; test provider giả không thay bằng chứng kho đó. Thread panel thuộc S2-M1-06, không thêm trong DM.
