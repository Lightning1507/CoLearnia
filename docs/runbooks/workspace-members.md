# SCRUM-102 — chạy, provision và kiểm thành viên

Nhánh triển khai `feature/SCRUM-102-workspace-members`, nền main `6aecd6b`. [API/outcome/recovery contract](../contracts/workspace-members.md); [plan đã được PM duyệt](../plans/scrum-102-workspace-members.md). Task còn review/evidence trước Done; không coi tài liệu này là nghiệm thu browser/staging.

## Provision có kiểm soát

Không thay DB người dùng khi khởi động app hoặc gọi API. Model mới cần validator Membership hỗ trợ optional `memberOperation` và hai index:

- `uq_member_operation`: unique `memberOperation.operationId`, partial `{ $exists:true }`.
- `ix_member_pending`: `memberOperation.state, _id` cho recovery.

Script explicit trong `apps/server/scripts/member-preflight.ts`, dùng MONGO_URI được operator cấp qua môi trường. Không in URI/token hoặc raw document. Chạy từ root:

```bash
pnpm --filter @colearnia/contracts build
pnpm --filter @colearnia/server exec tsx --env-file-if-exists=../../.env scripts/member-preflight.ts check
```

`check` chỉ đọc collection/validator/index và kiểm dữ liệu hiện có có hợp schema mới hay không. Exit 0 chỉ khi cả hai index và validator canonical đã sẵn sàng với `validationLevel: strict`, `validationAction: error`; thiếu index, schema cũ (kể cả chưa có `joinReceipt`) hoặc chế độ validator chưa đúng trả exit 1. Pipeline phải dừng khi exit khác 0, không dựa riêng vào dòng log. Không tự sửa validator custom ngoài baseline, không tạo DB/collection khi thiếu. Sau review delta, backup DB theo vận hành và **người có quyền** xác nhận đúng database, áp dụng:

```bash
pnpm --filter @colearnia/server exec tsx --env-file-if-exists=../../.env scripts/member-preflight.ts apply
```

Gõ `APPLY`. Script chỉ tạo hai index và collMod validator đã review, không reset/seed/update membership. Index hoặc validator đã đúng thì thao tác lặp không thay dữ liệu. Nếu schema/data/index khác dự kiến, dừng và review riêng; không drop index để ép xanh. Sau apply chạy check và restart build đã review. API/member readiness giữ unavailable khi preflight chưa đạt.

Rollback code/schema không tự động: khi đã có memberOperation pending/committed không dùng build cũ bỏ qua durable deny. Drain/đối soát intent và review đường downgrade trước; không xóa receipt/pending để mở quyền, không đặt lại validator cũ khi document mới không tương thích.

Trong lượt triển khai agent **chưa chạy apply trên DB local của người dùng hoặc staging**, chỉ provision database test UUID do test sở hữu trong container test riêng cổng 27027.

## Điều kiện runtime cho kick

Cần bind cả adapter TEXT và LIVE vào shared access revocation coordinator trước nhận REMOVE mới. Cấu hình mặc định chưa bật TEXT sync/MAIN có thể vẫn đọc thành viên và đổi role nhưng kick trả 503 DEPENDENCY_UNAVAILABLE trước khi ghi intent. Không bật provider giả hoặc bỏ guard để demo; operator cấu hình runtime theo runbook MAIN/TEXT, kiểm provider thật rồi retry yêu cầu chưa được chấp nhận. Intent PENDING đã nhận từ build cũ giữ deny, recovery tiếp tục khi provider được bind.

Member cleanup đã SETTLED giải phóng coordinator slot +TEXT fence/send watermark đúng operation. Provider tùy biến cần hỗ trợ release; unresolved cleanup giữ slot, không xóa DB receipt/intent hoặc map để giải phóng capacity. Test giới hạn một entry chạy nhiều lượt kick/rejoin tuần tự và auth revoke kế tiếp; ca lỗi giữ deny/slot.

## Kiểm API/UI

Đăng nhập → chọn Workspace → mở panel **Thành viên** tại shell. OWNER cấp/gỡ Admin, OWNER/ADMIN loại đúng đối tượng; member chỉ xem. Kiểm Hủy/Escape, role thay đổi khi dialog mở, stale revision, mất ACK → kiểm kết quả. Completed có cleanupPending chỉ thông báo dọn phụ, không giữ nút xử lý vô hạn. Quyền server phải từ chối ngay dù UI tab cũ chưa refresh.

