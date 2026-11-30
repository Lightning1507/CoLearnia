# SCRUM-100 — Quản trị link mời Workspace

Ngày 30/11/2026; nhánh `feature/SCRUM-100-workspace-invitations`, nền main `17792bb`.
Thay đổi working tree chưa commit; các kết quả dưới gắn source của task này, không phải staging build.

## Phạm vi

[Contract](../contracts/workspace-invitations.md), [runbook](../runbooks/workspace-invitations.md).
Receipt bền, AES-GCM/keyring, read/create/disable/rotate và operation readback; UI thật trong panel thành viên.
Token qua fragment, không Query/localStorage cache. Preview/accept thuộc SCRUM-101.

## Kết quả thực chạy

- Unit crypto/contracts/UI sau sửa review: 15 test đạt (crypto/contracts có5, UI có10).
  GCM/AAD/hash, retained keys, input canonical/redaction, StrictMode, Clipboard thất bại, unknown mutation,
  no auto-replay, conflict, late response sau unmount, CSRF reject và xóa token khi auth cache đổi. Các mock UI chỉ chứng minh controller/view.
- DB/HTTP: `COLEARNIA_DB_TEST_PORT=27027 pnpm exec vitest run --config vitest.database.config.ts apps/server/test/workspace-invitations.integration.ts`:
  13 test đạt sau sửa review. Mongo8.0.16 replica set trong container không volume `colearnia-scrum100-review`;
  database UUID tự sở hữu, suite drop đúng database này. API dùng router thật, cookie reader và CSRF thật.
  Tạo đồng thời/unique, hai admin CAS, đọc lại không rotate, tắt/rotate và từ chối token cũ,
  restart service cùng DB/keys, mất ACK sau commit và đọc receipt/retry, stale command, quyền/Origin/CSRF,
  role loss trước queued write, deny PENDING/logout, missing config/validator/corrupt tag, receipt validator,
  link legacy và token checker trong transaction của consumer.
- `pnpm check` trên source cuối: đạt, 103 file /1.316 unit test; harness55 test /159 source-link và runtime pin;
  format, ESLint không warning, typecheck contracts/server/web/integration và build đạt.
- `COLEARNIA_DB_TEST_PORT=27027 pnpm test:database`: đạt, 32 file pass /3 skip, 397 test pass /19 skip.
  Các ca skip có điều kiện của nền (gồm fixture browser opt-in), không dùng skip để bỏ lỗi.
  Đây là lượt full DB trước sửa review. Sau sửa review, chạy lại riêng Invitation: 13 test đạt; không chạy lại toàn bộ DB suite.
- `git diff --check`: đạt. Lượt check/DB đầu trong sandbox bị chặn socket localhost; các kết quả đạt trên đây
  là lượt thực chạy lại có quyền mở socket test. Không sửa test/guard để vượt lỗi môi trường.
- Browser Chrome thật, web5178/API3102, fixture riêng `workspace-invitations-browser.integration.ts`;
  đăng nhập tài khoản tổng hợp qua form thật -> mở Workspace -> Thành viên -> Link mời:
  absent -> tạo link enabled; Sao chép báo thành công sau Clipboard; tạo lại có dialog xác nhận,
  token trên UI thay đổi; tắt có xác nhận, token biến mất; reload và mở lại panel vẫn disabled.
  Không lưu token/khóa/cookie vào evidence. API/auth/DB thật; không dùng response HTTP giả cho ca này.
  Fixture có native MAIN runtime phục vụ shell, nhưng không thực hiện media và không tuyên bố media đạt.

## Giới hạn và phần chưa chạy

Chưa chạy rollout/preflight apply trên DB người dùng hoặc staging, chưa kiểm secret-manager provisioning,
proxy production/HTTPS mobile hoặc luồng preview/accept SCRUM-101. Race/deny/lost ACK được kiểm bằng
HTTP/service+Mongo test; chưa mô phỏng hai browser admin đồng thời hoặc outage qua proxy trong browser.
Không cần đổi quyền/media của người đã vào Workspace khi tắt/rotate link. Không commit/push/PR trong lượt triển khai.

## Bàn giao và admission

UI: mở Workspace -> Thành viên -> Link mời (OWNER/ADMIN). Script preflight và key config ở runbook;
chỉ soạn, chưa apply trên DB người dùng. Startup mount API thật và fail closed nếu thiếu config/index/validator.
Port/schema/link fragment bàn giao SCRUM-101; receiver chưa xác nhận sử dụng, preview/accept chưa triển khai.
DB test và browser fixture đã đóng sau kiểm; không reset/seed DB local hoặc staging.
Build có cảnh báo kích thước bundle web hiện hành, không phải lỗi check; không đổi chunk threshold.

## Sửa sau review trước commit

- Chuẩn hóa lỗi timeout/network của các lần đọc Invitation sang `DEPENDENCY_UNAVAILABLE` (HTTP503),
  gồm đọc trước mutation, đọc trạng thái/receipt và read-back sau commit. Lỗi lập trình bất ngờ vẫn HTTP500,
  không che dưới lỗi phụ thuộc. Client giữ kết quả chưa rõ và đối soát, không tự replay mutation.
- Bổ sung 5 ca HTTP/Mongo: timeout ở GET, trước mutation và GET operation; read-back lỗi sau commit
  thật rồi đối soát/retry không tăng revision thêm; lỗi bất ngờ vẫn INTERNAL_ERROR an toàn. Lỗi driver
  được inject có chủ đích tại collection Invitation; HTTP/auth/ACL/transaction và dữ liệu dùng DB test thật.
  Đây không phải bằng chứng outage mạng production.
- Đồng bộ proposal/bảng API và contract Workspace chung: quản trị Invitation dùng `operationId`, không nhận
  alias `requestId`; response requestId vẫn là trace. Contract regression kiểm cả body chỉ có alias và body
  chứa cả hai tên. Không thay contract accept/preview tương lai của SCRUM-101.
- Tách lỗi đọc API khỏi lỗi Clipboard; không ghi đè thông báo mất quyền bằng lời yêu cầu thử lại.
  UI regression bổ sung AUTH_REQUIRED/FORBIDDEN/NOT_FOUND và lỗi đọc503; Clipboard reject vẫn có cách tải lại.
- Browser Chrome thực chạy lại trên fixture UUID riêng: đăng nhập, mở panel và tạo link; hạ role OWNER
  xuống MEMBER trực tiếp trong đúng DB tổng hợp của fixture để tái hiện quyền đã đổi ở server; bấm Sao chép
  trả từ chối thật, UI xóa link/các action và giữ đúng “Bạn không còn quyền quản lý link mời.” Không dùng
  HTTP mock cho ca này; không áp dụng thao tác role này lên DB người dùng. Tab thử đã đóng.
- Log kiểm local: `/tmp/colearnia-scrum100-review-check.log` (exit0),
  `/tmp/colearnia-scrum100-review-db.log` (exit0). Các log không chứa keyring hay token lời mời.