Hai browser/tài khoản tổng hợp: người bị kick đang TEXT/LIVE mất subscription/transport đúng Workspace, auth và Workspace khác vẫn dùng được. Kick host là access revoke; role Workspace đổi không tự chuyển host. Rejoin tăng incarnation, PRIVATE cũ không hồi; replay operation cũ không thu phiên mới.

## Lệnh kiểm

```bash
pnpm check
pnpm media:smoke
COLEARNIA_DB_TEST_PORT=27027 pnpm exec vitest run --config vitest.database.config.ts apps/server/test/workspace-members.integration.ts tests/integration/workspace-members-runtime.integration.ts tests/integration/main-auth-media.integration.ts apps/server/test/create-workspace.integration.ts apps/server/test/create-channel.integration.ts
```

Các test DB kết nối loopback replica set rs0 theo port test, tự tạo và dọn database `colearnia_test_…UUID`. Không dùng MONGO_URI ứng dụng. Docker test container không mount volume của người dùng. Sandbox có thể chặn listen/connect loopback: ghi lỗi EPERM thật và chạy lại với quyền phù hợp, không bỏ assertion.

Manual browser fixture tùy chọn, không tự chạy trong suite thường:

```bash
COLEARNIA_MEMBER_BROWSER=1 COLEARNIA_DB_TEST_PORT=27027 pnpm exec vitest run --config vitest.database.config.ts apps/server/test/workspace-members-browser.integration.ts
PORT=3102 pnpm --filter @colearnia/web exec vite --host 127.0.0.1 --port 5178 --strictPort
```

Fixture API tại 3102, web 5178, disposable DB. Tài khoản **tổng hợp chỉ cho fixture**: `scrum102-owner@example.test`, mật khẩu `Test102Browser!2026`; không phải tài khoản local/staging. Dừng bằng tạo file `/tmp/colearnia-scrum102-browser-stop`, fixture tự đóng và dọn DB test. Nếu file đã có từ lượt trước, người chạy xóa đúng sentinel này trước khi chạy fixture mới. Không mở cổng public/deploy fixture. Không tự dừng dev server người dùng khi cổng trùng.

## Evidence của lượt triển khai

[Bàn giao 30/11/2026](../test-evidence/2026-11-30-scrum102-workspace-members.md): `pnpm check` exit 0 (1168 unit tests /92 files), native smoke đạt; 5 suites DB/runtime/regression: 98 đạt +1 failpoint case cũ skip. Giới hạn browser/provider ghi rõ tại bản bàn giao, không là nghiệm thu Done.

- Tests DB: phân trang/ACL, role CAS/replay, adapter lỗi, runtime mới đọc durable deny, actor mất ADMIN nhưng intent tiếp tục, rollback, lỗi phản hồi sau commit thật và validator preflight. Thêm completed+cleanupPending, recovery tới SETTLED, rejoin và thay receipt không recapture membership mới. Các adapter giả chỉ dùng để thử fault có kiểm soát.
- HTTP/runtime test: cookie/CSRF, list/kick thật, TEXT subscription invalidated, MAIN native transport đóng, quyền/auth còn lại; role promote/demote giữ transport và cấp media command mới; kick current host không voluntary-end phiên. DB/Socket.IO/native media thật, không phải mic/camera qua mạng thật.
- DOM jsdom: 13 tests cho member panel/Workspace routing; thêm target đã bị loại, missing receipt khác mutation 404, proxy 404 không contract, lỗi refresh CSRF, polling 503/network giữ component, confirmed loss dọn đúng scope/về picker, URL 404 ban đầu và session cũ không tác động session mới. Không thay kiểm layout/browser.
- Công cụ browser báo không có local browser access; thử native Chrome timeout. Fixture API đã chạy nhưng **chưa xác nhận UI bằng browser thật**, chưa kiểm mobile/contrast/layout/thiết bị thực, chưa staging/TURN. Không gọi các mục này là pass.
- Chưa có stream download/file/board/group artifact thật trong consumer của task này để nghiệm thu thu chúng. M2/M4 nhận interface và bổ sung evidence khi consumer mở; gate không được dùng adapter giả thay bằng chứng.
- Kết quả tổng số tests/check/build được cập nhật lúc bàn giao; không tự điền evidence từ lượt cũ. Không commit/push hoặc chuyển Jira Done trong lượt triển khai này.
